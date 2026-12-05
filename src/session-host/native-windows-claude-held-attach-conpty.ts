/**
 * #912: the inert native composition that binds ONE exact held Windows Claude
 * attach client to the private interactive ConPTY grant.
 *
 * ## What this module is (and is not)
 *
 * The held attach coordinator's refusal-only entry still refuses at the
 * handoff (`selector-transport-unavailable`) and nothing here changes it. This
 * module is the separately reviewed adapter a committed grant can be handed
 * to. Nothing in the launcher, main, instances, host composition, route store,
 * or any provider imports it; only the coordinator's explicit internal bridge
 * entry (itself without a product caller) and tests reach it. It writes no configuration,
 * republishes no route, contacts no daemon, lists or scans no process, changes
 * no provider authentication or global state, and has no POSIX path.
 *
 * Its only spawning entry, {@linkcode startWindowsClaudeHeldAttachConpty},
 * accepts nothing but an exact grant object the selector commitment issued,
 * and claims it once (a copy, a look-alike, or a second use is refused). The
 * image, argv, working directory, environment, and configuration all come from
 * that grant's pinned held-context spec through the reviewed binder; there is
 * no scenario, script, argv, or image override, and no fallback to the
 * synthetic bridge, the held attach-client launch boundary, the held-context
 * runner, or Resume.
 *
 * ## Mechanism
 *
 * The shape is the synthetic interactive bridge's (a trusted System32 Windows
 * PowerShell 5.1 helper that owns an inbox pseudoconsole, a separate
 * kernel-authenticated control pipe, and a separate kernel-authenticated
 * terminal pipe), re-implemented here without its fault scenarios and with
 * the held context instead of a synthetic client:
 *
 * 1. The helper (the SUPERVISOR and the native `ResumeThread` owner) holds the
 *    exact pinned context first, with the reviewed runner's binder and
 *    context-hold source embedded verbatim: every image ancestor, the image,
 *    the exact workspace chain and its non-empty anchor, and the selected
 *    configuration directory chain and `.claude.json`.
 * 2. It creates the client-only job (`KILL_ON_JOB_CLOSE`, read back), its own
 *    supervisor job, both pipes, the pseudoconsole, and the WRAPPER (the
 *    CREATOR) on that pseudoconsole, outside the client job and inside the
 *    supervisor job. The wrapper embeds the reviewed binder, interop, and
 *    context-hold sources verbatim, holds the same context itself, requires
 *    its own standard handles to be console handles, and authenticates the
 *    helper as its pipe server by kernel identity.
 * 3. Only after Node accepted the native terminal binding does it write
 *    `LOC <nonce> <selector>` on the helper's private stdin. The selector is
 *    one strict lowercase eight-hex short id; it is never rendered into the
 *    bootstrap, the helper source, the wrapper source, any argv Node passes,
 *    the terminal channel, a record, or a receipt. The helper turns it into
 *    the exact command line with the reviewed one-use operand function and
 *    forwards it, with a client-only assign handle for the job, to the
 *    authenticated wrapper.
 * 4. The wrapper takes the operand with the same one-use function, rechecks
 *    its held context, and creates the client: the held image as the explicit
 *    application name, `"<file>" attach <selector>`, the held workspace as
 *    cwd, the exact Unicode environment block (the inventory leg environment
 *    plus exactly `PWD`), suspended, NOT inheriting handles, no
 *    `STARTF_USESTDHANDLES`, and a job list naming only the client job.
 *    Immediately before creation it restores normal Ctrl+C processing for
 *    itself (the flag is copied into the child at creation, and an ancestor
 *    may have set it; no terminal input reaches the pseudoconsole before the
 *    resume, so nothing can deliver Ctrl+C in that window); immediately after
 *    it ignores Ctrl+C again for itself.
 *    It reports the suspended client and releases its own holds; the helper's
 *    holds continue.
 * 5. The helper closes the remote job handle itself, pulls the client's
 *    handles as a CANDIDATE (never terminated by handle; a rejected candidate's
 *    handles are closed and settlement goes through the owned job and wrapper
 *    only), and admits the client: kernel PID and creation, parent equal to
 *    the wrapper, thread identity, exactly one suspend count, membership of
 *    the client job only, the client job's read-back kill-on-close limit and
 *    its process accounting and PID list naming exactly that client (and no
 *    other process ever), the suspended image's native name equal to the
 *    held image's, the suspended process parameters (cwd, environment
 *    byte-identical including `PWD`, command line exact; the runner's
 *    reviewed `HcParamsOk`), the console (see below), and the held context
 *    unchanged. It reports `CLIENT` and waits for ONE final go/veto.
 * 6. Node asks its owner once, bound to that PID and creation, and writes
 *    `GRANT` (or `VETO`) as the LAST control input, sealing the private stdin
 *    (a synchronous answer in the same turn it was asked; see Deadline).
 *    After the decision the helper repeats EVERY admission check at the
 *    resume edge, then the absolute cutoff, and only then calls
 *    `ResumeThread` once. It releases its holds only after a proven resume
 *    (the attached client may legitimately write its own configuration).
 *
 * ## Console check (native, before resume)
 *
 * The helper reads the suspended client's and the wrapper's
 * `RTL_USER_PROCESS_PARAMETERS` through its own owned process handles (x64
 * layout as observed on Windows 11, the same fields the held attach-client
 * boundary documents): the client's `ConsoleHandle` (`0x10`) is nonzero, its
 * `ConsoleFlags` (`0x18`) bit 0 (ignore Ctrl+C) is clear, its `WindowFlags`
 * (`0xA4`) has no `STARTF_USESTDHANDLES`, and each of its standard handles
 * (`0x20`, `0x28`, `0x30`), duplicated into the helper, is the SAME kernel
 * object (`CompareObjectHandles`) as the wrapper's corresponding standard
 * handle, which the wrapper itself verified as a console handle before it
 * reported anything.
 *
 * ## Selector guard (terminal)
 *
 * From the moment the selector arrives the helper keeps two case-insensitive
 * patterns in memory (never rendered or recorded): the whole selector with any
 * run of complete tokens of ONE shared bounded byte grammar between its
 * characters, and a trailing prefix of up to seven of its characters followed
 * by at most one incomplete token. Both are matched over a latin1 view of the
 * raw UTF-8 bytes, so a multi-byte character split by a read is held, not
 * decoded. The grammar is generated from one closed code-point table
 * ({@linkcode WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_TERMINAL_INVISIBLE_RANGES}: the
 * C0 controls except ESC, SPACE, DEL, the C1 controls, and every Unicode
 * `White_Space` and `Default_Ignorable_Code_Point` code point in every plane)
 * plus the escape forms (CSI; OSC, DCS, SOS, PM, and APC strings up to BEL or
 * ST; `ESC intermediates final`; every single-character escape); its
 * incomplete form is exactly the proper prefixes of those tokens, at every
 * UTF-8 split point. Every pseudoconsole read after the resume passes through
 * the guard before a terminal frame exists: bytes that may begin the selector
 * are withheld (at most
 * {@linkcode WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_TERMINAL_HOLD_MAX}); a complete
 * match, or a longer withheld tail, fails the session closed (`failed`,
 * `terminal-selector` / `terminal-hold`) without forwarding it; withheld bytes
 * are released only at the final pseudoconsole EOF, when nothing can complete
 * them. Everything else streams unchanged. Node runs the same full pattern
 * over what it delivers as a tripwire.
 *
 * Exact limits of this textual guard (stated residuals, not claims): it sees
 * only the selector's own eight characters in screen order with grammar tokens
 * between them. It does not detect output a client writes out of screen order
 * (cursor-addressed fragments in reverse order), visible separators that a
 * renderer might later erase or overwrite (a printable character followed by
 * a backspace or a cursor move back over it), combining marks or other
 * visible-width characters, C1-introduced (8-bit) control sequences, which it
 * treats as single invisible characters rather than as sequence introducers,
 * or any deliberate re-encoding of the selector (look-alike characters,
 * full-width digits, an encoding the terminal decodes differently) by a
 * malicious provider. It is a privacy tripwire for an accidental echo of the
 * operand, not a defense against a hostile client.
 *
 * ## Deadline
 *
 * The one absolute cutoff is the grant's own freshness instant (translated
 * conservatively onto the shared counter, as the coordinator does), rounded
 * DOWN to whole microseconds and serialized once: the helper parses exactly
 * that text and Node compares against exactly its value. It is never extended: there is no relative budget, and a cutoff already passed,
 * or one further away than {@linkcode WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_MAX_DEADLINE_MS},
 * starts nothing. The helper checks it before each stage, in the decision
 * wait, and last before `ResumeThread`. Node samples its counter (captured at
 * module load, so a later patch of `process.hrtime` cannot move it) at the
 * locator, report, owner, and decision edges: at or after the cutoff it sends
 * no selector, asks no owner, and writes only the cancellation (never a grant
 * or a veto). At each edge the frame (locator, grant, or veto) is prepared
 * first and the abort state and clock are read immediately before the write;
 * the owner edge's checked sample is the decision's `observedAt`.
 *
 * The owner is asked one deferred turn after the `CLIENT` report (so a
 * cancellation or owner change already queued when the report arrived runs
 * first), after the sealed-decision, abort, and cutoff checks are repeated. A
 * direct synchronous `grant` or `veto` answer is sealed in that SAME turn, with
 * the decision edge's checks repeated immediately before the write: nothing
 * can run between a synchronous owner's answer and the seal, so an owner that
 * examines its own currency examines it in the seal turn. A thenable (or an
 * invalid) answer keeps the asynchronous path: it is settled first, then the
 * decision edge's checks run before the write.
 *
 * ## Cancellation
 *
 * The caller's signal must be a genuine `AbortSignal` (brand-checked through
 * the captured `AbortSignal.prototype.aborted` getter, with no own
 * listener-method override). Node listens through the captured
 * `events.addAbortListener`, which an earlier listener's
 * `stopImmediatePropagation()` cannot suppress, and also re-reads the
 * signal's actual state through that getter at the locator, report, owner,
 * and decision edges, so an abort is honored even when no event reached Node
 * (including an owner that aborts synchronously while returning `grant`).
 * Before the decision seals, an abort seals exactly ONE `CANCEL` as the last
 * control input (stdin ends with it, so nothing can follow it); after a
 * sealed grant nothing is written to control at all (no retraction, no
 * second frame, no replay): a proven resume gets the exact detach, and any
 * other outcome is the helper's own verdict, bounded by the watchdog.
 *
 * ## Settlement and what a receipt states
 *
 * The receipt classification is the synthetic bridge's: `ready` resolves
 * `resumed` only from the ordered, reconciled native `CLIENT` and `RESUMED`
 * records (same PID and creation as the grant Node wrote, previous suspend
 * count exactly 1, one resume, strictly before the cutoff). A veto, a
 * cancellation, a stale grant, or any failed check settles with zero resume
 * and verified settlement (client and job terminated by handle, both jobs
 * witnessed empty, pipes, pseudoconsole, and handles closed); a written grant
 * without a verdict is `uncertain`. Detach terminates only the owned client
 * (by its handle) and the client-only job, then ends the wrapper by protocol.
 * A receipt never states that the selector names a live session, that a
 * daemon exists, that Claude honored the workspace or configuration after
 * resume, build compatibility, or any ownership. Handle inheritance is
 * excluded by the pinned wrapper source (`bInheritHandles` false, no handle
 * list, no `STARTF_USESTDHANDLES`, which the helper reads back), not by an
 * enumeration of the client's handle table.
 *
 * ## Residuals (stated, not claimed)
 *
 * The same-user trust boundary and the native layout residuals of the
 * held-context runner and the held attach-client boundary apply unchanged.
 * Like the synthetic bridge this uses the INBOX ConPTY, not the session
 * host's bundled `conpty.dll`.
 */
import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { addAbortListener } from "node:events";
import { connect as netConnect, type Socket } from "node:net";
import { win32 } from "node:path";
import { performance } from "node:perf_hooks";
import { StringDecoder } from "node:string_decoder";
import { deflateRawSync } from "node:zlib";

import { CLAUDE_SHORT_JOB_ID } from "./native-claude-agents-inventory-rows";
import {
  claimWindowsClaudeAttachClientAttemptGrant,
  type WindowsClaudeAttachClientAttemptGrant,
} from "./native-windows-claude-attach-selector-commitment";
import { validatePowerShellPath } from "./native-windows-claude-custody-scripts";
import { buildWindowsClaudePrivateAttachContextSource } from "./native-windows-claude-held-context-attach-client";
import {
  WINDOWS_CLAUDE_HELD_CONTEXT_INVENTORY_ARGS,
  type WindowsClaudeHeldConfigSpec,
  type WindowsClaudeHeldContextRunSpec,
} from "./native-windows-claude-held-context-contract";
import { buildWindowsClaudeCustodySupervisorEnvironment } from "./native-windows-claude-host-composition";
import { resolveTrustedSystemPowerShell } from "./network/peer-state-windows-permissions";

/* --------------------------------------------------------------- constants */

/** Exit-code base of the helper's reserved range ("PRQ\0"), distinct from every other helper's range. */
export const WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_FAIL_BASE = 0x5052_5100;

/** Helper exit codes paired with each closed FINAL kind. */
export const WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_EXIT = Object.freeze({
  detached: 0,
  "not-created": WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_FAIL_BASE + 1,
  refused: WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_FAIL_BASE + 2,
  unsettled: WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_FAIL_BASE + 3,
  cancelled: WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_FAIL_BASE + 4,
  failed: WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_FAIL_BASE + 5,
  vetoed: WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_FAIL_BASE + 6,
  uncertain: WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_FAIL_BASE + 7,
  exited: WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_FAIL_BASE + 8,
} as const);

/** Bootstrap refusals (no source ran, so nothing was created): BASE + 50..59. */
export const WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_BOOT_FAIL_MIN = WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_FAIL_BASE + 50;
export const WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_BOOT_FAIL_MAX = WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_FAIL_BASE + 59;

/** Exit code the helper and the wrapper give the processes they terminate. */
export const WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_TERMINATE_CODE = WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_FAIL_BASE + 0x30;

/** Wrapper exit codes (observed on the helper's held wrapper handle). */
export const WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_WRAPPER_EXIT = Object.freeze({
  ok: 0, connect: 31, serverPid: 32, serverOpen: 33, serverIdentity: 34, serverPidChanged: 35, inheritable: 36, protocol: 37,
  clientCreate: 38, unexpected: 39, context: 40, interop: 41, console: 42, deadline: 43, contextChanged: 44, ctrlIgnore: 45, operand: 46,
  bootLanguage: 50, bootLength: 51, bootDigest: 52, bootSource: 53,
} as const);

/** Bound on the wrapper's `SUSPENDED` report, measured from the `LOC` send. */
export const WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_REPORT_MS = 2_000;
/** Bound on the terminal binding (connect, kernel peer, `H`, `Y`), from the start of that stage. */
export const WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_TERM_MS = 2_000;
/** Bound on the wrapper's `BYE` and exit after the session ends. */
export const WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_END_MS = 10_000;
/** Helper-side settlement bound after the attempt or session stops. */
export const WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_CLEANUP_MS = 5_000;
/** After a Node-side termination, how long Node waits to observe the owned helper's close. */
export const WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_WATCHDOG_CLOSE_MS = 5_000;
/** The furthest absolute cutoff accepted (the grant's freshness bound is 5 s; this is only a sanity cap). */
export const WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_MAX_DEADLINE_MS = 15_000;
/** Largest accepted helper stdout (records only; terminal bytes never travel there). */
export const WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_MAX_STDOUT_BYTES = 64 * 1024;
/** Longest control line on the private stdin and the control pipe (characters, without the newline). */
export const WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_FRAME_MAX = 200;
/** Largest terminal frame payload in either direction. */
export const WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_TERMINAL_FRAME_MAX = 4096;
/** Helper: queued VT bytes for Node above which it stops reading the pseudoconsole. */
export const WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_OUT_MAX = 64 * 1024;
/** Helper: pending input bytes above which it stops reading the terminal pipe. Node: its own pending-input bound. */
export const WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_IN_MAX = 64 * 1024;
/** Node: VT bytes it buffers between the bound terminal and readiness. */
export const WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_PRE_READY_MAX = 64 * 1024;
/** Helper: after the client's own exit, output must stay quiet this long (and the queue be empty) before the drain ends. */
export const WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_DRAIN_QUIET_MS = 300;
/** Accepted pseudoconsole size range. */
export const WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_MAX_COLS = 500;
export const WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_MAX_ROWS = 300;

/** Startup frame magic, followed by 8 decimal digits and `\n`; also the stdout record prefix. */
export const WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_MAGIC = "PRG-HAC1 ";
const BOOT_LENGTH_DIGITS = 8;
const BOOT_HEADER_BYTES = WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_MAGIC.length + BOOT_LENGTH_DIGITS + 1;
const MAX_SOURCE_BYTES = 192 * 1024;
const MAX_WRAPPER_SOURCE_BYTES = 64 * 1024;
const MAX_COMMAND_LINE = 32_766;
const STARTUP_FRAME_MS = 10_000;
const NONCE_PATTERN = /^[0-9a-f]{32}$/u;
const PIPE_PATTERN = /^prg-hac1-c-[0-9a-f]{32}$/u;
const TERM_PIPE_PATTERN = /^prg-hac1-t-[0-9a-f]{32}$/u;
const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;
const TERM_DOMAIN = "PRG-HAC1-TERM|";

/** Terminal frame types. */
export const WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_FRAME = Object.freeze({
  hello: 0x48, ready: 0x59, input: 0x49, resize: 0x52, detach: 0x44, output: 0x4f,
} as const);

/** How Node spawns the helper: private pipes, hidden, NOT detached, never through a shell. */
export const WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_SPAWN_OPTIONS = Object.freeze({
  stdio: Object.freeze(["pipe", "pipe", "pipe"] as const),
  windowsHide: true as const,
  detached: false as const,
  shell: false as const,
});

/* ------------------------------------------------------------- derivations */

/** The helper's terminal proof (16 hex) for Node's terminal-only challenge `cn`. */
export function windowsClaudeHeldAttachConptyTermProof(nonce: string, challenge: string): string {
  return createHash("sha256").update(`${TERM_DOMAIN}${nonce}|${challenge}`, "ascii").digest().subarray(0, 8).toString("hex");
}

/**
 * The one absolute cutoff both sides use: rounded DOWN to whole microseconds,
 * serialized once as a decimal string (what the helper parses), and the value
 * that string denotes (what Node compares against). Never later than `ms`.
 */
export function windowsClaudeHeldAttachConptyCutoff(ms: number): { readonly text: string; readonly value: number } {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) throw new Error("cutoff malformed");
  let micros = Math.floor(ms * 1000);
  if (!Number.isSafeInteger(micros)) throw new Error("cutoff out of range");
  for (;;) {
    const text = `${Math.floor(micros / 1000)}.${String(micros % 1000).padStart(3, "0")}`;
    const value = Number(text);
    if (value <= ms) return Object.freeze({ text, value });
    micros -= 1;
  }
}

/**
 * The invisible code points the selector guard treats as interleavable, as
 * closed inclusive ranges over every plane: the C0 controls except ESC (ESC
 * only introduces the escape forms below), SPACE, DEL, the C1 controls, and
 * the union of the Unicode `White_Space` and `Default_Ignorable_Code_Point`
 * properties (Unicode 17: NEL, NBSP, SOFT HYPHEN, COMBINING GRAPHEME JOINER,
 * ARABIC LETTER MARK, the Hangul fillers, OGHAM SPACE MARK, the Khmer inherent
 * vowels, the Mongolian free variation selectors and vowel separator,
 * U+2000-U+200F, U+2028-U+202F, U+205F-U+206F, IDEOGRAPHIC SPACE, the
 * variation selectors, ZWNBSP, the reserved U+FFF0-U+FFF8, the shorthand
 * format controls, the musical symbol format controls, and the whole tag and
 * supplementary variation selector block U+E0000-U+E0FFF). A test enumerates
 * every code point against the runtime's own property tables, so a later
 * Unicode addition fails the build instead of silently passing the guard.
 */
export const WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_TERMINAL_INVISIBLE_RANGES: readonly (readonly [number, number])[] = Object.freeze(([
  [0x00, 0x1a], [0x1c, 0x20], [0x7f, 0xa0], [0xad, 0xad],
  [0x034f, 0x034f], [0x061c, 0x061c], [0x115f, 0x1160], [0x1680, 0x1680], [0x17b4, 0x17b5], [0x180b, 0x180f],
  [0x2000, 0x200f], [0x2028, 0x202f], [0x205f, 0x206f], [0x3000, 0x3000], [0x3164, 0x3164],
  [0xfe00, 0xfe0f], [0xfeff, 0xfeff], [0xffa0, 0xffa0], [0xfff0, 0xfff8],
  [0x1bca0, 0x1bca3], [0x1d173, 0x1d17a], [0xe0000, 0xe0fff],
] as const).map(([lo, hi]) => Object.freeze([lo, hi] as const)));

/**
 * The UTF-8 byte-range sequences encoding exactly the scalar values
 * `lo..hi` (each element one `[min, max]` byte range per position), split so
 * that every sequence is a plain product of byte ranges.
 */
function utf8RangeSequences(lo: number, hi: number): Array<Array<readonly [number, number]>> {
  if (!Number.isInteger(lo) || !Number.isInteger(hi) || lo < 0 || hi > 0x10ffff || lo > hi || (lo <= 0xdfff && hi >= 0xd800)) {
    throw new Error("code point range malformed");
  }
  const out: Array<Array<readonly [number, number]>> = [];
  const stack: Array<[number, number]> = [[lo, hi]];
  next: while (stack.length > 0) {
    const [a, b] = stack.pop()!;
    for (const max of [0x7f, 0x7ff, 0xffff]) {
      if (a <= max && b > max) { stack.push([max + 1, b], [a, max]); continue next; }
    }
    if (b > 0x7f) {
      for (let index = 1; index < 4; index += 1) {
        const mask = (1 << (6 * index)) - 1;
        if ((a & ~mask) === (b & ~mask)) continue;
        if ((a & mask) !== 0) { stack.push([(a | mask) + 1, b], [a, a | mask]); continue next; }
        if ((b & mask) !== mask) { stack.push([b & ~mask, b], [a, (b & ~mask) - 1]); continue next; }
      }
    }
    const first = Buffer.from(String.fromCodePoint(a), "utf8");
    const last = Buffer.from(String.fromCodePoint(b), "utf8");
    out.push([...first].map((byte, index) => Object.freeze([byte, last[index]!] as const)));
  }
  return out;
}

const hexByte = (byte: number): string => `\\x${byte.toString(16).padStart(2, "0")}`;
const byteClass = ([min, max]: readonly [number, number]): string => (min === max ? hexByte(min) : `[${hexByte(min)}-${hexByte(max)}]`);

/**
 * The shared bounded byte grammar, generated once from the ranges above:
 * `token` matches exactly one complete escape sequence or one complete
 * invisible character's UTF-8 encoding; `incomplete` matches exactly the
 * proper prefixes of those (an escape or multi-byte character split by a read
 * boundary, at every split point). Escape forms (each introducer byte
 * belongs to exactly one form, so no byte string has two parses): CSI
 * `ESC [ params intermediates final`; the string controls OSC, DCS, SOS, PM,
 * and APC (`ESC ]`, `P`, `X`, `^`, `_`, and their lowercase spellings under
 * case-insensitive matching) up to BEL or ST; `ESC intermediates final`; and
 * every other single-character escape (`ESC 7`, `ESC 8`, `ESC =`, `ESC M`,
 * `ESC c`, ...).
 */
const TERMINAL_GRAMMAR = ((): { readonly token: string; readonly incomplete: string } => {
  const single: string[] = [];
  const multi: string[] = [];
  const partial = new Set<string>();
  for (const [lo, hi] of WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_TERMINAL_INVISIBLE_RANGES) {
    for (const sequence of utf8RangeSequences(lo, hi)) {
      if (sequence.length === 1) {
        const [min, max] = sequence[0]!;
        single.push(min === max ? hexByte(min) : `${hexByte(min)}-${hexByte(max)}`);
        continue;
      }
      multi.push(sequence.map(byteClass).join(""));
      for (let length = 1; length < sequence.length; length += 1) partial.add(sequence.slice(0, length).map(byteClass).join(""));
    }
  }
  const token = [
    "\\x1b\\[[0-?]*[ -/]*[@-~]",
    "\\x1b[\\]PXpx^_][^\\x07\\x1b]*(?:\\x07|\\x1b\\\\)",
    "\\x1b[ -/]+[0-~]",
    "\\x1b[0-OQ-WYZ\\\\`-oq-wyz{-~]",
    `[${single.join("")}]`,
    ...multi,
  ].join("|");
  const incomplete = ["\\x1b(?:\\[[0-?]*[ -/]*|[\\]PXpx^_][^\\x07\\x1b]*\\x1b?|[ -/]*)", ...partial].join("|");
  return Object.freeze({ token, incomplete });
})();

/**
 * What a terminal may interleave between the visible characters of one string
 * (any sequence of the grammar's complete tokens), matched over a latin1 view
 * of the raw UTF-8 bytes. Shared by the helper's selector guard and Node's
 * tripwire; valid in .NET and JavaScript.
 */
export const WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_TERMINAL_IGNORABLE = `(?:${TERMINAL_GRAMMAR.token})*`;
/** An escape sequence or invisible character's encoding still incomplete at the end of the bytes read so far (or nothing). */
export const WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_TERMINAL_INCOMPLETE = `(?:${TERMINAL_GRAMMAR.incomplete})?`;
/** Most terminal bytes the helper withholds as a possible selector prefix; more fails closed. */
export const WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_TERMINAL_HOLD_MAX = 4096;

/**
 * The selector guard's patterns (case-insensitive): `full` matches the whole
 * selector with any ignorable sequences between its characters; `partial`
 * matches, anchored at `end`, a trailing prefix of up to seven of its
 * characters that later bytes could complete. The helper builds the same
 * patterns at run time from the selector it receives (never rendered).
 */
export function windowsClaudeHeldAttachConptySelectorPattern(selector: string, mode: "full" | "partial", end = "$"): string {
  if (typeof selector !== "string" || !CLAUDE_SHORT_JOB_ID.test(selector)) throw new Error("selector malformed");
  const chars = [...selector];
  const ign = WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_TERMINAL_IGNORABLE;
  if (mode === "full") return chars.join(ign);
  let inner = "";
  for (let index = 6; index >= 1; index -= 1) inner = `(?:${chars[index]}${ign}${inner})?`;
  return `${chars[0]}${ign}${inner}${WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_TERMINAL_INCOMPLETE}${end}`;
}

/* ---------------------------------------------------------- control frames */

/** Node's private-stdin control frames (a closed grammar). Throws for malformed input. */
export function windowsClaudeHeldAttachConptyControlFrame(
  frame:
    | { readonly kind: "locator"; readonly nonce: string; readonly selector: string }
    | { readonly kind: "grant"; readonly nonce: string; readonly clientPid: string; readonly clientCreation: string; readonly token: string }
    | { readonly kind: "veto"; readonly nonce: string }
    | { readonly kind: "cancel"; readonly nonce: string },
): string {
  if (!NONCE_PATTERN.test(frame.nonce)) throw new Error("nonce malformed");
  switch (frame.kind) {
    case "locator":
      if (typeof frame.selector !== "string" || !CLAUDE_SHORT_JOB_ID.test(frame.selector)) throw new Error("selector malformed");
      return `LOC ${frame.nonce} ${frame.selector}\n`;
    case "grant":
      if (!/^[1-9][0-9]{0,9}$/u.test(frame.clientPid) || !/^[1-9][0-9]{0,19}$/u.test(frame.clientCreation)) throw new Error("client identity malformed");
      if (!NONCE_PATTERN.test(frame.token)) throw new Error("token malformed");
      return `GRANT ${frame.nonce} seq=1 pid=${frame.clientPid} ct=${frame.clientCreation} token=${frame.token}\n`;
    case "veto":
      return `VETO ${frame.nonce} seq=1\n`;
    case "cancel":
      return `CANCEL ${frame.nonce}\n`;
    default:
      throw new Error("frame kind");
  }
}

/* --------------------------------------------------------- terminal frames */

/** One typed terminal frame. */
export interface WindowsClaudeHeldAttachConptyTerminalFrame {
  readonly type: number;
  readonly payload: Buffer;
}

/** Encode one terminal frame; throws for an unknown type or an out-of-range payload. */
export function encodeWindowsClaudeHeldAttachConptyTerminalFrame(type: number, payload: Buffer = Buffer.alloc(0)): Buffer {
  if (!(Object.values(WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_FRAME) as number[]).includes(type)) throw new Error("frame type");
  if (!Buffer.isBuffer(payload) || payload.length > WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_TERMINAL_FRAME_MAX) throw new Error("frame payload");
  return Buffer.concat([Buffer.from([type, payload.length >> 8, payload.length & 0xff]), payload]);
}

/** The resize payload: `cols:u16be rows:u16be`, within the accepted range. */
export function windowsClaudeHeldAttachConptyResizePayload(cols: number, rows: number): Buffer {
  if (!Number.isInteger(cols) || cols < 1 || cols > WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_MAX_COLS
    || !Number.isInteger(rows) || rows < 1 || rows > WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_MAX_ROWS) {
    throw new RangeError("resize out of range");
  }
  return Buffer.from([cols >> 8, cols & 0xff, rows >> 8, rows & 0xff]);
}

/** A bounded incremental decoder of terminal frames; `push` throws (and stays failed) on an oversized length. */
export function createWindowsClaudeHeldAttachConptyFrameDecoder(): {
  push(chunk: Buffer): WindowsClaudeHeldAttachConptyTerminalFrame[];
  readonly pending: number;
} {
  let buffer: Buffer = Buffer.alloc(0);
  let failed = false;
  return {
    push(chunk: Buffer): WindowsClaudeHeldAttachConptyTerminalFrame[] {
      if (failed) throw new Error("decoder failed");
      buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
      const frames: WindowsClaudeHeldAttachConptyTerminalFrame[] = [];
      while (buffer.length >= 3) {
        const length = buffer[1]! * 256 + buffer[2]!;
        if (length > WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_TERMINAL_FRAME_MAX) {
          failed = true;
          throw new Error("frame oversized");
        }
        if (buffer.length < 3 + length) break;
        frames.push(Object.freeze({ type: buffer[0]!, payload: Buffer.from(buffer.subarray(3, 3 + length)) }));
        buffer = buffer.subarray(3 + length);
      }
      return frames;
    },
    get pending(): number { return buffer.length; },
  };
}

/* ------------------------------------------------------------------ scripts */

/** The helper's fixed command-line bootstrap; placeholders are decimal integers and the source SHA-256. */
export const WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_BOOTSTRAP_TEMPLATE = String.raw`
$ErrorActionPreference='Stop'
if($ExecutionContext.SessionState.LanguageMode -cne 'FullLanguage'){exit __LANG_EXIT__}
function HfBootFail([int]$code){exit (__FAIL_BASE__+$code)}
$HfBlock=$null
try{
$BootEnc=[Text.UTF8Encoding]::new($false)
$BootIn=[IO.StreamReader]::new([Console]::OpenStandardInput(),$BootEnc,$false,4096)
$BootClock=[Diagnostics.Stopwatch]::StartNew()
$BootHead=[char[]]::new(__HEAD_LEN__);$BootTask=$BootIn.ReadBlockAsync($BootHead,0,__HEAD_LEN__)
if(-not $BootTask.Wait(__FRAME_MS__)){HfBootFail 51}
if($BootTask.Result -ne __HEAD_LEN__){HfBootFail 52}
$BootM=[regex]::Match([string]::new($BootHead),'^PRG-HAC1 ([0-9]{8})\n$')
if(-not $BootM.Success){HfBootFail 53}
$BootLen=[int]$BootM.Groups[1].Value
if($BootLen -gt __MAX_SRC__){HfBootFail 54}
if($BootLen -ne __SRC_LEN__){HfBootFail 55}
$BootLeft=[int](__FRAME_MS__-$BootClock.ElapsedMilliseconds)
if($BootLeft -le 0){HfBootFail 51}
$BootSrc=[char[]]::new($BootLen);$BootTask=$BootIn.ReadBlockAsync($BootSrc,0,$BootLen)
if(-not $BootTask.Wait($BootLeft)){HfBootFail 51}
if($BootTask.Result -ne $BootLen){HfBootFail 56}
$BootText=[string]::new($BootSrc)
$BootSha=[Security.Cryptography.SHA256]::Create()
if((-join($BootSha.ComputeHash($BootEnc.GetBytes($BootText))|%{$_.ToString('x2')})) -cne '__SRC_SHA__'){HfBootFail 57}
try{$HfBlock=[ScriptBlock]::Create($BootText)}catch{HfBootFail 58}
}catch{HfBootFail 59}
if($null -eq $HfBlock){HfBootFail 59}
$BootText=$null;$BootSrc=$null
. $HfBlock
`;

/**
 * The wrapper's command-line bootstrap (rendered by Node, the server marks
 * substituted by the helper): it refuses anything but FullLanguage, inflates
 * the one embedded wrapper source, pins its length and SHA-256, and
 * dot-sources it. The source carries no selector; nothing is written to the
 * terminal.
 */
export const WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_WRAPPER_BOOTSTRAP_TEMPLATE = String.raw`
$ErrorActionPreference='Stop'
if($ExecutionContext.SessionState.LanguageMode -cne 'FullLanguage'){exit 50}
$Sp=@@SRV_PID@@;$Sc='@@SRV_CT@@';$HwBlock=$null
try{
$HwIn=[IO.MemoryStream]::new([Convert]::FromBase64String('__SRC_DEFLATE__'))
$HwZ=[IO.Compression.DeflateStream]::new($HwIn,[IO.Compression.CompressionMode]::Decompress)
$HwOut=[IO.MemoryStream]::new();$HwZ.CopyTo($HwOut);$HwZ.Dispose()
$HwBytes=$HwOut.ToArray()
if($HwBytes.Length -ne __SRC_LEN__){exit 51}
$HwSha=[Security.Cryptography.SHA256]::Create()
if((-join($HwSha.ComputeHash($HwBytes)|%{$_.ToString('x2')})) -cne '__SRC_SHA__'){exit 52}
$HwBlock=[ScriptBlock]::Create([Text.Encoding]::ASCII.GetString($HwBytes))
}catch{exit 53}
if($null -eq $HwBlock){exit 53}
$HwBytes=$null
. $HwBlock
`;

/**
 * The CREATOR wrapper (runs on the owned pseudoconsole, OUTSIDE the client
 * job). It embeds the reviewed binder, interop, context-hold, and one-use
 * operand sources verbatim (`__BINDER__`, `__INTEROP__`, `__CONTEXT__`,
 * `__OPERAND__`), never reads its console, authenticates the helper as its
 * pipe server, creates the client from the held context in the job whose
 * assign-only handle arrives with `LOC`, reports it suspended, and releases
 * its own holds (the helper, not the wrapper, closes the remote job handle and
 * resumes the client).
 */
export const WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_WRAPPER_TEMPLATE = String.raw`
$HwN='__NONCE__';$Pn='__PIPE__';$Z=[IntPtr]::Zero;$Hc=$Z
$Owned=[Collections.Generic.List[IntPtr]]::new();$Held=[Collections.Generic.List[object]]::new();$ImgH=$Z;$ImgNt=$null;$HProc=$Z
$Freq=[double][Diagnostics.Stopwatch]::Frequency;$RunEnd=[double]'__DEADLINE_MS__'
$Ps=[Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('__PS__'))
function HcNow{[double][Diagnostics.Stopwatch]::GetTimestamp()/$Freq*1000.0}
function HcNotCreated([string]$stage){exit 40}
trap{if($Hc -ne $Z){try{[void]$K::TerminateProcess($Hc,__TERM__)}catch{}};exit 39}
__BINDER__
__INTEROP__
try{
$TW=$Asm.DefineDynamicModule('PrgHaw').DefineType('PrgHawK',[Reflection.TypeAttributes]'Public,Abstract,Sealed')
function HwDef([string]$name,[Type]$ret,[Type[]]$parms){$mb=$TW.DefineMethod($name,[Reflection.MethodAttributes]'Public,Static,PinvokeImpl',$ret,$parms);$mb.SetCustomAttribute([Reflection.Emit.CustomAttributeBuilder]::new($DC,[object[]]@('kernel32.dll'),$DF,[object[]]@($true,$name)))}
$TL=[long[]]
HwDef 'GetNamedPipeServerProcessId' $TF @($TI,$TJ)
HwDef 'OpenProcess' $TI @($TN,$TF,$TN)
HwDef 'GetProcessTimes' $TF @($TI,$TL,$TL,$TL,$TL)
HwDef 'GetHandleInformation' $TF @($TI,$TJ)
HwDef 'GetStdHandle' $TI @($TN)
HwDef 'GetConsoleMode' $TF @($TI,$TJ)
HwDef 'SetConsoleCtrlHandler' $TF @($TI,$TF)
$KW=$TW.CreateType()
}catch{exit 41}
foreach($HwStd in @(-10,-11,-12)){$sh=$KW::GetStdHandle($HwStd);$sm=[int[]]::new(1);if($sh -eq $Z -or $sh.ToInt64() -eq -1 -or -not $KW::GetConsoleMode($sh,$sm)){exit 42}}
__CONTEXT__
if($CwdMode -cne 'held-workspace'){exit 40}
__OPERAND__
function HwQuit([int]$code){if($Hc -ne $Z){[void]$K::TerminateProcess($Hc,__TERM__)};exit $code}
$nl=[string][char]10
$c=[IO.Pipes.NamedPipeClientStream]::new('.',$Pn,[IO.Pipes.PipeDirection]::InOut,[IO.Pipes.PipeOptions]::None,[Security.Principal.TokenImpersonationLevel]::Identification,[IO.HandleInheritability]::None)
try{$c.Connect(10000)}catch{exit 31}
$h=$c.SafePipeHandle.DangerousGetHandle()
$q=[int[]]::new(1);if(-not $KW::GetNamedPipeServerProcessId($h,$q) -or $q[0] -ne $Sp){exit 32}
$so=$KW::OpenProcess(0x101000,$false,$q[0]);if($so -eq $Z){exit 33}
$b=[byte[]]::new(2048);$bn=[int[]]@(1024);$img=$null;if($K::QueryFullProcessImageNameW($so,0,$b,$bn) -and $bn[0] -gt 0 -and $bn[0] -lt 1024){$img=[Text.Encoding]::Unicode.GetString($b,0,$bn[0]*2)}
$t1=[long[]]::new(1);$t2=[long[]]::new(1);$t3=[long[]]::new(1);$t4=[long[]]::new(1)
if($null -eq $img -or -not [string]::Equals($img,$Ps,[StringComparison]::OrdinalIgnoreCase) -or -not $KW::GetProcessTimes($so,$t1,$t2,$t3,$t4) -or [string]$t1[0] -cne $Sc -or $K::WaitForSingleObject($so,0) -ne 258){exit 34}
$q2=[int[]]::new(1);if(-not $KW::GetNamedPipeServerProcessId($h,$q2) -or $q2[0] -ne $Sp){exit 35}
$fl=[int[]]::new(1);if(-not $KW::GetHandleInformation($h,$fl) -or ($fl[0] -band 1) -ne 0){exit 36}
function HwSend([string]$s){$x=[Text.Encoding]::ASCII.GetBytes($s);$c.Write($x,0,$x.Length);$c.Flush()}
function HwRead{$sb=[Text.StringBuilder]::new();while($true){$v=$c.ReadByte();if($v -lt 0){HwQuit 39};if($v -eq 10){return $sb.ToString()};if($v -lt 32 -or $v -gt 126 -or $sb.Length -ge __FRAME_MAX__){HwQuit 37};[void]$sb.Append([char]$v)}}
HwSend ('HELLO pid='+$PID+' srv=1'+$nl)
$m=[regex]::Match((HwRead),'^LOC '+$HwN+' ([0-9a-f]{8}) job=([1-9][0-9]{0,18})$');if(-not $m.Success){HwQuit 37}
$jh=[IntPtr][long]$m.Groups[2].Value
$Cmd=HaTakePrivateAttachCommand $m.Groups[1].Value;$m=$null;if($null -eq $Cmd){HwQuit 46}
$sz=[IntPtr[]]::new(1);[void]$K::InitializeProcThreadAttributeList($Z,1,0,$sz);if($sz[0] -eq $Z){HwQuit 38}
$al=[Runtime.InteropServices.Marshal]::AllocHGlobal($sz[0]);if(-not $K::InitializeProcThreadAttributeList($al,1,0,$sz)){HwQuit 38}
$jb=[Runtime.InteropServices.Marshal]::AllocHGlobal(8);[Runtime.InteropServices.Marshal]::WriteIntPtr($jb,0,$jh)
if(-not $K::UpdateProcThreadAttribute($al,0,[IntPtr]0x2000D,$jb,[IntPtr]8,$Z,$Z)){HwQuit 38}
$si=[byte[]]::new(112);[BitConverter]::GetBytes([int]112).CopyTo($si,0);[BitConverter]::GetBytes($al.ToInt64()).CopyTo($si,104);$pinfo=[byte[]]::new(24)
$CmdW=HcW $Cmd;$Cmd=$null;$CwdW=HcW $Cwd
if((HcNow) -ge $RunEnd){HwQuit 43}
if(-not (HcHeldTrue)){HwQuit 44}
if(-not $KW::SetConsoleCtrlHandler($Z,$false)){HwQuit 45}
$ok=$K::CreateProcessW($FileW,$CmdW,$Z,$Z,$false,0x00080404,$EnvB,$CwdW,$si,$pinfo)
$CmdW=$null;$K::DeleteProcThreadAttributeList($al)
if(-not $ok){HwQuit 38}
$Hc=[IntPtr][BitConverter]::ToInt64($pinfo,0);$ht=[BitConverter]::ToInt64($pinfo,8);$cp=[BitConverter]::ToUInt32($pinfo,16);$tid=[BitConverter]::ToUInt32($pinfo,20)
if(-not $KW::SetConsoleCtrlHandler($Z,$true)){HwQuit 45}
HwSend ('SUSPENDED pid='+$cp+' tid='+$tid+' hp='+$Hc.ToInt64()+' ht='+$ht+$nl)
foreach($e in @($Held.ToArray())){[void](HcClose $e.H)};$Held.Clear()
if((HwRead) -cne ('END '+$HwN)){HwQuit 37}
HwSend ('BYE'+$nl);exit 0
`;

/**
 * The SUPERVISOR helper body; travels only as the startup frame. It embeds
 * the reviewed binder, context-hold, and one-use operand sources verbatim
 * (`__BINDER__`, `__CONTEXT__`, `__OPERAND__`); its own interop defines every
 * import they use. String data is base64; every reported value is a token
 * (`[0-9A-Za-z.:-]`). PowerShell 5.1 syntax only; stdout carries only `HfRec`
 * records. The selector exists only in memory, on the private stdin, and on
 * the authenticated control pipe; it is never recorded and never touches the
 * terminal pipe.
 */
export const WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_SOURCE_TEMPLATE = String.raw`
$ErrorActionPreference='Stop'
$Nonce='__NONCE__';$FailBase=__FAIL_BASE__;$TermCode=__TERM_CODE__;$Z=[IntPtr]::Zero
$RunEnd=[double]'__DEADLINE_MS__';$EndMs=__END_MS__;$CleanupMs=__CLEANUP_MS__;$ReportMs=__REPORT_MS__;$TermMs=__TERM_MS__;$FrameMax=__FRAME_MAX__;$TFrameMax=__TFRAME_MAX__;$OutMax=__OUT_MAX__;$InMax=__IN_MAX__;$QuietMs=__QUIET_MS__;$MaxCols=__MAX_COLS__;$MaxRows=__MAX_ROWS__;$HeldWant=__HELD_COUNT__
$PipeName='__PIPE__';$TPipeName='__TPIPE__'
$S=@{Created=$false;Maybe=$false;Acquired=$false;Sel=$null;Cmd=$null;Resumed=$false;ResumeAttempted=$false;ResumeCount=0;GrantSeq=0;Trapped=$false;Stopping=$false;CloseFail=$false;Stage='boot';CtlPhase='loc';Job=$Z;Pc=$Z;Wrap=$null;Cli=$null;PipeH=$Z;Srv=$null;Conn=$null;TPipeH=$Z;TSrv=$null;TConn=$null;Par=$Z;ParPid=$null;ParCt=$null;PtyIn=$null;PtySt=$null;Pty=[Text.StringBuilder]::new();Da=0;Decision=$null;Grant=$null;Lost=$null;Live=$false;Detach=$false;JobRemote=$null;OutBytes=0;InBytes=0;InFrames=0;Resizes=0;OutPressure=0;TBound=$false;Sup=$Z;Draining=$false;Dropped=0;PcCloseThread=$null;PcCloseAt=0;Hold='';SelFull=$null;SelPart=$null}
$F=[ordered]@{}
$Owned=[Collections.Generic.List[IntPtr]]::new();$Mem=[Collections.Generic.List[IntPtr]]::new();$Held=[Collections.Generic.List[object]]::new();$HProc=$Z;$ImgH=$Z;$ImgNt=$null
$Freq=[double][Diagnostics.Stopwatch]::Frequency;$Inv=[Globalization.CultureInfo]::InvariantCulture
$HfOut=[Console]::OpenStandardOutput()
$Ctl=@{Task=$null;Buf=[Text.StringBuilder]::new();Chars=[char[]]::new(1024);Q=[Collections.Generic.Queue[string]]::new();Eof=$false;Bad=$false}
$Pf=@{Task=$null;Buf=[Text.StringBuilder]::new();Bytes=[byte[]]::new(1024);Q=[Collections.Generic.Queue[string]]::new();Eof=$false;Bad=$false;ReadFault=$false}
$Tm=@{Task=$null;Bytes=[byte[]]::new(8192);Acc=[Collections.Generic.List[byte]]::new();Q=[Collections.Generic.Queue[object]]::new();QBytes=0;Eof=$false;Bad=$false;ReadFault=$false;Reading=$false}
$Tw=@{Task=$null;Q=[Collections.Generic.Queue[object]]::new();Bytes=0;Fault=$false}
$Pin=@{Task=$null;Q=[Collections.Generic.Queue[object]]::new();Bytes=0;Fault=$false}
function HfNow{[double][Diagnostics.Stopwatch]::GetTimestamp()/$Freq*1000.0}
function HcNow{HfNow}
function HfStamp{(HfNow).ToString('0.000',$Inv)}
function HfMark([string]$mk){$F[$mk]=(HfStamp)}
function HfLeft([double]$end){$ms=[Math]::Floor($end-(HfNow));if($ms -le 0){return 0};[int][Math]::Min($ms,600000)}
function HfS([string]$b){[Text.Encoding]::Unicode.GetString([Convert]::FromBase64String($b))}
function HfW([string]$text){,([Text.Encoding]::Unicode.GetBytes($text+[char]0))}
function HfB64([string]$text){[Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($text))}
function HfRec([string]$tag,[string]$body){$b=[Text.Encoding]::ASCII.GetBytes('PRG-HAC1 '+$Nonce+' '+$tag+' '+$body+[char]10);$HfOut.Write($b,0,$b.Length);$HfOut.Flush()}
function HfExit([string]$kind,[string]$stage,[int]$code){try{$parts=[Collections.Generic.List[string]]::new();$parts.Add('kind='+$kind);$parts.Add('stage='+$stage);foreach($fk in @($F.Keys)){$fv=[string]$F[$fk];if($fv.Length -gt 0){$parts.Add([string]$fk+'='+$fv)}};HfRec 'FINAL' ($parts -join ' ')}catch{};exit $code}
function HfClose([IntPtr]$h){[void]$Owned.Remove($h);$K::CloseHandle($h)}
function HcNotCreated([string]$stage){$F.context=$stage;HfExit 'not-created' 'context' ($FailBase+1)}
$Ps=HfS '__PS__';$PsW=HfW $Ps;$HfCwd=HfS '__CWD__';$NodeImg=HfS '__NODE__'
$WrapBoot=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('__WRAP_BOOT__'))
$HfEnvB=[Convert]::FromBase64String('__ENV__')
function HfSplit($st){while($true){$sv=$st.Buf.ToString();$i=$sv.IndexOf([char]10);if($i -lt 0){if($sv.Length -gt $FrameMax){$st.Bad=$true};return};$l=$sv.Substring(0,$i);[void]$st.Buf.Remove(0,$i+1);if($l.Length -gt $FrameMax -or $l -cnotmatch '^[ -~]*$'){$st.Bad=$true;return};$st.Q.Enqueue($l)}}
function HfCtlPump{if($Ctl.Eof -or $Ctl.Bad){return};for($g=0;$g -lt 16;$g++){if($null -eq $Ctl.Task){try{$Ctl.Task=$BootIn.ReadAsync($Ctl.Chars,0,$Ctl.Chars.Length)}catch{$Ctl.Bad=$true;return}};if(-not $Ctl.Task.IsCompleted){return};$t=$Ctl.Task;$Ctl.Task=$null;if($t.Status -ne 'RanToCompletion'){$Ctl.Bad=$true;return};$n=$t.Result;if($n -eq 0){$Ctl.Eof=$true;return};[void]$Ctl.Buf.Append($Ctl.Chars,0,$n);HfSplit $Ctl;if($Ctl.Bad){return}}}
function HfPipeFault([string]$why){$Pf.Bad=$true;$Pf.ReadFault=$true;$F.pipeReadFault=$why}
function HfPipePump{if($null -eq $S.Srv -or $null -eq $S.Conn -or $S.Conn.Status -ne 'RanToCompletion' -or $Pf.Eof -or $Pf.Bad){return};for($g=0;$g -lt 16;$g++){if($null -eq $Pf.Task){try{$Pf.Task=$S.Srv.ReadAsync($Pf.Bytes,0,$Pf.Bytes.Length)}catch{HfPipeFault 'threw';return}};if(-not $Pf.Task.IsCompleted){return};$t=$Pf.Task;$Pf.Task=$null;if($t.Status -ne 'RanToCompletion'){$fe=$t.Exception;if($t.IsCanceled){HfPipeFault 'cancelled'}else{HfPipeFault 'faulted'};return};$n=$t.Result;if($n -eq 0){$Pf.Eof=$true;return};for($i=0;$i -lt $n;$i++){$y=$Pf.Bytes[$i];if($y -ne 10 -and ($y -lt 32 -or $y -gt 126)){$Pf.Bad=$true;return}};[void]$Pf.Buf.Append([Text.Encoding]::ASCII.GetString($Pf.Bytes,0,$n));HfSplit $Pf;if($Pf.Bad){return}}}
function HfPipeState{HfPipePump;if($Pf.Bad){if($Pf.ReadFault){$F.peerFrame='read-fault'}else{$F.peerFrame='malformed'};return 'peer-frame'};if($Pf.Q.Count -gt 0 -or $Pf.Buf.Length -gt 0){$F.peerFrame='unsolicited';return 'peer-unsolicited'};if($Pf.Eof){$F.peerFrame='eof';return 'peer-lost'};''}
function HfPipeSend([string]$l){$b=[Text.Encoding]::ASCII.GetBytes($l+[char]10);$S.Srv.Write($b,0,$b.Length);$S.Srv.Flush()}
function HfTermFault([string]$why){$Tm.Bad=$true;$Tm.ReadFault=$true;$F.termReadFault=$why}
function HfTermPump{if(-not $Tm.Reading -or $Tm.Eof -or $Tm.Bad){return};for($g=0;$g -lt 16;$g++){
if($null -eq $Tm.Task){if(($Tm.Acc.Count+$Tm.QBytes+$Pin.Bytes) -ge $InMax){return};try{$Tm.Task=$S.TSrv.ReadAsync($Tm.Bytes,0,$Tm.Bytes.Length)}catch{HfTermFault 'threw';return}}
if(-not $Tm.Task.IsCompleted){return};$t=$Tm.Task;$Tm.Task=$null
if($t.Status -ne 'RanToCompletion'){$fe=$t.Exception;if($t.IsCanceled){HfTermFault 'cancelled'}else{HfTermFault 'faulted'};return}
$n=$t.Result;if($n -eq 0){$Tm.Eof=$true;return}
$ch=[byte[]]::new($n);[Array]::Copy($Tm.Bytes,$ch,$n);$Tm.Acc.AddRange($ch)
while($Tm.Acc.Count -ge 3){$ln=[int]$Tm.Acc[1]*256+[int]$Tm.Acc[2];if($ln -gt $TFrameMax){$Tm.Bad=$true;$F.termFrame='oversized';return};if($Tm.Acc.Count -lt (3+$ln)){break};$pl=[byte[]]::new($ln);if($ln -gt 0){$Tm.Acc.CopyTo(3,$pl,0,$ln)};$fr=@{T=[int]$Tm.Acc[0];P=$pl};$Tm.Acc.RemoveRange(0,3+$ln);$Tm.Q.Enqueue($fr);$Tm.QBytes+=$ln}}}
function HfTermNext([double]$end){[void](HfWait {$Tm.Q.Count -gt 0 -or $Tm.Eof -or $Tm.Bad} $end);if($Tm.Q.Count -gt 0){$fr=$Tm.Q.Dequeue();$Tm.QBytes-=$fr.P.Length;return $fr};if($Tm.Bad){if($Tm.ReadFault){$F.termFrame='read-fault'}elseif($null -eq $F.termFrame){$F.termFrame='malformed'}}elseif($Tm.Eof){$F.termFrame='eof'}else{$F.termFrame='late'};$null}
function HfTermState{HfTermPump;if($Tm.Bad){if($Tm.ReadFault){$F.termFrame='read-fault'}elseif($null -eq $F.termFrame){$F.termFrame='malformed'};return 'term-frame'};if($Tm.Q.Count -gt 0 -or $Tm.Acc.Count -gt 0){$F.termFrame='unsolicited';return 'term-unsolicited'};if($Tm.Eof){$F.termFrame='eof';return 'term-lost'};''}
function HfTFrame([int]$ftype,[byte[]]$src,[int]$off,[int]$len){$b=[byte[]]::new(3+$len);$b[0]=[byte]$ftype;$b[1]=[byte]($len -shr 8);$b[2]=[byte]($len -band 255);if($len -gt 0){[Array]::Copy($src,$off,$b,3,$len)};,$b}
function HfForward([byte[]]$src,[int]$n){$o=0;while($o -lt $n){$l=[Math]::Min($TFrameMax,$n-$o);$fb=HfTFrame 79 $src $o $l;$Tw.Q.Enqueue($fb);$Tw.Bytes+=$fb.Length;$S.OutBytes+=$l;$o+=$l}}
$SelIgn=[Text.Encoding]::ASCII.GetString([Convert]::FromBase64String('__SEL_IGN__'));$SelInc=[Text.Encoding]::ASCII.GetString([Convert]::FromBase64String('__SEL_INC__'))
$Latin=[Text.Encoding]::GetEncoding(28591);$RxOpt=[Text.RegularExpressions.RegexOptions]'IgnoreCase,CultureInvariant';$HoldMax=__HOLD_MAX__
function HfSelPat([string]$sel,[bool]$part){$c=$sel.ToCharArray();if(-not $part){return ($c -join $SelIgn)};$in='';for($i=6;$i -ge 1;$i--){$in='(?:'+$c[$i]+$SelIgn+$in+')?'};[string]$c[0]+$SelIgn+$in+$SelInc+'\z'}
function HfGuard([byte[]]$src,[int]$n){if($null -eq $S.SelFull -or $null -eq $S.SelPart){$F.terminalGuard='missing';HfStop 'failed' 'terminal-guard'}
$gs=$S.Hold+$Latin.GetString($src,0,$n)
if($S.SelFull.IsMatch($gs)){$S.Hold='';$F.terminalGuard='selector';HfStop 'failed' 'terminal-selector'}
$m=$S.SelPart.Match($gs);$cut=if($m.Success){$m.Index}else{$gs.Length}
if(($gs.Length-$cut) -gt $HoldMax){$S.Hold='';$F.terminalGuard='hold';HfStop 'failed' 'terminal-hold'}
if($cut -gt 0){$b=$Latin.GetBytes($gs.Substring(0,$cut));HfForward $b $b.Length}
$S.Hold=$gs.Substring($cut)}
function HfFlushHold{if($S.Hold.Length -gt 0){$b=$Latin.GetBytes($S.Hold);$S.Hold='';HfForward $b $b.Length}}
function HfOutPump{if($null -ne $Tw.Task){if(-not $Tw.Task.IsCompleted){return};$t=$Tw.Task;$Tw.Task=$null;if($t.Status -ne 'RanToCompletion'){$fe=$t.Exception;$Tw.Fault=$true;return}};if($Tw.Q.Count -gt 0 -and -not $Tw.Fault){$b=[byte[]]$Tw.Q.Dequeue();$Tw.Bytes-=$b.Length;try{$Tw.Task=$S.TSrv.WriteAsync($b,0,$b.Length)}catch{$Tw.Fault=$true}}}
function HfOutOk{if($Tw.Fault){return $false};if($null -ne $Tw.Task -and $Tw.Task.IsCompleted -and $Tw.Task.Status -ne 'RanToCompletion'){$fe=$Tw.Task.Exception;$Tw.Fault=$true;return $false};$true}
function HfFinishDetachWrite([double]$end){$t=$Tw.Task;if($null -eq $t -or $t.IsCompleted){return (HfOutOk)}
$didCancel=$K::CancelIoEx($S.TPipeH,$Z)
try{[void]$t.Wait([int](HfLeft $end))}catch{}
if($t.Status -eq 'RanToCompletion'){$F.detachWrite='done';return $true}
if(-not $didCancel){$F.detachWrite='fault';return $false}
if($t.IsCanceled){$F.detachWrite='cancelled';return $true}
if($t.IsFaulted){$writeErr=$t.Exception.GetBaseException();if($writeErr -is [IO.IOException] -and $writeErr.HResult -eq -2147023901){$F.detachWrite='cancelled';return $true}}
$F.detachWrite='fault';$false}
function HfStartPcClose{if($S.Pc -eq $Z){return};$th=[Threading.Thread]::new($ClosePcStart);$th.IsBackground=$true;$S.PcCloseAt=HfNow;$th.Start([object]$S.Pc);$S.PcCloseThread=$th;$S.Pc=$Z}
function HfDrain([double]$end,[bool]$quiet){$pcClosing=$null -ne $S.PcCloseThread;$seen=$S.PtySt.Bytes;$qa=(HfNow)+$(if($quiet){$QuietMs}else{0});while($true){HfPump;HfOutPump;HfPipePump;HfTermPump;HfTermApply (-not $pcClosing);if(-not $pcClosing){HfInPump}
if(-not (HfOutOk)){$F.termFault='write';HfStop 'failed' 'term-write-fault'}
if($Tm.Bad){if($Tm.ReadFault){$F.termFrame='read-fault';HfStop 'failed' 'term-read-fault'};HfStop 'failed' 'term-frame'}
if($Tm.Eof -and -not $S.Detach){$F.termFrame='eof';HfStop 'failed' 'term-eof'}
if($S.PtySt.Bytes -ne $seen){$seen=$S.PtySt.Bytes;if($quiet){$qa=(HfNow)+$QuietMs}}
if($S.PtySt.Failed -or ($S.PtySt.Eof -and -not $pcClosing)){HfStop 'failed' 'drain-pty-eof'}
if($pcClosing -and $S.PtySt.Eof){HfFlushHold}
$pcDone=(-not $pcClosing) -or ($S.PtySt.Eof -and $S.PcCloseThread.Join(0))
if($pcDone -and $Tw.Q.Count -eq 0 -and $null -eq $Tw.Task -and (HfNow) -ge $qa){return}
if((HfLeft $end) -le 0){$F.drain='late';$F.drainLeft=[string]$Tw.Bytes;HfStop 'failed' 'term-drain'}
HfIdle 15}}
function HfInPump{if($null -ne $Pin.Task){if(-not $Pin.Task.IsCompleted){return};$t=$Pin.Task;$Pin.Task=$null;if($t.Status -ne 'RanToCompletion'){$fe=$t.Exception;$Pin.Fault=$true;return}};if($Pin.Q.Count -gt 0 -and -not $Pin.Fault){$b=[byte[]]$Pin.Q.Dequeue();$Pin.Bytes-=$b.Length;$S.InBytes+=$b.Length;try{$Pin.Task=$S.PtyIn.WriteAsync($b,0,$b.Length)}catch{$Pin.Fault=$true}}}
function HfTermBad([string]$why){$Tm.Bad=$true;$F.termFrame=$why}
function HfTermApply([bool]$apply=$true){while($Tm.Q.Count -gt 0 -and -not $S.Detach -and -not $Tm.Bad){if($apply -and $Pin.Bytes -ge $InMax){return};$fr=$Tm.Q.Dequeue();$Tm.QBytes-=$fr.P.Length
if($fr.T -eq 73){if($fr.P.Length -lt 1){HfTermBad 'input-empty';return};if(-not $apply){continue};$Pin.Q.Enqueue($fr.P);$Pin.Bytes+=$fr.P.Length;$S.InFrames++;continue}
if($fr.T -eq 82){if($fr.P.Length -ne 4){HfTermBad 'resize-shape';return};$cc=[int]$fr.P[0]*256+[int]$fr.P[1];$rr=[int]$fr.P[2]*256+[int]$fr.P[3];if($cc -lt 1 -or $cc -gt $MaxCols -or $rr -lt 1 -or $rr -gt $MaxRows){HfTermBad 'resize-range';return};if(-not $apply){continue};$hr=$K::ResizePseudoConsole($S.Pc,(($rr -shl 16) -bor $cc));if($hr -ne 0){$F.resizeHr=[string]$hr;HfTermBad 'resize-failed';return};$S.Resizes++;$F.lastCols=[string]$cc;$F.lastRows=[string]$rr;continue}
if($fr.T -eq 68){if($fr.P.Length -ne 0){HfTermBad 'detach-shape';return};$S.Detach=$true;return}
HfTermBad 'type';return}}
function HfAlive([IntPtr]$h){$w=$K::WaitForSingleObject($h,0);if($w -eq 258){return '1'};if($w -eq 0){return '0'};'x'}
function HfCtl([string]$stage){HfCtlPump
if($Ctl.Bad){$F.cause='control-broken';$F.control='malformed';HfStop 'cancelled' $stage}
while($Ctl.Q.Count -gt 0){$l=$Ctl.Q.Dequeue()
if($l -ceq ('CANCEL '+$Nonce)){$F.cause='cancel';HfStop 'cancelled' $stage}
if($S.Resumed -or $S.ResumeAttempted){$F.replay='1';$F.control='replay';HfStop 'failed' 'control-replay'}
$m=[regex]::Match($l,'^LOC '+$Nonce+' ([0-9a-f]{8})$')
if($m.Success){if(-not $S.TBound){$F.control='early-locator';HfStop 'refused' 'control-early-locator'};if($S.CtlPhase -cne 'loc'){$F.control='duplicate';HfStop 'refused' 'control-duplicate'};$S.Sel=$m.Groups[1].Value;$m=$null;$l=$null;$S.CtlPhase='peer';continue}
$m=[regex]::Match($l,'^GRANT '+$Nonce+' seq=([0-9]{1,3}) pid=([1-9][0-9]{0,9}) ct=([1-9][0-9]{0,19}) token=([0-9a-f]{32})$')
$v=$l -ceq ('VETO '+$Nonce+' seq=1')
if($m.Success -or $v){if($S.CtlPhase -ceq 'decided'){$F.control='trailing';HfStop 'refused' 'control-trailing'};if($S.CtlPhase -cne 'decide'){$F.control='phase';HfStop 'refused' 'control-phase'};$S.CtlPhase='decided';if($v){$S.Decision='veto'}else{$S.Decision='grant';$S.Grant=$m};continue}
$F.control='malformed';HfStop 'refused' 'control-malformed'}
if($Ctl.Eof){if($Ctl.Buf.Length -gt 0){$F.control='residual';HfStop 'refused' 'control-residual'};if($null -eq $S.Decision){$F.cause='eof';HfStop 'cancelled' $stage}}}
function HfPump{$st=$S.PtySt;if($null -eq $st -or $st.Eof){return};for($g=0;$g -lt 64;$g++){
if($null -eq $st.Task){if(($S.Live -or $S.Draining) -and -not $S.Stopping -and $Tw.Bytes -ge $OutMax){$S.OutPressure++;break};$st.Task=$st.Fs.ReadAsync($st.Buf,0,$st.Buf.Length)}
if(-not $st.Task.IsCompleted){break}
$t=$st.Task;$st.Task=$null
if($t.Status -ne 'RanToCompletion'){$st.Eof=$true;$st.Failed=$true;break}
$n=$t.Result;if($n -eq 0){$st.Eof=$true;break}
$st.Bytes+=$n
if($S.Stopping){continue}
if($S.Live -or $S.Draining){HfGuard $st.Buf $n;continue}
if($S.Resumed){$S.Dropped+=$n;continue}
$cn=$st.Dec.GetChars($st.Buf,0,$n,$st.Chars,0)
if($S.Pty.Length -lt 65536){[void]$S.Pty.Append($st.Chars,0,$cn)}
$da=[regex]::Matches($S.Pty.ToString(),'\x1b\[0?c').Count
while($S.Da -lt $da){$S.Da++;try{$rb=[Text.Encoding]::ASCII.GetBytes([string][char]27+'[?1;2c');$S.PtyIn.Write($rb,0,$rb.Length);$S.PtyIn.Flush();$F.daAnswered=[string]$S.Da}catch{}}
$F.daSeen=[string]$da}}
function HfGate([string]$stage){if($S.Stopping){return};HfCtl $stage;if(-not $S.Resumed -and (HfNow) -ge $RunEnd){$F.cause='deadline';HfStop 'cancelled' $stage}}
function HfPend{$pend=[Collections.Generic.List[Threading.Tasks.Task]]::new();$pt=$null;if($null -ne $S.PtySt){$pt=$S.PtySt.Task};foreach($tk in @($pt,$Pf.Task,$Ctl.Task,$S.Conn,$S.TConn,$Tm.Task,$Tw.Task,$Pin.Task)){if($null -ne $tk -and -not $tk.IsCompleted){$pend.Add($tk)}};,$pend}
function HfIdle([int]$ms){$pend=HfPend;if($pend.Count -gt 0){try{[void][Threading.Tasks.Task]::WaitAny($pend.ToArray(),$ms)}catch{[Threading.Thread]::Sleep(5)}}else{[Threading.Thread]::Sleep(5)}}
function HfWait([scriptblock]$done,[double]$end){while($true){HfPump;HfPipePump;HfTermPump;HfGate $S.Stage;if((HfLeft $end) -le 0){return $false};if(& $done){return $true};HfIdle ([int][Math]::Min((HfLeft $end),15))}}
function HfPipeNext([double]$end){[void](HfWait {$Pf.Q.Count -gt 0 -or $Pf.Eof -or $Pf.Bad} $end);if($Pf.Q.Count -gt 0){return $Pf.Q.Dequeue()};$null}
function HfCloseNp([IntPtr]$h,$srv,$tasks,[double]$end,[string]$p){
if($h -eq $Z){$F[$p+'Closed']='na';$F[$p+'IoSettled']='na';return $true}
$io=$true
foreach($t in $tasks){if($null -ne $t -and -not $t.IsCompleted){[void]$K::CancelIoEx($h,$Z);break}}
foreach($t in $tasks){if($null -ne $t -and -not $t.IsCompleted){try{[void]$t.Wait([int](HfLeft $end))}catch{};if(-not $t.IsCompleted){$io=$false}}}
if($io -and $null -ne $srv){try{$srv.Dispose()}catch{$io=$false}}
$F[$p+'IoSettled']=if($io){'1'}else{'0'}
$closed=HfClose $h;$F[$p+'Closed']=if($closed){'1'}else{'0'}
$io -and $closed}
function HfTeardown{$S.Stopping=$true;$S.Live=$false;$S.Sel=$null;$S.Cmd=$null;$S.Hold='';$S.SelFull=$null;$S.SelPart=$null;$end=(HfNow)+$CleanupMs;$ok=$true;try{
if($S.Resumed){$F.vtOutBytes=[string]$S.OutBytes;$F.inBytes=[string]$S.InBytes;$F.inFrames=[string]$S.InFrames;$F.resizes=[string]$S.Resizes;$F.outPressure=[string]$S.OutPressure;$F.vtDropped=[string]$S.Dropped}
if($null -ne $S.Cli -and (HfAlive $S.Cli.P) -eq '1'){if($K::TerminateProcess($S.Cli.P,$TermCode)){$F.clientTerminated='1'}else{$F.clientTerminated='0';$ok=$false}}
if($S.Job -ne $Z){[void]$K::TerminateJobObject($S.Job,$TermCode)}
if($null -ne $S.Wrap -and (HfAlive $S.Wrap.P) -eq '1'){if($K::TerminateProcess($S.Wrap.P,$TermCode)){$F.wrapTerminated='1'}else{$F.wrapTerminated='0';$ok=$false}}
$sig=$true;foreach($p in @($S.Cli,$S.Wrap)){if($null -ne $p){if($K::WaitForSingleObject($p.P,(HfLeft $end)) -ne 0){$sig=$false}}};$F.procsSignalled=if($sig){'1'}else{'0'};if(-not $sig){$ok=$false}
$acct=[byte[]]::new(48);$ids=[byte[]]::new(8200);$empty=$false
while($S.Job -ne $Z){if($K::QueryInformationJobObject($S.Job,1,$acct,48,$Z) -and $K::QueryInformationJobObject($S.Job,3,$ids,8200,$Z)){if([BitConverter]::ToInt32($acct,40) -eq 0 -and [BitConverter]::ToInt32($ids,0) -eq 0 -and [BitConverter]::ToInt32($ids,4) -eq 0){$empty=$true;break}};if((HfLeft $end) -le 0){break};[Threading.Thread]::Sleep(10)}
$F.jobEmpty=if($empty -or $S.Job -eq $Z){'1'}else{'0'};if($F.jobEmpty -ne '1'){$ok=$false}
$sacct=[byte[]]::new(48);$sempty=$false
while($S.Sup -ne $Z){if($K::QueryInformationJobObject($S.Sup,1,$sacct,48,$Z)){if([BitConverter]::ToInt32($sacct,40) -eq 0){$sempty=$true;break}};if((HfLeft $end) -le 0){break};[Threading.Thread]::Sleep(10)}
$F.supEmpty=if($S.Sup -eq $Z){'na'}elseif($sempty){'1'}else{'0'};if($F.supEmpty -eq '0'){$ok=$false}
if($null -ne $Tw.Task -and -not $Tw.Task.IsCompleted){try{[void]$Tw.Task.Wait([int][Math]::Min((HfLeft $end),250))}catch{}}
if(-not (HfCloseNp $S.PipeH $S.Srv @($S.Conn,$Pf.Task) $end 'pipe')){$ok=$false};$S.PipeH=$Z
if(-not (HfCloseNp $S.TPipeH $S.TSrv @($S.TConn,$Tm.Task,$Tw.Task) $end 'term')){$ok=$false};$S.TPipeH=$Z
if($null -ne $Pin.Task -and -not $Pin.Task.IsCompleted){try{[void]$Pin.Task.Wait([int][Math]::Min((HfLeft $end),250))}catch{};if(-not $Pin.Task.IsCompleted){$ok=$false;$F.inputIoSettled='0'}}
$st=$S.PtySt
HfStartPcClose
if($null -ne $S.PcCloseThread){$th=$S.PcCloseThread;$tc=$S.PcCloseAt;$joined=$false
while($true){HfPump;if(-not $joined -and $th.Join(0)){$joined=$true;$F.closeMs=((HfNow)-$tc).ToString('0.0',$Inv)};if($joined -and ($null -eq $st -or $st.Eof)){break};if((HfLeft $end) -le 0){break};if($null -ne $st -and -not $st.Eof -and $null -ne $st.Task -and -not $st.Task.IsCompleted){try{[void]$st.Task.Wait([int][Math]::Min((HfLeft $end),10))}catch{}}elseif(-not $joined){[void]$th.Join([int][Math]::Min((HfLeft $end),10))}}
$F.pcClosed=if($joined){'1'}else{'0'};if(-not $joined){$ok=$false}}elseif($null -eq $F.pcClosed){$F.pcClosed='na'}
if($null -ne $S.PtyIn){try{$S.PtyIn.Dispose()}catch{$ok=$false}}
if($null -ne $st){if($st.Eof -and -not $st.Failed -and $F.pcClosed -ne '0'){$F.ptyEof='1';try{$st.Fs.Dispose()}catch{$ok=$false}}else{$F.ptyEof='0';$ok=$false}}else{$F.ptyEof='na'}
$Held.Clear();$ImgH=$Z
$closed=$true;foreach($h in @($Owned.ToArray())){if(-not $K::CloseHandle($h)){$closed=$false}};$Owned.Clear()
foreach($m in @($Mem.ToArray())){[Runtime.InteropServices.Marshal]::FreeHGlobal($m)};$Mem.Clear()
$F.handlesClosed=if($closed -and -not $S.CloseFail){'1'}else{'0'};if($F.handlesClosed -ne '1'){$ok=$false}
}catch{$ok=$false};HfMark 't_settled';$ok -and (HfNow) -lt $end}
function HfStop([string]$kind,[string]$stage){
$S.Sel=$null;$S.Cmd=$null
if(-not $S.Created -and -not $S.Maybe){if($null -eq $F.cause){$F.cause=$kind};if(-not $S.Acquired){HfExit 'not-created' $stage ($FailBase+1)};if(HfTeardown){HfExit 'not-created' $stage ($FailBase+1)};HfExit 'unsettled' $stage ($FailBase+3)}
if($S.Maybe -and -not $S.Created){[void](HfTeardown);HfExit 'unsettled' 'create-uncertain' ($FailBase+3)}
$F.resumed=if($S.Resumed){'1'}else{'0'};$F.resumeCount=[string]$S.ResumeCount
if($S.ResumeAttempted -and -not $S.Resumed){$kind='uncertain'}
$code=switch($kind){'refused'{$FailBase+2};'cancelled'{$FailBase+4};'failed'{$FailBase+5};'vetoed'{$FailBase+6};'uncertain'{$FailBase+7};default{$FailBase+3}}
if(HfTeardown){HfExit $kind $stage $code};HfExit 'unsettled' $stage ($FailBase+3)}
trap{if($S.Trapped){exit ($FailBase+3)};$S.Trapped=$true;$S.Sel=$null;$S.Cmd=$null;$F.error='unexpected';try{$F.errorLine=[string]$_.InvocationInfo.ScriptLineNumber}catch{};if($S.ResumeAttempted -and -not $S.Resumed){$F.resumed='0';$F.resumeCount=[string]$S.ResumeCount;[void](HfTeardown);HfExit 'uncertain' 'unexpected' ($FailBase+7)};if($S.Created -or $S.Maybe -or $S.Acquired){$F.resumed=if($S.Resumed){'1'}else{'0'};$F.resumeCount=[string]$S.ResumeCount;[void](HfTeardown);HfExit 'unsettled' 'unexpected' ($FailBase+3)};HfExit 'not-created' 'unexpected' ($FailBase+1)}
if($PSVersionTable.PSVersion.Major -ne 5){HfExit 'not-created' 'ps-version' ($FailBase+1)}
if([IntPtr]::Size -ne 8){HfExit 'not-created' 'bitness' ($FailBase+1)}
$F.osBuild=[string][Environment]::OSVersion.Version.Build
if([Environment]::OSVersion.Version.Major -lt 10 -or [Environment]::OSVersion.Version.Build -lt 17763){HfExit 'not-created' 'conpty-unavailable' ($FailBase+1)}
try{
$Asm=[AppDomain]::CurrentDomain.DefineDynamicAssembly([Reflection.AssemblyName]::new('PrgHf'),[Reflection.Emit.AssemblyBuilderAccess]::Run)
$TB=$Asm.DefineDynamicModule('PrgHf').DefineType('PrgHfK',[Reflection.TypeAttributes]'Public,Abstract,Sealed')
$DI=[Runtime.InteropServices.DllImportAttribute];$DC=$DI.GetConstructor([Type[]]@([string]));$DF=[Reflection.FieldInfo[]]@($DI.GetField('SetLastError'),$DI.GetField('EntryPoint'))
$PI=@{}
function HfDef([string]$dll,[string]$name,[Type]$ret,[Type[]]$parms){$mb=$TB.DefineMethod($name,[Reflection.MethodAttributes]'Public,Static,PinvokeImpl',$ret,$parms);$mb.SetCustomAttribute([Reflection.Emit.CustomAttributeBuilder]::new($DC,[object[]]@($dll),$DF,[object[]]@($true,$name)));$PI[$name]=$mb}
$TI=[IntPtr];$TN=[int];$TF=[bool];$TY=[byte[]];$TA=[IntPtr[]];$TJ=[int[]];$TL=[long[]];$TV=[Type]::GetType('System.Void');$KD='kernel32.dll'
HfDef $KD 'CreatePipe' $TF @($TA,$TA,$TI,$TN)
HfDef $KD 'CreatePseudoConsole' $TN @($TN,$TI,$TI,$TN,$TA)
HfDef $KD 'ResizePseudoConsole' $TN @($TI,$TN)
HfDef $KD 'ClosePseudoConsole' $TV @($TI)
HfDef $KD 'InitializeProcThreadAttributeList' $TF @($TI,$TN,$TN,$TA)
HfDef $KD 'UpdateProcThreadAttribute' $TF @($TI,$TN,$TI,$TI,$TI,$TI,$TI)
HfDef $KD 'DeleteProcThreadAttributeList' $TV @($TI)
HfDef $KD 'CreateProcessW' $TF @($TY,$TY,$TI,$TI,$TF,$TN,$TY,$TY,$TY,$TY)
HfDef $KD 'CreateJobObjectW' $TI @($TI,$TI)
HfDef $KD 'SetInformationJobObject' $TF @($TI,$TN,$TY,$TN)
HfDef $KD 'QueryInformationJobObject' $TF @($TI,$TN,$TY,$TN,$TI)
HfDef $KD 'IsProcessInJob' $TF @($TI,$TI,$TJ)
HfDef $KD 'QueryFullProcessImageNameW' $TF @($TI,$TN,$TY,$TJ)
HfDef $KD 'ResumeThread' $TN @($TI)
HfDef $KD 'TerminateProcess' $TF @($TI,$TN)
HfDef $KD 'TerminateJobObject' $TF @($TI,$TN)
HfDef $KD 'WaitForSingleObject' $TN @($TI,$TN)
HfDef $KD 'GetExitCodeProcess' $TF @($TI,$TJ)
HfDef $KD 'GetProcessTimes' $TF @($TI,$TL,$TL,$TL,$TL)
HfDef $KD 'GetProcessId' $TN @($TI)
HfDef $KD 'GetProcessIdOfThread' $TN @($TI)
HfDef $KD 'GetThreadId' $TN @($TI)
HfDef $KD 'OpenProcess' $TI @($TN,$TF,$TN)
HfDef $KD 'DuplicateHandle' $TF @($TI,$TI,$TI,$TA,$TN,$TF,$TN)
HfDef $KD 'GetHandleInformation' $TF @($TI,$TJ)
HfDef $KD 'CloseHandle' $TF @($TI)
HfDef $KD 'CancelIoEx' $TF @($TI,$TI)
HfDef $KD 'LocalFree' $TI @($TI)
HfDef $KD 'CreateNamedPipeW' $TI @($TY,$TN,$TN,$TN,$TN,$TN,$TN,$TY)
HfDef $KD 'GetNamedPipeClientProcessId' $TF @($TI,$TJ)
HfDef $KD 'CreateFileW' $TI @($TY,$TN,$TN,$TI,$TN,$TN,$TI)
HfDef $KD 'GetDriveTypeW' $TN @($TY)
HfDef $KD 'GetVolumeInformationByHandleW' $TF @($TI,$TI,$TN,$TI,$TI,$TI,$TY,$TN)
HfDef $KD 'GetFileInformationByHandle' $TF @($TI,$TY)
HfDef $KD 'GetFileInformationByHandleEx' $TF @($TI,$TN,$TY,$TN)
HfDef $KD 'GetFinalPathNameByHandleW' $TN @($TI,$TY,$TN,$TN)
HfDef $KD 'ReadProcessMemory' $TF @($TI,$TI,$TY,$TI,$TA)
HfDef 'advapi32.dll' 'ConvertStringSecurityDescriptorToSecurityDescriptorW' $TF @($TY,$TN,$TA,$TI)
HfDef 'kernelbase.dll' 'CompareObjectHandles' $TF @($TI,$TI)
HfDef 'ntdll.dll' 'NtQueryInformationProcess' $TN @($TI,$TN,$TY,$TN,$TJ)
HfDef 'ntdll.dll' 'NtQueryInformationThread' $TN @($TI,$TN,$TY,$TN,$TJ)
$pcm=$TB.DefineMethod('HfClosePc',[Reflection.MethodAttributes]'Public,Static',$TV,[Type[]]@([object]))
$il=$pcm.GetILGenerator();$il.Emit([Reflection.Emit.OpCodes]::Ldarg_0);$il.Emit([Reflection.Emit.OpCodes]::Unbox_Any,[IntPtr]);$il.Emit([Reflection.Emit.OpCodes]::Call,[Reflection.MethodInfo]$PI['ClosePseudoConsole']);$il.Emit([Reflection.Emit.OpCodes]::Ret)
$K=$TB.CreateType()
$ClosePcStart=[Threading.ParameterizedThreadStart][Delegate]::CreateDelegate([Threading.ParameterizedThreadStart],$K.GetMethod('HfClosePc'))
}catch{HfExit 'not-created' 'interop-define' ($FailBase+1)}
__BINDER__
function HfImg([IntPtr]$h,[int]$flags){$b=[byte[]]::new(2048);$n=[int[]]@(1024);if(-not $K::QueryFullProcessImageNameW($h,$flags,$b,$n) -or $n[0] -le 0 -or $n[0] -ge 1024){return $null};[Text.Encoding]::Unicode.GetString($b,0,$n[0]*2)}
function HfSameImg([IntPtr]$h){$i=HfImg $h 0;$null -ne $i -and [string]::Equals($i,$Ps,[StringComparison]::OrdinalIgnoreCase)}
function HfCt([IntPtr]$h){$c=[long[]]::new(1);$x=[long[]]::new(1);$kk=[long[]]::new(1);$u=[long[]]::new(1);if(-not $K::GetProcessTimes($h,$c,$x,$kk,$u)){return $null};[string]$c[0]}
function HfPipe([int]$size){$r=[IntPtr[]]::new(1);$w=[IntPtr[]]::new(1);if(-not $K::CreatePipe($r,$w,$Z,$size)){return $null};$Owned.Add($r[0]);$Owned.Add($w[0]);,@($r[0],$w[0])}
function HfStream([IntPtr]$h,[bool]$write){$sh=[Microsoft.Win32.SafeHandles.SafeFileHandle]::new($h,$false);if($write){return [IO.FileStream]::new($sh,[IO.FileAccess]::Write,1,$false)};[IO.FileStream]::new($sh,[IO.FileAccess]::Read,4096,$false)}
function HfMakePipe([string]$path,[string]$p){$psd=[IntPtr[]]::new(1);if(-not $K::ConvertStringSecurityDescriptorToSecurityDescriptorW((HfW ('D:P(A;;GA;;;'+$Sid+')')),1,$psd,$Z)){$F[$p+'Err']='sd';return $Z};$sa=[byte[]]::new(24);[BitConverter]::GetBytes([int]24).CopyTo($sa,0);[BitConverter]::GetBytes($psd[0].ToInt64()).CopyTo($sa,8);$h=$K::CreateNamedPipeW((HfW $path),0x40080003,8,1,65536,65536,0,$sa);$e=[Runtime.InteropServices.Marshal]::GetLastWin32Error();[void]$K::LocalFree($psd[0]);if($h -eq $Z -or $h -eq [IntPtr](-1)){$F[$p+'Err']=[string]$e;return $Z};$Owned.Add($h);$h}
function HfInherit([IntPtr]$h){$fl=[int[]]::new(1);if(-not $K::GetHandleInformation($h,$fl)){return 'x'};[string]($fl[0] -band 1)}
function HfAttr([IntPtr]$pc,[IntPtr]$jh){
$sz=[IntPtr[]]::new(1);[void]$K::InitializeProcThreadAttributeList($Z,2,0,$sz);if($sz[0] -eq $Z){return $Z}
$al=[Runtime.InteropServices.Marshal]::AllocHGlobal($sz[0]);$Mem.Add($al)
if(-not $K::InitializeProcThreadAttributeList($al,2,0,$sz)){return $Z}
$jl=[Runtime.InteropServices.Marshal]::AllocHGlobal(8);$Mem.Add($jl);[Runtime.InteropServices.Marshal]::WriteIntPtr($jl,0,$jh);if(-not $K::UpdateProcThreadAttribute($al,0,[IntPtr]0x2000D,$jl,[IntPtr]8,$Z,$Z)){$K::DeleteProcThreadAttributeList($al);return $Z}
if(-not $K::UpdateProcThreadAttribute($al,0,[IntPtr]0x20016,$pc,[IntPtr]8,$Z,$Z)){$K::DeleteProcThreadAttributeList($al);return $Z}
$al}
function HfCreateWrapper([string]$cmd){
$al=HfAttr $S.Pc $S.Sup;if($al -eq $Z){return $null}
$si=[byte[]]::new(112);[BitConverter]::GetBytes([int]112).CopyTo($si,0);[BitConverter]::GetBytes([int]0x100).CopyTo($si,60)
[BitConverter]::GetBytes($al.ToInt64()).CopyTo($si,104)
$pinfo=[byte[]]::new(24);$cw=HfW $cmd;$cd=HfW $HfCwd;$r=$null
$S.Maybe=$true
$made=$K::CreateProcessW($PsW,$cw,$Z,$Z,$false,0x00080404,$HfEnvB,$cd,$si,$pinfo)
if($made){$hp=[IntPtr][BitConverter]::ToInt64($pinfo,0);$ht=[IntPtr][BitConverter]::ToInt64($pinfo,8);$Owned.Add($hp);$Owned.Add($ht);$S.Created=$true;$r=@{P=$hp;T=$ht;Pid=[string][BitConverter]::ToUInt32($pinfo,16);Ct=$null}}
$S.Maybe=$false
$K::DeleteProcThreadAttributeList($al)
$r}
function HfAdmitWrapper($p){$in=[int[]]::new(1);if(-not $K::IsProcessInJob($p.P,$S.Job,$in)){return 'job-query'};if($in[0] -ne 0){return 'job-member'};$sj=[int[]]::new(1);if(-not $K::IsProcessInJob($p.P,$S.Sup,$sj)){return 'sup-query'};if($sj[0] -eq 0){return 'sup-missing'};if(-not (HfSameImg $p.P)){return 'image'};if([string]$K::GetProcessId($p.P) -cne $p.Pid){return 'pid'};$p.Ct=HfCt $p.P;if($null -eq $p.Ct){return 'creation'};if((HfAlive $p.P) -ne '1'){return 'alive'};''}
function HfResumeOwned($p){$prev=$K::ResumeThread($p.T);if($prev -ne 1){return $false};if(-not (HfClose $p.T)){$S.CloseFail=$true};$p.T=$Z;$true}
function HfPeer{$cp=[int[]]::new(1);if(-not $K::GetNamedPipeClientProcessId($S.PipeH,$cp)){return 'peer-pid'};$F.peerPid=[string]$cp[0]
$op=$K::OpenProcess(0x101000,$false,$cp[0]);if($op -eq $Z){$F.peerSame='0';return 'peer-foreign'};$Owned.Add($op)
try{$same=$false;try{$same=$K::CompareObjectHandles($op,$S.Wrap.P)}catch{$same=$false};$F.peerSame=if($same -is [bool] -and $same){'1'}else{'0'};$F.peerAlive=HfAlive $op;$pc=HfCt $op;$F.peerCtMatch=if($null -ne $pc -and $pc -ceq $S.Wrap.Ct){'1'}else{'0'}}finally{if(-not (HfClose $op)){$S.CloseFail=$true}}
if($F.peerSame -ne '1' -or $F.peerCtMatch -ne '1' -or [string]$K::GetProcessId($S.Wrap.P) -cne $F.peerPid){return 'peer-foreign'}
if($F.peerAlive -ne '1' -or (HfAlive $S.Wrap.P) -ne '1'){return 'peer-stale'}
$cp2=[int[]]::new(1);if(-not $K::GetNamedPipeClientProcessId($S.PipeH,$cp2) -or [string]$cp2[0] -cne $F.peerPid){return 'peer-changed'};''}
function HfTermPeer{$cp=[int[]]::new(1);if(-not $K::GetNamedPipeClientProcessId($S.TPipeH,$cp)){return 'term-peer-pid'};$F.termPeerPid=[string]$cp[0]
$op=$K::OpenProcess(0x101000,$false,$cp[0]);if($op -eq $Z){$F.termPeerSame='0';return 'term-peer-foreign'};$Owned.Add($op)
try{$same=$false;try{$same=$K::CompareObjectHandles($op,$S.Par)}catch{$same=$false};$F.termPeerSame=if($same -is [bool] -and $same){'1'}else{'0'};$F.termPeerAlive=HfAlive $op;$pc=HfCt $op;$F.termPeerCt=if($null -ne $pc -and $pc -ceq $S.ParCt){'1'}else{'0'}}finally{if(-not (HfClose $op)){$S.CloseFail=$true}}
if($F.termPeerSame -ne '1' -or $F.termPeerCt -ne '1' -or $F.termPeerPid -cne $S.ParPid){return 'term-peer-foreign'}
if($F.termPeerAlive -ne '1' -or (HfAlive $S.Par) -ne '1'){return 'term-peer-stale'}
$cp2=[int[]]::new(1);if(-not $K::GetNamedPipeClientProcessId($S.TPipeH,$cp2) -or [string]$cp2[0] -cne $F.termPeerPid){return 'term-peer-changed'};''}
function HfPull([string]$v){$d=[IntPtr[]]::new(1);if(-not $K::DuplicateHandle($S.Wrap.P,[IntPtr][long]$v,[IntPtr](-1),$d,0,$false,2)){return $Z};$Owned.Add($d[0]);$d[0]}
function HfSuspendCount([IntPtr]$t){$sc=[byte[]]::new(4);$rl=[int[]]::new(1);if($K::NtQueryInformationThread($t,35,$sc,4,$rl) -ne 0){return 'x'};[string][BitConverter]::ToUInt32($sc,0)}
function HaParamsOf([IntPtr]$h){$HProc=$h;$pbi=[byte[]]::new(48);$rl=[int[]]::new(1);if($K::NtQueryInformationProcess($h,0,$pbi,48,$rl) -ne 0 -or $rl[0] -ne 48){return $null};$pp=HcRead ([BitConverter]::ToInt64($pbi,8)+0x20) 8;if($null -eq $pp){return $null};$par=HcRead ([BitConverter]::ToInt64($pp,0)) 0x400;if($null -eq $par){return $null};,$par}
function HaDup([IntPtr]$proc,[long]$v){if($v -le 0){return $Z};$d=[IntPtr[]]::new(1);if(-not $K::DuplicateHandle($proc,[IntPtr]$v,[IntPtr](-1),$d,0,$false,2)){return $Z};$Owned.Add($d[0]);$d[0]}
function HaConsoleOk($c){try{
$cpar=HaParamsOf $c.P;$wpar=HaParamsOf $S.Wrap.P
if($null -eq $cpar -or $null -eq $wpar -or $cpar.Length -ne 0x400 -or $wpar.Length -ne 0x400){$F.console='params';return $false}
if([BitConverter]::ToInt64($cpar,0x10) -eq 0){$F.console='no-console';return $false};if(([BitConverter]::ToUInt32($cpar,0x18) -band 1) -ne 0){$F.console='ctrl-ignored';return $false};if(([BitConverter]::ToUInt32($cpar,0xA4) -band 0x100) -ne 0){$F.console='std-handles-flag';return $false}
for($ix=0;$ix -lt 3;$ix++){$da=HaDup $c.P ([BitConverter]::ToInt64($cpar,0x20+8*$ix));$db=HaDup $S.Wrap.P ([BitConverter]::ToInt64($wpar,0x20+8*$ix));$same=$false;try{if($da -ne $Z -and $db -ne $Z){$same=$K::CompareObjectHandles($da,$db)}}catch{$same=$false};$ca=($da -eq $Z) -or (HfClose $da);$cb=($db -eq $Z) -or (HfClose $db);if(-not $ca -or -not $cb){$S.CloseFail=$true};if(-not ($same -is [bool]) -or -not $same){$F.console='std'+$ix+'-'+$(if($da -eq $Z){'client-dup'}elseif($db -eq $Z){'wrapper-dup'}else{'differs'})+'-'+[BitConverter]::ToInt64($cpar,0x20+8*$ix)+'-'+[BitConverter]::ToInt64($wpar,0x20+8*$ix);return $false}}
$true}catch{return $false}}
function HaConsoleTrue($c){$cr=HaConsoleOk $c;$cr -is [bool] -and $cr}
function HaExact($c){
if([string]$K::GetProcessId($c.P) -cne $c.Pid -or (HfCt $c.P) -cne $c.Ct){return 'identity'}
$in=[int[]]::new(1);if(-not ($K::IsProcessInJob($c.P,$S.Job,$in) -and $in[0] -ne 0)){return 'job-member'}
$sj=[int[]]::new(1);if(-not ($K::IsProcessInJob($c.P,$S.Sup,$sj) -and $sj[0] -eq 0)){return 'sup-member'}
$jl=[byte[]]::new(144);if(-not ($K::QueryInformationJobObject($S.Job,9,$jl,144,$Z) -and [BitConverter]::ToUInt32($jl,16) -eq 0x2000)){return 'job-limit'}
$ja=[byte[]]::new(48);$ji=[byte[]]::new(24);if(-not ($K::QueryInformationJobObject($S.Job,1,$ja,48,$Z) -and $K::QueryInformationJobObject($S.Job,3,$ji,24,$Z))){return 'job-query'}
if([BitConverter]::ToUInt32($ja,36) -ne 1 -or [BitConverter]::ToUInt32($ja,40) -ne 1 -or [BitConverter]::ToUInt32($ji,0) -ne 1 -or [BitConverter]::ToUInt32($ji,4) -ne 1 -or [string][BitConverter]::ToInt64($ji,8) -cne $c.Pid){return 'job-exclusive'}
if((HfSuspendCount $c.T) -ne '1'){return 'not-suspended'}
$nm=HfImg $c.P 1;if($null -eq $nm -or -not [string]::Equals($nm,$ImgNt,[StringComparison]::Ordinal)){return 'image'}
if($null -eq $S.Cmd){return 'command-line'}
$HProc=$c.P;$CmdLine=$S.Cmd
if(-not (HcParamsTrue)){return 'parameters'}
if(-not (HaConsoleTrue $c)){return 'console'}
if(-not (HcHeldTrue)){return 'context-changed'}
if((HfAlive $c.P) -ne '1'){return 'alive'};''}
function HaClientAdmit($c,[string]$rt){
if([string]$K::GetProcessId($c.P) -cne $c.Pid){return 'pid'}
$same=$false;try{$same=$K::CompareObjectHandles($c.P,$S.Wrap.P)}catch{$same=$false};if(-not ($same -is [bool]) -or $same){return 'peer'}
if($c.Pid -ceq [string]$PID){return 'self'}
$c.Ct=HfCt $c.P;if($null -eq $c.Ct -or [long]$c.Ct -lt [long]$S.Wrap.Ct){return 'creation'}
$pb=[byte[]]::new(48);$rl=[int[]]::new(1);if($K::NtQueryInformationProcess($c.P,0,$pb,48,$rl) -ne 0 -or [string][BitConverter]::ToInt64($pb,40) -cne $S.Wrap.Pid){return 'parent'}
if([string]$K::GetProcessIdOfThread($c.T) -cne $c.Pid -or [string]$K::GetThreadId($c.T) -cne $rt){return 'thread'}
HaExact $c}
HfMark 't_boot'
if(-not (HfSameImg ([IntPtr](-1)))){HfExit 'not-created' 'helper-image' ($FailBase+1)}
$SelfCt=HfCt ([IntPtr](-1));if($null -eq $SelfCt){HfExit 'not-created' 'helper-creation' ($FailBase+1)}
HfRec 'BOOT' ('t='+$F.t_boot)
$S.Stage='context';HfGate 'context'
__CONTEXT__
if($CwdMode -cne 'held-workspace'){HcNotCreated 'cwd-unbound'}
if($Held.Count -ne $HeldWant){HcNotCreated 'held-count'}
__OPERAND__
$F.ctxHeld='1';$F.heldObjects=[string]$Held.Count;HfMark 't_ctx'
$S.Stage='job';HfGate 'job'
$S.Job=$K::CreateJobObjectW($Z,$Z);if($S.Job -eq $Z){HfExit 'not-created' 'job-create' ($FailBase+1)};$Owned.Add($S.Job);$S.Acquired=$true;$F.acquired='1'
$Lim=[byte[]]::new(144);[BitConverter]::GetBytes([int]0x2000).CopyTo($Lim,16)
if(-not $K::SetInformationJobObject($S.Job,9,$Lim,144)){HfStop 'not-created' 'job-limit'}
$LimR=[byte[]]::new(144);if(-not ($K::QueryInformationJobObject($S.Job,9,$LimR,144,$Z) -and [BitConverter]::ToUInt32($LimR,16) -eq 0x2000)){HfStop 'not-created' 'job-verify'}
$S.Sup=$K::CreateJobObjectW($Z,$Z);if($S.Sup -eq $Z){HfStop 'not-created' 'sup-create'};$Owned.Add($S.Sup)
$LimS=[byte[]]::new(144);[BitConverter]::GetBytes([int]0x3000).CopyTo($LimS,16)
if(-not $K::SetInformationJobObject($S.Sup,9,$LimS,144)){HfStop 'not-created' 'sup-limit'}
$LimV=[byte[]]::new(144);if(-not ($K::QueryInformationJobObject($S.Sup,9,$LimV,144,$Z) -and [BitConverter]::ToUInt32($LimV,16) -eq 0x3000)){HfStop 'not-created' 'sup-verify'};$F.supJob='1'
$S.Stage='parent';HfGate 'parent'
$pbi=[byte[]]::new(48);$prl=[int[]]::new(1);if($K::NtQueryInformationProcess([IntPtr](-1),0,$pbi,48,$prl) -ne 0){HfStop 'not-created' 'parent-query'}
$S.ParPid=[string][BitConverter]::ToInt64($pbi,40)
$par=$K::OpenProcess(0x101000,$false,[int]$S.ParPid);if($par -eq $Z){HfStop 'not-created' 'parent-open'};$Owned.Add($par);$S.Par=$par
$S.ParCt=HfCt $par;if($null -eq $S.ParCt -or [long]$S.ParCt -ge [long]$SelfCt){HfStop 'not-created' 'parent-creation'}
$pim=HfImg $par 0;if($null -eq $pim -or -not [string]::Equals($pim,$NodeImg,[StringComparison]::OrdinalIgnoreCase)){HfStop 'not-created' 'parent-image'}
if((HfAlive $par) -ne '1'){HfStop 'not-created' 'parent-alive'}
$F.parentPid=$S.ParPid;$F.parentHeld='1'
$S.Stage='pipe';HfGate 'pipe'
$Sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$ph=HfMakePipe ('\\.\pipe\'+$PipeName) 'pipe';if($ph -eq $Z){HfStop 'not-created' 'pipe-first'}
$S.PipeH=$ph;$F.pipeInherit=HfInherit $ph;if($F.pipeInherit -ne '0'){HfStop 'not-created' 'pipe-inherit'}
try{$S.Srv=[IO.Pipes.NamedPipeServerStream]::new([IO.Pipes.PipeDirection]::InOut,$true,$false,[Microsoft.Win32.SafeHandles.SafePipeHandle]::new($ph,$false));$S.Conn=$S.Srv.WaitForConnectionAsync()}catch{HfStop 'not-created' 'pipe-api'}
HfMark 't_pipe'
$S.Stage='term-pipe';HfGate 'term-pipe'
$tph=HfMakePipe ('\\.\pipe\'+$TPipeName) 'term';if($tph -eq $Z){HfStop 'not-created' 'term-first'}
$S.TPipeH=$tph;$F.termInherit=HfInherit $tph;if($F.termInherit -ne '0'){HfStop 'not-created' 'term-inherit'}
try{$S.TSrv=[IO.Pipes.NamedPipeServerStream]::new([IO.Pipes.PipeDirection]::InOut,$true,$false,[Microsoft.Win32.SafeHandles.SafePipeHandle]::new($tph,$false));$S.TConn=$S.TSrv.WaitForConnectionAsync()}catch{HfStop 'not-created' 'term-api'}
HfMark 't_tpipe'
HfRec 'TPIPE' ('t='+$F.t_tpipe)
$S.Stage='pty';HfGate 'pty'
$ppin=HfPipe 0;$ppout=HfPipe 65536
if($null -eq $ppin -or $null -eq $ppout){HfStop 'not-created' 'pty-pipe'}
$hpc=[IntPtr[]]::new(1);$hr=$K::CreatePseudoConsole((__ROWS__ -shl 16) -bor __COLS__,$ppin[0],$ppout[1],0,$hpc);if($hr -eq 0){$S.Pc=$hpc[0]}
if(-not (HfClose $ppin[0])){$S.CloseFail=$true};if(-not (HfClose $ppout[1])){$S.CloseFail=$true}
if($hr -ne 0){$F.ptyHr=[string]$hr;HfStop 'not-created' 'pty-create'}
$F.conpty='system'
$S.PtyIn=HfStream $ppin[1] $true;$S.PtySt=@{Fs=(HfStream $ppout[0] $false);Buf=[byte[]]::new(8192);Chars=[char[]]::new(8200);Task=$null;Eof=$false;Failed=$false;Bytes=0;Dec=[Text.Encoding]::UTF8.GetDecoder()}
HfMark 't_pty'
$S.Stage='wrapper';HfGate 'wrapper'
$WrapCmd='"'+$Ps+'" -NoLogo -NoProfile -NonInteractive -EncodedCommand '+(HfB64 ($WrapBoot.Replace('@@SRV_PID@@',[string]$PID).Replace('@@SRV_CT@@',$SelfCt)))
if($WrapCmd.Length -gt 32766){HfStop 'not-created' 'wrapper-cmd'}
$Wrap=HfCreateWrapper $WrapCmd
if($null -eq $Wrap){HfStop 'refused' 'wrapper-create'}
$S.Wrap=$Wrap
$r=HfAdmitWrapper $Wrap;if($r){HfStop 'refused' ('wrapper-'+$r)}
$F.wrapPid=$Wrap.Pid;$F.wrapCt=$Wrap.Ct;$F.wrapOutsideJob='1';$F.wrapSupervised='1';HfMark 't_held'
HfRec 'HELD' ('pid='+$Wrap.Pid+' creation='+$Wrap.Ct+' t='+$F.t_held)
if(-not (HfResumeOwned $Wrap)){HfStop 'failed' 'wrapper-resume'};$F.wrapResumed='1';HfMark 't_wrapResumed'
$S.Stage='connect'
if(-not (HfWait {$S.Conn.IsCompleted} $RunEnd)){HfStop 'refused' 'pipe-connect'}
if($S.Conn.Status -ne 'RanToCompletion'){HfStop 'refused' 'pipe-connect'}
HfMark 't_connected'
$S.Stage='peer'
$r=HfPeer;if($r){HfStop 'refused' $r}
$S.Stage='hello'
$hl=HfPipeNext $RunEnd
if($null -eq $hl){if($Pf.ReadFault){$F.peerFrame='read-fault'}elseif($Pf.Bad){$F.peerFrame='malformed'}else{$F.peerFrame='eof';[void]$K::WaitForSingleObject($Wrap.P,(HfLeft ([Math]::Min((HfNow)+2000,$RunEnd))));$we=[int[]]::new(1);if((HfAlive $Wrap.P) -eq '0' -and $K::GetExitCodeProcess($Wrap.P,$we)){$F.wrapExit=[string]$we[0]}};HfStop 'refused' 'peer-hello'}
$hm=[regex]::Match($hl,'^HELLO pid=([1-9][0-9]{0,9}) srv=1$')
if(-not $hm.Success -or $hm.Groups[1].Value -cne $Wrap.Pid){$F.peerFrame='malformed';HfStop 'refused' 'peer-hello'}
$r=HfPipeState;if($r){HfStop 'refused' $r}
$r=HfPeer;if($r){HfStop 'refused' $r}
HfMark 't_peer'
HfRec 'PEER' ('pid='+$F.peerPid+' t='+$F.t_peer)
$S.Stage='term-connect';$TEnd=[Math]::Min((HfNow)+$TermMs,$RunEnd)
if(-not (HfWait {$S.TConn.IsCompleted} $TEnd)){$F.termFrame='unbound';HfStop 'refused' 'term-connect'}
if($S.TConn.Status -ne 'RanToCompletion'){$F.termFrame='connect';HfStop 'refused' 'term-connect'}
$S.Stage='term-peer'
$r=HfTermPeer;if($r){HfStop 'refused' $r}
$Tm.Reading=$true
$S.Stage='term-hello'
$tfr=HfTermNext $TEnd
if($null -eq $tfr){HfStop 'refused' 'term-hello'}
if($tfr.T -ne 72){$F.termFrame='phase';HfStop 'refused' 'term-hello'}
$thm=[regex]::Match([Text.Encoding]::ASCII.GetString($tfr.P),'^'+$Nonce+' ([0-9a-f]{32})$');if(-not $thm.Success){$F.termFrame='malformed';HfStop 'refused' 'term-hello'}
$r=HfTermState;if($r){HfStop 'refused' $r}
$r=HfTermPeer;if($r){HfStop 'refused' $r}
$tsha=[Security.Cryptography.SHA256]::Create();$F.termProof=-join($tsha.ComputeHash([Text.Encoding]::ASCII.GetBytes('__TERM_DOMAIN__'+$Nonce+'|'+$thm.Groups[1].Value))[0..7]|%{$_.ToString('x2')});$tsha.Dispose()
$scb=[byte[]]::new(8);$rng=[Security.Cryptography.RNGCryptoServiceProvider]::new();$rng.GetBytes($scb);$rng.Dispose();$F.termSc=-join($scb|%{$_.ToString('x2')})
HfMark 't_term'
HfRec 'TERM' ('peer='+$F.termPeerPid+' proof='+$F.termProof+' sc='+$F.termSc+' t='+$F.t_term)
$S.Stage='term-ready'
$tfr=HfTermNext $TEnd
if($null -eq $tfr){HfStop 'refused' 'term-ready'}
if($tfr.T -ne 89 -or [Text.Encoding]::ASCII.GetString($tfr.P) -cne ($Nonce+' '+$F.termSc)){$F.termFrame='ready';HfStop 'refused' 'term-ready'}
$r=HfTermState;if($r){HfStop 'refused' $r}
$r=HfTermPeer;if($r){HfStop 'refused' $r}
$F.termBound='1';HfMark 't_tbound';$S.TBound=$true
HfRec 'TBOUND' ('t='+$F.t_tbound)
$S.Stage='locator'
if(-not (HfWait {$null -ne $S.Sel} $RunEnd)){HfStop 'refused' 'locator-wait'}
$S.Cmd=HaTakePrivateAttachCommand $S.Sel;if($null -eq $S.Cmd){HfStop 'refused' 'locator-operand'}
try{$S.SelFull=[regex]::new((HfSelPat $S.Sel $false),$RxOpt);$S.SelPart=[regex]::new((HfSelPat $S.Sel $true),$RxOpt)}catch{$S.SelFull=$null;$S.SelPart=$null}
if($null -eq $S.SelFull -or $null -eq $S.SelPart){HfStop 'refused' 'terminal-guard'};$F.terminalGuarded='1'
$r=HfPipeState;if($r){HfStop 'refused' $r}
$r=HfTermState;if($r){HfStop 'refused' $r}
$jd=[IntPtr[]]::new(1);if(-not $K::DuplicateHandle([IntPtr](-1),$S.Job,$Wrap.P,$jd,1,$false,0)){HfStop 'refused' 'job-remote'};$S.JobRemote=$jd[0];$F.jobRemote='1'
try{HfPipeSend ('LOC '+$Nonce+' '+$S.Sel+' job='+$S.JobRemote.ToInt64())}catch{HfStop 'refused' 'locator-send'}
$S.Sel=$null;$F.locSent='1';HfMark 't_located'
HfRec 'LOCATED' ('t='+$F.t_located)
$S.Stage='report';$RepEnd=[Math]::Min((HfNow)+$ReportMs,$RunEnd)
$sl=HfPipeNext $RepEnd
if($null -eq $sl){if($Pf.Bad){if($Pf.ReadFault){$F.peerFrame='read-fault'}else{$F.peerFrame='malformed'};HfStop 'refused' 'peer-frame'};if($Pf.Eof){$F.peerFrame='eof';[void]$K::WaitForSingleObject($Wrap.P,(HfLeft ([Math]::Min((HfNow)+1000,$RunEnd))));$we=[int[]]::new(1);if((HfAlive $Wrap.P) -eq '0' -and $K::GetExitCodeProcess($Wrap.P,$we)){$F.wrapExit=[string]$we[0]};HfStop 'refused' 'peer-lost'};$F.reportLate='1';HfStop 'refused' 'client-report-late'}
if((HfNow) -ge $RepEnd){$F.reportLate='1';HfStop 'refused' 'client-report-late'}
$sm=[regex]::Match($sl,'^SUSPENDED pid=([1-9][0-9]{0,9}) tid=([1-9][0-9]{0,9}) hp=([1-9][0-9]{0,18}) ht=([1-9][0-9]{0,18})$')
if(-not $sm.Success){$F.peerFrame='malformed';HfStop 'refused' 'client-frame'}
HfMark 't_suspended'
$jn=[IntPtr[]]::new(1);if(-not $K::DuplicateHandle($Wrap.P,$S.JobRemote,[IntPtr](-1),$jn,0,$false,3)){HfStop 'refused' 'job-remote-close'};$S.JobRemote=$null;$Owned.Add($jn[0]);$jsame=$false;try{$jsame=$K::CompareObjectHandles($jn[0],$S.Job)}catch{$jsame=$false};if(-not (HfClose $jn[0])){$S.CloseFail=$true};if(-not ($jsame -is [bool]) -or -not $jsame){HfStop 'refused' 'job-remote-swapped'};$F.jobRemoteClosed='1'
$hc=HfPull $sm.Groups[3].Value;$htt=HfPull $sm.Groups[4].Value
if($hc -eq $Z -or $htt -eq $Z){HfStop 'refused' 'client-pull'}
$Cand=@{P=$hc;T=$htt;Pid=$sm.Groups[1].Value;Ct=$null}
$r=HaClientAdmit $Cand $sm.Groups[2].Value
if($r){$F.admit=$r;$cc1=HfClose $hc;$cc2=HfClose $htt;if(-not $cc1 -or -not $cc2){$S.CloseFail=$true};$Cand=$null;$F.candidateClosed='1';HfStop 'refused' ('client-'+$r)}
$S.Cli=$Cand;$Cli=$Cand;$F.clientAdmitted='1';$F.clientSupFree='1';$F.clientExact='1'
$r=HfPipeState;if($r){HfStop 'refused' $r}
$r=HfPeer;if($r){HfStop 'refused' $r}
$r=HfTermState;if($r){HfStop 'refused' $r}
$F.clientPid=$Cli.Pid;$F.clientCt=$Cli.Ct;HfMark 't_client'
$S.CtlPhase='decide'
HfRec 'CLIENT' ('pid='+$Cli.Pid+' creation='+$Cli.Ct+' t='+$F.t_client)
$S.Stage='decide'
[void](HfWait {if((HfAlive $S.Wrap.P) -ne '1'){$S.Lost='peer-lost'}elseif((HfAlive $S.Cli.P) -ne '1'){$S.Lost='client-lost'}elseif((HfAlive $S.Par) -ne '1'){$S.Lost='parent-lost'};$Ctl.Eof -or $null -ne $S.Lost -or $Pf.Eof -or $Pf.Bad -or $Pf.Q.Count -gt 0 -or $Tm.Eof -or $Tm.Bad -or $Tm.Q.Count -gt 0} $RunEnd)
if($null -ne $S.Lost){HfStop 'refused' $S.Lost}
$r=HfPipeState;if($r){HfStop 'refused' $r}
$r=HfTermState;if($r){HfStop 'refused' $r}
if(-not $Ctl.Eof -or $null -eq $S.Decision){$F.cause='deadline';HfStop 'cancelled' 'decide'};$F.controlSealed='1'
if($S.Decision -ceq 'veto'){$F.decision='veto';HfStop 'vetoed' 'decide'}
$g=$S.Grant;$F.decision='grant'
if($g.Groups[1].Value -cne '1' -or $g.Groups[2].Value -cne $Cli.Pid -or $g.Groups[3].Value -cne $Cli.Ct){$F.grant='binding';HfStop 'refused' 'grant-binding'}
$S.GrantSeq=1;HfMark 't_granted'
HfRec 'GRANTED' ('t='+$F.t_granted)
$S.Stage='resume'
HfGate 'resume'
$r=HfPeer;if($r){HfStop 'refused' $r}
$r=HfPipeState;if($r){HfStop 'refused' $r}
$r=HfTermPeer;if($r){HfStop 'refused' $r}
$r=HfTermState;if($r){HfStop 'refused' $r}
if($S.ResumeCount -ne 0 -or $S.GrantSeq -ne 1 -or $S.CtlPhase -cne 'decided' -or $g.Groups[2].Value -cne $Cli.Pid -or $g.Groups[3].Value -cne $Cli.Ct){HfStop 'refused' 'resume-binding'}
HfGate 'resume'
if(-not $Ctl.Eof){$F.control='unsealed';HfStop 'refused' 'control-unsealed'};if($Ctl.Buf.Length -gt 0 -or $Ctl.Q.Count -gt 0){$F.control='residual';HfStop 'refused' 'control-residual'}
$r=HaExact $Cli;if($r){$F.edge=$r;HfStop 'refused' ('edge-'+$r)};$F.edgeExact='1';$F.clientSuspendEdge='1'
if((HfNow) -ge $RunEnd){$F.cause='deadline';HfStop 'cancelled' 'resume'}
$S.ResumeAttempted=$true;$F.clientResumeAttempted='1'
$prev=-2;try{$prev=$K::ResumeThread($Cli.T)}catch{$prev=-2}
$S.ResumeCount++;$F.clientResumePrev=[string]$prev
if($prev -ne 1){HfStop 'uncertain' 'client-resume'}
$S.Resumed=$true;$S.Live=$true;HfMark 't_resumed';$S.Cmd=$null
HfRec 'RESUMED' ('pid='+$Cli.Pid+' creation='+$Cli.Ct+' prev='+$prev+' count='+$S.ResumeCount+' t='+$F.t_resumed)
$rel=$true;foreach($e in @($Held.ToArray())){if(-not (HcClose $e.H)){$rel=$false}};$Held.Clear();$ImgH=$Z;if(-not $rel){$S.CloseFail=$true};$F.ctxReleased='1'
$S.Stage='session'
while($true){HfPump;HfTermPump;HfTermApply;HfOutPump;HfInPump;HfPipePump
if($Tw.Fault){$F.termFault='write';HfStop 'failed' 'term-write-fault'}
if($Pin.Fault){$F.inputFault='1';HfStop 'failed' 'pty-input-fault'}
if($S.Detach){break}
if($Tm.Bad){if($Tm.ReadFault){$F.termFrame='read-fault';HfStop 'failed' 'term-read-fault'};HfStop 'failed' 'term-frame'}
if($Tm.Eof){$F.termFrame='eof';HfStop 'failed' 'term-eof'}
$r=HfPipeState;if($r){HfStop 'failed' ('session-'+$r)}
if((HfAlive $S.Wrap.P) -ne '1'){HfStop 'failed' 'session-wrapper-lost'}
if((HfAlive $S.Par) -ne '1'){HfStop 'failed' 'session-parent-lost'}
if($K::WaitForSingleObject($Cli.P,0) -eq 0){break}
if($S.PtySt.Eof){HfStop 'failed' 'session-pty-eof'}
HfIdle 15}
$S.Live=$false;$EndAt=(HfNow)+$EndMs
if($S.Detach){$F.detach='1';HfMark 't_detach';$S.Stage='detach'
if((HfAlive $Cli.P) -eq '1'){if($K::TerminateProcess($Cli.P,$TermCode)){$F.clientTerminated='1'}else{$F.clientTerminated='0';HfStop 'failed' 'detach-client'}}
if($K::WaitForSingleObject($Cli.P,(HfLeft $EndAt)) -ne 0){HfStop 'failed' 'detach-client'}
if(-not (HfOutOk)){$F.termFault='write';HfStop 'failed' 'term-write-fault'};$F.vtDiscarded=[string]$Tw.Bytes
$Final='detached';$FinalCode=0
}else{$S.Stage='client-exit'
if((HfAlive $Cli.P) -cne '0'){HfStop 'failed' 'client-exit-unproved'}
$F.clientExitObserved='1';HfMark 't_clientExit'
$S.Stage='drain';$F.exitQueued=[string]$Tw.Bytes;$F.exitWriting=if($null -ne $Tw.Task -and -not $Tw.Task.IsCompleted){'1'}else{'0'};$S.Draining=$true
HfDrain $EndAt $true;$F.exitQuiet='1'
$Final='exited';$FinalCode=$FailBase+8}
$S.Stage='wrapper-end'
$r=HfPipeState;if($r){if($Pf.ReadFault){HfStop 'failed' 'wrapper-read-fault'};HfStop 'failed' $r}
try{HfPipeSend ('END '+$Nonce)}catch{HfStop 'failed' 'end-send'}
$bl=HfPipeNext $EndAt
if($bl -ceq 'BYE'){$F.bye='1'};if($Pf.ReadFault){$F.peerFrame='read-fault';HfStop 'failed' 'wrapper-read-fault'};if($bl -cne 'BYE'){HfStop 'failed' 'wrapper-bye'}
if(-not (HfWait {$Pf.Eof -or $Pf.Bad -or $Pf.Q.Count -gt 0 -or $Pf.Buf.Length -gt 0} $EndAt)){if($Pf.ReadFault){$F.peerFrame='read-fault';HfStop 'failed' 'wrapper-read-fault'};HfStop 'failed' 'wrapper-eof'}
if($Pf.ReadFault){$F.peerFrame='read-fault';HfStop 'failed' 'wrapper-read-fault'}
if($Pf.Bad -or $Pf.Q.Count -gt 0 -or $Pf.Buf.Length -gt 0){$F.peerFrame='trailing';HfStop 'failed' 'wrapper-bye-trailing'}
if(-not $Pf.Eof -or $Pf.Bad -or $Pf.ReadFault){HfStop 'failed' 'wrapper-eof'};$F.wrapEof='1'
if(-not (HfWait {$K::WaitForSingleObject($Wrap.P,0) -eq 0} $EndAt)){HfStop 'failed' 'wrapper-exit'}
$we=[int[]]::new(1);if($K::GetExitCodeProcess($Wrap.P,$we)){$F.wrapExit=[string]$we[0]}else{$F.wrapExit='x'}
HfCtl 'complete';if($Ctl.Buf.Length -gt 0){$F.control='residual';HfStop 'failed' 'control-residual'}
if($S.Draining){$Pin.Q.Clear();$Pin.Bytes=0;HfStartPcClose;HfDrain $EndAt $false;$F.drained='1'}
if($S.Detach){$writeOk=HfFinishDetachWrite $EndAt}else{$writeOk=HfOutOk}
if(-not $writeOk){$F.termFault='write';HfStop 'failed' 'term-write-fault'};$F.termWriteOk='1'
$F.resumed='1';$F.resumeCount=[string]$S.ResumeCount
if(HfTeardown){HfExit $Final 'settled' $FinalCode}
HfExit 'unsettled' 'teardown' ($FailBase+3)
`;

/* -------------------------------------------------------------- rendering */

/** Single-pass placeholder substitution (inserted values are never re-scanned); an unknown or unused placeholder is a bug. */
function render(template: string, values: Readonly<Record<string, string>>): string {
  const used = new Set<string>();
  const out = template.replace(/__([A-Z0-9_]+)__/gu, (match, key: string) => {
    const value = values[key];
    if (value === undefined) throw new Error(`unbound placeholder ${match}`);
    used.add(key);
    return value;
  });
  for (const key of Object.keys(values)) {
    if (!used.has(key)) throw new Error(`unused placeholder value ${key}`);
  }
  return out.trim();
}

function utf16Base64(text: string): string {
  return Buffer.from(text, "utf16le").toString("base64");
}

/** Case-insensitively sorted Unicode environment block, double-NUL terminated. */
function environmentBlock(env: Readonly<Record<string, string>>): string {
  const entries = Object.entries(env).sort(([a], [b]) => {
    const left = a.toUpperCase();
    const right = b.toUpperCase();
    return left < right ? -1 : left > right ? 1 : 0;
  });
  for (const [name, value] of entries) {
    if (name.length === 0 || /[\u0000=]/u.test(name) || value.includes("\u0000")) throw new Error("environment entry malformed");
  }
  return `${entries.map(([name, value]) => `${name}=${value}`).join("\u0000")}\u0000\u0000`;
}

const ASCII_SOURCE = /^[\t\n\r -~]+$/u;

/** One validated helper launch. It never contains a selector, grant, or terminal challenge. */
export interface WindowsClaudeHeldAttachConptyLaunch {
  readonly file: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly source: string;
  readonly sourceSha256: string;
  readonly startupFrame: Buffer;
  readonly env: Readonly<Record<string, string>>;
  /** The wrapper's inflated source (pinned by length and SHA-256 inside its bootstrap). */
  readonly wrapperSource: string;
  /** The wrapper's command-line bootstrap before the helper substitutes its own PID and creation. */
  readonly wrapperBootstrap: string;
  /** Held objects the pinned context opens (the reviewed binder's count). */
  readonly heldObjects: number;
  /** The held image, cwd (the exact held workspace), and fixed command-line prefix (`"<file>" attach`). */
  readonly clientFile: string;
  readonly clientCwd: string;
  /** The one absolute cutoff the helper parses (rounded down); Node compares against exactly this value. */
  readonly deadlineCounterMs: number;
}

export interface WindowsClaudeHeldAttachConptyLaunchInput {
  readonly powershellPath: string;
  /** The pinned held-workspace inventory spec; rendered only through the reviewed binder. */
  readonly spec: WindowsClaudeHeldContextRunSpec;
  /** Absolute cutoff (helper spawn through client resume) on the shared performance counter, in ms. */
  readonly counterDeadlineMs: number;
  readonly nonce: string;
  /** `prg-hac1-c-<32 hex>`: the control pipe's random rendezvous name. */
  readonly pipeName: string;
  /** `prg-hac1-t-<32 hex>`: the terminal pipe's random rendezvous name (access is by DACL and kernel peer identity). */
  readonly terminalPipeName: string;
  /** Node's own executable (the helper's expected parent image; corroboration only). */
  readonly nodePath: string;
  /** The helper's own environment (the reviewed supervisor allowlist). */
  readonly env: Readonly<Record<string, string>>;
  readonly cols?: number;
  readonly rows?: number;
}

/**
 * Render the helper and the wrapper from one pinned held spec; throws,
 * rendering nothing, for any malformed input. There is no selector input: no
 * rendered artifact can carry one.
 */
export function buildWindowsClaudeHeldAttachConptyLaunch(input: WindowsClaudeHeldAttachConptyLaunchInput): WindowsClaudeHeldAttachConptyLaunch {
  const powershellPath = validatePowerShellPath(input.powershellPath);
  const { spec, counterDeadlineMs, nonce, pipeName, terminalPipeName, nodePath, env } = input;
  if (typeof nonce !== "string" || !NONCE_PATTERN.test(nonce)) throw new Error("nonce must be 32 lowercase hex");
  if (typeof pipeName !== "string" || !PIPE_PATTERN.test(pipeName)) throw new Error("pipe name malformed");
  if (typeof terminalPipeName !== "string" || !TERM_PIPE_PATTERN.test(terminalPipeName)) throw new Error("terminal pipe name malformed");
  if (typeof counterDeadlineMs !== "number" || !Number.isFinite(counterDeadlineMs) || counterDeadlineMs <= 0) throw new Error("counter deadline malformed");
  if (typeof nodePath !== "string" || !win32.isAbsolute(nodePath) || !/^[A-Za-z]:\\[^\u0000-\u001f"*?<>|]+\.exe$/iu.test(nodePath)) throw new Error("node path malformed");
  if (env === null || typeof env !== "object") throw new Error("environment missing");
  const cols = input.cols ?? DEFAULT_COLS;
  const rows = input.rows ?? DEFAULT_ROWS;
  windowsClaudeHeldAttachConptyResizePayload(cols, rows);
  // The reviewed renderer: exact inventory spec, held-workspace cwd, the fixed `attach` prefix, no operand.
  const context = buildWindowsClaudePrivateAttachContextSource(spec);
  for (const [label, text] of [["binder", context.binderSource], ["interop", context.interopSource], ["context", context.contextSource], ["operand", context.operandSource]] as const) {
    if (typeof text !== "string" || !ASCII_SOURCE.test(text)) throw new Error(`${label} source malformed`);
  }
  const cwd = win32.dirname(powershellPath);
  const cutoff = windowsClaudeHeldAttachConptyCutoff(counterDeadlineMs);
  const deadline = cutoff.text;
  const wrapperSource = render(WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_WRAPPER_TEMPLATE, {
    NONCE: nonce,
    PIPE: pipeName,
    DEADLINE_MS: deadline,
    PS: utf16Base64(powershellPath),
    TERM: String(WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_TERMINATE_CODE),
    FRAME_MAX: String(WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_FRAME_MAX),
    BINDER: context.binderSource,
    INTEROP: context.interopSource,
    CONTEXT: context.contextSource,
    OPERAND: context.operandSource,
  });
  if (!ASCII_SOURCE.test(wrapperSource) || wrapperSource.length > MAX_WRAPPER_SOURCE_BYTES) throw new Error("wrapper source malformed");
  const wrapperBootstrap = render(WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_WRAPPER_BOOTSTRAP_TEMPLATE, {
    SRC_DEFLATE: deflateRawSync(Buffer.from(wrapperSource, "ascii"), { level: 9 }).toString("base64"),
    SRC_LEN: String(wrapperSource.length),
    SRC_SHA: createHash("sha256").update(wrapperSource, "ascii").digest("hex"),
  });
  for (const mark of ["@@SRV_PID@@", "@@SRV_CT@@"]) {
    if (wrapperBootstrap.split(mark).length !== 2) throw new Error("wrapper identity mark");
  }
  // The helper's final command line: quoted path, fixed flags, and the UTF-16 base64 bootstrap with a PID and a creation time substituted.
  const substitutedMax = wrapperBootstrap.length - "@@SRV_PID@@".length - "@@SRV_CT@@".length + 10 + 20;
  if (powershellPath.length + 60 + Math.ceil((substitutedMax * 2) / 3) * 4 > MAX_COMMAND_LINE) throw new Error("wrapper command line too long");
  const source = render(WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_SOURCE_TEMPLATE, {
    NONCE: nonce,
    FAIL_BASE: String(WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_FAIL_BASE),
    TERM_CODE: String(WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_TERMINATE_CODE),
    DEADLINE_MS: deadline,
    END_MS: String(WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_END_MS),
    CLEANUP_MS: String(WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_CLEANUP_MS),
    REPORT_MS: String(WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_REPORT_MS),
    TERM_MS: String(WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_TERM_MS),
    FRAME_MAX: String(WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_FRAME_MAX),
    TFRAME_MAX: String(WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_TERMINAL_FRAME_MAX),
    OUT_MAX: String(WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_OUT_MAX),
    IN_MAX: String(WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_IN_MAX),
    QUIET_MS: String(WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_DRAIN_QUIET_MS),
    MAX_COLS: String(WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_MAX_COLS),
    MAX_ROWS: String(WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_MAX_ROWS),
    HELD_COUNT: String(context.heldObjects),
    PIPE: pipeName,
    TPIPE: terminalPipeName,
    PS: utf16Base64(powershellPath),
    CWD: utf16Base64(cwd),
    NODE: utf16Base64(nodePath),
    WRAP_BOOT: Buffer.from(wrapperBootstrap, "utf8").toString("base64"),
    ENV: Buffer.from(environmentBlock(env), "utf16le").toString("base64"),
    ROWS: String(rows),
    COLS: String(cols),
    TERM_DOMAIN: TERM_DOMAIN,
    SEL_IGN: Buffer.from(WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_TERMINAL_IGNORABLE, "ascii").toString("base64"),
    SEL_INC: Buffer.from(WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_TERMINAL_INCOMPLETE, "ascii").toString("base64"),
    HOLD_MAX: String(WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_TERMINAL_HOLD_MAX),
    BINDER: context.binderSource,
    CONTEXT: context.contextSource,
    OPERAND: context.operandSource,
  });
  if (!ASCII_SOURCE.test(source) || source.length > MAX_SOURCE_BYTES) throw new Error("helper source malformed");
  const sourceSha256 = createHash("sha256").update(source, "ascii").digest("hex");
  const header = `${WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_MAGIC}${String(source.length).padStart(BOOT_LENGTH_DIGITS, "0")}\n`;
  if (header.length !== BOOT_HEADER_BYTES) throw new Error("startup header length");
  const bootstrap = render(WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_BOOTSTRAP_TEMPLATE, {
    LANG_EXIT: String(WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_BOOT_FAIL_MIN),
    FAIL_BASE: String(WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_FAIL_BASE),
    HEAD_LEN: String(BOOT_HEADER_BYTES),
    FRAME_MS: String(STARTUP_FRAME_MS),
    MAX_SRC: String(MAX_SOURCE_BYTES),
    SRC_LEN: String(source.length),
    SRC_SHA: sourceSha256,
  });
  return Object.freeze({
    file: powershellPath,
    args: Object.freeze(["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", utf16Base64(bootstrap)]),
    cwd,
    source,
    sourceSha256,
    startupFrame: Buffer.concat([Buffer.from(header, "ascii"), Buffer.from(source, "ascii")]),
    env: Object.freeze({ ...env }),
    wrapperSource,
    wrapperBootstrap,
    heldObjects: context.heldObjects,
    clientFile: context.file,
    clientCwd: context.cwd,
    deadlineCounterMs: cutoff.value,
  });
}

/* ------------------------------------------------------------ classification */

export type WindowsClaudeHeldAttachConptyTag =
  | "BOOT" | "TPIPE" | "HELD" | "PEER" | "TERM" | "TBOUND" | "LOCATED" | "CLIENT" | "GRANTED" | "RESUMED" | "FINAL";

export interface WindowsClaudeHeldAttachConptyRecord {
  readonly tag: WindowsClaudeHeldAttachConptyTag;
  readonly facts: Readonly<Record<string, string>>;
}

/** The only order progress records can appear in; every transcript's progress is a prefix of it. */
export const WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_PROGRESS_ORDER = Object.freeze([
  "BOOT", "TPIPE", "HELD", "PEER", "TERM", "TBOUND", "LOCATED", "CLIENT", "GRANTED", "RESUMED",
] as const);
const PROGRESS_ORDER: readonly string[] = WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_PROGRESS_ORDER;
const RECORD_TAGS: ReadonlySet<string> = new Set([...PROGRESS_ORDER, "FINAL"]);
const PROGRESS_MARK: Readonly<Record<string, string>> = Object.freeze({
  BOOT: "t_boot", TPIPE: "t_tpipe", HELD: "t_held", PEER: "t_peer", TERM: "t_term", TBOUND: "t_tbound",
  LOCATED: "t_located", CLIENT: "t_client", GRANTED: "t_granted", RESUMED: "t_resumed",
});
/** The facts each progress record carries besides `t`, and the FINAL fact each must equal. */
const PROGRESS_FACTS: Readonly<Record<string, Readonly<Record<string, string>>>> = Object.freeze({
  BOOT: {}, TPIPE: {}, HELD: { pid: "wrapPid", creation: "wrapCt" }, PEER: { pid: "peerPid" },
  TERM: { peer: "termPeerPid", proof: "termProof", sc: "termSc" }, TBOUND: {}, LOCATED: {},
  CLIENT: { pid: "clientPid", creation: "clientCt" }, GRANTED: {},
  RESUMED: { pid: "clientPid", creation: "clientCt", prev: "clientResumePrev", count: "resumeCount" },
});
const FACT_KEY = /^[A-Za-z_][A-Za-z0-9_]{0,31}$/u;
const FACT_VALUE = /^[0-9A-Za-z.:-]{1,64}$/u;
const PID = /^[1-9][0-9]{0,9}$/u;
const CREATION = /^[1-9][0-9]{0,19}$/u;
const HEX16 = /^[0-9a-f]{16}$/u;

/** Parse one stdout line (without its `\n`) for `nonce`; `undefined` for anything outside the closed grammar. */
export function parseWindowsClaudeHeldAttachConptyRecord(line: string, nonce: string): WindowsClaudeHeldAttachConptyRecord | undefined {
  const match = /^PRG-HAC1 ([0-9a-f]{32}) ([A-Z]{4,7}) (.*)$/u.exec(line);
  if (match === null || match[1] !== nonce || !RECORD_TAGS.has(match[2]!)) return undefined;
  const facts: Record<string, string> = {};
  for (const token of match[3]!.split(" ")) {
    const at = token.indexOf("=");
    if (at <= 0) return undefined;
    const key = token.slice(0, at);
    const value = token.slice(at + 1);
    if (!FACT_KEY.test(key) || !FACT_VALUE.test(value) || Object.prototype.hasOwnProperty.call(facts, key)) return undefined;
    facts[key] = value;
  }
  const tag = match[2] as WindowsClaudeHeldAttachConptyTag;
  if (tag !== "FINAL") {
    const allowed = new Set(["t", ...Object.keys(PROGRESS_FACTS[tag]!)]);
    if (Object.keys(facts).length !== allowed.size || Object.keys(facts).some((key) => !allowed.has(key))) return undefined;
    if (!/^[0-9]{1,16}(?:\.[0-9]{1,3})?$/u.test(facts.t!)) return undefined;
    if (allowed.has("pid") && !PID.test(facts.pid!)) return undefined;
    if (allowed.has("peer") && !PID.test(facts.peer!)) return undefined;
    if (allowed.has("creation") && !CREATION.test(facts.creation!)) return undefined;
    if (allowed.has("proof") && (!HEX16.test(facts.proof!) || !HEX16.test(facts.sc!))) return undefined;
    if (allowed.has("prev") && (facts.prev !== "1" || facts.count !== "1")) return undefined;
  }
  return Object.freeze({ tag, facts: Object.freeze(facts) });
}

export type WindowsClaudeHeldAttachConptyKind =
  | "detached" | "exited" | "vetoed" | "refused" | "cancelled" | "failed" | "not-created" | "unsettled" | "uncertain" | "spawn-uncertain";

export type WindowsClaudeHeldAttachConptyNodeDecision = "none" | "grant" | "veto" | "owner-error" | "late" | "cancelled";

/** Latencies on Node's counter, in ms from the helper spawn call. */
export interface WindowsClaudeHeldAttachConptyTiming {
  readonly bootMs?: number;
  readonly tpipeMs?: number;
  readonly heldMs?: number;
  readonly peerMs?: number;
  readonly termMs?: number;
  readonly tboundMs?: number;
  readonly locatedMs?: number;
  readonly clientMs?: number;
  readonly grantedMs?: number;
  readonly resumedMs?: number;
  readonly detachMs?: number;
  readonly settledMs?: number;
  readonly closeMs?: number;
  readonly decisionMs?: number;
}

/** The settled receipt (from the helper's FINAL and exit, or a Node-side refusal). Never carries a selector or a selector-derived value. */
export interface WindowsClaudeHeldAttachConptyReceipt {
  readonly kind: WindowsClaudeHeldAttachConptyKind;
  readonly stage: string;
  /** FINAL facts (closed grammar); empty without an accepted FINAL. */
  readonly facts: Readonly<Record<string, string>>;
  readonly timing: WindowsClaudeHeldAttachConptyTiming;
  readonly decision: WindowsClaudeHeldAttachConptyNodeDecision;
  readonly grantSent: boolean;
  /** Whether Node accepted the native readiness (reconciled CLIENT + RESUMED inside the cutoff). */
  readonly ready: boolean;
  readonly detachSent: boolean;
  /** Whether Node wrote the selector to the private stdin (only after it accepted `TBOUND` for its still-connected terminal). */
  readonly locatorSent: boolean;
  /** After readiness: whether Node consumed the terminal channel to a clean readable EOF at a frame boundary. `exited` requires it. */
  readonly terminalDrained?: boolean;
  readonly nodeRefusal?: string;
  readonly helperClosed?: boolean;
}

const SETTLEMENT_KEYS = ["jobEmpty", "supEmpty", "pipeClosed", "pipeIoSettled", "termClosed", "termIoSettled", "pcClosed", "ptyEof", "handlesClosed", "procsSignalled"] as const;

function settlementComplete(facts: Readonly<Record<string, string>>): boolean {
  const madePty = facts.conpty === "system";
  return SETTLEMENT_KEYS.every((key) => facts[key] === "1" || (!madePty && (key === "pcClosed" || key === "ptyEof") && facts[key] === "na"))
    && facts.clientTerminated !== "0" && facts.wrapTerminated !== "0" && facts.inputIoSettled !== "0";
}

function notCreatedSettled(facts: Readonly<Record<string, string>>): boolean {
  if (facts.wrapPid !== undefined || facts.resumed !== undefined || facts.clientTerminated !== undefined || facts.wrapTerminated !== undefined) return false;
  if (facts.acquired !== "1") return facts.acquired === undefined && SETTLEMENT_KEYS.every((key) => facts[key] === undefined);
  const madePty = facts.conpty === "system";
  const pair = (prefix: string): boolean => (facts[`${prefix}Closed`] === "1" && facts[`${prefix}IoSettled`] === "1")
    || (facts[`${prefix}Closed`] === "na" && facts[`${prefix}IoSettled`] === "na");
  return facts.jobEmpty === "1" && (facts.supEmpty === "1" || (facts.supEmpty === "na" && facts.supJob === undefined))
    && facts.handlesClosed === "1" && facts.procsSignalled === "1" && pair("pipe") && pair("term")
    && (madePty ? facts.pcClosed === "1" && facts.ptyEof === "1" : facts.pcClosed === "na" && facts.ptyEof === "na");
}

function launchProven(facts: Readonly<Record<string, string>>, heldObjects: number): boolean {
  return facts.resumed === "1" && facts.resumeCount === "1" && facts.clientResumeAttempted === "1" && facts.clientResumePrev === "1"
    && facts.ctxHeld === "1" && facts.heldObjects === String(heldObjects) && facts.ctxReleased === "1"
    && facts.peerSame === "1" && facts.peerCtMatch === "1" && facts.peerPid === facts.wrapPid
    && facts.termPeerSame === "1" && facts.termPeerCt === "1" && facts.termPeerPid === facts.parentPid && facts.termBound === "1"
    && facts.parentHeld === "1" && facts.wrapOutsideJob === "1" && facts.jobRemote === "1" && facts.jobRemoteClosed === "1"
    && facts.supJob === "1" && facts.wrapSupervised === "1" && facts.clientSupFree === "1"
    && facts.locSent === "1" && facts.decision === "grant" && facts.controlSealed === "1"
    && facts.clientAdmitted === "1" && facts.clientExact === "1" && facts.edgeExact === "1" && facts.clientSuspendEdge === "1"
    && facts.pipeInherit === "0" && facts.termInherit === "0"
    && facts.terminalGuarded === "1" && facts.terminalGuard === undefined && facts.candidateClosed === undefined;
}

function sessionEnded(facts: Readonly<Record<string, string>>): boolean {
  return facts.bye === "1" && facts.wrapEof === "1" && facts.wrapExit === String(WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_WRAPPER_EXIT.ok)
    && facts.wrapTerminated === undefined;
}

function timingFrom(
  facts: Readonly<Record<string, string>>,
  progress: ReadonlyMap<string, number>,
  spawnAtMs: number,
  closeAtMs: number | undefined,
  decisionMs: number | undefined,
): WindowsClaudeHeldAttachConptyTiming {
  const at = (key: string): number | undefined => {
    const raw = facts[key];
    const value = raw === undefined ? progress.get(key) : Number(raw);
    return value === undefined || !Number.isFinite(value) ? undefined : Math.round((value - spawnAtMs) * 10) / 10;
  };
  return Object.freeze({
    bootMs: at("t_boot"), tpipeMs: at("t_tpipe"), heldMs: at("t_held"), peerMs: at("t_peer"), termMs: at("t_term"),
    tboundMs: at("t_tbound"), locatedMs: at("t_located"), clientMs: at("t_client"), grantedMs: at("t_granted"),
    resumedMs: at("t_resumed"), detachMs: at("t_detach"), settledMs: at("t_settled"),
    closeMs: closeAtMs === undefined ? undefined : Math.round((closeAtMs - spawnAtMs) * 10) / 10,
    decisionMs: decisionMs === undefined ? undefined : Math.round(decisionMs * 10) / 10,
  });
}

function progressSequenceRefusal(progress: readonly WindowsClaudeHeldAttachConptyRecord[], facts: Readonly<Record<string, string>>, kind: string): string | undefined {
  if (progress.length > PROGRESS_ORDER.length || progress.some((record, index) => record.tag !== PROGRESS_ORDER[index])) return "sequence";
  let previous = -Infinity;
  for (const record of progress) {
    const t = record.facts.t;
    const at = Number(t);
    if (t === undefined || !Number.isFinite(at) || facts[PROGRESS_MARK[record.tag]!] !== t || at < previous) return "sequence-time";
    previous = at;
    for (const [key, finalKey] of Object.entries(PROGRESS_FACTS[record.tag]!)) {
      if (record.facts[key] !== facts[finalKey]) return `sequence-${record.tag.toLowerCase()}`;
    }
  }
  const tags = new Set(progress.map((record) => record.tag));
  for (const tag of PROGRESS_ORDER) {
    if (tag !== "BOOT" && tags.has(tag as WindowsClaudeHeldAttachConptyTag) !== (facts[PROGRESS_MARK[tag]!] !== undefined)) return `sequence-${tag.toLowerCase()}`;
  }
  if (tags.has("TPIPE") && facts.ctxHeld !== "1") return "sequence-context";
  if (tags.has("HELD") !== (facts.wrapPid !== undefined)) return "sequence-held";
  if (tags.has("TBOUND") !== (facts.termBound === "1")) return "sequence-tbound";
  if (tags.has("LOCATED") !== (facts.locSent === "1")) return "sequence-located";
  if (tags.has("CLIENT") !== (facts.clientPid !== undefined)) return "sequence-client";
  if (tags.has("CLIENT") && (facts.clientAdmitted !== "1" || facts.clientExact !== "1")) return "sequence-client";
  if (tags.has("GRANTED") && facts.decision !== "grant") return "sequence-granted";
  if (tags.has("RESUMED") !== (facts.resumed === "1")) return "sequence-resumed";
  if (facts.clientResumeAttempted === "1" && (!tags.has("GRANTED") || facts.edgeExact !== "1")) return "sequence-resumed";
  if (facts.resumed === "1" && (facts.clientResumePrev !== "1" || facts.resumeCount !== "1")) return "sequence-resumed";
  if (facts.resumeCount !== undefined && facts.resumeCount !== "0" && facts.resumeCount !== "1") return "sequence-resumed";
  if (facts.locSent === "1" && facts.termBound !== "1") return "sequence-unbound-locator";
  switch (kind) {
    case "not-created":
      return progress.length <= 2 && facts.resumed === undefined ? undefined : "sequence-kind";
    case "detached":
    case "exited":
      return progress.length === PROGRESS_ORDER.length ? undefined : "sequence-kind";
    case "vetoed":
      return progress.length === PROGRESS_ORDER.indexOf("CLIENT") + 1 ? undefined : "sequence-kind";
    case "refused":
      return tags.has("RESUMED") || facts.clientResumeAttempted !== undefined ? "sequence-kind" : undefined;
    case "uncertain":
      return tags.has("RESUMED") ? "sequence-kind" : undefined;
    default:
      return undefined;
  }
}

/** Whether `text` (a transcript) carries the secret: an exact numeric token for an all-digit secret, else any substring. */
function transcriptCarries(text: string, secret: string): boolean {
  if (secret.length === 0) return false;
  if (/^[0-9]+$/u.test(secret)) return new RegExp(`(?:^|[ =\\n])${secret}(?:$|[ \\n.])`, "u").test(text);
  return text.includes(secret);
}

/** Facts Node observed about one finished helper. */
export interface WindowsClaudeHeldAttachConptyExit {
  readonly stdout: Buffer;
  readonly code: number | null;
  readonly signal: string | null;
  readonly nonce: string;
  readonly spawnAtMs: number;
  readonly closeAtMs?: number;
  /** The held objects the pinned context opens (a proven launch must report exactly this count). */
  readonly heldObjects: number;
  /** Secrets that must never appear in the transcript (the selector, every written token, the terminal challenge). */
  readonly secrets?: readonly string[];
  readonly decision?: WindowsClaudeHeldAttachConptyNodeDecision;
  readonly grantSent?: boolean;
  readonly decisionMs?: number;
  readonly ready?: boolean;
  readonly detachSent?: boolean;
  readonly locatorSent?: boolean;
  readonly terminalDrained?: boolean;
  /** A Node-side refusal noted during the run (it can only make the receipt worse). */
  readonly nodeRefusal?: string;
}

/**
 * Classify one closed helper. Only an exact record sequence with the matching
 * nonce, exactly one trailing FINAL, the paired exit code, complete settlement,
 * no secret in the transcript, and kind-specific facts counts. `detached` and
 * `exited` additionally require that Node itself accepted the native readiness
 * (and, for `detached`, sent the exact detach). When a grant was written, every
 * non-verdict is `uncertain`. Never throws.
 */
export function classifyWindowsClaudeHeldAttachConptyExit(exit: WindowsClaudeHeldAttachConptyExit): WindowsClaudeHeldAttachConptyReceipt {
  const empty: Readonly<Record<string, string>> = Object.freeze({});
  const decision = exit.decision ?? "none";
  const grantSent = exit.grantSent === true;
  const ready = exit.ready === true;
  const detachSent = exit.detachSent === true;
  const locatorSent = exit.locatorSent === true;
  const base = { decision, grantSent, ready, detachSent, locatorSent, ...(exit.terminalDrained === undefined ? {} : { terminalDrained: exit.terminalDrained }) };
  const refuse = (nodeRefusal: string, kind: WindowsClaudeHeldAttachConptyKind = "unsettled", facts = empty): WindowsClaudeHeldAttachConptyReceipt =>
    Object.freeze({ kind: grantSent && kind !== "not-created" ? "uncertain" : kind, stage: "node", facts, timing: Object.freeze({}), ...base, nodeRefusal });
  try {
    const { stdout, code, signal, nonce, spawnAtMs, closeAtMs, heldObjects } = exit;
    if (!Buffer.isBuffer(stdout)) return refuse("stdout");
    if (stdout.length === 0) {
      return signal === null && typeof code === "number" && code >= WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_BOOT_FAIL_MIN && code <= WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_BOOT_FAIL_MAX
        ? refuse("bootstrap", "not-created")
        : refuse("no-record", "spawn-uncertain");
    }
    if (stdout.some((byte) => byte > 0x7e || (byte < 0x20 && byte !== 0x0a))) return refuse("bytes");
    const text = stdout.toString("ascii");
    for (const secret of exit.secrets ?? []) {
      if (transcriptCarries(text, secret)) return refuse("secret-in-transcript");
    }
    if (!text.endsWith("\n")) return refuse("unterminated");
    const records: WindowsClaudeHeldAttachConptyRecord[] = [];
    for (const line of text.slice(0, -1).split("\n")) {
      const record = parseWindowsClaudeHeldAttachConptyRecord(line, nonce);
      if (record === undefined) return refuse("record");
      records.push(record);
    }
    const final = records[records.length - 1]!;
    if (final.tag !== "FINAL" || records.slice(0, -1).some((record) => record.tag === "FINAL")) return refuse("final");
    if (signal !== null) return refuse("signal");
    // The provider controls its own exit status word (eight hex digits fit in it); a transcript carrying that raw
    // field is refused before any of its facts can reach a receipt.
    if (records.some((record) => Object.prototype.hasOwnProperty.call(record.facts, "clientExit"))) return refuse("private-client-exit");
    const facts = final.facts;
    const kind = facts.kind as keyof typeof WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_EXIT | undefined;
    const stage = facts.stage;
    if (kind === undefined || stage === undefined || !Object.prototype.hasOwnProperty.call(WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_EXIT, kind)) return refuse("kind");
    if (code !== WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_EXIT[kind]) return refuse("exit-code", "unsettled", facts);
    const progress = new Map<string, number>();
    for (const record of records) {
      const t = Number(record.facts.t);
      if (record.facts.t !== undefined && Number.isFinite(t)) progress.set(`t_${record.tag.toLowerCase()}`, t);
    }
    const timing = timingFrom(facts, progress, spawnAtMs, closeAtMs, exit.decisionMs);
    const receipt = (k: WindowsClaudeHeldAttachConptyKind): WindowsClaudeHeldAttachConptyReceipt =>
      Object.freeze({ kind: k, stage, facts, timing, ...base, ...(exit.nodeRefusal === undefined ? {} : { nodeRefusal: exit.nodeRefusal }) });
    if (kind !== "unsettled") {
      const sequence = progressSequenceRefusal(records.slice(0, -1), facts, kind);
      if (sequence !== undefined) return refuse(sequence, "unsettled", facts);
    }
    if (facts.decision === "grant" && !grantSent) return refuse("grant-unsent", "unsettled", facts);
    if (facts.locSent === "1" && !locatorSent) return refuse("locator-unsent", "unsettled", facts);
    const zeroResume = facts.resumed === "0" && facts.clientResumeAttempted === undefined && (facts.resumeCount ?? "0") === "0";
    switch (kind) {
      case "not-created":
        return notCreatedSettled(facts) ? receipt("not-created") : refuse("not-created-facts", "unsettled", facts);
      case "unsettled":
        return receipt(grantSent ? "uncertain" : "unsettled");
      case "uncertain":
        return receipt("uncertain");
      case "detached":
      case "exited": {
        // A natural exit is success only if Node itself consumed the output to a clean EOF (the exact detach, by
        // contrast, may discard output deliberately).
        if (kind === "exited" && exit.terminalDrained !== true) return refuse(exit.nodeRefusal ?? "term-output-undrained", "unsettled", facts);
        const specific = facts.termWriteOk === "1" && (kind === "detached"
          ? facts.detach === "1" && facts.clientTerminated === "1" && facts.clientExitObserved === undefined && detachSent
          : facts.clientExitObserved === "1" && facts.drained === "1"
            && facts.detach === undefined && facts.clientTerminated === undefined);
        if (stage !== "settled" || !grantSent || !ready || exit.nodeRefusal !== undefined || !settlementComplete(facts)
          || !launchProven(facts, heldObjects) || !sessionEnded(facts) || !specific) {
          return refuse(exit.nodeRefusal ?? `${kind}-facts`, "unsettled", facts);
        }
        return receipt(kind);
      }
      case "vetoed":
        if (!zeroResume || facts.decision !== "veto" || facts.clientPid === undefined || !settlementComplete(facts)) return refuse("vetoed-facts", "unsettled", facts);
        return receipt("vetoed");
      case "refused":
        if (!zeroResume || !settlementComplete(facts)) return refuse("refused-facts", "unsettled", facts);
        return receipt("refused");
      case "cancelled":
      case "failed":
        if (!settlementComplete(facts)) return refuse(`${kind}-facts`, "unsettled", facts);
        if (facts.resumed === "1" ? facts.clientResumePrev !== "1" : !zeroResume) return refuse(`${kind}-facts`, "unsettled", facts);
        return receipt(kind);
      default:
        return refuse("kind");
    }
  } catch {
    return refuse("exception");
  }
}

/* ------------------------------------------------------------------ runner */

export type WindowsClaudeHeldAttachConptyDecision = "grant" | "veto";

/** The one suspended held client the helper admitted (kernel facts from the pulled handle). */
export interface WindowsClaudeHeldAttachConptyClientReport {
  readonly clientPid: string;
  readonly clientCreation: string;
  readonly sinceSpawnMs: number;
  /** The absolute cutoff on the shared counter: a grant at or after it is never written. */
  readonly deadlineCounterMs: number;
}

/**
 * The ONE final go/veto, asked once, bound to that client's PID and creation. A direct synchronous answer is
 * sealed in the same turn it is returned (after the abort and cutoff are re-read); a Promise answer is settled first.
 */
export type WindowsClaudeHeldAttachConptyOwner = (
  report: WindowsClaudeHeldAttachConptyClientReport,
  control: { readonly signal: AbortSignal },
) => WindowsClaudeHeldAttachConptyDecision | Promise<WindowsClaudeHeldAttachConptyDecision>;

export interface WindowsClaudeHeldAttachConptyProgress {
  readonly record: WindowsClaudeHeldAttachConptyRecord;
  readonly sinceSpawnMs: number;
}

/** The genuine launch receipt: native, reconciled, and separate from the eventual settled exit. */
export interface WindowsClaudeHeldAttachConptyLaunchReceipt {
  readonly clientPid: string;
  readonly clientCreation: string;
  readonly wrapperPid: string;
  readonly terminalPeerPid: string;
  /** The helper's native resume stamp on the shared counter (ms), strictly before `deadlineCounterMs`. */
  readonly resumedCounterMs: number;
  readonly deadlineCounterMs: number;
  readonly sinceSpawnMs: number;
}

/** The minimal `InstancePty`-shaped adapter over the bound terminal channel. `kill()` is the exact detach. */
export interface WindowsClaudeHeldAttachConptyPty {
  readonly pid: number;
  readonly cols: number;
  readonly rows: number;
  onData(listener: (data: string) => void): { dispose(): void };
  onExit(listener: (event: { exitCode: number; signal?: number }) => void): { dispose(): void };
  write(data: string | Buffer): void;
  resize(columns: number, rows: number): void;
  kill(): void;
  pause(): void;
  resume(): void;
  readonly settled: Promise<WindowsClaudeHeldAttachConptyReceipt>;
  readonly pendingTerminalBytes: number;
}

export type WindowsClaudeHeldAttachConptyReady =
  | { readonly kind: "resumed"; readonly launch: WindowsClaudeHeldAttachConptyLaunchReceipt; readonly pty: WindowsClaudeHeldAttachConptyPty }
  | { readonly kind: "unavailable"; readonly receipt: WindowsClaudeHeldAttachConptyReceipt };

export interface WindowsClaudeHeldAttachConptyBridge {
  /** Resolves once: `resumed` from reconciled native readiness only, else `unavailable` with the settled receipt. */
  readonly ready: Promise<WindowsClaudeHeldAttachConptyReady>;
  /** Resolves once the owned helper closed (or Node gave up on it), with the classified receipt. */
  readonly settled: Promise<WindowsClaudeHeldAttachConptyReceipt>;
}

interface HeldBridgeOptions {
  readonly powershellPath: string;
  readonly spec: WindowsClaudeHeldContextRunSpec;
  /** Module-private; written only on the private stdin after the native terminal binding. */
  readonly selector: string;
  readonly counterDeadlineMs: number;
  readonly owner: WindowsClaudeHeldAttachConptyOwner;
  readonly signal?: AbortSignal;
  readonly onProgress?: (progress: WindowsClaudeHeldAttachConptyProgress) => void;
  readonly cols: number;
  readonly rows: number;
}

/*
 * Captured once at module load, before any owner or caller code runs: a later patch of `process.hrtime`,
 * `events.addAbortListener`, or the `AbortSignal` prototype cannot move Node's clock or hide an abort from it.
 */
const hrtimeBigint = process.hrtime.bigint.bind(process.hrtime);
const counterMs = (): number => Number(hrtimeBigint()) / 1e6;
/** Registers a listener that an earlier listener's `stopImmediatePropagation()` cannot suppress. */
const protectedAddAbortListener = addAbortListener;
const abortSignalPrototype: object = AbortSignal.prototype;
const abortSignalAbortedGetter = Object.getOwnPropertyDescriptor(AbortSignal.prototype, "aborted")?.get;
const hasOwn = Object.prototype.hasOwnProperty;

/** A signal's actual state through the captured brand-checking getter; throws for anything but a genuine `AbortSignal`. */
function signalAborted(signal: AbortSignal): boolean {
  if (typeof abortSignalAbortedGetter !== "function") throw new TypeError("abort signal getter unavailable");
  return Reflect.apply(abortSignalAbortedGetter, signal, []) === true;
}

/** Whether `signal` is a genuine `AbortSignal` whose listener methods are the prototype's own (no instance override). */
function genuineAbortSignal(signal: unknown): signal is AbortSignal {
  if (typeof signal !== "object" || signal === null) return false;
  try {
    signalAborted(signal as AbortSignal);
    if (Object.getPrototypeOf(signal) !== abortSignalPrototype) return false;
    for (const key of ["addEventListener", "removeEventListener", "dispatchEvent", "aborted"]) {
      if (Reflect.apply(hasOwn, signal, [key]) === true) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function nodeOnly(kind: WindowsClaudeHeldAttachConptyKind, nodeRefusal: string): WindowsClaudeHeldAttachConptyReceipt {
  return Object.freeze({
    kind, stage: "node", facts: Object.freeze({}), timing: Object.freeze({}), decision: "none", grantSent: false, ready: false, detachSent: false,
    locatorSent: false, nodeRefusal,
  });
}

function refusedBridge(nodeRefusal: string): WindowsClaudeHeldAttachConptyBridge {
  const receipt = nodeOnly("not-created", nodeRefusal);
  return Object.freeze({ ready: Promise.resolve(Object.freeze({ kind: "unavailable" as const, receipt })), settled: Promise.resolve(receipt) });
}

/**
 * Start the native held bridge for one already validated attempt. Module
 * private: the only caller is {@linkcode startWindowsClaudeHeldAttachConpty},
 * after it claimed an issued grant.
 */
function startHeldBridge(options: HeldBridgeOptions): WindowsClaudeHeldAttachConptyBridge {
  const { signal, onProgress, owner, selector, cols, rows } = options;
  /** The caller's ACTUAL abort state, re-read through the captured getter (fail closed: an unreadable signal is aborted). */
  const callerAborted = (): boolean => {
    if (signal === undefined) return false;
    try { return signalAborted(signal); } catch { return true; }
  };
  if (callerAborted()) return refusedBridge("aborted");
  // The one cutoff (rounded down once); the helper parses its text and Node compares against its value.
  let counterDeadlineMs: number;
  try { counterDeadlineMs = windowsClaudeHeldAttachConptyCutoff(options.counterDeadlineMs).value; } catch { return refusedBridge("deadline-expired"); }
  const startMs = counterMs();
  if (!(counterDeadlineMs > startMs)) return refusedBridge("deadline-expired");
  if (counterDeadlineMs - startMs > WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_MAX_DEADLINE_MS) return refusedBridge("deadline-range");
  const nonce = randomBytes(16).toString("hex");
  const pipeName = `prg-hac1-c-${randomBytes(16).toString("hex")}`;
  const terminalPipeName = `prg-hac1-t-${randomBytes(16).toString("hex")}`;
  let launch: WindowsClaudeHeldAttachConptyLaunch;
  try {
    const env = buildWindowsClaudeCustodySupervisorEnvironment(process.env, process.env.USERPROFILE);
    if (env === undefined) return refusedBridge("environment");
    launch = buildWindowsClaudeHeldAttachConptyLaunch({
      powershellPath: options.powershellPath, spec: options.spec, counterDeadlineMs, nonce, pipeName, terminalPipeName,
      nodePath: process.execPath, env, cols, rows,
    });
  } catch {
    return refusedBridge("render");
  }
  // Rounding an already rounded cutoff may only move it earlier; Node adopts exactly what the helper parses.
  if (!(launch.deadlineCounterMs <= counterDeadlineMs)) return refusedBridge("render");
  counterDeadlineMs = launch.deadlineCounterMs;
  // The terminal challenge is generated after rendering; the selector was never an input to it.
  const challenge = randomBytes(16).toString("hex");
  const secrets: string[] = [selector, challenge];
  const heldObjects = launch.heldObjects;
  const watchdogMs = Math.ceil(counterDeadlineMs - startMs) + 2 * WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_CLEANUP_MS;

  let resolveReady!: (value: WindowsClaudeHeldAttachConptyReady) => void;
  let resolveSettled!: (value: WindowsClaudeHeldAttachConptyReceipt) => void;
  const ready = new Promise<WindowsClaudeHeldAttachConptyReady>((resolve) => { resolveReady = resolve; });
  const settled = new Promise<WindowsClaudeHeldAttachConptyReceipt>((resolve) => { resolveSettled = resolve; });

  let settledDone = false;
  let readyDone = false;
  let spawned = false;
  let child: ChildProcess;
  let timer: NodeJS.Timeout | undefined;
  let endTimer: NodeJS.Timeout | undefined;
  const chunks: Buffer[] = [];
  let stdoutBytes = 0;
  let pending = "";
  let stdoutFailed = false;
  let closed = false;
  let terminating = false;
  let onTerminatedClose: (() => void) | undefined;
  let decision: WindowsClaudeHeldAttachConptyNodeDecision = "none";
  let grantSent = false;
  let decisionInputEnded = false;
  let ownerCalled = false;
  let decisionMs: number | undefined;
  let nodeRefusal: string | undefined;
  const progressSeen: string[] = [];
  const recordsSeen = new Map<string, WindowsClaudeHeldAttachConptyRecord>();
  let finalSeen = false;
  let grantedIdentity: { pid: string; creation: string } | undefined;
  const ownerAbort = new AbortController();
  const spawnAtMs = counterMs();
  let socket: Socket | undefined;
  let helloSent = false;
  let readySent = false;
  let terminalBound = false;
  let accepted = false;
  let detachSent = false;
  let terminalClosed = false;
  let locatorSent = false;
  let abortLatched = false;
  let abortListener: Disposable | undefined;
  let pendingResize: Buffer | undefined;
  const decoder = createWindowsClaudeHeldAttachConptyFrameDecoder();
  const vt = new StringDecoder("utf8");
  // Node's own tripwire behind the helper's guard: the selector (with any interleaved escapes) never reaches a listener.
  const selectorTripwire = new RegExp(windowsClaudeHeldAttachConptySelectorPattern(selector, "full"), "i");
  let terminalTail = "";
  let terminalPoisoned = false;
  const preReady: string[] = [];
  let preReadyBytes = 0;
  const dataListeners = new Set<(data: string) => void>();
  const exitListeners = new Set<(event: { exitCode: number; signal?: number }) => void>();
  let ptyCols = cols;
  let ptyRows = rows;

  const note = (why: string): void => { if (nodeRefusal === undefined) nodeRefusal = why; };
  const finishSettled = (receipt: WindowsClaudeHeldAttachConptyReceipt): void => {
    if (settledDone) return;
    settledDone = true;
    if (timer !== undefined) clearTimeout(timer);
    if (endTimer !== undefined) clearTimeout(endTimer);
    try { abortListener?.[Symbol.dispose](); } catch { /* listener already gone */ }
    abortListener = undefined;
    ownerAbort.abort();
    try { socket?.destroy(); } catch { /* already closed */ }
    if (!readyDone) {
      readyDone = true;
      resolveReady(Object.freeze({ kind: "unavailable", receipt }));
    }
    resolveSettled(receipt);
    const exitCode = receipt.kind === "detached" || receipt.kind === "exited" ? 0 : 1;
    for (const listener of [...exitListeners]) {
      try { listener({ exitCode }); } catch { /* listener only */ }
    }
    exitListeners.clear();
    dataListeners.clear();
  };
  const write = (text: string | Buffer): void => {
    try { child.stdin?.write(text); } catch { /* the helper treats a broken stdin as cancellation */ }
  };
  const endDecision = (text: string): void => {
    if (settledDone || terminating || decisionInputEnded) return;
    decisionInputEnded = true;
    try { child.stdin?.end(text); } catch { /* the native verdict or the watchdog decides */ }
  };
  const nodeReceipt = (kind: WindowsClaudeHeldAttachConptyKind, why: string, extra: Partial<WindowsClaudeHeldAttachConptyReceipt> = {}): WindowsClaudeHeldAttachConptyReceipt =>
    Object.freeze({
      kind: grantSent && kind !== "not-created" ? "uncertain" : kind,
      stage: "node", facts: Object.freeze({}), timing: Object.freeze({}), decision, grantSent, ready: accepted, detachSent, locatorSent, nodeRefusal: why, ...extra,
    });
  const terminate = (why: string): void => {
    if (settledDone || terminating) return;
    terminating = true;
    note(why);
    if (timer !== undefined) { clearTimeout(timer); timer = undefined; }
    if (endTimer !== undefined) { clearTimeout(endTimer); endTimer = undefined; }
    ownerAbort.abort();
    try { socket?.destroy(); } catch { /* already closed */ }
    // The exact owned ChildProcess only; the helper's death closes both of its job handles.
    try { child.kill(); } catch { /* the receipt is already unsettled */ }
    const give = (helperClosed: boolean): void => finishSettled(nodeReceipt(spawned ? "unsettled" : "spawn-uncertain", helperClosed ? why : `${why}-unclosed`, {
      timing: Object.freeze(closed ? { closeMs: Math.round((counterMs() - spawnAtMs) * 10) / 10 } : {}),
      helperClosed,
    }));
    if (closed) { give(true); return; }
    const closeTimer = setTimeout(() => give(false), WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_WATCHDOG_CLOSE_MS);
    onTerminatedClose = () => { clearTimeout(closeTimer); give(true); };
  };
  const armEndWatchdog = (): void => {
    if (endTimer !== undefined || settledDone || terminating) return;
    endTimer = setTimeout(() => terminate("end-watchdog"), WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_END_MS + 2 * WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_CLEANUP_MS);
  };
  /** A terminal-side fault: before the seal Node cancels; after it the helper's own verdict is awaited under a bound. */
  const terminalFault = (why: string): void => {
    note(why);
    try { socket?.destroy(); } catch { /* already closed */ }
    if (!decisionInputEnded) {
      if (decision === "none") decision = "cancelled";
      endDecision(windowsClaudeHeldAttachConptyControlFrame({ kind: "cancel", nonce }));
    }
    armEndWatchdog();
  };
  /**
   * The caller's abort, from the protected listener or from an edge that re-read the actual signal (idempotent).
   * Before the decision seals it seals exactly ONE cancellation as the last control input; after a sealed grant it
   * writes nothing to control (no retraction, no second frame, no replay).
   */
  function onAbort(): void {
    if (settledDone) return;
    // Latched for the whole attempt: `onResumed` consults it, so an abort inside the sealed-grant window is never lost.
    abortLatched = true;
    ownerAbort.abort();
    if (accepted) { sendDetach(); return; }
    if (decision === "none") decision = "cancelled";
    endDecision(windowsClaudeHeldAttachConptyControlFrame({ kind: "cancel", nonce }));
    // A proven RESUMED after a sealed grant gets the exact detach; otherwise the helper's own verdict settles,
    // bounded by the startup watchdog that is still armed.
  }
  /**
   * The locator, report, and decision edges: the caller's actual abort state (even when no event reached Node), the
   * owner's own abort, and the one original cutoff on the captured counter, all re-read now.
   */
  const edgeCheck = (): { readonly stop: "cancelled" | "late" } | { readonly stop: undefined; readonly at: number } => {
    if (abortLatched || ownerAbort.signal.aborted || callerAborted()) return { stop: "cancelled" };
    // The one checked sample: a caller that proceeds uses exactly this instant (no second, unchecked read).
    const at = counterMs();
    return at < counterDeadlineMs ? { stop: undefined, at } : { stop: "late" };
  };
  /** Stop at an edge with exactly one sealed cancellation (never after a sealed decision; nothing else is written). */
  const sealEdge = (why: "cancelled" | "late"): void => {
    if (why === "cancelled") { onAbort(); return; }
    if (decision === "none") decision = "late";
    endDecision(windowsClaudeHeldAttachConptyControlFrame({ kind: "cancel", nonce }));
  };
  const sendFrame = (type: number, payload?: Buffer): boolean => {
    if (socket === undefined || terminalClosed || socket.destroyed) return false;
    try {
      socket.write(encodeWindowsClaudeHeldAttachConptyTerminalFrame(type, payload), () => { setImmediate(flushResize); });
      return true;
    } catch { return false; }
  };
  function flushResize(): void {
    if (pendingResize === undefined || settledDone || detachSent || socket === undefined || terminalClosed || socket.destroyed) return;
    if (socket.writableLength > 0) return;
    const payload = pendingResize;
    pendingResize = undefined;
    sendFrame(WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_FRAME.resize, payload);
  }
  const sendDetach = (force = false): void => {
    if (detachSent || (!accepted && !force) || settledDone) return;
    detachSent = true;
    const resize = pendingResize;
    pendingResize = undefined;
    if (resize !== undefined) sendFrame(WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_FRAME.resize, resize);
    if (sendFrame(WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_FRAME.detach)) {
      try { socket?.end(); } catch { /* the helper's verdict decides */ }
    }
    armEndWatchdog();
  };
  const deliver = (text: string): void => {
    for (const listener of [...dataListeners]) {
      try { listener(text); } catch { /* listener only */ }
    }
  };
  const onTerminalData = (chunk: Buffer): void => {
    if (settledDone || terminating) return;
    // Nothing from the helper is trusted before Node proved the binding and answered `Y`.
    if (!readySent) { terminalFault("term-early-bytes"); return; }
    let frames: WindowsClaudeHeldAttachConptyTerminalFrame[];
    try { frames = decoder.push(chunk); } catch { terminalFault("term-frame-oversized"); return; }
    for (const frame of frames) {
      if (frame.type !== WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_FRAME.output || frame.payload.length === 0) { terminalFault("term-frame-type"); return; }
      if (terminalPoisoned) return;
      // The tripwire sees the same raw byte view as the helper's guard (latin1 of the UTF-8 payload), so multi-byte
      // padding and a padding character split across frames match before anything is decoded for delivery.
      const window = terminalTail + frame.payload.toString("latin1");
      if (selectorTripwire.test(window)) {
        terminalPoisoned = true;
        preReady.length = 0;
        note("terminal-selector");
        if (accepted) sendDetach();
        else terminalFault("terminal-selector");
        return;
      }
      terminalTail = window.slice(-WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_TERMINAL_HOLD_MAX);
      const text = vt.write(frame.payload);
      if (text.length === 0) continue;
      if (!accepted) {
        preReadyBytes += frame.payload.length;
        if (preReadyBytes > WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_PRE_READY_MAX) { terminalFault("term-pre-ready-pressure"); return; }
        preReady.push(text);
      } else {
        deliver(text);
      }
    }
  };
  const connectTerminal = (): void => {
    if (socket !== undefined) return;
    let s: Socket;
    try { s = netConnect({ path: `\\\\.\\pipe\\${terminalPipeName}` }); } catch { note("term-connect-throw"); return; }
    socket = s;
    s.on("connect", () => {
      if (settledDone || terminating) { s.destroy(); return; }
      helloSent = sendFrame(WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_FRAME.hello, Buffer.from(`${nonce} ${challenge}`, "ascii"));
    });
    s.on("data", onTerminalData);
    s.on("error", () => {
      if (!helloSent) note("term-connect");
      else if (!settledDone) terminalFault("term-socket-error");
    });
    s.on("close", () => {
      terminalClosed = true;
      if (accepted && !settledDone) armEndWatchdog();
    });
  };
  const onTerm = (record: WindowsClaudeHeldAttachConptyRecord): void => {
    if (!helloSent || record.facts.peer !== String(process.pid) || record.facts.proof !== windowsClaudeHeldAttachConptyTermProof(nonce, challenge)) {
      terminalFault("term-proof");
      return;
    }
    readySent = sendFrame(WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_FRAME.ready, Buffer.from(`${nonce} ${record.facts.sc!}`, "ascii"));
    if (!readySent) terminalFault("term-ready-send");
  };
  const onTbound = (): void => {
    if (!readySent || socket === undefined || terminalClosed || socket.destroyed) { terminalFault("tbound-unready"); return; }
    terminalBound = true;
    // Locator edge: after a sealed cancellation, an abort, or the cutoff, the selector never leaves Node.
    if (decisionInputEnded || decision !== "none") return;
    // The frame is prepared first; the edge is checked last, immediately before the write, with nothing in between.
    const locator = windowsClaudeHeldAttachConptyControlFrame({ kind: "locator", nonce, selector });
    const edge = edgeCheck();
    if (edge.stop !== undefined) { sealEdge(edge.stop); return; }
    locatorSent = true;
    // The one place the selector leaves Node: the private stdin of its own direct child, after the native binding.
    write(locator);
  };
  /** Prepare (never write) the one grant frame; its token is a secret whether or not it is ever written. */
  const prepareGrant = (clientPid: string, clientCreation: string): string => {
    const token = randomBytes(16).toString("hex");
    secrets.push(token);
    return windowsClaudeHeldAttachConptyControlFrame({ kind: "grant", nonce, clientPid, clientCreation, token });
  };
  const onClient = (record: WindowsClaudeHeldAttachConptyRecord, sinceSpawnMs: number): void => {
    if (ownerCalled) { terminate("client-repeated"); return; }
    if (!terminalBound || !readySent) { terminate("client-unbound"); return; }
    ownerCalled = true;
    // Report edge: after a sealed cancellation, an abort, or the cutoff, no owner is asked.
    if (decisionInputEnded || decision !== "none") return;
    const clientPid = record.facts.pid!;
    const clientCreation = record.facts.creation!;
    const reportEdge = edgeCheck();
    if (reportEdge.stop !== undefined) { sealEdge(reportEdge.stop); return; }
    let observedAt = reportEdge.at;
    const report: WindowsClaudeHeldAttachConptyClientReport = Object.freeze({ clientPid, clientCreation, sinceSpawnMs, deadlineCounterMs: counterDeadlineMs });
    const decide = (value: unknown): void => {
      if (settledDone || terminating || decision !== "none" || decisionInputEnded) return;
      // Decision edge: an abort the owner caused while answering (even one whose event never reached Node) wins.
      if (abortLatched || ownerAbort.signal.aborted || callerAborted()) { onAbort(); return; }
      // Every decision (grant, veto, or an owner error answered as a veto): the frame is prepared first; the abort
      // state and then the clock are read last, immediately before the seal, with no other code in between. At or
      // after the one cutoff (the exact value the helper parses), or after an abort, nothing but the one
      // cancellation is ever written.
      const granting = value === "grant";
      const frame = granting ? prepareGrant(clientPid, clientCreation) : windowsClaudeHeldAttachConptyControlFrame({ kind: "veto", nonce });
      if (callerAborted()) { onAbort(); return; }
      const sealAt = counterMs();
      decisionMs = sealAt - observedAt;
      if (sealAt >= counterDeadlineMs) {
        decision = "late";
        endDecision(windowsClaudeHeldAttachConptyControlFrame({ kind: "cancel", nonce }));
        return;
      }
      if (granting) {
        decision = "grant";
        grantedIdentity = { pid: clientPid, creation: clientCreation };
        grantSent = true;
      } else {
        decision = value === "veto" ? "veto" : "owner-error";
      }
      endDecision(frame);
    };
    /*
     * Owner edge, one deferred turn after the report (a cancellation or owner change already queued when CLIENT
     * arrived runs first). The sealed-decision, actual-abort, and cutoff checks are repeated BEFORE the owner is
     * asked; a direct synchronous `grant` or `veto` is then sealed by `decide` in this SAME turn (which repeats the
     * same checks immediately before the write), so nothing can run between the owner's answer and the seal. Any
     * other answer (a thenable, or an invalid value) keeps the asynchronous path: it is settled first and then
     * decided, exactly as before. The owner is asked at most once; a throw or a rejection is an owner error (veto).
     */
    const ask = (): void => {
      if (settledDone || terminating || decision !== "none" || decisionInputEnded) return;
      const ownerEdge = edgeCheck();
      if (ownerEdge.stop !== undefined) { sealEdge(ownerEdge.stop); return; }
      observedAt = ownerEdge.at;
      let answer: unknown;
      try {
        answer = owner(report, Object.freeze({ signal: ownerAbort.signal }));
      } catch {
        decide(undefined);
        return;
      }
      if (answer === "grant" || answer === "veto") { decide(answer); return; }
      let settledAnswer: Promise<unknown>;
      try {
        settledAnswer = Promise.resolve(answer);
      } catch {
        decide(undefined);
        return;
      }
      settledAnswer.then(decide, () => decide(undefined)).catch(() => terminate("decision"));
    };
    Promise.resolve().then(ask).catch(() => terminate("decision"));
  };
  const makePty = (clientPid: number): WindowsClaudeHeldAttachConptyPty => {
    const pty: WindowsClaudeHeldAttachConptyPty = {
      pid: clientPid,
      get cols(): number { return ptyCols; },
      get rows(): number { return ptyRows; },
      onData(listener: (data: string) => void): { dispose(): void } {
        if (!settledDone) dataListeners.add(listener);
        return { dispose: () => { dataListeners.delete(listener); } };
      },
      onExit(listener: (event: { exitCode: number; signal?: number }) => void): { dispose(): void } {
        if (!settledDone) exitListeners.add(listener);
        return { dispose: () => { exitListeners.delete(listener); } };
      },
      write(data: string | Buffer): void {
        if (settledDone || detachSent || terminalClosed || socket === undefined) return;
        const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data, "utf8");
        if (bytes.length === 0) return;
        if (socket.writableLength + bytes.length + 3 * Math.ceil(bytes.length / WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_TERMINAL_FRAME_MAX) > WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_IN_MAX) {
          throw new RangeError("input-pressure");
        }
        for (let at = 0; at < bytes.length; at += WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_TERMINAL_FRAME_MAX) {
          sendFrame(WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_FRAME.input, bytes.subarray(at, Math.min(bytes.length, at + WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_TERMINAL_FRAME_MAX)));
        }
      },
      resize(columns: number, newRows: number): void {
        const payload = windowsClaudeHeldAttachConptyResizePayload(columns, newRows);
        if (settledDone || detachSent || terminalClosed || socket === undefined) return;
        pendingResize = payload;
        ptyCols = columns;
        ptyRows = newRows;
        flushResize();
      },
      kill(): void { sendDetach(); },
      pause(): void { try { socket?.pause(); } catch { /* closed */ } },
      resume(): void { try { socket?.resume(); } catch { /* closed */ } },
      get pendingTerminalBytes(): number {
        return (socket === undefined || socket.destroyed ? 0 : socket.writableLength) + (pendingResize === undefined ? 0 : 7);
      },
      settled,
    };
    return Object.freeze(pty);
  };
  const onResumed = (record: WindowsClaudeHeldAttachConptyRecord, sinceSpawnMs: number): void => {
    const client = recordsSeen.get("CLIENT");
    const held = recordsSeen.get("HELD");
    const term = recordsSeen.get("TERM");
    const resumedAt = Number(record.facts.t);
    const reconciled = client !== undefined && held !== undefined && term !== undefined && grantedIdentity !== undefined
      && decision === "grant" && grantSent && terminalBound && readySent
      && record.facts.pid === client.facts.pid && record.facts.creation === client.facts.creation
      && record.facts.pid === grantedIdentity.pid && record.facts.creation === grantedIdentity.creation
      && record.facts.prev === "1" && record.facts.count === "1"
      && Number.isFinite(resumedAt) && resumedAt < counterDeadlineMs;
    if (!reconciled) {
      // The resume cannot be undone from here; end the session exactly and never report readiness.
      note("ready-unreconciled");
      sendDetach(true);
      if (!detachSent) terminate("ready-unreconciled");
      return;
    }
    accepted = true;
    if (timer !== undefined) { clearTimeout(timer); timer = undefined; }
    if (abortLatched) {
      sendDetach();
      return;
    }
    readyDone = true;
    const launchReceipt: WindowsClaudeHeldAttachConptyLaunchReceipt = Object.freeze({
      clientPid: record.facts.pid!, clientCreation: record.facts.creation!, wrapperPid: held.facts.pid!, terminalPeerPid: term.facts.peer!,
      resumedCounterMs: resumedAt, deadlineCounterMs: counterDeadlineMs, sinceSpawnMs,
    });
    resolveReady(Object.freeze({ kind: "resumed", launch: launchReceipt, pty: makePty(Number(record.facts.pid)) }));
    queueMicrotask(() => {
      const buffered = preReady.splice(0);
      preReadyBytes = 0;
      for (const text of buffered) deliver(text);
    });
  };

  // The protected listener is registered before anything is spawned; an abort only an edge observes is honored the
  // same way.
  if (signal !== undefined) {
    try { abortListener = protectedAddAbortListener(signal, onAbort); } catch { return refusedBridge("signal"); }
  }
  try {
    child = nodeSpawn(launch.file, [...launch.args], {
      ...WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_SPAWN_OPTIONS,
      stdio: [...WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_SPAWN_OPTIONS.stdio],
      cwd: launch.cwd,
      env: { ...launch.env },
    });
  } catch {
    finishSettled(nodeOnly("spawn-uncertain", "spawn-throw"));
    return Object.freeze({ ready, settled });
  }
  if (child.stdin == null || child.stdout == null || child.stderr == null) {
    try { child.kill(); } catch { /* nothing else to do */ }
    finishSettled(nodeOnly("spawn-uncertain", "stdio"));
    return Object.freeze({ ready, settled });
  }
  timer = setTimeout(() => terminate("watchdog"), watchdogMs);
  child.on("spawn", () => { spawned = true; });
  child.on("error", () => { if (!spawned) finishSettled(nodeReceipt("not-created", "spawn-error")); });
  child.stdin.on("error", () => { /* the helper's own record decides */ });
  child.stderr.on("error", () => { /* `close` decides */ });
  child.stderr.on("data", () => { /* drained and discarded */ });
  child.stdout.on("error", () => { stdoutFailed = true; });
  child.stdout.on("data", (chunk: Buffer) => {
    stdoutBytes += chunk.length;
    if (stdoutBytes > WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_MAX_STDOUT_BYTES) { terminate("oversized"); return; }
    if (terminating) return;
    chunks.push(chunk);
    pending += chunk.toString("latin1");
    let at: number;
    while ((at = pending.indexOf("\n")) >= 0) {
      const line = pending.slice(0, at);
      pending = pending.slice(at + 1);
      const record = parseWindowsClaudeHeldAttachConptyRecord(line, nonce);
      if (record === undefined) { terminate("record"); return; }
      if (finalSeen) { terminate("record-after-final"); return; }
      if (record.tag === "FINAL") { finalSeen = true; continue; }
      if (progressSeen.length >= PROGRESS_ORDER.length || PROGRESS_ORDER[progressSeen.length] !== record.tag) { terminate("record-order"); return; }
      progressSeen.push(record.tag);
      recordsSeen.set(record.tag, record);
      const sinceSpawnMs = counterMs() - spawnAtMs;
      if (onProgress !== undefined) {
        try { onProgress(Object.freeze({ record, sinceSpawnMs })); } catch { /* observer only */ }
      }
      switch (record.tag) {
        case "TPIPE": connectTerminal(); break;
        case "TERM": onTerm(record); break;
        case "TBOUND": onTbound(); break;
        case "CLIENT": onClient(record, sinceSpawnMs); break;
        case "RESUMED": onResumed(record, sinceSpawnMs); break;
        default: break;
      }
      if (terminating) return;
    }
  });
  child.on("close", (code: number | null, closeSignal: NodeJS.Signals | null) => {
    closed = true;
    if (terminating) { onTerminatedClose?.(); return; }
    if (settledDone) return;
    if (!spawned) { finishSettled(nodeReceipt("not-created", "never-spawned")); return; }
    if (stdoutFailed || !child.stdout!.readableEnded) { finishSettled(nodeReceipt("unsettled", "stdout")); return; }
    const closeAtMs = counterMs();
    const classify = (): void => finishSettled(classifyWindowsClaudeHeldAttachConptyExit({
      stdout: Buffer.concat(chunks), code, signal: closeSignal, nonce, spawnAtMs, closeAtMs, heldObjects, secrets,
      decision, grantSent, decisionMs, ready: accepted, detachSent, locatorSent, nodeRefusal,
      ...(accepted ? { terminalDrained: socket?.readableEnded === true && decoder.pending === 0 && nodeRefusal === undefined } : {}),
    }));
    if (accepted && socket !== undefined && !terminalClosed && !socket.destroyed) {
      const bound = setTimeout(classify, WINDOWS_CLAUDE_HELD_ATTACH_CONPTY_WATCHDOG_CLOSE_MS);
      socket.once("close", () => { clearTimeout(bound); classify(); });
      return;
    }
    classify();
  });
  write(launch.startupFrame);
  if (callerAborted()) onAbort();
  return Object.freeze({ ready, settled });
}

/* ------------------------------------------------------------------ adapter */

/** The caller's expectations about its own current owner, compared with the claimed grant. */
export interface WindowsClaudeHeldAttachConptyExpectation {
  readonly launchId: string;
  readonly workspace: string;
  readonly slotId: string;
  readonly providerConversationId: string;
  /** The exact host bootstrap generation the caller's current route names. */
  readonly bootstrapGeneration: string;
  /** The exact configuration selection this slot launches with. */
  readonly config: { readonly basis: WindowsClaudeHeldConfigSpec["basis"]; readonly dir: string };
}

export interface WindowsClaudeHeldAttachConptyInput {
  /** The exact grant object the selector commitment issued (claimed once; a copy is refused). */
  readonly grant: WindowsClaudeAttachClientAttemptGrant;
  readonly expected: WindowsClaudeHeldAttachConptyExpectation;
  /** The host-resolved trusted System32 Windows PowerShell 5.1. */
  readonly powershellPath: string;
  /** The ONE final go/veto for the admitted suspended client. */
  readonly owner: WindowsClaudeHeldAttachConptyOwner;
  /**
   * Abort cancels the attempt before the decision seals; after the resume it is the exact detach. An abort inside
   * the sealed-grant window is latched: the grant is never retracted or replayed. Must be a genuine `AbortSignal`
   * (anything else is refused after the claim); its actual state is honored even when an earlier listener stops
   * the abort event's propagation.
   */
  readonly signal?: AbortSignal;
  readonly onProgress?: (progress: WindowsClaudeHeldAttachConptyProgress) => void;
  readonly cols?: number;
  readonly rows?: number;
}

/** Closed adapter refusals (none carries a selector, path, route, or configuration value). */
export type WindowsClaudeHeldAttachConptyRefusal =
  | "invalid-input"
  | "unsupported-platform"
  | "grant-unissued"
  | "context-mismatch"
  | "generation-mismatch"
  | "config-mismatch"
  | "stale";

/**
 * Bind one claimed grant to the native held bridge. Refuses (starting nothing)
 * off Windows, for anything but the host-resolved trusted PowerShell, for a
 * grant this process's commitment did not issue or that was already claimed,
 * for any tuple, generation, configuration, or pinned-context mismatch, and for
 * a freshness instant already passed. Every outcome after the claim is final
 * for that grant. Never throws.
 */
export function startWindowsClaudeHeldAttachConpty(input: WindowsClaudeHeldAttachConptyInput): WindowsClaudeHeldAttachConptyBridge {
  const refuse = (reason: WindowsClaudeHeldAttachConptyRefusal): WindowsClaudeHeldAttachConptyBridge => refusedBridge(reason);
  try {
    if (input === null || typeof input !== "object") return refuse("invalid-input");
    const { grant, expected, powershellPath, owner, signal, onProgress } = input;
    const cols = input.cols ?? DEFAULT_COLS;
    const rows = input.rows ?? DEFAULT_ROWS;
    if (process.platform !== "win32") return refuse("unsupported-platform");
    const trusted = resolveTrustedSystemPowerShell();
    if (trusted === null || powershellPath !== trusted) return refuse("unsupported-platform");
    // The single claim: from here on every outcome is final for this grant (no replay).
    if (!claimWindowsClaudeAttachClientAttemptGrant(grant)) return refuse("grant-unissued");
    if (typeof owner !== "function" || (signal !== undefined && !genuineAbortSignal(signal))) return refuse("invalid-input");
    if (onProgress !== undefined && typeof onProgress !== "function") return refuse("invalid-input");
    try { windowsClaudeHeldAttachConptyResizePayload(cols, rows); } catch { return refuse("invalid-input"); }
    if (expected === null || typeof expected !== "object" || expected.config === null || typeof expected.config !== "object") return refuse("invalid-input");
    if (grant.authority !== "client-attempt-only" || grant.launchId !== expected.launchId || grant.slotId !== expected.slotId
      || grant.sessionId !== expected.providerConversationId || grant.workspace !== expected.workspace) {
      return refuse("context-mismatch");
    }
    if (typeof expected.bootstrapGeneration !== "string" || grant.bootstrapGeneration !== expected.bootstrapGeneration) return refuse("generation-mismatch");
    const spec = grant.heldContext;
    if (spec.config.basis !== expected.config.basis || spec.config.dir !== expected.config.dir) return refuse("config-mismatch");
    // The pinned inventory spec, only when it matches the grant's own bound facts.
    const inventoryArgs = WINDOWS_CLAUDE_HELD_CONTEXT_INVENTORY_ARGS;
    if (spec.leg !== "inventory" || spec.cwdMode !== "held-workspace" || !Array.isArray(spec.args) || spec.args.length !== inventoryArgs.length
      || inventoryArgs.some((arg, index) => spec.args[index] !== arg)) return refuse("context-mismatch");
    if (spec.workspace !== grant.workspace || spec.cwd !== grant.workspace || spec.file !== grant.image.file) return refuse("context-mismatch");
    const image = spec.image;
    if (String(image.dev) !== grant.image.dev || String(image.ino) !== grant.image.ino || String(image.size) !== grant.image.size
      || String(image.mtimeNs) !== grant.image.mtimeNs || String(image.ctimeNs) !== grant.image.ctimeNs
      || String(image.birthtimeNs) !== grant.image.birthtimeNs) return refuse("context-mismatch");
    const selector = grant.selector;
    if (typeof selector !== "string" || !CLAUDE_SHORT_JOB_ID.test(selector)) return refuse("context-mismatch");
    // The grant's own freshness instant, translated conservatively onto the shared counter: the counter is sampled
    // BEFORE performance.now, so the translated cutoff is never later than the true one. It is never extended.
    const freshUntilMs = grant.freshUntilMs;
    if (typeof freshUntilMs !== "number" || !Number.isFinite(freshUntilMs)) return refuse("stale");
    const counterBefore = counterMs();
    const performanceAfter = performance.now();
    const counterDeadlineMs = freshUntilMs + (counterBefore - performanceAfter);
    if (!(counterDeadlineMs > counterMs())) return refuse("stale");
    return startHeldBridge({ powershellPath, spec, selector, counterDeadlineMs, owner, signal, onProgress, cols, rows });
  } catch {
    return refuse("invalid-input");
  }
}
