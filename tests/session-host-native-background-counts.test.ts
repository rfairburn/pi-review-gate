/**
 * Native Main owned-shell background-count acceptance (source only; the
 * orchestrating parent runs this test).
 *
 * This test is intended to prove one complete owned row lifecycle for a real background shell in
 * the real public Main API with a pinned real Pi 1.12.0 runtime and a real
 * native child:
 *
 *   known 0 shells  ->  1 live owned shell  ->  0 known shells (settled)
 *
 * The one job is a genuine bounded local service (a 127.0.0.1 loopback TCP
 * listener on an ephemeral port, see
 * tests/fixtures/session-host-background-count-job.cjs): it answers a real
 * client connection and shuts down gracefully on the SIGTERM that the public
 * ShellStop path sends. There is no sleep job, no timeout-as-work, no polling
 * wait, and no fabricated ownership or status count anywhere: every count is
 * read from the rendered native card, and the exact job handle is read from
 * the model's own ShellStart toolResult — never guessed as `job1`/latest.
 *
 * Evidence retention: this scenario performs NO filesystem deletion of retained
 * evidence. The job publishes bounded readiness and listener-completion leaves
 * (pid/port/status JSON, 0600) exclusively inside the confined service
 * directory and retains both; the test
 * inspects it through a bounded readonly descriptor whose observations are
 * dev/ino-identity-checked at every step (missing leaves, symlinks, swaps at
 * open or after the read, growth, in-place content changes, over-limit sizes,
 * and malformed records fail closed) and asserts the retained leaf is the same
 * byte-identical file after the normal stop. The owned scratch root is preserved
 * on success and failure alike — no cleanup entry point is called here.
 * Each record is published atomically: its complete bytes land first on a
 * private preparation leaf in the job's own preparation directory, which this
 * test establishes under the same scratch root but OUTSIDE the exact final
 * record directory, and the final pathname only then appears through one
 * synchronous exclusive hard link, so no reader can observe a created-but
 * unwritten leaf. The only file removed anywhere in this scenario is one of
 * those private preparation leaves, and only while the publisher positively owns
 * it: no final leaf, retained byte, or inode is ever removed or recreated, and
 * an uncertain preparation leaf is retained instead. Preparation-cleanup
 * witnesses are taken only after synchronization points that prove the live
 * publisher returned from its synchronous publication block (the real loopback
 * answer for readiness, the public ShellList `done` settlement for completion),
 * never by racing the producer right after a leaf pathname appeared.
 * Retention is not completion evidence. A distinct closed record is emitted
 * after the original listener closes successfully; no adopted service kernel
 * exit/code claim is made. Shell settlement additionally requires the row's
 * known zero shell count plus the exact job's `done` status in a successful
 * public ShellList result — one with explicit success metadata; a failed or
 * ambiguous result contributes no settlement rows, and conflicting provenance
 * fails closed. The ShellStop "stopping" acknowledgement — or a merely
 * retained/disappeared path — is never settlement.
 *
 * Startup-argument contract for THIS test only (the shared baseline argv is
 * untouched): Main's default `--no-tools` would keep the gate's own extension
 * tools from being callable, so this test replaces exactly that token with the
 * authoritative `--exclude-tools read,bash,edit,write,grep,find,ls`
 * restriction, keeping the same builtin discovery tools withheld while the
 * gate's ShellStart/ShellStop/ShellList tools remain registered. Whether they
 * are actually active is positively asserted from the child's own
 * `getActiveTools()` observation; nothing is assumed.
 *
 * The new provider step is opt-in (`{"stopStartedShell": true}`): it requires
 * the explicit `ShellStart` tool identity, explicit `isError === false`
 * success metadata (absent or ambiguous error/success state never becomes a
 * success), and exactly one successful result in the model context, then
 * issues ShellStop for that exact bounded id, failing loudly if the handle is
 * unavailable, partial, or ambiguous (separate results are never collapsed by
 * id). In this opted-in mode the request journal carries metadata only — no
 * user/prompt preview — and the step journals only the bounded handle and
 * numeric pid. A pure companion test in this file exercises the same
 * selection seam for repeated ids, missing/wrong tool identity, absent
 * success metadata, partial results, and the named unavailable/ambiguous
 * failure contract.
 *
 * Frame witnesses are complete, never substring-inferred: the initial welcome
 * requires the canonical header plus a complete count-0 roster plus the
 * COMPLETE sidebar-focused footer (including the final alt+right main hint);
 * creation and rename each complete with their full header/native-surface/
 * roster/footer witness before any further input; the roster activation
 * requires the latest outer geometry, the owner header, the activated native
 * card selected in a complete roster, and the Main-focused footer with no
 * stale sidebar-only hints; and the settled frame keeps that full witness
 * before native shutdown.
 *
 * Graceful native lifecycle and full outer TTY restoration are witnessed by the
 * shared harness (kernel exit for the exact owned native PID, public PTY onExit
 * with code 0 and no signal, runSessionHost return 0, alternate-screen/cursor/
 * style/raw-mode restoration). Kernel claims are scoped to the original native
 * handles actually retained; the owned job process is never adopted, scanned
 * for, or signalled by the test.
 *
 * Original runtime role/catalog aliases are refused by name — case-insensitively
 * and including empty values — before any scratch creation, compilation, or
 * native startup, so a delegated-runtime or executor-catalog marker can never
 * reach fixture mutation.
 *
 * macOS owned-PTY scoped, like the sibling native Main acceptance tests; Linux,
 * Windows, and physical-keyboard claims are out of scope. Skips without the
 * explicit runtime pins (hard-fails under PI_REVIEW_GATE_REQUIRE_PI_HOST=1).
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  type BigIntStats,
  appendFileSync,
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  opendirSync,
  readdirSync,
  readFileSync,
  readSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmdirSync,
  symlinkSync,
  truncateSync,
  unlinkSync,
  watch as fsWatch,
  writeFileSync,
  writeSync,
} from "node:fs";
import { createRequire } from "node:module";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import test from "node:test";

import {
  ChangeSignal,
  CleanupOutcome,
  EVENT_TIMEOUT_MS,
  KEYS,
  MainPtyDriver,
  OBSERVER_FIXTURE,
  OUTER_COLS,
  OUTER_ROWS,
  TEST_TIMEOUT_MS,
  type OwnedSession,
  type RuntimePin,
  compileAndStageCandidate,
  createEditorExecutable,
  createEditorLog,
  createOwnedScratchRoot,
  makeNativeAgentRoot,
  makeRuntimeEnvironment,
  makeWorkspace,
  processIsAlive,
  resolveRuntimePin,
} from "./helpers/session-host-native-main-harness";
import { TerminalSurface, stripGeneratedSgr } from "../src/session-host/terminal-surface";
import { createPeerStatePermissionPolicy } from "../src/session-host/network/peer-state-permissions";
import {
  classifyPrivateAclEvidence,
  inspectPeerStateAcl,
  verifyPrivateAclEvidence,
} from "../src/session-host/network/peer-state-windows-permissions";
import { peerStorageDiagnostic } from "../src/session-host/network/peer-storage-diagnostics";
import { waitForDurableReadyLeaf } from "./helpers/change-signal";
import { plantDirectoryLinkSync } from "./helpers/directory-link";
import { hasFullWidthNativeEditorRule } from "./helpers/session-host-native-saved-main-harness";
import { disposableFixtureBase } from "./helpers/scratch-fixture-base";
import {
  SIDEBAR_COLUMNS,
  frameHeader,
  parseRosterFrame,
  renderedTitleMatches,
  rosterTitleMatches,
  rosterCards,
  selectedRosterCard,
  sidebarPaneLines,
  type RosterCardEntry,
} from "./helpers/session-host-native-roster-witness";
import { canCreateTestSymlink } from "./helpers/test-symlink-capability";
import { shareWindowsAclHelper } from "./helpers/shared-windows-acl-helper";

shareWindowsAclHelper();

const PROVIDER_FIXTURE = join(process.cwd(), "tests", "fixtures", "session-host-native-provider.cjs");
const JOB_FIXTURE = join(process.cwd(), "tests", "fixtures", "session-host-background-count-job.cjs");

/** Short row label so the three-row card always fits the 35-column pane. */
const ROW_LABEL = "BGT";
const JOB_LABEL = "bg-count-probe";
const PROMPT_START = "Please start the background probe service.";
const PROMPT_STOP = "Please stop the background probe service now.";
const PROMPT_LIST = "Please list the background probe service status.";

/** Builtin names withheld by the replacement restriction; never active here. */
const EXCLUDED_BUILTIN_TOOLS = ["read", "bash", "edit", "write", "grep", "find", "ls"] as const;
/** Gate tools this scenario really calls; their activation is asserted, not assumed. */
const REQUIRED_NATIVE_TOOLS = ["ShellStart", "ShellStop", "ShellList"] as const;
const BACKGROUND_PATTERN = /^bg tasks (unknown|\d+) \| shells (unknown|\d+)$/u;
const HANDLE_PATTERN = /^job\d{1,12}$/u;

/** Bounded metadata bounds for the confined service directory. */
const MAX_READINESS_LEAF_BYTES = 4_096;
const MAX_PROVIDER_JOURNAL_BYTES = 256 * 1024;
const MAX_SERVICE_DIR_ENTRIES = 32;
const MAX_SERVICE_DIR_BYTES = 256 * 1024;

/** Main-focused sidebar footer hints (the non-mixed post-activation set). */
const MAIN_FOOTER_HINTS = ["F8 toggle", "enter open", "esc hide", "q quit"] as const;
/** Sidebar-only hints that must be absent once the activated row owns Main. */
const SIDEBAR_ONLY_FOOTER_HINTS = ["e edit name", "d stop/remove", "space expand", "alt+right main"] as const;
/**
 * Complete sidebar-focused footer hint set: every hint of the renderer's
 * sidebar-focus set, including the final `alt+right main` hint. A partial or
 * mixed footer never establishes sidebar ownership.
 */
const SIDEBAR_FOCUSED_HINTS = ["F8 toggle", "enter open", "e edit name", "d stop/remove", "esc hide", "q quit", "alt+right main"] as const;

interface StartedShellResult {
  readonly id: string;
  readonly pid: number;
}

interface ProviderFixtureModule {
  readonly startedShellResults: (messages: unknown[]) => StartedShellResult[];
  readonly selectStopHandle: (messages: unknown[]) => ({ handle: StartedShellResult } | { error: "unavailable" | "ambiguous" });
  readonly shellListStatuses: (messages: unknown[]) => Array<{ id: string; status: string }>;
}

interface ReadinessRecord {
  readonly pid: number;
  readonly port: number;
  readonly status: string;
}

/** What one atomic exclusive publication reports about the record it committed. */
interface PublishedRecord {
  readonly path: string;
  readonly prepPath: string;
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly prepRemoved: boolean;
  readonly prepRetainedReason?: string;
}

interface PublishOptions {
  readonly serviceDir: string;
  readonly prepDir: string;
  readonly leafName: string;
  readonly text: string;
  /** Deterministic mid-publication witness; the live service never passes one. */
  readonly afterPrepare?: (observed: { readonly prepPath: string; readonly leafPath: string }) => void;
  /** Windows-only real-descriptor proof seam; never passed on other hosts. */
  readonly windowsPrivateProof?: WindowsPublicationProofCallbacks;
}

/**
 * The narrow proof contract the job fixture accepts in place of its POSIX
 * owner-only mode-bit checks (see the fixture's assertWindowsPrivateProof).
 * Every method must consult the object's real security descriptor through
 * the fixed trusted helper; a thrown refusal fails the publication unchanged.
 */
interface WindowsPublicationProofCallbacks {
  protectPreparation(prepPath: string, opened: BigIntStats): void;
  assertPreparationPrivate(prepPath: string, prepared: { readonly dev: bigint; readonly ino: bigint }): void;
  assertCommittedPrivate(
    leafPath: string,
    prepared: { readonly dev: bigint; readonly ino: bigint },
    recordBytes: bigint,
  ): void;
}

/** The publisher-facing callbacks plus the test-side retained-leaf proof. */
interface WindowsPublicationProof extends WindowsPublicationProofCallbacks {
  assertPublishedPrivate(leafPath: string, published: PublishedRecord): void;
}

interface JobFixtureModule {
  readonly readinessLeafName: string;
  readonly completionLeafName: string;
  readonly buildReadinessRecord: (pid: number, port: number) => string;
  readonly parseReadinessRecord: (text: string, expectedStatus?: "ready" | "closed") => ReadinessRecord;
  readonly validateAncestors: (dirPath: string) => boolean;
  readonly validateServiceDir: (serviceDir: string) => string;
  readonly validatePrepDir: (prepDir: string, serviceDir: string) => string;
  readonly publishRecordExclusive: (options: PublishOptions) => PublishedRecord;
}

const fixtureRequire = createRequire(join(process.cwd(), "package.json"));
const providerFixtureModule = fixtureRequire(PROVIDER_FIXTURE) as ProviderFixtureModule;
const jobFixtureModule = fixtureRequire(JOB_FIXTURE) as JobFixtureModule;
const { signalCleanupRefusal } = fixtureRequire(join(process.cwd(), "scripts", "test-scratch-refusal.cjs")) as {
  signalCleanupRefusal(reason?: string): () => void;
};

/** One synthetic successful ShellStart toolResult for the pure selection seam. */
function shellResult(id: string, pid: number, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    role: "toolResult",
    toolName: "ShellStart",
    isError: false,
    details: { event: "started", id, pid },
    content: [],
    ...overrides,
  };
}

interface CardCounts {
  readonly tasks: number | null;
  readonly shells: number | null;
}

/** POSIX single-quote shell quoting for a documented public ShellStart command. */
function shellQuote(value: string): string {
  return `'${value.split("'").join("'\\''")}'`;
}

/** Strict settled-journal inspection; any size change during this read still fails closed. */
function readJournalText(file: string): string {
  jobFixtureModule.validateAncestors(dirname(file));
  const before = lstatSync(file, { bigint: true });
  assert.ok(before.isFile() && !before.isSymbolicLink() && before.size <= BigInt(MAX_PROVIDER_JOURNAL_BYTES),
    "the metadata-only journal is a bounded regular nonsymlink leaf");
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(fd, { bigint: true });
    assert.ok(opened.isFile() && sameLeafIdentity(before, opened), "the journal descriptor matches its admitted identity");
    const bytes = Buffer.alloc(Number(opened.size));
    let offset = 0;
    while (offset < bytes.length) {
      const n = readSync(fd, bytes, offset, bytes.length - offset, offset);
      assert.ok(n > 0, "the journal did not shrink while reading");
      offset += n;
    }
    assert.ok(sameLeafIdentity(opened, lstatSync(file, { bigint: true })), "the journal did not swap or resize while reading");
    return bytes.toString("utf8");
  } finally { closeSync(fd); }
}

/** Same-file identity without size, used only for the append-only active journal. */
function sameLeafObject(a: LeafIdentity, b: LeafIdentity): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

function readJournalBytes(fd: number, size: bigint): Buffer {
  assert.ok(size >= 0n && size <= BigInt(MAX_PROVIDER_JOURNAL_BYTES), "the journal observation stays within its byte bound");
  const bytes = Buffer.alloc(Number(size));
  let offset = 0;
  while (offset < bytes.length) {
    const n = readSync(fd, bytes, offset, bytes.length - offset, offset);
    assert.ok(n > 0, "the journal did not shrink below its observed prefix while reading");
    offset += n;
  }
  return bytes;
}

interface ActiveJournalTestHooks {
  readonly afterInitialRead?: () => void;
  readonly afterConfirmationRead?: () => void;
  readonly afterDescriptorConfirmation?: () => void;
}

/**
 * Active-observation variant for the fixture-owned append-only provider journal.
 * It may accept size growth only on the same regular inode, within the journal
 * bound, and only after byte-comparing the original prefix and a bounded newer
 * snapshot twice. Path swaps, shrinkage, or in-place mutation fail closed.
 * Test hooks make the filesystem races deterministic without changing live reads.
 */
function readActiveJournalText(file: string, hooks?: ActiveJournalTestHooks): string {
  jobFixtureModule.validateAncestors(dirname(file));
  const before = lstatSync(file, { bigint: true });
  assert.ok(before.isFile() && !before.isSymbolicLink(), "the active metadata journal is a regular nonsymlink leaf");
  assert.ok(before.size <= BigInt(MAX_PROVIDER_JOURNAL_BYTES), "the active metadata journal stays within its byte bound");
  let highestObservedSize = before.size;
  const observeSize = (observed: LeafIdentity, description: string): void => {
    assert.ok(observed.size >= highestObservedSize, `${description}: active journal size decreased between observations`);
    assert.ok(observed.size <= BigInt(MAX_PROVIDER_JOURNAL_BYTES), `${description}: active journal exceeds its byte bound`);
    highestObservedSize = observed.size;
  };
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(fd, { bigint: true });
    assert.ok(opened.isFile() && sameLeafObject(before, opened), "the active journal descriptor matches the observed inode");
    observeSize(opened, "descriptor open");

    const initial = readJournalBytes(fd, opened.size);
    hooks?.afterInitialRead?.();

    const descriptorAfterInitial = fstatSync(fd, { bigint: true });
    assert.ok(descriptorAfterInitial.isFile() && sameLeafObject(opened, descriptorAfterInitial),
      "the active journal descriptor kept its inode after the initial read");
    observeSize(descriptorAfterInitial, "descriptor after initial read");
    const pathAfterInitial = lstatSync(file, { bigint: true });
    assert.ok(pathAfterInitial.isFile() && !pathAfterInitial.isSymbolicLink() && sameLeafObject(opened, pathAfterInitial),
      "the active journal path kept its regular inode after the initial read");
    observeSize(pathAfterInitial, "path after initial read");

    // Use the smaller of the paired post-read sizes: both name the same inode,
    // so this is the largest prefix witnessed by both observations without
    // chasing an ongoing writer or polling for quiescence.
    const stableSize = descriptorAfterInitial.size < pathAfterInitial.size
      ? descriptorAfterInitial.size : pathAfterInitial.size;
    const snapshot = readJournalBytes(fd, stableSize);
    assert.deepEqual(snapshot.subarray(0, initial.length), initial,
      "the active journal's original prefix stayed byte-identical across append growth");
    assert.deepEqual(readJournalBytes(fd, stableSize), snapshot,
      "the active journal snapshot stayed byte-identical across its bounded confirmation read");
    hooks?.afterConfirmationRead?.();

    const descriptorAfterConfirmation = fstatSync(fd, { bigint: true });
    assert.ok(descriptorAfterConfirmation.isFile() && sameLeafObject(opened, descriptorAfterConfirmation),
      "the active journal descriptor kept its inode through confirmation");
    observeSize(descriptorAfterConfirmation, "descriptor after confirmation");
    hooks?.afterDescriptorConfirmation?.();
    const pathAfterConfirmation = lstatSync(file, { bigint: true });
    assert.ok(pathAfterConfirmation.isFile() && !pathAfterConfirmation.isSymbolicLink()
      && sameLeafObject(opened, pathAfterConfirmation), "the active journal path kept its regular inode through confirmation");
    observeSize(pathAfterConfirmation, "path after confirmation");
    return snapshot.toString("utf8");
  } finally { closeSync(fd); }
}

/** Active watcher observations use the append-aware reader; incomplete tails stay unadmitted. */
function readJsonl(file: string, hooks?: ActiveJournalTestHooks): Array<Record<string, unknown>> {
  const text = readActiveJournalText(file, hooks);
  const lines = text.split("\n");
  if (!text.endsWith("\n")) lines.pop(); // an incomplete append is not an admitted event
  return lines.filter((line) => line.trim()).map((line) => {
    assert.ok(Buffer.byteLength(line) <= 4096, "each metadata event is bounded");
    const record: unknown = JSON.parse(line);
    assert.ok(record !== null && typeof record === "object" && !Array.isArray(record), "metadata event is a plain record");
    return record as Record<string, unknown>;
  });
}

/** The one complete native card whose rendered title belongs to `label`. */
function cardFor(text: string, label: string): RosterCardEntry | undefined {
  const matches = rosterCards(text, SIDEBAR_COLUMNS).filter((card) => rosterTitleMatches(card.title, label));
  return matches.length === 1 ? matches[0] : undefined;
}

/** Honest counts from the card's own background row; undefined when unrendered. */
function cardCounts(text: string, label: string): CardCounts | undefined {
  const card = cardFor(text, label);
  if (!card) return undefined;
  const match = BACKGROUND_PATTERN.exec(card.background);
  if (!match) return undefined;
  return {
    tasks: match[1] === "unknown" ? null : Number(match[1]),
    shells: match[2] === "unknown" ? null : Number(match[2]),
  };
}

/** True only for the honest task count the acceptance tolerates: known 0 or unknown. */
function honestTaskCount(counts: CardCounts): boolean {
  return counts.tasks === null || counts.tasks === 0;
}

/**
 * Issue #697 failure-only diagnostics for the post-ShellList known-zero shell
 * assertion. Instrumentation only: the assertion itself is the original strict
 * `assert.equal(cardCounts(sample, ROW_LABEL)?.shells, 0, message)` over ONE
 * canonical frame sample, with the same extraction, actual, and expected. Only
 * when that exact comparison fails is a bounded fact line appended to the
 * original message, built from the same sample with the canonical roster
 * helpers. It never reads another frame, waits, or flushes, never carries raw
 * sidebar/native/activity/footer text or exception text, and any diagnostic
 * failure degrades to a fixed `unavailable` label instead of replacing the
 * original assertion failure.
 */
const SHELL_SAMPLE_MESSAGE_MAX_CHARS = 1024;
const SHELL_SAMPLE_ROW_TOKEN_LIMIT = 16;
const SHELL_SAMPLE_UNAVAILABLE = "unavailable";

/** Existing public driver counters captured before the list prompt. */
interface ShellSampleCounters {
  readonly frameRevision: number;
  readonly outputRevision: number;
}

/** Passive existing driver facts read in the same synchronous tick as the sample. */
interface ShellSampleObservation extends ShellSampleCounters {
  readonly redrawState: string;
  readonly exited: boolean;
}

/** A safely bounded numeric fact; anything else is a fixed label. */
function boundedSampleNumber(value: unknown): string {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) return "?";
  if (value < 0) return "neg";
  return value > 999_999 ? ">999999" : String(value);
}

/** A signed bounded delta between two counter readings. */
function boundedSampleDelta(observed: unknown, baseline: unknown): string {
  if (typeof observed !== "number" || typeof baseline !== "number"
    || !Number.isSafeInteger(observed) || !Number.isSafeInteger(baseline)) return "?";
  const delta = observed - baseline;
  if (delta < 0) return "neg";
  return delta > 999_999 ? "+>999999" : `+${delta}`;
}

/**
 * Fixed row-shape token for one SGR-stripped sidebar pane row (never its text):
 * `_` blank, `H` roster header, `a` activity-indented, `S`/`U` selected or
 * unselected marker rows suffixed `b` (count row this test's own pattern reads),
 * `g` (other `bg tasks` row), or `m` (other marker row), `L` a row whose
 * rendered title matches the label, and `t` any other unindented text.
 */
function sidebarRowShapeToken(line: string, label: string): string {
  const trimmed = line.trimEnd();
  if (trimmed.length === 0) return "_";
  if (/^\s*Sessions \(\d+\)\s*$/u.test(line)) return "H";
  if (line.startsWith("    ")) return "a";
  const marker = line.startsWith("> ") ? "S" : line.startsWith("  ") ? "U" : undefined;
  if (marker !== undefined) {
    const body = trimmed.slice(2);
    if (BACKGROUND_PATTERN.test(body)) return `${marker}b`;
    return `${marker}${body.startsWith("bg tasks ") ? "g" : "m"}`;
  }
  return renderedTitleMatches(trimmed, label) ? "L" : "t";
}

/** Up to SHELL_SAMPLE_ROW_TOKEN_LIMIT run-length row-shape tokens from the roster header on. */
function sidebarRowShapeTokens(text: string, label: string): string {
  const pane = sidebarPaneLines(text, SIDEBAR_COLUMNS);
  const offset = /^\s*Sessions \(\d+\)\s*$/u.test(pane[0] ?? "") ? 0 : 1;
  const runs: Array<{ token: string; count: number }> = [];
  for (const line of pane.slice(offset)) {
    const token = sidebarRowShapeToken(line, label);
    const last = runs[runs.length - 1];
    if (last !== undefined && last.token === token) last.count += 1;
    else runs.push({ token, count: 1 });
  }
  const shown = runs.slice(0, SHELL_SAMPLE_ROW_TOKEN_LIMIT)
    .map((run) => (run.count > 1 ? `${run.token}*${boundedSampleNumber(run.count)}` : run.token));
  const more = runs.length > SHELL_SAMPLE_ROW_TOKEN_LIMIT ? `,+${boundedSampleNumber(runs.length - SHELL_SAMPLE_ROW_TOKEN_LIMIT)}` : "";
  return `[${shown.join(",")}${more}]`;
}

/** Fixed classification of one sample, using the same canonical extraction as the assertion. */
function shellSampleFacts(text: string, label: string): string {
  const parsed = parseRosterFrame(text, SIDEBAR_COLUMNS);
  const cards = rosterCards(text, SIDEBAR_COLUMNS);
  const matches = cards.filter((card) => rosterTitleMatches(card.title, label));
  const counts = cardCounts(text, label);
  let outcome: string;
  let bgRow = "none";
  if (!parsed.complete) outcome = "incomplete";
  else if (matches.length === 0) outcome = "missing";
  else if (matches.length > 1) outcome = "duplicate";
  else if (counts === undefined) {
    outcome = "unparseable-bg";
    const background = matches[0]!.background;
    bgRow = background.endsWith("...") ? "clipped" : background.includes("N/A") ? "N/A" : "other";
  } else if (counts.shells === null) outcome = "shells-unknown";
  else if (counts.shells !== 0) outcome = "nonzero";
  else outcome = "known-zero";
  const shells = counts === undefined ? "undefined" : counts.shells === null ? "unknown" : boundedSampleNumber(counts.shells);
  return `outcome=${outcome} bgRow=${bgRow} shells=${shells} roster=${parsed.complete ? "complete" : "incomplete"}`
    + ` headerValid=${parsed.count !== undefined} count=${parsed.count === undefined ? "none" : boundedSampleNumber(parsed.count)}`
    + ` entryEnd=${boundedSampleNumber(parsed.entryEnd)} cards=${boundedSampleNumber(cards.length)}`
    + ` titleMatches=${boundedSampleNumber(matches.length)}`;
}

/** Same-sample passive counter facts; a throwing or malformed read is a fixed label. */
function shellSampleCounterFacts(baseline: ShellSampleCounters, observe: () => ShellSampleObservation): string {
  let observed: ShellSampleObservation;
  try { observed = observe(); } catch { return `counters=${SHELL_SAMPLE_UNAVAILABLE}`; }
  const redraw = observed.redrawState === "clear" || observed.redrawState === "held" || observed.redrawState === "unavailable"
    ? observed.redrawState : "?";
  return `frameRev=${boundedSampleNumber(observed.frameRevision)}(${boundedSampleDelta(observed.frameRevision, baseline.frameRevision)})`
    + ` outputRev=${boundedSampleNumber(observed.outputRevision)}(${boundedSampleDelta(observed.outputRevision, baseline.outputRevision)})`
    + ` redraw=${redraw} exited=${observed.exited === true ? "true" : observed.exited === false ? "false" : "?"}`;
}

/** Original message plus the bounded failure-only diagnostic, never longer than the cap. */
function withShellSampleDiagnostic(
  message: string,
  text: string,
  label: string,
  baseline: ShellSampleCounters,
  observe: () => ShellSampleObservation,
): string {
  const section = (build: () => string, name: string): string => {
    try { return build(); } catch { return `${name}=${SHELL_SAMPLE_UNAVAILABLE}`; }
  };
  const diagnostic = `[#697 single-sample diagnostic] ${section(() => shellSampleFacts(text, label), "facts")}`
    + ` ${section(() => shellSampleCounterFacts(baseline, observe), "counters")}`
    + ` rows=${section(() => sidebarRowShapeTokens(text, label), "rows")}`;
  const budget = SHELL_SAMPLE_MESSAGE_MAX_CHARS - message.length - 1;
  if (budget <= 0) return message;
  return `${message} ${diagnostic.length <= budget ? diagnostic : diagnostic.slice(0, budget)}`;
}

/**
 * The original strict known-zero assertion over one already-taken canonical
 * sample. `observe` is invoked only on failure, synchronously before the
 * assertion throws, so its passive counters belong to the same sample.
 */
function assertKnownZeroShellSample(
  sample: string,
  message: string,
  baseline: ShellSampleCounters,
  observe: () => ShellSampleObservation,
): void {
  const shells = cardCounts(sample, ROW_LABEL)?.shells;
  assert.equal(shells, 0, Object.is(shells, 0)
    ? message
    : withShellSampleDiagnostic(message, sample, ROW_LABEL, baseline, observe));
}

/**
 * Issue #697 test-observation fence for the post-ShellList strict assertion.
 *
 * A deterministic real-TerminalSurface control in this file shows that one
 * outer frame can be read between an erased status row and its redraw suffix
 * (complete 0 -> incomplete/no extractable card -> complete 0). That control is
 * SYNTHETIC mechanism evidence only: it is not a native reproduction and not
 * proof of the historical CI failure's cause.
 *
 * The fence waits ONCE, through the driver's existing event-driven frame wait
 * and its unchanged single EVENT_TIMEOUT_MS deadline, for a structurally
 * complete post-list observation: the scripted list turn's response marker plus
 * a canonical `parseRosterFrame(...).complete` roster. Readiness never depends
 * on the shell or task count, the owned card's multiplicity, or count
 * extraction, so a complete response-bearing frame with a nonzero, unknown,
 * N/A, clipped, missing, or duplicate owned card is the captured snapshot and
 * reaches the ORIGINAL strict known-zero assertion, which fails even if a later
 * frame would show 0. The eligible text and its passive counters are captured
 * inside the predicate (the same synchronous tick) and never re-sampled after
 * the await. A deadline, owned PTY exit, or predicate failure fails closed with
 * a bounded fixed-label message; the driver's raw frame/exception text is
 * deliberately dropped.
 */
const POST_LIST_RESPONSE_MARKER = "probe service listed";
const POST_LIST_FENCE_DESCRIPTION =
  "the list turn renders a complete response-bearing roster frame before the strict known-zero shell assertion";

/** The existing driver capabilities the fence uses; nothing else is read. */
interface PostListFrameSource {
  /** The driver's own event-driven frame wait with its default single deadline. */
  waitFrame(predicate: (text: string) => boolean, description: string): Promise<void>;
  /** Passive owned outer PTY exit fact. */
  exited(): boolean;
  /** Passive diagnostic counters, read only inside the predicate for an eligible frame. */
  observe(): ShellSampleObservation;
}

/** The one eligible snapshot: its text and its same-tick passive counters. */
interface PostListFrame {
  readonly text: string;
  readonly observe: () => ShellSampleObservation;
}

/** Structural post-list readiness only: response marker plus a canonical complete roster. */
function postListFrameEligible(text: string): boolean {
  return text.includes(POST_LIST_RESPONSE_MARKER) && parseRosterFrame(text, SIDEBAR_COLUMNS).complete;
}

/** Bounded fixed-label fence failure context from the last evaluated frame only. */
function postListFenceFailure(reason: string, evaluations: number, last: string | undefined): string {
  const section = (build: () => string, name: string): string => {
    try { return build(); } catch { return `${name}=${SHELL_SAMPLE_UNAVAILABLE}`; }
  };
  const lastFacts = last === undefined
    ? "last=none"
    : `marker=${section(() => (last.includes(POST_LIST_RESPONSE_MARKER) ? "present" : "absent"), "marker")}`
      + ` ${section(() => shellSampleFacts(last, ROW_LABEL), "facts")}`
      + ` rows=${section(() => sidebarRowShapeTokens(last, ROW_LABEL), "rows")}`;
  const message = `${POST_LIST_FENCE_DESCRIPTION}: no eligible frame [#697 post-list fence] reason=${reason}`
    + ` evaluations=${boundedSampleNumber(evaluations)} ${lastFacts}`;
  return message.length <= SHELL_SAMPLE_MESSAGE_MAX_CHARS ? message : message.slice(0, SHELL_SAMPLE_MESSAGE_MAX_CHARS);
}

async function awaitCompletePostListFrame(source: PostListFrameSource): Promise<PostListFrame> {
  let eligible: PostListFrame | undefined;
  let evaluations = 0;
  let last: string | undefined;
  let predicateFailed = false;
  try {
    await source.waitFrame((text) => {
      if (eligible !== undefined) return true; // the first eligible snapshot is never replaced
      evaluations += 1;
      last = text;
      try {
        if (source.exited() || !postListFrameEligible(text)) return false;
      } catch (error) {
        predicateFailed = true;
        throw error; // the shared wait core turns this into its own generic failure
      }
      let observation: ShellSampleObservation | undefined;
      try { observation = source.observe(); } catch { observation = undefined; }
      eligible = {
        text,
        observe: () => {
          if (observation === undefined) throw new Error(SHELL_SAMPLE_UNAVAILABLE);
          return observation;
        },
      };
      return true;
    }, POST_LIST_FENCE_DESCRIPTION);
  } catch {
    // The driver's rejection carries the raw full frame; it is never forwarded.
    let exited: boolean | undefined;
    try { exited = source.exited(); } catch { exited = undefined; }
    const reason = exited === true ? "exited" : predicateFailed ? "predicate-error" : exited === false ? "not-ready" : "unavailable";
    throw new Error(postListFenceFailure(reason, evaluations, last));
  }
  if (eligible === undefined) throw new Error(postListFenceFailure("unresolved", evaluations, last));
  return eligible;
}

/** The sidebar pane footer text after a complete roster extent; undefined when incomplete. */
function sidebarFooterText(text: string): string | undefined {
  const parsed = parseRosterFrame(text, SIDEBAR_COLUMNS);
  if (!parsed.complete) return undefined;
  const pane = sidebarPaneLines(text, SIDEBAR_COLUMNS);
  const offset = /^\s*Sessions \(\d+\)\s*$/u.test(pane[0] ?? "") ? 0 : 1;
  return pane.slice(offset + 1 + parsed.entryEnd)
    .filter((line) => line.trim().length > 0)
    .join(" ")
    .replace(/\s+/gu, " ").trim();
}

/**
 * Complete post-activation frame witness for the exact owned row: the owner
 * header, the activated native card selected in a complete single-card roster,
 * and the Main-focused sidebar footer with no stale sidebar-only hints. A
 * stale header-only or mixed-footer frame never establishes ownership.
 */
function activatedRowFrame(text: string): boolean {
  if (frameHeader(text) !== ROW_LABEL) return false;
  const parsed = parseRosterFrame(text, SIDEBAR_COLUMNS);
  if (!parsed.complete || parsed.count !== 1) return false;
  const card = selectedRosterCard(text, SIDEBAR_COLUMNS);
  if (card === undefined || !rosterTitleMatches(card.title, ROW_LABEL)) return false;
  const footer = sidebarFooterText(text);
  if (footer === undefined) return false;
  if (footer !== "F8 toggle | enter open | esc hide q quit") return false;
  return mainFocusedFooter(text);
}

/** Complete Main-focused footer: every owner hint, no stale sidebar-only hint. */
function mainFocusedFooter(text: string): boolean {
  const footer = sidebarFooterText(text);
  if (footer === undefined) return false;
  for (const hint of MAIN_FOOTER_HINTS) {
    if (!footer.includes(hint)) return false;
  }
  for (const stale of SIDEBAR_ONLY_FOOTER_HINTS) {
    if (footer.includes(stale)) return false;
  }
  return true;
}

/**
 * Complete sidebar-focused footer witness for the current roster count: every
 * hint of the renderer's sidebar-focus set, including the final `alt+right
 * main` hint and `space expand` for a non-empty roster. A partial or mixed
 * footer never establishes sidebar ownership.
 */
function sidebarFocusedFooter(text: string): boolean {
  const parsed = parseRosterFrame(text, SIDEBAR_COLUMNS);
  if (!parsed.complete) return false;
  const footer = sidebarFooterText(text);
  if (footer === undefined) return false;
  for (const hint of SIDEBAR_FOCUSED_HINTS) {
    if (!footer.includes(hint)) return false;
  }
  if ((parsed.count ?? 0) > 0 && !footer.includes("space expand")) return false;
  return true;
}

/**
 * Complete owned-row frame after a successful New creation or host rename:
 * the active child's owner header, the complete single-card roster with that
 * card selected, and a COMPLETE focus footer — Main-focused right after a New
 * completion or sidebar-focused after an Edit completion. A partial or mixed
 * footer never establishes ownership.
 */
function sidebarOwnedFrame(text: string, expectedTitle: string): boolean {
  if (!renderedTitleMatches(frameHeader(text), expectedTitle)) return false;
  const parsed = parseRosterFrame(text, SIDEBAR_COLUMNS);
  if (!parsed.complete || parsed.count !== 1) return false;
  const card = selectedRosterCard(text, SIDEBAR_COLUMNS);
  if (card === undefined || !rosterTitleMatches(card.title, expectedTitle)) return false;
  return mainFocusedFooter(text) || sidebarFocusedFooter(text);
}

/** One stat observation of a leaf; the identity fields identify the file. */
interface LeafIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
}

/**
 * Pure identity contract: two observations identify the same unchanged leaf
 * only when dev/ino/size all agree — a swap changes the inode, growth or
 * shrinkage changes the size.
 */
function sameLeafIdentity(a: LeafIdentity, b: LeafIdentity): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size;
}

interface ReadinessInspection {
  readonly record: ReadinessRecord;
  readonly bytes: Buffer;
  readonly dev: bigint;
  readonly ino: bigint;
}

/**
 * Bounded descriptor-based read-only inspection of the readiness leaf. Every
 * observation is identity-checked against the others so a swap is detected at
 * each step: the observed path (lstat), the opened descriptor (fstat), and the
 * post-read pathname (lstat) must all be the same regular nonsymlink file at
 * the same size; the admitted ancestors are revalidated first; and a second
 * read through the same descriptor rejects an in-place content change. The
 * content must parse to the exact bounded pid/port/status record. A symlink,
 * swap, over-limit size, or malformed record fails closed; the leaf itself is
 * never modified or removed. Point-in-time checks only — no atomic
 * containment claim.
 */
function inspectReadinessLeaf(
  leafPath: string,
  expectedStatus: "ready" | "closed" = "ready",
  afterInitialRead?: () => void,
): ReadinessInspection {
  jobFixtureModule.validateAncestors(dirname(leafPath)); // revalidate admitted ancestors
  const observed = lstatSync(leafPath, { bigint: true });
  assert.ok(observed.isFile() && !observed.isSymbolicLink(), "the readiness leaf is a regular nonsymlink file");
  // A regular-file observation can be swapped for a FIFO before opening.
  // Never block before the descriptor type and identity checks can reject it:
  // O_NONBLOCK leaves regular-file reads unchanged, while a FIFO opens without
  // waiting for a writer and is refused by the fstat regular-file check.
  const fd = openSync(leafPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stats = fstatSync(fd, { bigint: true });
    assert.ok(stats.isFile(), "the opened readiness descriptor is a regular file");
    assert.ok(sameLeafIdentity(observed, stats), "the descriptor matches the observed leaf (no swap at open)");
    assert.ok(stats.size <= BigInt(MAX_READINESS_LEAF_BYTES), "the readiness leaf stays within its byte bound");
    const readAll = (): Buffer => {
      const chunks: Buffer[] = [];
      let offset = 0n;
      while (offset < stats.size) {
        const remaining = stats.size - offset;
        const chunk = Buffer.alloc(remaining < 4_096n ? Number(remaining) : 4_096);
        const bytesRead = readSync(fd, chunk, 0, chunk.length, Number(offset));
        if (bytesRead === 0) throw new Error("the readiness leaf shrank below its observed size (swap)");
        chunks.push(chunk.subarray(0, bytesRead));
        offset += BigInt(bytesRead);
      }
      return Buffer.concat(chunks);
    };
    const bytes = readAll();
    afterInitialRead?.(); // deterministic mutation seam for the strict-leaf regression test only
    // The pathname must still identify the same file at the same size after
    // the read: a swap or growth in between is rejected.
    const after = lstatSync(leafPath, { bigint: true });
    assert.ok(sameLeafIdentity(stats, after), "the readiness leaf was not swapped or resized while reading");
    // A second read through the same descriptor rejects an in-place content
    // change (same inode and size, different bytes).
    assert.deepEqual(readAll(), bytes, "the readiness leaf content did not change while reading");
    const record = jobFixtureModule.parseReadinessRecord(bytes.toString("utf8"), expectedStatus);
    return { record, bytes, dev: stats.dev, ino: stats.ino };
  } finally {
    closeSync(fd);
  }
}

/**
 * Bounded containment witness for the confined service directory: this
 * lifecycle-leaf architecture admits only the expected regular nonsymlink
 * ready/closed files for the current phase — and nothing else. Unexpected entries,
 * symlinks, and nested trees are refused rather than traversed; the file
 * count and aggregate bytes stay within their bounds (BigInt stats).
 * Point-in-time only — no atomic containment claim against later swaps.
 */
function inspectServiceDir(dirPath: string, expectedNames = [jobFixtureModule.readinessLeafName]): void {
  const handle = opendirSync(dirPath);
  try {
    let files = 0;
    let totalBytes = 0n;
    for (;;) {
      const entry = handle.readSync();
      if (entry === null) break;
      assert.ok(files < MAX_SERVICE_DIR_ENTRIES, "the confined service directory stays within its file bound");
      const stats = lstatSync(join(dirPath, entry.name), { bigint: true });
      assert.ok(!stats.isSymbolicLink(), `the service directory entry ${entry.name} is not a symlink`);
      assert.ok(stats.isFile(), `the service directory entry ${entry.name} is a regular file, never a nested tree`);
      assert.ok(expectedNames.includes(entry.name),
        "the confined service directory holds only admitted bounded lifecycle leaves");
      files += 1;
      totalBytes += stats.size;
    }
    assert.equal(files, expectedNames.length, "the confined service directory holds exactly the admitted lifecycle leaves");
    assert.ok(totalBytes <= BigInt(MAX_SERVICE_DIR_BYTES), "the confined service directory stays within its aggregate byte bound");
  } finally {
    handle.close();
  }
}

/**
 * Exact directory-entry names of one fixture directory, for the
 * no-intermediate-name publication witness. Read-only: this never removes or
 * creates anything.
 */
function listLeafNames(dirPath: string): string[] {
  const handle = opendirSync(dirPath);
  try {
    const names: string[] = [];
    for (;;) {
      const entry = handle.readSync();
      if (entry === null) break;
      names.push(entry.name);
    }
    return names.sort();
  } finally {
    handle.close();
  }
}

/** The single retained preparation leaf name for one lifecycle leaf. */
function prepPathOf(prepDir: string, leafName: string): string {
  const names = listLeafNames(prepDir).filter((name) => name.startsWith(leafName));
  assert.equal(names.length, 1, "exactly one retained preparation leaf is expected here");
  return join(prepDir, names[0]);
}

/**
 * Witness for the publisher's private preparation directory: once a record is
 * committed it keeps no leftover preparation leaf, and nothing in it is a
 * symlink. This witness never deletes anything itself — an uncertain
 * preparation leaf would be retained by the publisher and is reported here
 * rather than removed.
 */
function assertNoPrepLeaves(dirPath: string): void {
  const handle = opendirSync(dirPath);
  try {
    let entries = 0;
    for (;;) {
      const entry = handle.readSync();
      if (entry === null) break;
      assert.ok(entries < MAX_SERVICE_DIR_ENTRIES, "the private preparation directory stays within its file bound");
      const stats = lstatSync(join(dirPath, entry.name), { bigint: true });
      assert.ok(!stats.isSymbolicLink(), `the preparation entry ${entry.name} is not a symlink`);
      entries += 1;
    }
    assert.equal(entries, 0, "the private preparation directory retains no leftover preparation leaves");
  } finally {
    handle.close();
  }
}

/** One bounded loopback client connection to the owned job service. */
function connectOnce(port: number, timeoutMs: number): Promise<{ pid: number; port: number; served: number }> {
  return new Promise((resolve, reject) => {
    const socket: Socket = connect({ host: "127.0.0.1", port });
    let buffer = "";
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (error?: Error, value?: { pid: number; port: number; served: number }): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try { socket.destroy(); } catch { /* this test-owned client socket only */ }
      if (error) reject(error);
      else resolve(value!);
    };
    timer = setTimeout(() => finish(new Error("the owned job service did not answer before its deadline")), timeoutMs);
    socket.setEncoding("utf8");
    socket.on("data", (chunk: Buffer) => {
      if (Buffer.byteLength(buffer) + Buffer.byteLength(chunk) > 4096) { finish(new Error("service answer exceeded its bound")); return; }
      buffer += chunk.toString("utf8");
    });
    socket.on("error", (error) => finish(new Error(`the owned job service connection failed: ${error.message}`)));
    socket.on("end", () => {
      let parsed: { pid?: unknown; port?: unknown; served?: unknown };
      try {
        parsed = JSON.parse(buffer.trim()) as { pid?: unknown; port?: unknown; served?: unknown };
      } catch {
        finish(new Error("the owned job service answer was not bounded JSON"));
        return;
      }
      if (!Number.isSafeInteger(parsed.pid) || (parsed.pid as number) <= 0
        || !Number.isSafeInteger(parsed.port) || (parsed.port as number) < 1 || (parsed.port as number) > 65_535
        || !Number.isSafeInteger(parsed.served) || (parsed.served as number) < 1 || (parsed.served as number) > 64) {
        finish(new Error("the owned job service answered without a bounded pid/port/served triple"));
        return;
      }
      finish(undefined, { pid: parsed.pid as number, port: parsed.port as number, served: parsed.served as number });
    });
  });
}

interface CaseState {
  scratch: string;
  driver?: MainPtyDriver;
  closeProviderWatch?: () => void;
  /** True only after every scenario assertion, including exit/restore. */
  assertionsCompleted?: boolean;
}

function registerCaseCleanup(t: { after(fn: () => Promise<void>): void }, state: CaseState): void {
  t.after(async () => {
    let cleanup: CleanupOutcome | undefined;
    if (state.driver) {
      const driver = state.driver;
      if (!state.assertionsCompleted) {
        // Only original, already-associated owners are eligible for cleanup.
        // Never use helpers that stop every observer before uncertain exits settle.
        let owners: OwnedSession[] = [];
        try { owners = driver.ownedSessions(); } catch { /* preserve uncertain associations */ }
        for (const owner of owners) {
          if (!owner.exitWatcher.observedExit) {
            try { await driver.closeNativeNormally(owner); } catch { /* original owner remains observed */ }
          }
        }
        try {
          if (driver.cleanupStatus().childrenExited && !driver.cleanupStatus().hostExited) await driver.finishHostNormally();
        } catch { /* no restoration claim from failed normal cleanup */ }
        if (!driver.cleanupStatus().hostExited) {
          try { await driver.stopOwnedOuterPty(); } catch { /* only original retained outer handle */ }
        }
        for (const owner of owners) {
          try { await owner.exitWatcher.waitForExit(3000); } catch { /* retain unsettled original observer */ }
        }
      }
      cleanup = driver.cleanupStatus();
      if (cleanup.childrenExited && cleanup.hostExited) {
        await driver.stopNativeExitWatchers();
        driver.dispose();
      } // otherwise retain subscriptions/surface/original observers, without adoption
    }
    const cleanupConfirmed = cleanup?.childrenExited === true
      && cleanup.shutdownEventsObserved
      && cleanup.gracefulHostExit
      && !cleanup.forced;
    // This scenario retains every readiness/state witness on success and
    // failure: no filesystem deletion or compatibility cleanup call is made,
    // and root creation alone never authorizes recursive removal.
    const status = cleanup
      ? `childrenExited=${cleanup.childrenExited} shutdownEvents=${cleanup.shutdownEventsObserved} hostExited=${cleanup.hostExited} gracefulHostExit=${cleanup.gracefulHostExit} forced=${cleanup.forced}`
      : "cleanup status unavailable";
    process.stderr.write(`retained owned Main scratch ${state.scratch}; assertionsCompleted=${state.assertionsCompleted === true}; cleanupConfirmed=${cleanupConfirmed}; ${status}\n`);
    if (!state.driver || (cleanup?.childrenExited && cleanup.hostExited)) {
      try { state.closeProviderWatch?.(); } catch { /* settled fixture-state watcher only */ }
    }
  });
}

function assertOriginalEnvironmentAdmissible(env: NodeJS.ProcessEnv): void {
  for (const name of Object.keys(env)) {
    const upper = name.toUpperCase();
    if (upper === "PI_REVIEW_GATE_RUNTIME_ROLE" || upper === "PI_REVIEW_GATE_EXECUTOR_TOOL_CATALOG") {
      throw new Error(`native background-count acceptance refuses a role/catalog marker: ${name}`);
    }
  }
}

/**
 * The real, unmodified Windows artifact policy bound into the narrow
 * publication proof the job fixture seam accepts. Nothing here fabricates or
 * approximates evidence: each call reads or installs the object's actual
 * security descriptor through the fixed trusted helper, and any refusal
 * throws straight out of the publication. Only Windows builds this; POSIX
 * keeps every mode-bit assertion and the raw mkdtemp scratch root unchanged.
 */
function createWindowsPublicationProof(): WindowsPublicationProof {
  const policy = createPeerStatePermissionPolicy();
  const { protectCreatedArtifactFile, assertPrivateArtifactFile } = policy;
  if (typeof protectCreatedArtifactFile !== "function"
    || typeof assertPrivateArtifactFile !== "function") {
    throw new Error("the Windows publication proof requires the real Windows artifact policy");
  }
  return {
    // The exclusively created leaf is still empty here: protection lands on
    // the exact created identity before the publisher writes its first byte,
    // and the post-protection proof is what lets the write happen at all.
    protectPreparation(prepPath, opened) {
      const identity = { dev: opened.dev, ino: opened.ino };
      protectCreatedArtifactFile(prepPath, identity);
      assertPrivateArtifactFile(prepPath, identity);
    },
    // Each pre-commit owner-only check re-proves the exact original prepared
    // identity from the real descriptor instead of trusting a mode bit.
    assertPreparationPrivate(prepPath, prepared) {
      assertPrivateArtifactFile(prepPath, { dev: prepared.dev, ino: prepared.ino });
    },
    // Both names still link the one committed inode here, so the proof is the
    // real descriptor read of the leaf itself, bracketed by exact lstat
    // type, identity, two-link, and complete-size witnesses on both sides.
    assertCommittedPrivate(leafPath, prepared, recordBytes) {
      const exactTwoLinkLeaf = (stage: string): void => {
        const now = lstatSync(leafPath, { bigint: true });
        assert.ok(now.isFile() && !now.isSymbolicLink(), `the committed leaf is a regular nonsymlink file ${stage}`);
        assert.equal(now.dev, prepared.dev, `the committed leaf stays on the prepared device ${stage}`);
        assert.equal(now.ino, prepared.ino, `the committed leaf stays the prepared inode ${stage}`);
        assert.equal(now.nlink, 2n, `the committed leaf still carries both names ${stage}`);
        assert.equal(now.size, recordBytes, `the committed leaf carries the complete record ${stage}`);
      };
      exactTwoLinkLeaf("before the real descriptor proof");
      const observed = inspectPeerStateAcl(leafPath);
      assert.ok(observed !== null, "the committed leaf yields real security-descriptor evidence");
      assert.equal(verifyPrivateAclEvidence(observed.evidence, observed.currentSid, "file"), true,
        "the committed leaf carries a genuine private DACL read from its own security descriptor");
      exactTwoLinkLeaf("after the real descriptor proof");
    },
    // Once the publisher has removed its preparation name, the retained leaf
    // carries exactly one name again and is proven as that exact published
    // artifact — the Windows stand-in for the retained 0600 mode witness.
    assertPublishedPrivate(leafPath, published) {
      const now = lstatSync(leafPath, { bigint: true });
      assert.ok(now.isFile() && !now.isSymbolicLink(), "the retained published leaf is a regular nonsymlink file");
      assert.equal(now.dev, published.dev, "the retained published leaf stays on the published device");
      assert.equal(now.ino, published.ino, "the retained published leaf stays the published inode");
      assert.equal(now.nlink, 1n, "the preparation name is gone: the retained leaf carries exactly one name");
      assert.equal(now.size, published.size, "the retained published leaf carries the complete record");
      assertPrivateArtifactFile(leafPath, { dev: published.dev, ino: published.ino });
    },
  };
}

/**
 * The publication fixtures' scratch root. POSIX keeps the raw mkdtemp root
 * unchanged; Windows establishes the root through the real artifact policy so
 * the fixture's service and preparation directories inherit a proven private
 * DACL rather than whatever the shared temp directory grants. The root's
 * lifecycle is otherwise exactly the existing one: created here, retained
 * after the case either way.
 */
function createPublicationScratchRoot(prefix: string): string {
  const tmpParent = realpathSync(tmpdir()); // canonical parent (macOS /var is a symlink)
  jobFixtureModule.validateAncestors(tmpParent);
  if (process.platform === "win32") {
    const policy = createPeerStatePermissionPolicy();
    const createPrivateArtifactDirectory = policy.createPrivateArtifactDirectory;
    if (typeof createPrivateArtifactDirectory !== "function") {
      throw new Error("the Windows publication root requires the real Windows artifact policy");
    }
    return createPrivateArtifactDirectory(join(tmpParent, prefix)).path;
  }
  return mkdtempSync(join(tmpParent, prefix));
}

/** The Windows well-known NULL SID: a fixed placeholder with no real
 * account behind it — never Everyone, Users, or any logon-capable principal. */
const NULL_SID = "S-1-0-0";

/**
 * Windows only: loosens one disposable preparation leaf this test's own
 * publication just created, so the real private proof must refuse it. The
 * loosening is one explicit allow write-data (WD, numeric 2) ACE for the inert
 * NULL SID, applied through the fixed system `icacls.exe` to that leaf only, so
 * no real principal gains any access. The same single-name inode is re-proven
 * around the grant, the leaf must start genuinely private, and the descriptor
 * read back must differ by exactly that ACE, which alone makes the real policy
 * classify it as `unsafe-permissions`. Nothing is restored: the refused
 * publication removes this leaf through its own identity-guarded cleanup.
 */
function loosenWindowsPreparationLeaf(prepPath: string): void {
  const systemRoot = process.env.SystemRoot ?? process.env.WINDIR;
  assert.ok(systemRoot !== undefined && systemRoot !== "", "SystemRoot is available on Windows");
  const identity = (): { dev: bigint; ino: bigint; size: bigint } => {
    const now = lstatSync(prepPath, { bigint: true });
    assert.ok(now.isFile() && !now.isSymbolicLink(), "the loosened preparation is a regular nonsymlink file");
    assert.equal(now.nlink, 1n, "the loosened preparation carries only its own name");
    return { dev: now.dev, ino: now.ino, size: now.size };
  };
  const baseline = identity();
  const before = inspectPeerStateAcl(prepPath);
  assert.ok(before !== null, "the preparation yields real security-descriptor evidence");
  assert.equal(classifyPrivateAclEvidence(before.evidence, before.currentSid, "file"), null,
    "the preparation starts genuinely private under the real native policy");
  assert.equal(before.evidence.aces.some((ace) => ace.sid === NULL_SID), false,
    "the original preparation descriptor carries no NULL SID");
  execFileSync(join(systemRoot, "System32", "icacls.exe"), [prepPath, "/grant", `*${NULL_SID}:(WD)`],
    { stdio: "ignore", timeout: 30_000, windowsHide: true });
  assert.deepEqual(identity(), baseline, "the grant landed on the same prepared inode and left its size unchanged");
  const granted = inspectPeerStateAcl(prepPath);
  assert.ok(granted !== null, "the loosened preparation yields real security-descriptor evidence");
  assert.deepEqual(granted.evidence.aces.filter((ace) => ace.sid === NULL_SID),
    [{ sid: NULL_SID, aceType: "allow", rights: 2, inherit: 0, propagate: 0, inherited: false }],
    "the grant is one non-inheriting explicit allow write-data ACE");
  // The policy reconciles the raw DACL counts with the enumerated ACEs, so the
  // one proven allow ACE leaves both counts along with the list.
  const withoutGrant = {
    ...granted.evidence,
    aces: granted.evidence.aces.filter((ace) => ace.sid !== NULL_SID),
    daclAceCount: granted.evidence.daclAceCount - 1,
    daclAllowCount: granted.evidence.daclAllowCount - 1,
  };
  assert.deepEqual(withoutGrant, before.evidence, "the NULL SID ACE is the only descriptor change");
  assert.equal(classifyPrivateAclEvidence(withoutGrant, granted.currentSid, "file"), null,
    "the NULL SID ACE is the only thing that makes the preparation unsafe");
  assert.equal(classifyPrivateAclEvidence(granted.evidence, granted.currentSid, "file"), "unsafe-permissions",
    "the real native policy classifies the loosened preparation as unsafe permissions");
}

test("native background counts refuses original role/catalog aliases without fixture mutation", () => {
  assert.doesNotThrow(() => assertOriginalEnvironmentAdmissible({ NODE_OPTIONS: "--trace-warnings" }));
  for (const name of [
    "PI_REVIEW_GATE_RUNTIME_ROLE",
    "pi_review_gate_runtime_role",
    "Pi_Review_Gate_Runtime_Role",
    "PI_REVIEW_GATE_EXECUTOR_TOOL_CATALOG",
    "pi_review_gate_executor_tool_catalog",
    "Pi_Review_Gate_Executor_Tool_Catalog",
  ]) {
    for (const value of ["", "executor"]) {
      assert.throws(() => assertOriginalEnvironmentAdmissible({ [name]: value }), /role\/catalog marker/u);
    }
  }
});

test("real native Main reports one owned shell 0 to 1 to 0 in a single card and releases it through an exact-handle ShellStop", {
  timeout: TEST_TIMEOUT_MS,
}, async (t) => {
  assertOriginalEnvironmentAdmissible(process.env);
  const runtime: RuntimePin | undefined = resolveRuntimePin(t);
  if (!runtime) return;

  const scratch = createOwnedScratchRoot();
  const state: CaseState = { scratch };
  registerCaseCleanup(t, state);

  const workspace = makeWorkspace(scratch, "workspace-bg");
  // Existing shared native-agent fixture with gate tools launch-active; the
  // production config default is unchanged.
  const nativeAgentDir = makeNativeAgentRoot(scratch, { deferredPiTools: false });
  const editorTarget = join(workspace, "editor-target");
  mkdirSync(editorTarget, { mode: 0o700 });
  const observerFile = join(scratch, "observer", "native-main.jsonl");
  const editorLog = createEditorLog(scratch);
  const editor = createEditorExecutable(scratch, editorTarget, editorLog);
  const candidate = compileAndStageCandidate(scratch);

  // The scripted provider's own state (turn script + generic handle/status journal).
  const stateDir = join(scratch, "fixture-state");
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const providerJournalFile = join(stateDir, "provider-journal.jsonl");
  // Exclusively pre-create the fixture's private journal as an inert 0600 leaf
  // so the fixture only ever appends to a test-owned file. It is retained on
  // both success and failure; the evidence stays bounded to bounded metadata.
  writeFileSync(providerJournalFile, "", { flag: "wx", mode: 0o600 });

  // The one service leg is a short directory inside the owned scratch root's
  // confined temporary leg. The job binds a 127.0.0.1 loopback TCP listener
  // (no filesystem socket leaf) and creates its single readiness leaf here.
  // Its private preparation directory is a sibling this test establishes: the
  // complete record bytes land there first, so the final record directory never
  // sees an intermediate name and never holds an unwritten leaf.
  const serviceDir = join(scratch, "tmp", "bg-service");
  mkdirSync(serviceDir, { recursive: true, mode: 0o700 });
  const prepDir = join(scratch, "tmp", "bg-service-prep");
  mkdirSync(prepDir, { recursive: true, mode: 0o700 });
  const readyPath = join(serviceDir, jobFixtureModule.readinessLeafName);
  const completionPath = join(serviceDir, jobFixtureModule.completionLeafName);
  assert.equal(existsSync(readyPath), false, "the owned job's readiness leaf does not pre-exist");
  // Point-in-time containment and the fixture's own path-safety contract.
  assert.ok(realpathSync(serviceDir).startsWith(`${scratch}${sep}`),
    "the confined service directory stays under the owned scratch root");
  assert.doesNotThrow(() => jobFixtureModule.validateServiceDir(serviceDir),
    "the fixture's own path-safety contract admits the confined service directory");
  assert.ok(realpathSync(prepDir).startsWith(`${scratch}${sep}`),
    "the private preparation directory stays under the same owned scratch root");
  assert.doesNotThrow(() => jobFixtureModule.validatePrepDir(prepDir, serviceDir),
    "the fixture's own preparation contract admits the caller-established private directory");
  assert.deepEqual(listLeafNames(prepDir), [], "the private preparation directory starts empty");

  // The model's ShellStart command is a plain documented platform-shell command:
  // the trusted canonical regular nonsymlink Node executable plus the canonical
  // tracked fixture. No shell substitution, probe binary, sleep, or timer.
  const nodeExecutable = realpathSync(process.execPath);
  assert.ok(lstatSync(nodeExecutable).isFile(), "the trusted Node executable is a canonical regular nonsymlink file");
  const jobFixturePath = realpathSync(JOB_FIXTURE);
  assert.ok(lstatSync(jobFixturePath).isFile(), "the tracked background-count job fixture is a regular nonsymlink file");
  const command = `${shellQuote(nodeExecutable)} ${shellQuote(jobFixturePath)}`;
  writeFileSync(join(stateDir, "turn-script.json"), JSON.stringify({
    steps: [
      // Run 1: start the real service job and end the turn with the job live.
      {
        toolCalls: [{
          toolName: "ShellStart",
          arguments: { command, label: JOB_LABEL, wake_on: { exit: false } },
        }],
      },
      { text: "probe service started" },
      // Run 2 (driven by the test host's own stop prompt): read the exact
      // ShellStart handle from context and stop that exact job.
      { stopStartedShell: true },
      { text: "probe service stop requested" },
      // Run 3 (driven by the test host's own list prompt): public ShellList
      // corroboration of the exact settled job's status.
      { toolCalls: [{ toolName: "ShellList", arguments: {} }] },
      { text: "probe service listed" },
    ],
  }), { flag: "wx", mode: 0o600 });

  const startEnv = makeRuntimeEnvironment(scratch, runtime, editor, observerFile, editorLog, "", nativeAgentDir);
  startEnv.PRG_FIXTURE_AGENT_DIR = runtime.agentDir;
  startEnv.PRG_FIXTURE_STATE_DIR = stateDir;
  startEnv.PRG_FIXTURE_JOURNAL_SHELL_STATUS = "1";
  startEnv.PRG_BG_COUNT_JOB_SERVICE_DIR = serviceDir;
  startEnv.PRG_BG_COUNT_JOB_PREP_DIR = prepDir;
  assert.deepEqual(Object.keys(startEnv).filter((name) => /(?:API_KEY|ACCESS_TOKEN|AUTH_TOKEN|PASSWORD)/i.test(name)), [],
    "the synthetic native child environment contains no external credentials");

  // THIS test's only argv override: retain offline/no-context/no-theme and the
  // observer/provider extensions, and replace the shared `--no-tools` token
  // with the authoritative builtin exclusion so the gate's own tools stay
  // registered. The existing default argv is untouched.
  const args = [
    "--offline",
    "--no-context-files",
    "--no-themes",
    "--exclude-tools",
    EXCLUDED_BUILTIN_TOOLS.join(","),
    "--extension",
    OBSERVER_FIXTURE,
    "--extension",
    PROVIDER_FIXTURE,
  ];
  assert.equal(args.includes("--no-tools"), false, "the new acceptance replaces only the --no-tools token");

  const driver = await MainPtyDriver.start({
    ptyModule: runtime.pty,
    scratchRoot: scratch,
    candidate,
    runtime,
    observerFile,
    editor,
    editorLog,
    editorValue: "",
    args,
    env: startEnv,
  });
  state.driver = driver;

  const assertLatestGeometry = (where: string): void => {
    assert.equal(driver.surface.frame().cols, OUTER_COLS, `${where}: latest outer geometry cols`);
    assert.equal(driver.surface.frame().rows, OUTER_ROWS, `${where}: latest outer geometry rows`);
  };

  // Complete initial welcome witness: the canonical header, a complete
  // count-0 roster, and the COMPLETE sidebar-focused footer (including the
  // final alt+right main hint) — never a partial Welcome/New/Quit substring
  // inference.
  await driver.waitFrame((text) => frameHeader(text) === "Session host"
    && parseRosterFrame(text, SIDEBAR_COLUMNS).complete
    && parseRosterFrame(text, SIDEBAR_COLUMNS).count === 0
    && sidebarFocusedFooter(text),
    "fresh real Main completely paints its canonical header, count-0 roster, and complete sidebar-focused footer before the first key");
  assertLatestGeometry("fresh welcome");

  const session: OwnedSession = await driver.createNativeSession(workspace);
  assert.equal(session.record.displayName, "(no messages)", "the fresh native conversation uses Pi's real no-messages fallback");
  // Complete post-creation frame guard before any further input: the shared
  // harness may return on a selected-card predicate while the footer repaint
  // is still in flight.
  await driver.waitFrame((text) => sidebarOwnedFrame(text, "(no messages)"),
    "creation completes with its full header/native-surface/roster/footer witness before any further input");
  assertLatestGeometry("post-creation");
  await driver.renameNativeSession(session, ROW_LABEL);
  assert.equal(session.currentName, ROW_LABEL, "the exact short row label is persisted through the real host Edit form");
  // Complete post-rename frame guard before any further input.
  await driver.waitFrame((text) => sidebarOwnedFrame(text, ROW_LABEL),
    "rename completes with its full header/native-surface/roster/footer witness before any further input");
  assertLatestGeometry("post-rename");
  assert.equal(session.record.tty, true, "the native child owns a real PTY");
  assert.deepEqual(session.record.credentialLikeEnvironmentNames, [],
    "the native process inherited no credential-like environment variables");

  // Positive registry availability: ShellStart/ShellStop/ShellList must be
  // launch-active, and the withheld builtin names must be absent. Nothing is
  // inferred from the absence of a failure.
  const activeTools = session.record.activeTools;
  assert.ok(Array.isArray(activeTools), "the child's real getActiveTools() observation was recorded");
  for (const name of REQUIRED_NATIVE_TOOLS) {
    assert.ok(activeTools!.includes(name), `the real native tool registry has ${name} launch-active`);
  }
  for (const name of EXCLUDED_BUILTIN_TOOLS) {
    assert.equal(activeTools!.includes(name), false, `the replacement restriction keeps builtin ${name} out of the active set`);
  }

  // The real provider auto-selects its scripted model on session start; wait for
  // that observed selection before submitting any turn.
  const providerSignal = new ChangeSignal();
  const providerWatch = fsWatch(stateDir, (_event, filename) => {
    if (filename === null || filename.toString() === "provider-journal.jsonl") providerSignal.notify();
  });
  state.closeProviderWatch = () => providerWatch.close();
  const waitForProvider = (predicate: (records: Array<Record<string, unknown>>) => boolean, description: string): Promise<void> =>
    // The scripted provider journal is a durable file appended by the native
    // child, and this dedicated signal's only live trigger is its directory
    // `fs.watch`, so readiness uses the shared durable recheck with the same
    // predicate, deadline, and description.
    providerSignal.waitForRecheck(() => predicate(readJsonl(providerJournalFile)), EVENT_TIMEOUT_MS, description);
  await waitForProvider((records) => records.some((record) => record.event === "auto_model_selected"),
    "the scripted provider auto-selects its model in the real native child");

  const settledCount = (): number => driver.records()
    .filter((record) => record.type === "agent_settled" && record.pid === session.record.pid).length;
  const toolCallCount = (name: string): number => driver.records()
    .filter((record) => record.type === "tool_call" && record.toolName === name && record.pid === session.record.pid).length;
  const waitForSettled = (before: number, description: string): Promise<unknown> => driver.waitForRecords(
    (records) => records.filter((record) => record.type === "agent_settled" && record.pid === session.record.pid).length > before,
    description,
  );

  // 1. Known zero before any job exists, in the exact owned row's complete card.
  await driver.waitFrame((text) => {
    const counts = cardCounts(text, ROW_LABEL);
    return counts !== undefined && counts.shells === 0 && honestTaskCount(counts);
  }, "the exact owned row publishes a complete card with a known zero shell count before any job starts");
  const beforeCounts = cardCounts(driver.currentText(), ROW_LABEL);
  assert.ok(beforeCounts && beforeCounts.shells === 0, "the pre-job shell count is an observed known 0, never inferred");

  // Watch the confined service directory BEFORE the job can start so its
  // readiness leaf arrives as a real filesystem event rather than a poll.
  const readySignal = new ChangeSignal();
  const serviceWatch = fsWatch(serviceDir, () => { readySignal.notify(); });
  try {
    await driver.activateRoster(ROW_LABEL);
    // Complete activation witness: the latest outer geometry, the owner
    // header, the activated native card selected in a complete roster, and the
    // Main-focused footer with no stale sidebar-only hints. A stale
    // header-only or mixed-footer frame never establishes ownership.
    await driver.waitFrame((text) => activatedRowFrame(text)
      && hasFullWidthNativeEditorRule(text, OUTER_COLS - SIDEBAR_COLUMNS - 1),
      "activation completes with its full current-width native editor and owner/footer witness");
    assertLatestGeometry("post-activation");

    const beforeStart = settledCount();
    await driver.writeAndWait(PROMPT_START, (text) => text.includes(PROMPT_START),
      "the start prompt is typed into the real native editor");
    await driver.writeKeys(KEYS.enter, "the start prompt is submitted to the real native child");

    // The model's real ShellStart tool call runs the tracked fixture; the row
    // must report exactly one live owned shell while that job is up.
    await driver.waitFrame((text) => {
      const counts = cardCounts(text, ROW_LABEL);
      return counts !== undefined && counts.shells === 1 && honestTaskCount(counts);
    }, "the exact owned row reports exactly one live owned shell while the real service job runs");
    assert.equal(cardCounts(driver.currentText(), ROW_LABEL)?.shells, 1,
      "shells is a known 1 only while the real job is live");
    assert.ok(toolCallCount("ShellStart") >= 1,
      "the real native child dispatched the public ShellStart tool call that owns the live shell");

    // 2. Genuine service corroboration: wait for the listener's own readiness
    // event, inspect the leaf through a bounded readonly descriptor, then make
    // one real bounded loopback client connection and read its answer.
    // The same `existsSync` predicate, the same EVENT_TIMEOUT_MS deadline, and the
    // same `fs.watch` fast path, on the shared durable-readiness core: a leaf the
    // job created but whose watcher event never arrived is still observed, while a
    // leaf that never appears still fails the original deadline. Everything after
    // this wait - the bounded leaf inspection, pid/port checks, the real loopback
    // connection, and the exact-handle ShellStop settlement - is unchanged.
    await waitForDurableReadyLeaf(readySignal, readyPath, EVENT_TIMEOUT_MS,
      "the owned job listener publishes its readiness leaf");
    const initialInspection = inspectReadinessLeaf(readyPath);
    const readiness = initialInspection.record;
    assert.ok(Number.isSafeInteger(readiness.pid) && readiness.pid > 0,
      "the readiness leaf carries the job's own bounded pid");
    assert.ok(Number.isSafeInteger(readiness.port) && readiness.port >= 1 && readiness.port <= 65_535,
      "the readiness leaf carries a bounded loopback port");
    inspectServiceDir(serviceDir);
    const answer = await connectOnce(readiness.port, EVENT_TIMEOUT_MS);
    assert.equal(answer.served, 1, "the owned job service answered the one real client connection");
    assert.equal(answer.pid, readiness.pid,
      "the listener really served from the pid its own readiness leaf published");
    assert.equal(answer.port, readiness.port,
      "the listener really served on the port its own readiness leaf published");
    // Preparation cleanup is asserted only after a synchronization point that
    // proves the publisher returned from its synchronous publication block: the
    // real listener answered this client connection, which it can only do after
    // publication (and its own preparation cleanup) completed. Never race the
    // live producer by reading the preparation directory right after the leaf
    // pathname appeared.
    assertNoPrepLeaves(prepDir);

    await waitForSettled(beforeStart, "the first scripted ShellStart turn settles with the job still live");
    await driver.waitFrame((text) => activatedRowFrame(text)
      && hasFullWidthNativeEditorRule(text, OUTER_COLS - SIDEBAR_COLUMNS - 1) && text.includes("probe service started"),
      "the start turn fully restores the current native editor and owner/footer before the stop prompt");
    assert.equal(processIsAlive(session.record.pid), true, "the native child stays live across the background start turn");

    // 3. Stop through the exact returned handle only.
    const beforeStop = settledCount();
    await driver.writeAndWait(PROMPT_STOP, (text) => text.includes(PROMPT_STOP),
      "the stop prompt is typed into the real native editor");
    await driver.writeKeys(KEYS.enter, "the stop prompt is submitted to the real native child");
    // The provider appends several metadata events during this turn. Its real
    // settlement fences those writes before the strict identity/size-checked
    // journal read; never relax that reader to admit a changing file.
    await waitForSettled(beforeStop, "the exact-handle stop turn settles");
    await waitForProvider((records) => records.some((record) => record.event === "shell_handle_selected"),
      "the opt-in provider step read the exact ShellStart result and issued ShellStop");
    const handleRecord = readJsonl(providerJournalFile).find((record) => record.event === "shell_handle_selected");
    assert.ok(handleRecord, "the exact handle selection is journaled");
    assert.match(String(handleRecord.handle ?? ""), HANDLE_PATTERN,
      "the selected handle is the exact bounded public job id returned by ShellStart");
    assert.ok(Number.isSafeInteger(handleRecord.pid) && (handleRecord.pid as number) > 0,
      "the selected handle carries the exact bounded numeric pid from the ShellStart result");
    const handle = String(handleRecord.handle);
    assert.ok(toolCallCount("ShellStop") >= 1,
      "the real native child dispatched the public ShellStop tool call for the exact handle");

    // The ShellStop acknowledgement is NOT settlement: wait for the row's own
    // shell count to return to a known zero.
    await driver.waitFrame((text) => {
      const counts = cardCounts(text, ROW_LABEL);
      return counts !== undefined && counts.shells === 0 && honestTaskCount(counts);
    }, "the exact owned row returns to a known zero shell count after the real stop");
    assert.equal(cardCounts(driver.currentText(), ROW_LABEL)?.shells, 0,
      "the settled shell count is a known 0, not a 'stopping' acknowledgement");
    // Readiness retention is NOT shutdown/completion evidence. Require a new
    // exclusive bounded record emitted only AFTER the original listener's close
    // callback succeeds. This proves real service-handle completion, not a
    // kernel exit/code claim for an adopted service PID. Public shell `done`
    // after SIGTERM can map a signalled wrapper's null exit code to zero.
    // The same `existsSync`-shaped leaf fact, the same EVENT_TIMEOUT_MS bound, and
    // the same description, on the shared durable-leaf core: the completion leaf
    // is a durable file whose only live trigger is the service-directory
    // `fs.watch`, so a missed notification cannot strand an already-created leaf.
    // Everything after this wait (bounded leaf inspection, pid/port identity, and
    // the retained readiness-leaf checks) is unchanged.
    await waitForDurableReadyLeaf(readySignal, completionPath, EVENT_TIMEOUT_MS,
      "the original owned service listener positively closes before completion evidence is published");
    const completed = inspectReadinessLeaf(completionPath, "closed");
    assert.equal(completed.record.pid, readiness.pid, "completion belongs to the same original service binding");
    assert.equal(completed.record.port, readiness.port, "completion belongs to the exact original listener");
    inspectServiceDir(serviceDir, [jobFixtureModule.readinessLeafName, jobFixtureModule.completionLeafName]);
    assert.equal(existsSync(readyPath), true, "the gracefully stopped job retained its readiness leaf");
    const retained = inspectReadinessLeaf(readyPath);
    assert.deepEqual(retained.bytes, initialInspection.bytes,
      "the retained readiness leaf is byte-identical after the normal stop");
    assert.equal(retained.dev, initialInspection.dev, "the retained readiness leaf keeps its device identity (no recreation)");
    assert.equal(retained.ino, initialInspection.ino, "the retained readiness leaf keeps its inode identity (no swap)");
    assert.equal(processIsAlive(session.record.pid), true, "stopping the job never stops the owning native child");

    // 4. Corroborate the exact job's completion through a public ShellList
    // result: only the extension's confirmed settlement reports `done`.
    await driver.waitFrame((text) => activatedRowFrame(text)
      && hasFullWidthNativeEditorRule(text, OUTER_COLS - SIDEBAR_COLUMNS - 1) && text.includes("probe service stop requested"),
      "the stop turn restores the complete native editor before the list prompt");
    const beforeList = settledCount();
    // #697 diagnostics only: passive existing counters before the list prompt.
    const listPromptBaseline: ShellSampleCounters = {
      frameRevision: driver.frameRevision,
      outputRevision: driver.outputRevision,
    };
    await driver.writeAndWait(PROMPT_LIST, (text) => text.includes(PROMPT_LIST),
      "the list prompt is typed into the real native editor");
    await driver.writeKeys(KEYS.enter, "the list prompt is submitted to the real native child");
    // As for Stop, read only after the provider has finished appending this turn.
    await waitForSettled(beforeList, "the list turn settles");
    await waitForProvider((records) => records.some((record) => {
      if (record.event !== "shell_list_status" || !Array.isArray(record.jobs)) return false;
      return (record.jobs as Array<{ id?: unknown; status?: unknown }>)
        .some((job) => job.id === handle && job.status === "done");
    }), "the public ShellList result reports the exact job as done");
    assert.ok(toolCallCount("ShellList") >= 1,
      "the real native child dispatched the public ShellList tool call that corroborated the exact job");
    // #697 observation fence (see awaitCompletePostListFrame): one bounded
    // event-driven wait for a structurally complete response-bearing frame,
    // independent of any count. That one captured snapshot (and its same-tick
    // counters) serves both the unchanged strict assertion and, only on its
    // failure, the bounded diagnostic; the frame is never re-sampled here. The
    // synthetic split-row control motivates this fence; it does not establish
    // the historical cause.
    const listFrame = await awaitCompletePostListFrame({
      waitFrame: (predicate, description) => driver.waitFrame(predicate, description),
      exited: () => driver.exitEvent !== undefined,
      observe: () => ({
        frameRevision: driver.frameRevision,
        outputRevision: driver.outputRevision,
        redrawState: driver.surface.redrawState(),
        exited: driver.exitEvent !== undefined,
      }),
    });
    assertKnownZeroShellSample(listFrame.text,
      "the row's known zero shell count is unchanged after the corroborating ShellList",
      listPromptBaseline, listFrame.observe);
    // Completion-side preparation cleanup is asserted only after the public
    // ShellList `done` settlement for the exact job, which the extension
    // reports only once that job's own settlement finished: the publisher has
    // returned by then, so this witness never races the live producer.
    assertNoPrepLeaves(prepDir);

    // The opted-in journal is metadata-only: no request preview field and no
    // submitted prompt text may appear anywhere in it.
    const journalText = readJournalText(providerJournalFile);
    assert.equal(journalText.includes("lastUserPreview"), false,
      "the opted-in background-count journal carries no user/prompt preview field");
    for (const prompt of [PROMPT_START, PROMPT_STOP, PROMPT_LIST]) {
      assert.equal(journalText.includes(prompt), false,
        "the opted-in background-count journal never captures a submitted prompt");
    }

    // Complete settled-frame guard before native shutdown: the frame still
    // carries its full owner/native/footer witness, not a stale repaint.
    await driver.waitFrame((text) => activatedRowFrame(text)
      && hasFullWidthNativeEditorRule(text, OUTER_COLS - SIDEBAR_COLUMNS - 1) && text.includes("probe service listed"),
      "the settled frame keeps its full-width native editor and complete owner/footer before shutdown");
    assertLatestGeometry("pre-shutdown");

    // Orderly native lifecycle and full outer restoration.
    await driver.closeNativeNormally(session);
    assert.ok(driver.records().some((record) => record.type === "session_shutdown" && record.pid === session.record.pid),
      "the public native session_shutdown lifecycle ran for the owned child");
    const hostExit = await driver.finishHostNormally();
    assert.equal(hostExit.signal ?? 0, 0, "the public Main returned normally after the owned native child had exited");
    state.assertionsCompleted = true;
  } finally {
    serviceWatch.close();
  }
});

test("the opt-in stop step accepts only one explicitly identified successful ShellStart result", () => {
  const started = providerFixtureModule.startedShellResults;
  assert.equal(typeof started, "function",
    "the tracked provider fixture exposes the pure selection seam used by the live step");

  assert.deepEqual(started([shellResult("job7", 4242)]), [{ id: "job7", pid: 4242 }]);

  // Repeated ids with different pids are two separate results, never collapsed
  // into one accepted handle (job ids can repeat after an extension reload).
  assert.equal(started([shellResult("job7", 111), shellResult("job7", 222)]).length, 2,
    "same-id results stay distinct so the step can reject the ambiguity");

  // Distinct ids are equally ambiguous for a single-step selection.
  assert.equal(started([shellResult("job7", 111), shellResult("job8", 222)]).length, 2);

  // The explicit ShellStart tool identity is required provenance.
  assert.deepEqual(started([{ ...shellResult("job7", 111), toolName: undefined }]), []);
  assert.deepEqual(started([{ ...shellResult("job7", 111), toolName: "ShellList" }]), []);
  assert.deepEqual(started([{ ...shellResult("job7", 111), toolName: "shellstart" }]), []);

  // A failed result is never an accepted handle.
  assert.deepEqual(started([{ ...shellResult("job7", 111), isError: true }]), []);

  // Absent error/success metadata is not explicit success and never becomes a
  // handle: only `isError === false` is admitted.
  assert.deepEqual(started([{ ...shellResult("job7", 111), isError: undefined }]), []);

  // A partial result (id with no valid bounded pid) is not a usable handle.
  assert.deepEqual(started([shellResult("job7", 111, { details: { event: "started", id: "job7" } })]), []);

  // The exact documented result text is the only fallback source.
  assert.deepEqual(started([{
    role: "toolResult",
    toolName: "ShellStart",
    isError: false,
    content: [{ type: "text", text: 'Started "probe" as job12 (pid 3456); currently running.' }],
  }]), [{ id: "job12", pid: 3456 }]);

  // A malformed text pid is rejected rather than guessed.
  assert.deepEqual(started([{
    role: "toolResult",
    toolName: "ShellStart",
    isError: false,
    content: [{ type: "text", text: 'Started "probe" as job12 (pid ?); currently running.' }],
  }]), []);

  // The named failure contract: zero results are unavailable, more than one
  // is ambiguous, and exactly one is the exact handle — never a guess.
  const select = providerFixtureModule.selectStopHandle;
  assert.deepEqual(select([shellResult("job7", 4242)]), { handle: { id: "job7", pid: 4242 } });
  assert.deepEqual(select([]), { error: "unavailable" });
  assert.deepEqual(select([{ ...shellResult("job7", 111), isError: undefined }]), { error: "unavailable" });
  assert.deepEqual(select([shellResult("job7", 111), shellResult("job7", 222)]), { error: "ambiguous" });
  assert.deepEqual(select([shellResult("job7", 111), shellResult("job8", 222)]), { error: "ambiguous" });
});

test("ShellList settlement rows require explicit success metadata and fail closed on conflict", () => {
  const rows = providerFixtureModule.shellListStatuses;
  assert.equal(typeof rows, "function",
    "the tracked provider fixture exposes the pure ShellList selection seam used by the live journaling");

  // Explicit success metadata admits the bounded rows.
  assert.deepEqual(rows([{ role: "toolResult", toolName: "ShellList", isError: false, details: { jobs: [{ id: "job1", status: "done" }] } }]),
    [{ id: "job1", status: "done" }]);

  // A failed result contributes no rows: a matching done row can never settle
  // from an unsuccessful ShellList.
  assert.deepEqual(rows([{ role: "toolResult", toolName: "ShellList", isError: true, details: { jobs: [{ id: "job1", status: "done" }] } }]), []);

  // Absent success metadata is ambiguous and contributes no rows.
  assert.deepEqual(rows([{ role: "toolResult", toolName: "ShellList", details: { jobs: [{ id: "job1", status: "done" }] } }]), []);

  // Conflicting provenance across admitted results fails closed for that id.
  assert.deepEqual(rows([
    { role: "toolResult", toolName: "ShellList", isError: false, details: { jobs: [{ id: "job1", status: "running" }] } },
    { role: "toolResult", toolName: "ShellList", isError: false, details: { jobs: [{ id: "job1", status: "done" }] } },
  ]), []);

  // Agreed provenance across admitted results is still the one row.
  assert.deepEqual(rows([
    { role: "toolResult", toolName: "ShellList", isError: false, details: { jobs: [{ id: "job1", status: "done" }] } },
    { role: "toolResult", toolName: "ShellList", isError: false, details: { jobs: [{ id: "job1", status: "done" }] } },
  ]), [{ id: "job1", status: "done" }]);
});

test("the background-count job fixture retains its evidence and exposes bounded pure seams", () => {
  const build = jobFixtureModule.buildReadinessRecord;
  const parse = jobFixtureModule.parseReadinessRecord;

  // Exact bounded record grammar: numeric pid/port plus the generic status.
  assert.deepEqual(parse(build(4242, 31337)), { pid: 4242, port: 31337, status: "ready" });
  const closed = '{"pid":4242,"port":31337,"status":"closed"}';
  assert.deepEqual(parse(closed, "closed"), { pid: 4242, port: 31337, status: "closed" });
  assert.throws(() => parse(closed), /status/u, "completion is never accepted as initial readiness");
  assert.throws(() => parse(build(4242, 31337), "closed"), /status/u, "old readiness is never accepted as completion");

  // Over-limit, malformed, or extra-field records are rejected, never guessed.
  for (const bad of [
    "",
    "not json",
    '{"pid":4242,"port":31337}',                        // missing generic status
    '{"pid":4242,"port":31337,"status":"ready","x":1}', // extra field
    '{"pid":0,"port":31337,"status":"ready"}',          // unbounded pid
    '{"pid":-4,"port":31337,"status":"ready"}',         // negative pid
    '{"pid":4242,"port":0,"status":"ready"}',           // unbounded port
    '{"pid":4242,"port":70000,"status":"ready"}',       // port out of range
    '{"pid":4.5,"port":31337,"status":"ready"}',        // non-integer pid
    '{"pid":4242,"port":31337,"status":"running"}',     // non-generic status
  ]) {
    assert.throws(() => parse(bad), /readiness record/u, `readiness record rejected: ${bad}`);
  }

  // The tracked fixture never removes lifecycle evidence: the readiness and
  // completion leaves it publishes are retained by construction. Its single
  // removal call site targets only a preparation leaf that it positively owns,
  // and no recursive or blanket removal exists anywhere.
  const source = readFileSync(JOB_FIXTURE, "utf8");
  for (const forbidden of ["rmSync", "rmdirSync", "fs.rm(", "fs.unlink(", "fs.rmdir(",
    "unlinkSync(readyPath", "unlinkSync(completionPath", "unlinkSync(leafPath"]) {
    assert.equal(source.includes(forbidden), false, `the job fixture contains no ${forbidden} deletion call`);
  }
  assert.equal((source.match(/unlinkSync\(/g) ?? []).length, 1,
    "the fixture has exactly one removal call site");
  assert.equal(source.includes("fs.unlinkSync(prepPath)"), true,
    "that single removal call targets only the fixture's own preparation leaf path");

  // Both lifecycle leaves go through the atomic exclusive publication seam, and
  // neither is ever written straight to its final pathname (the create-before-
  // write order this change removes).
  for (const leafConstant of ["READINESS_LEAF_NAME", "COMPLETION_LEAF_NAME"]) {
    assert.ok(source.includes(`leafName: ${leafConstant}`),
      `the live service publishes its ${leafConstant} leaf through the atomic exclusive seam`);
  }
  assert.equal(/writeFileSync\((?:readyPath|completionPath)/u.test(source), false,
    "the live service never creates a lifecycle leaf before its bytes land");
});

test("a created-before-written lifecycle leaf is refused by the strict reader, proving the retired publication gap", () => {
  assertOriginalEnvironmentAdmissible(process.env); // guard before any fixture mutation
  const tmpParent = realpathSync(tmpdir()); // canonical parent (macOS /var is a symlink)
  jobFixtureModule.validateAncestors(tmpParent);
  const root = mkdtempSync(join(tmpParent, "prg-bgc-lp-"));
  const dir = join(root, "legacy-publish");
  mkdirSync(dir, { mode: 0o700 });
  const leaf = join(dir, jobFixtureModule.readinessLeafName);
  const text = jobFixtureModule.buildReadinessRecord(4242, 31337);

  // The retired publication order, reproduced deterministically (no timing, no
  // repeat, no polling): the exclusive write creates the final pathname first,
  // so a reader admitted at that instant sees a zero-byte leaf and the actual
  // fixture parser refuses it.
  const fd = openSync(leaf, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  assert.deepEqual(listLeafNames(dir), [jobFixtureModule.readinessLeafName],
    "the retired order exposed the final pathname before any byte landed");
  assert.throws(() => inspectReadinessLeaf(leaf), /readiness record is not bounded JSON/u,
    "a created-but-unwritten leaf is never a complete record");
  assert.equal(lstatSync(leaf, { bigint: true }).size, 0n, "the admitted leaf really was empty at that instant");
  writeSync(fd, text);
  closeSync(fd);
  assert.deepEqual(inspectReadinessLeaf(leaf).record, { pid: 4242, port: 31337, status: "ready" },
    "the same pathname only becomes parsable once its bytes land");
});

test("the fixture publishes each lifecycle leaf only after its complete bytes land outside the record directory", () => {
  assertOriginalEnvironmentAdmissible(process.env); // guard before any fixture mutation
  const root = createPublicationScratchRoot("prg-bgc-pb-");
  const windowsProof = process.platform === "win32" ? createWindowsPublicationProof() : undefined;
  const serviceDir = join(root, "bg-service");
  const prepDir = join(root, "bg-service-prep");
  mkdirSync(serviceDir, { mode: 0o700 });
  mkdirSync(prepDir, { mode: 0o700 });
  const readyPath = join(serviceDir, jobFixtureModule.readinessLeafName);
  const text = jobFixtureModule.buildReadinessRecord(4242, 31337);

  // The mid-publication witness runs inside the actual producer: only the
  // private preparation leaf exists, the final pathname is still absent, and the
  // final record directory holds no intermediate name at all.
  let mid: { leafVisible: boolean; serviceNames: string[]; prepNames: string[] } | undefined;
  const published = jobFixtureModule.publishRecordExclusive({
    serviceDir,
    prepDir,
    leafName: jobFixtureModule.readinessLeafName,
    text,
    windowsPrivateProof: windowsProof,
    afterPrepare: () => {
      mid = {
        leafVisible: existsSync(readyPath),
        serviceNames: listLeafNames(serviceDir),
        prepNames: listLeafNames(prepDir),
      };
      assert.throws(() => inspectReadinessLeaf(readyPath), /no such file/u,
        "no final leaf is visible while the record is still being prepared");
    },
  });
  assert.ok(mid, "the actual producer ran the mid-publication witness");
  assert.equal(mid.leafVisible, false, "the final pathname never appears before its bytes are complete");
  assert.deepEqual(mid.serviceNames, [], "no intermediate name ever appears in the final record directory");
  assert.equal(mid.prepNames.length, 1, "preparation happens on one private leaf outside the record directory");
  assert.ok(mid.prepNames[0].startsWith(jobFixtureModule.readinessLeafName),
    "the private preparation leaf is identifiable as preparation for that lifecycle leaf");

  // The committed final leaf is the prepared inode carrying the exact complete
  // record, with its owner-only mode intact.
  const inspected = inspectReadinessLeaf(readyPath);
  assert.deepEqual(inspected.record, { pid: 4242, port: 31337, status: "ready" });
  assert.equal(inspected.bytes.toString("utf8"), text, "the published bytes are exactly the bounded record");
  assert.equal(inspected.ino, published.ino, "the final leaf is the prepared inode, never a copy");
  assert.equal(inspected.dev, published.dev, "the final leaf stays on the prepared device");
  const committed = lstatSync(readyPath, { bigint: true });
  // On Windows the retained leaf is proven as the exact published artifact
  // through its real security descriptor, after the preparation removal that
  // leaves it with exactly one name; POSIX keeps the unchanged 0600 witness.
  if (windowsProof) windowsProof.assertPublishedPrivate(readyPath, published);
  else assert.equal(Number(committed.mode & 0o777n), 0o600, "the published leaf keeps its owner-only mode");
  assert.equal(committed.size, BigInt(Buffer.byteLength(text, "utf8")), "the published leaf is the complete record");
  assert.equal(published.prepRemoved, true, "the publisher removes only its own positively owned preparation leaf");
  assert.equal(published.prepRetainedReason, undefined, "a positively owned preparation leaf needs no retention reason");
  assertNoPrepLeaves(prepDir);
  assert.deepEqual(listLeafNames(prepDir), [], "the private preparation directory keeps no leftover leaves");
  inspectServiceDir(serviceDir);

  // The completion record is published the same way, and the final record
  // directory still admits exactly the two lifecycle leaves and nothing else.
  const closedText = '{"pid":4242,"port":31337,"status":"closed"}\n';
  const closedPublished = jobFixtureModule.publishRecordExclusive({
    serviceDir,
    prepDir,
    leafName: jobFixtureModule.completionLeafName,
    text: closedText,
    windowsPrivateProof: windowsProof,
  });
  const completed = inspectReadinessLeaf(join(serviceDir, jobFixtureModule.completionLeafName), "closed");
  assert.deepEqual(completed.record, { pid: 4242, port: 31337, status: "closed" });
  assert.equal(closedPublished.prepRemoved, true, "completion preparation is also cleaned up by its owner");
  if (windowsProof) windowsProof.assertPublishedPrivate(join(serviceDir, jobFixtureModule.completionLeafName), closedPublished);
  else assert.equal(Number(lstatSync(join(serviceDir, jobFixtureModule.completionLeafName), { bigint: true }).mode & 0o777n), 0o600,
    "the completion leaf is owner-only too");
  assertNoPrepLeaves(prepDir);
  inspectServiceDir(serviceDir, [jobFixtureModule.readinessLeafName, jobFixtureModule.completionLeafName]);
  assert.deepEqual(listLeafNames(serviceDir),
    [jobFixtureModule.readinessLeafName, jobFixtureModule.completionLeafName].sort(),
    "the final record directory holds exactly the two committed lifecycle leaves");

  // The retained readiness leaf is untouched by the later completion commit.
  const retained = inspectReadinessLeaf(readyPath);
  assert.deepEqual(retained.bytes, inspected.bytes, "a later commit never rewrites the retained readiness leaf");
  assert.equal(retained.ino, inspected.ino, "a later commit never recreates the retained readiness leaf");
});

test("publication refuses existing targets, keeps evidence intact, and only ever removes its own preparation", (t) => {
  assertOriginalEnvironmentAdmissible(process.env); // guard before any fixture mutation
  const root = createPublicationScratchRoot("prg-bgc-nc-");
  const windowsProof = process.platform === "win32" ? createWindowsPublicationProof() : undefined;
  const text = jobFixtureModule.buildReadinessRecord(4242, 31337);
  const pair = (name: string): { serviceDir: string; prepDir: string } => {
    const serviceDir = join(root, `svc-${name}`);
    const prepDir = join(root, `prep-${name}`);
    mkdirSync(serviceDir, { mode: 0o700 });
    mkdirSync(prepDir, { mode: 0o700 });
    return { serviceDir, prepDir };
  };

  // An existing regular leaf is refused and stays byte-, inode-, and mode-identical.
  const kept = pair("existing");
  const existing = join(kept.serviceDir, jobFixtureModule.readinessLeafName);
  writeFileSync(existing, "keepme\n", { flag: "wx", mode: 0o600 });
  const existingBefore = lstatSync(existing, { bigint: true });
  assert.throws(() => jobFixtureModule.publishRecordExclusive({
    serviceDir: kept.serviceDir, prepDir: kept.prepDir, leafName: jobFixtureModule.readinessLeafName, text,
    windowsPrivateProof: windowsProof,
  }), /pre-existing lifecycle leaf/u, "an existing lifecycle leaf is never adopted or overwritten");
  const existingAfter = lstatSync(existing, { bigint: true });
  assert.equal(readFileSync(existing, "utf8"), "keepme\n", "the existing leaf keeps its exact bytes");
  assert.equal(existingAfter.ino, existingBefore.ino, "the existing leaf keeps its inode (no replacement)");
  assert.equal(existingAfter.size, existingBefore.size, "the existing leaf keeps its size");
  assert.equal(Number(existingAfter.mode & 0o777n), Number(existingBefore.mode & 0o777n), "the existing leaf keeps its mode");
  assertNoPrepLeaves(kept.prepDir);
  inspectServiceDir(kept.serviceDir);

  // A pathname that appears between preparation and commit still fails the
  // exclusive link; the interloper keeps its bytes and the publisher gives back
  // only its own preparation leaf.
  const raced = pair("race");
  assert.throws(() => jobFixtureModule.publishRecordExclusive({
    serviceDir: raced.serviceDir,
    prepDir: raced.prepDir,
    leafName: jobFixtureModule.readinessLeafName,
    text,
    windowsPrivateProof: windowsProof,
    afterPrepare: ({ leafPath }) => writeFileSync(leafPath, "interloper\n", { flag: "wx", mode: 0o600 }),
  }), /already exists; no overwrite performed/u, "the exclusive link never overwrites a pathname created in between");
  assert.equal(readFileSync(join(raced.serviceDir, jobFixtureModule.readinessLeafName), "utf8"), "interloper\n",
    "the commit-time existing leaf is not overwritten");
  assertNoPrepLeaves(raced.prepDir);

  // Uncertain ownership is retained, not deleted: a preparation leaf that no
  // longer identifies the publisher's own inode stays exactly as found, and the
  // pre-commit revalidation refuses before the existing interloper is reached.
  const uncertain = pair("uncertain");
  assert.throws(() => jobFixtureModule.publishRecordExclusive({
    serviceDir: uncertain.serviceDir,
    prepDir: uncertain.prepDir,
    leafName: jobFixtureModule.readinessLeafName,
    text,
    windowsPrivateProof: windowsProof,
    afterPrepare: ({ prepPath, leafPath }) => {
      writeFileSync(leafPath, "interloper\n", { flag: "wx", mode: 0o600 });
      renameSync(prepPath, join(uncertain.prepDir, "moved-away-prep"));
      writeFileSync(prepPath, "not-mine\n", { flag: "wx", mode: 0o600 });
    },
  }), /no longer identifies the prepared inode/u, "a replaced preparation leaf is refused before any commit");
  assert.equal(readFileSync(join(uncertain.prepDir, "moved-away-prep"), "utf8"), text,
    "the moved-away preparation leaf keeps its exact bytes as evidence");
  assert.equal(readFileSync(prepPathOf(uncertain.prepDir, jobFixtureModule.readinessLeafName), "utf8"), "not-mine\n",
    "a preparation leaf the publisher no longer owns is retained, never deleted");
  assert.equal(readFileSync(join(uncertain.serviceDir, jobFixtureModule.readinessLeafName), "utf8"), "interloper\n",
    "the retained final leaf is untouched");

  // Preparation outside the record directory is a hard contract, refused before
  // anything at all is created inside the final record directory.
  const confined = pair("confined");
  const inner = join(confined.serviceDir, "prep-inside");
  assert.throws(() => jobFixtureModule.validatePrepDir(inner, confined.serviceDir),
    /outside the confined service directory/u);
  assert.throws(() => jobFixtureModule.validatePrepDir(confined.serviceDir, confined.serviceDir),
    /outside the confined service directory/u);
  assert.throws(() => jobFixtureModule.validatePrepDir("relative-prep", confined.serviceDir), /absolute/u);
  assert.throws(() => jobFixtureModule.validatePrepDir(join(root, "missing-prep"), confined.serviceDir), /not inspectable/u);
  assert.throws(() => jobFixtureModule.publishRecordExclusive({
    serviceDir: confined.serviceDir, prepDir: inner, leafName: jobFixtureModule.readinessLeafName, text,
    windowsPrivateProof: windowsProof,
  }), /outside the confined service directory/u, "publication never prepares inside the final record directory");
  assert.deepEqual(listLeafNames(confined.serviceDir), [], "the refused publication created nothing in the record directory");
  assertNoPrepLeaves(confined.prepDir);

  // A dangling symlink at the final name is refused, never followed, replaced,
  // or had its missing target created.
  // Last on purpose: every link-independent assertion above has already run
  // when a host without the symlink privilege skips this scenario.
  if (!canCreateTestSymlink(t, "file")) return;
  const linked = pair("symlink");
  const danglingTarget = join(linked.serviceDir, "never-created-target");
  symlinkSync(danglingTarget, join(linked.serviceDir, jobFixtureModule.completionLeafName));
  assert.throws(() => jobFixtureModule.publishRecordExclusive({
    serviceDir: linked.serviceDir, prepDir: linked.prepDir, leafName: jobFixtureModule.completionLeafName, text,
    windowsPrivateProof: windowsProof,
  }), /pre-existing lifecycle leaf/u, "a symlinked lifecycle leaf is never adopted or overwritten");
  assert.ok(lstatSync(join(linked.serviceDir, jobFixtureModule.completionLeafName), { bigint: true }).isSymbolicLink(),
    "the symlink stays a symlink: publication never replaces it");
  assert.equal(existsSync(danglingTarget), false, "publication never creates a symlink target to justify the link");
  assertNoPrepLeaves(linked.prepDir);
});

test("the preparation contract refuses every nested name inside the record directory, including '..'-prefixed names", () => {
  assertOriginalEnvironmentAdmissible(process.env); // guard before any fixture mutation
  // Deliberately short witness names: each path below stays inside the fixture's
  // own 120-byte bound, so every case exercises containment rather than the bound.
  const root = createPublicationScratchRoot("prg-bgc-cf-");
  const windowsProof = process.platform === "win32" ? createWindowsPublicationProof() : undefined;
  const serviceDir = join(root, "svc");
  mkdirSync(serviceDir, { mode: 0o700 });
  const outsidePrep = join(root, "..prep-outside");
  mkdirSync(outsidePrep, { mode: 0o700 });
  mkdirSync(join(root, "prep-sibling"), { mode: 0o700 });
  const text = jobFixtureModule.buildReadinessRecord(4242, 31337);

  // Containment is decided on path structure, never on a name shape: an ordinary
  // nested name, the record directory itself, and any nested basename that merely
  // starts with dots (including `..preparation`) all sit INSIDE the final record
  // directory and are refused.
  for (const insideName of ["prep-inside", "..preparation", "...", join("..preparation", "deeper")]) {
    assert.throws(() => jobFixtureModule.validatePrepDir(join(serviceDir, insideName), serviceDir),
      /outside the confined service directory/u, `the nested preparation name ${insideName} stays inside the record directory`);
  }
  assert.throws(() => jobFixtureModule.validatePrepDir(serviceDir, serviceDir),
    /outside the confined service directory/u, "the record directory itself is never a private preparation directory");

  // Only an exact `..` pathname escapes: the parent of the record directory and
  // an outside sibling — even one whose own basename starts with `..` — stay
  // admitted, so the refusal adds no naming restriction of its own.
  assert.doesNotThrow(() => jobFixtureModule.validatePrepDir(join(serviceDir, ".."), serviceDir),
    "the exact parent of the record directory stays outside it");
  assert.doesNotThrow(() => jobFixtureModule.validatePrepDir(join(root, "prep-sibling"), serviceDir),
    "an ordinary outside sibling stays admitted");
  assert.doesNotThrow(() => jobFixtureModule.validatePrepDir(outsidePrep, serviceDir),
    "an outside '..'-prefixed sibling stays admitted");

  // The actual producer refuses a '..'-prefixed preparation name inside the
  // record directory before creating anything there.
  assert.throws(() => jobFixtureModule.publishRecordExclusive({
    serviceDir, prepDir: join(serviceDir, "..preparation"), leafName: jobFixtureModule.readinessLeafName, text,
  }), /outside the confined service directory/u,
  "publication never prepares in a '..'-prefixed name inside the record directory");
  assert.deepEqual(listLeafNames(serviceDir), [], "the refused '..'-prefixed preparation created nothing in the record directory");

  // The same producer still publishes normally through an outside '..'-prefixed
  // preparation directory and cleans up only its own leaf there.
  const published = jobFixtureModule.publishRecordExclusive({
    serviceDir, prepDir: outsidePrep, leafName: jobFixtureModule.readinessLeafName, text,
    windowsPrivateProof: windowsProof,
  });
  assert.equal(published.prepRemoved, true, "publication through an outside '..'-prefixed preparation directory removes its own leaf");
  assert.equal(readFileSync(join(serviceDir, jobFixtureModule.readinessLeafName), "utf8"), text,
    "the committed leaf carries the exact complete record");
  assert.deepEqual(listLeafNames(serviceDir), [jobFixtureModule.readinessLeafName],
    "the final record directory holds exactly the committed lifecycle leaf");
  assertNoPrepLeaves(outsidePrep);
  inspectServiceDir(serviceDir);
});

test("pre-commit preparation revalidation refuses publication without exposing any final record", (t) => {
  assertOriginalEnvironmentAdmissible(process.env); // guard before any fixture mutation
  const root = createPublicationScratchRoot("prg-bgc-pv-");
  const windowsProof = process.platform === "win32" ? createWindowsPublicationProof() : undefined;
  const text = jobFixtureModule.buildReadinessRecord(4242, 31337);
  const pair = (name: string): { serviceDir: string; prepDir: string } => {
    const serviceDir = join(root, `svc-${name}`);
    const prepDir = join(root, `prep-${name}`);
    mkdirSync(serviceDir, { mode: 0o700 });
    mkdirSync(prepDir, { mode: 0o700 });
    return { serviceDir, prepDir };
  };
  // Every refused case must leave the final record directory completely empty:
  // no created-but-unwritten, foreign, or truncated leaf may ever appear there.
  const refusedWithoutFinalRecord = (serviceDir: string, why: string): void => {
    assert.equal(existsSync(join(serviceDir, jobFixtureModule.readinessLeafName)), false,
      `${why}: no final record is exposed`);
    assert.deepEqual(listLeafNames(serviceDir), [], `${why}: the final record directory stays empty`);
  };

  // The preparation pathname is replaced by a foreign file while the final name
  // stays absent: the saved inode never links, and the foreign file is retained.
  const swapped = pair("swap");
  assert.throws(() => jobFixtureModule.publishRecordExclusive({
    serviceDir: swapped.serviceDir,
    prepDir: swapped.prepDir,
    leafName: jobFixtureModule.readinessLeafName,
    text,
    windowsPrivateProof: windowsProof,
    afterPrepare: ({ prepPath }) => {
      renameSync(prepPath, join(swapped.prepDir, "moved-away-prep"));
      writeFileSync(prepPath, "not-mine\n", { flag: "wx", mode: 0o600 });
    },
  }), /no longer identifies the prepared inode/u, "a replaced preparation pathname never commits a foreign inode");
  refusedWithoutFinalRecord(swapped.serviceDir, "replaced preparation");
  assert.equal(readFileSync(prepPathOf(swapped.prepDir, jobFixtureModule.readinessLeafName), "utf8"), "not-mine\n",
    "the foreign leaf sitting at the preparation pathname is retained, never deleted");
  assert.equal(readFileSync(join(swapped.prepDir, "moved-away-prep"), "utf8"), text,
    "the publisher's own moved-away preparation keeps its bytes as evidence");

  // The prepared inode is truncated after its descriptor was verified: the
  // incomplete record is refused before the final pathname can appear.
  const truncated = pair("truncate");
  assert.throws(() => jobFixtureModule.publishRecordExclusive({
    serviceDir: truncated.serviceDir,
    prepDir: truncated.prepDir,
    leafName: jobFixtureModule.readinessLeafName,
    text,
    windowsPrivateProof: windowsProof,
    afterPrepare: ({ prepPath }) => truncateSync(prepPath, 3),
  }), /no longer carries the complete record/u, "a truncated preparation never exposes an incomplete final record");
  refusedWithoutFinalRecord(truncated.serviceDir, "truncated preparation");
  assertNoPrepLeaves(truncated.prepDir);

  // The preparation mode is loosened after verification. A Windows chmod cannot
  // loosen a DACL, so there the same owned leaf gets one inert NULL SID grant
  // and the real artifact policy must refuse it for exactly that reason.
  const loosened = pair("mode");
  let nativeGrantProven = false;
  assert.throws(() => jobFixtureModule.publishRecordExclusive({
    serviceDir: loosened.serviceDir,
    prepDir: loosened.prepDir,
    leafName: jobFixtureModule.readinessLeafName,
    text,
    windowsPrivateProof: windowsProof,
    afterPrepare: ({ prepPath }) => {
      if (!windowsProof) {
        chmodSync(prepPath, 0o644);
        return;
      }
      loosenWindowsPreparationLeaf(prepPath);
      nativeGrantProven = true;
    },
  }), windowsProof ? (error: unknown) => {
    const diagnostic = peerStorageDiagnostic(error);
    if (diagnostic === null) throw error; // not a policy refusal: keep the real failure visible
    assert.deepEqual(diagnostic, { reason: "unsafe-permissions", object: null },
      "the real artifact policy refuses the loosened preparation as unsafe permissions");
    assert.equal(nativeGrantProven, true, "the refusal comes from the revalidation after the proven grant");
    return true;
  } : /no longer owner-only/u, "a loosened preparation mode is refused before the commit");
  refusedWithoutFinalRecord(loosened.serviceDir, "loosened preparation mode");
  assertNoPrepLeaves(loosened.prepDir);

  // A same-size content rewrite of the prepared inode is caught by the byte
  // comparison, not excused as an unchanged size.
  const rewritten = pair("bytes");
  assert.throws(() => jobFixtureModule.publishRecordExclusive({
    serviceDir: rewritten.serviceDir,
    prepDir: rewritten.prepDir,
    leafName: jobFixtureModule.readinessLeafName,
    text,
    windowsPrivateProof: windowsProof,
    afterPrepare: ({ prepPath }) => {
      const prepFd = openSync(prepPath, constants.O_WRONLY);
      try {
        writeSync(prepFd, Buffer.from(" ".repeat(Buffer.byteLength(text, "utf8")), "utf8"));
      } finally {
        closeSync(prepFd);
      }
    },
  }), /bytes are not the published record/u, "a same-size content rewrite is refused before the commit");
  refusedWithoutFinalRecord(rewritten.serviceDir, "rewritten preparation bytes");
  assertNoPrepLeaves(rewritten.prepDir);

  // A replacement real directory at the admitted service-directory pathname is
  // refused by the saved ancestor identities: publication never lands in a
  // directory this publisher was never admitted to.
  // Short pair names here keep the preparation path inside the fixture's own
  // 120-byte bound below the longer Windows private root.
  const swappedDir = pair("dir-swap");
  const retainedDir = join(root, "retained-service");
  const admittedDirBefore = lstatSync(swappedDir.serviceDir, { bigint: true });
  assert.throws(() => jobFixtureModule.publishRecordExclusive({
    serviceDir: swappedDir.serviceDir,
    prepDir: swappedDir.prepDir,
    leafName: jobFixtureModule.readinessLeafName,
    text,
    windowsPrivateProof: windowsProof,
    afterPrepare: () => {
      renameSync(swappedDir.serviceDir, retainedDir);
      mkdirSync(swappedDir.serviceDir, { mode: 0o700 });
    },
  }), /publication directory ancestor changed/u, "a replacement real directory is refused before publication");
  refusedWithoutFinalRecord(swappedDir.serviceDir, "replaced service directory");
  assert.deepEqual(listLeafNames(retainedDir), [], "the original directory remains untouched");
  const admittedDirAfter = lstatSync(retainedDir, { bigint: true });
  assert.equal(admittedDirAfter.ino, admittedDirBefore.ino, "the admitted directory keeps its identity and is never written into");
  assertNoPrepLeaves(swappedDir.prepDir);

  // A replacement real directory at the admitted preparation-directory pathname
  // is refused the same way; the publisher never follows the moved-away
  // directory to delete its own leaf, and the record directory stays empty.
  const swappedPrep = pair("prep-swap");
  const retainedPrepDir = join(root, "retained-prep");
  assert.throws(() => jobFixtureModule.publishRecordExclusive({
    serviceDir: swappedPrep.serviceDir,
    prepDir: swappedPrep.prepDir,
    leafName: jobFixtureModule.readinessLeafName,
    text,
    windowsPrivateProof: windowsProof,
    afterPrepare: () => {
      renameSync(swappedPrep.prepDir, retainedPrepDir);
      mkdirSync(swappedPrep.prepDir, { mode: 0o700 });
    },
  }), /publication directory ancestor changed/u, "a replacement preparation directory is refused before publication");
  refusedWithoutFinalRecord(swappedPrep.serviceDir, "replaced preparation directory");
  assert.equal(listLeafNames(retainedPrepDir).length, 1,
    "the moved-away preparation directory keeps exactly its own preparation leaf");
  assert.equal(readFileSync(prepPathOf(retainedPrepDir, jobFixtureModule.readinessLeafName), "utf8"), text,
    "the moved-away preparation leaf keeps its exact bytes as evidence");
  assertNoPrepLeaves(swappedPrep.prepDir);

  // A clean preparation still commits afterwards: the revalidation is not a
  // blanket refusal, and the record directory ends with exactly the one leaf.
  const clean = pair("clean");
  const committed = jobFixtureModule.publishRecordExclusive({
    serviceDir: clean.serviceDir, prepDir: clean.prepDir, leafName: jobFixtureModule.readinessLeafName, text,
    windowsPrivateProof: windowsProof,
  });
  assert.equal(committed.prepRemoved, true, "a clean preparation commits and cleans up its own leaf");
  assert.deepEqual(listLeafNames(clean.serviceDir), [jobFixtureModule.readinessLeafName],
    "the committed leaf is the only entry in the final record directory");
  assert.equal(readFileSync(join(clean.serviceDir, jobFixtureModule.readinessLeafName), "utf8"), text,
    "the committed leaf carries the exact complete record");
  // On Windows the retained leaf is also proven as the exact published artifact
  // through its real security descriptor, back down to exactly one name.
  if (windowsProof) windowsProof.assertPublishedPrivate(join(clean.serviceDir, jobFixtureModule.readinessLeafName), committed);
  assertNoPrepLeaves(clean.prepDir);

  // A symlink at the preparation pathname is refused on type before any link,
  // without following it or creating its missing target.
  // Last on purpose: every link-independent assertion above has already run
  // when a host without the symlink privilege skips this scenario.
  if (!canCreateTestSymlink(t, "file")) return;
  const linkedPrep = pair("symlink");
  assert.throws(() => jobFixtureModule.publishRecordExclusive({
    serviceDir: linkedPrep.serviceDir,
    prepDir: linkedPrep.prepDir,
    leafName: jobFixtureModule.readinessLeafName,
    text,
    windowsPrivateProof: windowsProof,
    afterPrepare: ({ prepPath }) => {
      renameSync(prepPath, join(linkedPrep.prepDir, "moved-away-prep"));
      symlinkSync(join(linkedPrep.prepDir, "never-created-target"), prepPath);
    },
  }), /no longer identifies a regular nonsymlink file/u, "a symlinked preparation pathname never commits anything");
  refusedWithoutFinalRecord(linkedPrep.serviceDir, "symlinked preparation");
  assert.ok(lstatSync(prepPathOf(linkedPrep.prepDir, jobFixtureModule.readinessLeafName), { bigint: true }).isSymbolicLink(),
    "the foreign symlink at the preparation pathname is retained, never followed or deleted");
  assert.equal(existsSync(join(linkedPrep.prepDir, "never-created-target")), false,
    "the dangling symlink target is never created");
});

test("a throwing preparation seam removes only its own preparation and preserves its own error", () => {
  assertOriginalEnvironmentAdmissible(process.env); // guard before any fixture mutation
  const root = createPublicationScratchRoot("prg-bgc-ht-");
  const windowsProof = process.platform === "win32" ? createWindowsPublicationProof() : undefined;
  const text = jobFixtureModule.buildReadinessRecord(4242, 31337);
  const pair = (name: string): { serviceDir: string; prepDir: string } => {
    const serviceDir = join(root, `svc-${name}`);
    const prepDir = join(root, `prep-${name}`);
    mkdirSync(serviceDir, { mode: 0o700 });
    mkdirSync(prepDir, { mode: 0o700 });
    return { serviceDir, prepDir };
  };

  // A seam that throws while the preparation leaf is still the publisher's own:
  // the seam's exact error object propagates unchanged, no final record appears,
  // and the publisher gives back the preparation leaf it positively owns.
  const ownThrow = pair("own");
  const ownFailure = new Error("the preparation seam failed");
  assert.throws(() => jobFixtureModule.publishRecordExclusive({
    serviceDir: ownThrow.serviceDir,
    prepDir: ownThrow.prepDir,
    leafName: jobFixtureModule.readinessLeafName,
    text,
    windowsPrivateProof: windowsProof,
    afterPrepare: ({ prepPath, leafPath }) => {
      assert.equal(existsSync(leafPath), false, "the final pathname is still absent while the seam runs");
      assert.equal(readFileSync(prepPath, "utf8"), text, "the seam sees the publisher's own complete preparation leaf");
      throw ownFailure;
    },
  }), (error: unknown) => error === ownFailure, "the seam's own error propagates unchanged");
  assert.equal(existsSync(join(ownThrow.serviceDir, jobFixtureModule.readinessLeafName)), false,
    "a throwing seam never exposes a final record");
  assert.deepEqual(listLeafNames(ownThrow.serviceDir), [], "the final record directory stays empty");
  assert.deepEqual(listLeafNames(ownThrow.prepDir), [],
    "the publisher removes the preparation leaf it still positively owns");
  assertNoPrepLeaves(ownThrow.prepDir);

  // A seam that substitutes unknown data at the preparation pathname and then
  // throws: the substituted data is retained rather than deleted, the moved-away
  // preparation keeps its bytes as evidence, and the final record stays absent.
  const unknownThrow = pair("unknown");
  const unknownFailure = new Error("the preparation seam failed after substitution");
  assert.throws(() => jobFixtureModule.publishRecordExclusive({
    serviceDir: unknownThrow.serviceDir,
    prepDir: unknownThrow.prepDir,
    leafName: jobFixtureModule.readinessLeafName,
    text,
    windowsPrivateProof: windowsProof,
    afterPrepare: ({ prepPath }) => {
      renameSync(prepPath, join(unknownThrow.prepDir, "moved-away-prep"));
      writeFileSync(prepPath, "not-mine\n", { flag: "wx", mode: 0o600 });
      throw unknownFailure;
    },
  }), (error: unknown) => error === unknownFailure, "the substitution seam's own error propagates unchanged");
  assert.equal(readFileSync(prepPathOf(unknownThrow.prepDir, jobFixtureModule.readinessLeafName), "utf8"), "not-mine\n",
    "unknown data substituted at the preparation pathname is retained, never deleted");
  assert.equal(readFileSync(join(unknownThrow.prepDir, "moved-away-prep"), "utf8"), text,
    "the publisher's own moved-away preparation keeps its exact bytes as evidence");
  assert.equal(existsSync(join(unknownThrow.serviceDir, jobFixtureModule.readinessLeafName)), false,
    "a throwing substitution seam never exposes a final record");
  assert.deepEqual(listLeafNames(unknownThrow.serviceDir), [], "the final record directory stays empty");
});

test("active provider journal observations admit only byte-stable same-inode append growth", () => {
  assertOriginalEnvironmentAdmissible(process.env); // guard before any fixture mutation
  const tmpParent = realpathSync(tmpdir());
  jobFixtureModule.validateAncestors(tmpParent);
  const root = mkdtempSync(join(tmpParent, "prg-bgc-jn-"));
  const makeJournal = (name: string, contents: string): string => {
    const file = join(root, name);
    writeFileSync(file, contents, { flag: "wx", mode: 0o600 });
    return file;
  };

  // Deterministically append a complete record and an incomplete tail after
  // the first descriptor read. The same inode grows; only complete JSONL lines
  // become events, and the tail remains unadmitted.
  const initial = '{"event":"initial"}\n';
  const journal = makeJournal("append.jsonl", initial);
  const before = lstatSync(journal, { bigint: true });
  const records = readJsonl(journal, { afterInitialRead: () => {
    appendFileSync(journal, '{"event":"appended"}\n{"event":"partial"', { encoding: "utf8" });
  } });
  const after = lstatSync(journal, { bigint: true });
  assert.equal(after.dev, before.dev, "active append growth preserves the original device");
  assert.equal(after.ino, before.ino, "active append growth preserves the original inode");
  assert.ok(after.size > before.size, "the synthetic journal actually grew during the controlled observation");
  assert.deepEqual(records, [{ event: "initial" }, { event: "appended" }],
    "the byte-stable complete-line prefix admits records but not the incomplete appended tail");

  // Replacing the path while the original descriptor remains open is refused.
  const swapped = makeJournal("swapped.jsonl", initial);
  const displaced = join(root, "swapped-original.jsonl");
  assert.throws(() => readJsonl(swapped, { afterInitialRead: () => {
    renameSync(swapped, displaced);
    writeFileSync(swapped, initial, { flag: "wx", mode: 0o600 });
  } }), /path kept its regular inode/u, "a pathname replacement is never treated as append growth");

  // Same-inode truncation is refused even though it is not a pathname swap.
  const shrunk = makeJournal("shrunk.jsonl", initial);
  assert.throws(() => readJsonl(shrunk, { afterInitialRead: () => writeFileSync(shrunk, "") }), /size decreased/u,
    "a same-file truncation cannot be admitted as append growth");

  // A same-size rewrite of the original bytes fails the explicit prefix
  // comparison rather than being excused as journal growth.
  const mutated = makeJournal("mutated.jsonl", initial);
  const replacement = '{"event":"changed"}\n';
  assert.equal(Buffer.byteLength(replacement), Buffer.byteLength(initial), "the mutation keeps the same file size");
  assert.throws(() => readJsonl(mutated, { afterInitialRead: () => writeFileSync(mutated, replacement) }), /original prefix/u,
    "same-inode content mutation is not append growth");

  // Preserve the already confirmed initial prefix while a later descriptor
  // observation sees growth and the following pathname observation sees a
  // same-file truncation back to that prefix. The size high-water mark must
  // reject this witnessed non-append sequence.
  const truncatedAfterGrowth = makeJournal("truncated-after-growth.jsonl", initial);
  assert.throws(() => readJsonl(truncatedAfterGrowth, {
    afterConfirmationRead: () => appendFileSync(truncatedAfterGrowth, "x".repeat(100)),
    afterDescriptorConfirmation: () => truncateSync(truncatedAfterGrowth, Buffer.byteLength(initial)),
  }), /size decreased/u, "a confirmed prefix does not excuse later growth followed by truncation");
  assert.equal(readFileSync(truncatedAfterGrowth, "utf8"), initial,
    "the deterministic truncation preserves the byte-identical confirmed initial prefix");
});

test("readiness leaf inspection fails closed on missing leaves, symlinks, growth, and malformed records", (t) => {
  assertOriginalEnvironmentAdmissible(process.env); // guard before any fixture mutation
  const tmpParent = realpathSync(tmpdir()); // canonical parent (macOS /var is a symlink)
  jobFixtureModule.validateAncestors(tmpParent);
  const root = mkdtempSync(join(tmpParent, "prg-bgc-lf-"));
  const dir = join(root, "leaf-case");
  mkdirSync(dir, { mode: 0o700 });

  // A missing leaf is refused.
  assert.throws(() => inspectReadinessLeaf(join(dir, jobFixtureModule.readinessLeafName)), /no such file/u);

  // A valid leaf is admitted with its bounded bytes and identity.
  const leaf = join(dir, jobFixtureModule.readinessLeafName);
  writeFileSync(leaf, jobFixtureModule.buildReadinessRecord(4242, 31337), { flag: "wx", mode: 0o600 });
  const admitted = inspectReadinessLeaf(leaf);
  assert.deepEqual(admitted.record, { pid: 4242, port: 31337, status: "ready" });

  // Over-limit growth is refused before any content is read.
  const grown = join(dir, "grown.json");
  writeFileSync(grown, "x".repeat(MAX_READINESS_LEAF_BYTES + 1), { flag: "wx", mode: 0o600 });
  assert.throws(() => inspectReadinessLeaf(grown), /byte bound/u);

  // Unlike the active journal, readiness is immutable: deterministic same-file
  // growth between its descriptor read and pathname check must still refuse.
  const immutable = join(dir, "immutable.json");
  writeFileSync(immutable, jobFixtureModule.buildReadinessRecord(4242, 31337), { flag: "wx", mode: 0o600 });
  assert.throws(() => inspectReadinessLeaf(immutable, "ready", () => appendFileSync(immutable, " ")),
    /not swapped or resized/u, "readiness growth remains a hard failure");

  // A FIFO at the leaf path is refused without blocking: the exact inspection
  // open flags return immediately instead of waiting for a writer, and the
  // inspection fails closed on the non-regular path.
  if (process.platform !== "win32") {
    const fifo = join(dir, "fifo-leaf");
    execFileSync("/usr/bin/mkfifo", [fifo], { timeout: 5000, maxBuffer: 4096 }); // actual confined FIFO construction, not a native/probe substitute
    // The exact inspection open flags return immediately on a FIFO instead of
    // blocking for a writer.
    const fifoFd = openSync(fifo, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    closeSync(fifoFd); // this test-owned descriptor only
    assert.throws(() => inspectReadinessLeaf(fifo), /regular nonsymlink file/u);
  }

  // A malformed record is refused even at a regular admitted path shape.
  const malformed = join(dir, "malformed.json");
  writeFileSync(malformed, '{"pid":4242,"port":31337}', { flag: "wx", mode: 0o600 });
  assert.throws(() => inspectReadinessLeaf(malformed), /readiness record/u, "a record without its generic status is refused");

  // The identity contract rejects swaps (different inode) and growth/shrinkage
  // (different size) at the source level.
  const base = { dev: 1n, ino: 2n, size: 3n };
  assert.equal(sameLeafIdentity(base, { ...base }), true);
  assert.equal(sameLeafIdentity(base, { ...base, ino: 9n }), false, "a swapped inode is never the same leaf");
  assert.equal(sameLeafIdentity(base, { ...base, size: 4n }), false, "a grown or shrunken leaf is never the same leaf");

  // A symlinked leaf is refused.
  // Last on purpose: every link-independent assertion above has already run
  // when a host without the symlink privilege skips this scenario.
  if (!canCreateTestSymlink(t, "file")) return;
  const target = join(dir, "target.json");
  writeFileSync(target, jobFixtureModule.buildReadinessRecord(1, 2), { flag: "wx", mode: 0o600 });
  const link = join(dir, "symlink-leaf.json");
  symlinkSync(target, link);
  assert.throws(() => inspectReadinessLeaf(link), /nonsymlink/u);
});

test("scenario frame witnesses reject partial and mixed footers", () => {
  const card = [
    "BGT",
    "> Pi idle | input none",
    "  bg tasks 0 | shells 0",
    "",
    "",
  ];
  const actions = ["  Saved conversations", "  New session", "  Quit host"];
  const mainFooter = ["F8 toggle | enter open | esc hide", "q quit"];
  const sidebarFocusFooter = [
    "F8 toggle | enter open",
    "e edit name | d stop/remove",
    "m move | esc hide | q quit",
    "space expand | alt+right main",
  ];
  const frame = (header: string, footer: string[]): string =>
    [header, ...[" Sessions (1) ", ...card, ...actions, ...footer].map((line, index) =>
      `${line.padEnd(SIDEBAR_COLUMNS)}│${index === 0 ? "Welcome" : ""}`)].join("\n");

  // Complete witnesses are admitted: the Main-focused frame right after a New
  // completion, and the sidebar-focused frame right after an Edit completion.
  assert.equal(sidebarOwnedFrame(frame("BGT", mainFooter), "BGT"), true);
  assert.equal(sidebarOwnedFrame(frame("BGT", sidebarFocusFooter), "BGT"), true);
  assert.equal(activatedRowFrame(frame("BGT", mainFooter)), true);

  // Partial Main footer: a required owner hint is missing.
  assert.equal(sidebarOwnedFrame(frame("BGT", ["F8 toggle | enter open"]), "BGT"), false,
    "a partial Main-focused footer is never complete ownership evidence");
  // Mixed footer: a stale sidebar-only hint in a Main-focused frame.
  assert.equal(sidebarOwnedFrame(frame("BGT", ["F8 toggle | enter open", "esc hide | q quit", "alt+right main"]), "BGT"), false,
    "a stale sidebar-only hint in a Main-focused frame is refused");
  assert.equal(activatedRowFrame(frame("BGT", [...mainFooter, "alt+right main"])), false);

  // Stale header-only inference: the owner header is not the activated row's.
  assert.equal(sidebarOwnedFrame(frame("Session host", mainFooter), "BGT"), false,
    "a stale host header is never the active child's owner header");
  assert.equal(activatedRowFrame(frame("Session host", mainFooter)), false);
});

/** Synthetic #697 controls: the exact original assertion message and comparison. */
const SHELL_SAMPLE_MESSAGE = "the row's known zero shell count is unchanged after the corroborating ShellList";
const SHELL_SAMPLE_CARD = ["BGT", "> Pi idle | input none", "  bg tasks 0 | shells 0", "", ""] as const;
const SHELL_SAMPLE_ACTIONS = ["  Saved conversations", "  New session", "  Quit host"] as const;
const SHELL_SAMPLE_FOOTER = ["F8 toggle | enter open | esc hide", "q quit"] as const;

/** The same composed-frame builder pattern as the footer witness test above. */
function shellSampleFrame(rows: readonly string[], native: readonly string[] = [], header = "BGT"): string {
  return [header, ...rows.map((line, index) => `${line.padEnd(SIDEBAR_COLUMNS)}│${native[index] ?? (index === 0 ? "Welcome" : "")}`)]
    .join("\n");
}

function shellSampleRows(card: readonly string[] = SHELL_SAMPLE_CARD, count = 1, extra: readonly string[] = []): string[] {
  return [` Sessions (${count}) `, ...card, ...SHELL_SAMPLE_ACTIONS, ...SHELL_SAMPLE_FOOTER, ...extra];
}

function withShellRow(row: string): string[] {
  return [SHELL_SAMPLE_CARD[0], SHELL_SAMPLE_CARD[1], row, SHELL_SAMPLE_CARD[3], SHELL_SAMPLE_CARD[4]];
}

/**
 * Node's own strict-equality rendering appended after a custom message (for
 * example `\n\n3 !== 0\n`); it depends only on actual/expected, so the
 * instrumented failure must end with the exact same tail.
 */
function originalShellFailureTail(original: assert.AssertionError): string {
  assert.ok(original.message.startsWith(SHELL_SAMPLE_MESSAGE), "the original failure starts with its literal message");
  return original.message.slice(SHELL_SAMPLE_MESSAGE.length);
}

/** What the ORIGINAL un-instrumented assertion throws (or undefined when it passes). */
function originalShellAssertionError(sample: string): assert.AssertionError | undefined {
  try {
    assert.equal(cardCounts(sample, ROW_LABEL)?.shells, 0, SHELL_SAMPLE_MESSAGE);
    return undefined;
  } catch (error) {
    assert.ok(error instanceof assert.AssertionError, "the original assertion fails only as an AssertionError");
    return error;
  }
}

const SYNTHETIC_BASELINE: ShellSampleCounters = { frameRevision: 100, outputRevision: 40 };
const syntheticObservation = (): ShellSampleObservation =>
  ({ frameRevision: 112, outputRevision: 47, redrawState: "clear", exited: false });

/**
 * Runs the instrumented assertion and proves it fails exactly as the original:
 * same error class, code, operator, actual, and expected, with the original
 * message as an unmodified prefix and the whole message within the cap.
 */
function instrumentedShellFailure(sample: string, observe = syntheticObservation): string {
  const original = originalShellAssertionError(sample);
  assert.ok(original, "the synthetic sample fails the original strict assertion");
  const tail = originalShellFailureTail(original);
  let observedCalls = 0;
  let instrumented: unknown;
  try {
    assertKnownZeroShellSample(sample, SHELL_SAMPLE_MESSAGE, SYNTHETIC_BASELINE, () => { observedCalls += 1; return observe(); });
  } catch (error) {
    instrumented = error;
  }
  assert.ok(instrumented instanceof assert.AssertionError, "the instrumented assertion still throws the original AssertionError kind");
  assert.equal(instrumented.code, original.code);
  assert.equal(instrumented.operator, original.operator);
  assert.ok(Object.is(instrumented.actual, original.actual), "the instrumented failure keeps the exact original actual value");
  assert.ok(Object.is(instrumented.expected, original.expected), "the instrumented failure keeps the exact original expected value");
  assert.equal(instrumented.generatedMessage, false);
  assert.equal(observedCalls, 1, "same-sample counters are read exactly once, on failure");
  assert.ok(instrumented.message.endsWith(tail), "Node's own actual/expected rendering is unchanged after the message");
  const reported = instrumented.message.slice(0, instrumented.message.length - tail.length);
  assert.ok(reported.startsWith(`${SHELL_SAMPLE_MESSAGE} [#697 single-sample diagnostic] `),
    "the original message is preserved verbatim before the diagnostic");
  assert.ok(reported.length <= SHELL_SAMPLE_MESSAGE_MAX_CHARS, "the supplied assertion message stays within its cap");
  assert.equal(reported.includes("BGT"), false, "no raw sidebar title text is copied into the diagnostic");
  return reported.slice(SHELL_SAMPLE_MESSAGE.length + 1);
}

test("#697 single-sample shell diagnostics keep the strict assertion and classify one sample", () => {
  // Pass: the complete known-zero sample passes both forms, and the failure-only
  // diagnostic (including its counter observation) is never built.
  const passing = shellSampleFrame(shellSampleRows());
  assert.equal(originalShellAssertionError(passing), undefined, "the canonical complete known-zero sample passes the original assertion");
  assert.doesNotThrow(() => assertKnownZeroShellSample(passing, SHELL_SAMPLE_MESSAGE, SYNTHETIC_BASELINE, () => {
    throw new Error("same-sample counters must not be read on a passing sample");
  }));
  assert.match(shellSampleFacts(passing, ROW_LABEL), /^outcome=known-zero bgRow=none shells=0 roster=complete headerValid=true count=1 entryEnd=8 cards=1 titleMatches=1$/u);

  // Nonzero known count: actual is the observed number.
  const nonzero = instrumentedShellFailure(shellSampleFrame(shellSampleRows(withShellRow("  bg tasks 0 | shells 3"))));
  assert.match(nonzero, /outcome=nonzero bgRow=none shells=3 roster=complete headerValid=true count=1 entryEnd=8 cards=1 titleMatches=1 /u);
  assert.match(nonzero, / frameRev=112\(\+12\) outputRev=47\(\+7\) redraw=clear exited=false /u);
  assert.match(nonzero, / rows=\[H,L,Sm,Ub,_\*2,Um\*3,t\*2\]$/u);

  // Unknown count maps to null, distinct from an undefined extraction.
  const unknown = instrumentedShellFailure(shellSampleFrame(shellSampleRows(withShellRow("  bg tasks 0 | shells unknown"))));
  assert.match(unknown, /outcome=shells-unknown bgRow=none shells=unknown roster=complete /u);

  // Incomplete: an erased status row leaves no complete roster (undefined extraction).
  const erased = instrumentedShellFailure(shellSampleFrame(shellSampleRows(
    [SHELL_SAMPLE_CARD[0], "", SHELL_SAMPLE_CARD[2], SHELL_SAMPLE_CARD[3], SHELL_SAMPLE_CARD[4]]),
  ));
  assert.match(erased, /outcome=incomplete bgRow=none shells=undefined roster=incomplete headerValid=true count=1 entryEnd=0 cards=0 titleMatches=0 /u);
  assert.match(erased, / rows=\[H,L,_,Ub,_\*2,Um\*3,t\*2\]$/u);

  // Missing title: a complete roster without the owned label.
  const missing = instrumentedShellFailure(shellSampleFrame(shellSampleRows(
    ["Other", SHELL_SAMPLE_CARD[1], SHELL_SAMPLE_CARD[2], SHELL_SAMPLE_CARD[3], SHELL_SAMPLE_CARD[4]]),
  ));
  assert.match(missing, /outcome=missing bgRow=none shells=undefined roster=complete headerValid=true count=1 entryEnd=8 cards=1 titleMatches=0 /u);

  // Duplicate title: two complete cards both match the owned label.
  const duplicateCard = [...SHELL_SAMPLE_CARD, "BGT", "  Pi idle | input none", "  bg tasks 0 | shells 0", "", ""];
  const duplicateSample = shellSampleFrame(shellSampleRows(duplicateCard, 2));
  assert.equal(parseRosterFrame(duplicateSample, SIDEBAR_COLUMNS).complete, true, "the duplicate control is a complete two-card roster");
  const duplicate = instrumentedShellFailure(duplicateSample);
  assert.match(duplicate, /outcome=duplicate bgRow=none shells=undefined roster=complete headerValid=true count=2 entryEnd=13 cards=2 titleMatches=2 /u);

  // N/A count row: complete for the shared parser, unreadable for this test's own pattern.
  const notApplicableSample = shellSampleFrame(shellSampleRows(withShellRow("  bg tasks 0 | shells N/A")));
  assert.equal(parseRosterFrame(notApplicableSample, SIDEBAR_COLUMNS).complete, true);
  assert.match(instrumentedShellFailure(notApplicableSample), /outcome=unparseable-bg bgRow=N\/A shells=undefined roster=complete /u);

  // Clipped count row: the renderer's exact width-2 ellipsis form.
  const clippedRow = "  bg tasks 1234567890123 | shell...";
  assert.equal(clippedRow.length, SIDEBAR_COLUMNS, "the clipped control fills the exact pane width");
  const clippedSample = shellSampleFrame(shellSampleRows(withShellRow(clippedRow)));
  assert.equal(parseRosterFrame(clippedSample, SIDEBAR_COLUMNS).complete, true);
  const clipped = instrumentedShellFailure(clippedSample);
  assert.match(clipped, /outcome=unparseable-bg bgRow=clipped shells=undefined roster=complete /u);
  assert.match(clipped, / rows=\[H,L,Sm,Ug,/u);

  // A not-applicable TASK cell is equally unreadable to this test's own pattern
  // (the shared grammar admits only unknown/digits/N/A or clipping, so the
  // `other` label is a defensive fallback for any future admitted form).
  const tasksNotApplicable = instrumentedShellFailure(shellSampleFrame(shellSampleRows(withShellRow("  bg tasks N/A | shells 0"))));
  assert.match(tasksNotApplicable, /outcome=unparseable-bg bgRow=N\/A shells=undefined roster=complete /u);
});

test("#697 shell diagnostics stay bounded, private, and never replace the original failure", () => {
  const SENTINELS = ["PRIVATE-SENTINEL", "/Users/", "sess-0123", "TOKEN="] as const;
  const privateNative = "PRIVATE-SENTINEL /Users/someone/.secret sess-0123 TOKEN=abc";
  // A complete nonzero roster whose native pane, outer header, activity rows,
  // and footer/notice rows all carry sentinels: only shapes and facts escape.
  const privateCard = [SHELL_SAMPLE_CARD[0], "> Pi idle | input none", "  bg tasks 0 | shells 4",
    "    PRIVATE-SENTINEL activity", "    sess-0123"];
  const completeRows = shellSampleRows(privateCard, 1, ["PRIVATE-SENTINEL footer /Users/x", "/Users/someone/private"])
    .map((row) => (row === "q quit" ? "q quit PRIVATE-SENTINEL" : row));
  const completePrivate = shellSampleFrame(completeRows, completeRows.map(() => privateNative), "PRIVATE-SENTINEL header");
  assert.equal(parseRosterFrame(completePrivate, SIDEBAR_COLUMNS).complete, true, "the private control is a complete roster");
  const completeMessage = instrumentedShellFailure(completePrivate);
  assert.match(completeMessage, /outcome=nonzero bgRow=none shells=4 roster=complete /u);
  assert.match(completeMessage, / rows=\[H,L,Sm,Ub,a\*2,Um\*3,t\*4\]$/u);

  // Unknown marker-shaped sidebar rows after the action tail make the roster
  // incomplete; they are reported only as shape tokens.
  const unknownRows = shellSampleRows(privateCard, 1, ["  PRIVATE-SENTINEL unknown", "> TOKEN=abc sess-0123"]);
  const incompletePrivate = shellSampleFrame(unknownRows, unknownRows.map(() => privateNative), "PRIVATE-SENTINEL header");
  const incompleteMessage = instrumentedShellFailure(incompletePrivate);
  assert.match(incompleteMessage, /outcome=incomplete bgRow=none shells=undefined roster=incomplete headerValid=true count=1 entryEnd=8 /u);
  assert.match(incompleteMessage, / rows=\[H,L,Sm,Ub,a\*2,Um\*3,t\*2,Um,Sm\]$/u);
  for (const message of [completeMessage, incompleteMessage]) {
    for (const sentinel of SENTINELS) {
      assert.equal(message.includes(sentinel), false, `no private sentinel ${sentinel} reaches the diagnostic`);
    }
  }

  // A throwing passive counter read degrades to a fixed label without its text.
  const throwingObserve = (): ShellSampleObservation => { throw new Error("PRIVATE-SENTINEL /Users/someone sess-0123"); };
  const unavailable = instrumentedShellFailure(shellSampleFrame(shellSampleRows(withShellRow("  bg tasks 0 | shells 2"))), throwingObserve);
  assert.match(unavailable, / counters=unavailable rows=/u);
  for (const sentinel of SENTINELS) assert.equal(unavailable.includes(sentinel), false);

  // A throwing baseline/counter fact is equally contained, never a replacement error.
  const hostileBaseline = { get frameRevision(): number { throw new Error("PRIVATE-SENTINEL"); }, outputRevision: 1 };
  const hostileSample = shellSampleFrame(shellSampleRows(withShellRow("  bg tasks 0 | shells 2")));
  assert.throws(() => assertKnownZeroShellSample(hostileSample, SHELL_SAMPLE_MESSAGE, hostileBaseline, syntheticObservation),
    (error: unknown) => error instanceof assert.AssertionError && error.actual === 2 && error.expected === 0
      && error.message.includes(" counters=unavailable ") && !error.message.includes("PRIVATE-SENTINEL"));

  // Malformed/huge observed facts are bounded labels, not echoed values.
  const malformed = instrumentedShellFailure(hostileSample, () => ({
    frameRevision: Number.MAX_SAFE_INTEGER, outputRevision: -5, redrawState: "PRIVATE-SENTINEL", exited: "yes" as unknown as boolean,
  }));
  assert.match(malformed, / frameRev=>999999\(\+>999999\) outputRev=neg\(neg\) redraw=\? exited=\? /u);

  // Huge counts and header counts stay bounded; the extraction's actual stays exact.
  const huge = instrumentedShellFailure(shellSampleFrame(shellSampleRows(withShellRow("  bg tasks 0 | shells 999999999999"))));
  assert.match(huge, /outcome=nonzero bgRow=none shells=>999999 /u);
  const hugeHeader = instrumentedShellFailure(shellSampleFrame(shellSampleRows(SHELL_SAMPLE_CARD, 99_999_999)));
  assert.match(hugeHeader, /outcome=incomplete bgRow=none shells=undefined roster=incomplete headerValid=true count=>999999 /u);

  // At most 16 row-shape tokens, with a bounded overflow count.
  const manyShapes = Array.from({ length: 40 }, (_, index) => (index % 2 === 0 ? "x" : ""));
  const capped = instrumentedShellFailure(shellSampleFrame(shellSampleRows(withShellRow("  bg tasks 0 | shells 5"), 1, manyShapes)));
  const rowsPart = /rows=\[([^\]]*)\]$/u.exec(capped);
  assert.ok(rowsPart, "the row-shape token list is present");
  const tokens = rowsPart[1]!.split(",");
  assert.equal(tokens.length, SHELL_SAMPLE_ROW_TOKEN_LIMIT + 1, "sixteen tokens plus one bounded overflow marker");
  assert.match(tokens[tokens.length - 1]!, /^\+\d+$/u);

  // The whole message never exceeds the cap; an over-long original is kept verbatim.
  const hostileTail = originalShellFailureTail(originalShellAssertionError(hostileSample)!);
  const longMessage = "m".repeat(SHELL_SAMPLE_MESSAGE_MAX_CHARS + 10);
  assert.throws(() => assertKnownZeroShellSample(hostileSample, longMessage, SYNTHETIC_BASELINE, syntheticObservation),
    (error: unknown) => error instanceof assert.AssertionError && error.message === `${longMessage}${hostileTail}`);
  const nearCap = "m".repeat(SHELL_SAMPLE_MESSAGE_MAX_CHARS - 40);
  assert.throws(() => assertKnownZeroShellSample(hostileSample, nearCap, SYNTHETIC_BASELINE, syntheticObservation),
    (error: unknown) => error instanceof assert.AssertionError && error.message.endsWith(hostileTail)
      && error.message.length - hostileTail.length === SHELL_SAMPLE_MESSAGE_MAX_CHARS
      && error.message.startsWith(`${nearCap} [#697`));
});

test("SYNTHETIC mechanism evidence (not a native or historical reproduction): a real TerminalSurface split-row redraw", async () => {
  // Deterministic in-process control only: the real TerminalSurface parser is
  // fed a complete synthetic roster, then an erase-row chunk, then the redraw
  // suffix, and the same instrumented assertion classifies each single sample.
  const cols = SIDEBAR_COLUMNS + 1 + 20;
  const surface = new TerminalSurface(cols, 16);
  try {
    let writes = 0;
    const write = async (chunk: string): Promise<void> => {
      surface.write(chunk);
      writes += 1;
      await surface.flush();
    };
    const sampleOf = (): string => surface.frame().lines.map(stripGeneratedSgr).join("\n");
    const observe = (): ShellSampleObservation =>
      ({ frameRevision: writes, outputRevision: writes, redrawState: surface.redrawState(), exited: false });
    const baseline: ShellSampleCounters = { frameRevision: 0, outputRevision: 0 };
    const rows = shellSampleRows();
    await write(`\x1b[H\x1b[2J${shellSampleFrame(rows).split("\n").join("\r\n")}`);
    const complete = sampleOf();
    assert.doesNotThrow(() => assertKnownZeroShellSample(complete, SHELL_SAMPLE_MESSAGE, baseline, () => {
      throw new Error("no counters are read for a passing synthetic sample");
    }), "the complete synthetic roster passes the strict assertion");

    // Erase-row chunk: the status row (terminal row 4) is cleared before its redraw.
    await write("\x1b[4;1H\x1b[2K");
    const split = sampleOf();
    assert.equal(cardCounts(split, ROW_LABEL), undefined, "the split sample has no extractable card counts");
    let splitMessage = "";
    assert.throws(() => assertKnownZeroShellSample(split, SHELL_SAMPLE_MESSAGE, baseline, observe), (error: unknown) => {
      if (!(error instanceof assert.AssertionError) || error.actual !== undefined || error.expected !== 0) return false;
      splitMessage = error.message;
      return true;
    });
    assert.match(splitMessage, /outcome=incomplete bgRow=none shells=undefined roster=incomplete headerValid=true count=1 entryEnd=0 cards=0 titleMatches=0 /u);
    assert.match(splitMessage, / frameRev=2\(\+2\) outputRev=2\(\+2\) redraw=clear exited=false rows=\[H,L,_,Ub,/u);

    // Redraw suffix: the row is repainted and the same assertion recovers.
    await write(`\x1b[4;1H${rows[2]!.padEnd(SIDEBAR_COLUMNS)}│`);
    const recovered = sampleOf();
    assert.doesNotThrow(() => assertKnownZeroShellSample(recovered, SHELL_SAMPLE_MESSAGE, baseline, () => {
      throw new Error("no counters are read once the synthetic redraw recovers");
    }), "the redrawn synthetic roster passes the strict assertion again");

    // Fenced replay over the same real parser: the stale complete 0 without the
    // list response marker is not readiness, the erased-row repaint that already
    // carries the marker still waits, and the redraw suffix yields the one
    // captured snapshot. Still synthetic mechanism evidence only.
    const frames = new ChangeSignal();
    let fenceWaits = 0;
    const fenced = trackSettlement(awaitCompletePostListFrame({
      waitFrame: (predicate, description) => {
        fenceWaits += 1;
        return frames.waitFor(() => predicate(sampleOf()), EVENT_TIMEOUT_MS, description);
      },
      exited: () => false,
      observe,
    }));
    await flushEvents();
    assert.equal(fenced.state, "pending", "a stale complete known-zero frame without the response marker is not readiness");
    await write("\x1b[4;1H\x1b[2K");
    frames.notify();
    await write(`\x1b[2;${SIDEBAR_COLUMNS + 2}H${POST_LIST_RESPONSE_MARKER}`);
    const splitWithMarker = sampleOf();
    assert.ok(splitWithMarker.includes(POST_LIST_RESPONSE_MARKER), "the marker is on screen while the status row is erased");
    assert.equal(parseRosterFrame(splitWithMarker, SIDEBAR_COLUMNS).complete, false);
    frames.notify();
    await flushEvents();
    assert.equal(fenced.state, "pending", "an incomplete response-bearing repaint waits for its redraw suffix");
    await write(`\x1b[4;1H${rows[2]!.padEnd(SIDEBAR_COLUMNS)}│`);
    const redrawn = sampleOf();
    frames.notify();
    await flushEvents();
    assert.equal(fenced.state, "resolved");
    const ready = fenced.value!;
    assert.equal(ready.text, redrawn, "the fence captures the exact complete response-bearing frame");
    // A later erase changes the live surface; the captured snapshot does not move.
    await write("\x1b[4;1H\x1b[2K");
    frames.notify();
    assert.equal(cardCounts(sampleOf(), ROW_LABEL), undefined, "the live surface is incomplete again");
    assert.doesNotThrow(() => assertKnownZeroShellSample(ready.text, SHELL_SAMPLE_MESSAGE, baseline, ready.observe),
      "the strict assertion reads only the captured snapshot");
    assert.equal(fenceWaits, 1, "one bounded wait, never re-armed");
    assert.equal(frames.pendingWaiterCount, 0);
  } finally {
    surface.dispose();
  }
});

/** Observable settlement of one fence promise for deterministic synthetic controls. */
interface TrackedSettlement<T> {
  state: "pending" | "resolved" | "rejected";
  value?: T;
  error?: unknown;
}

function trackSettlement<T>(promise: Promise<T>): TrackedSettlement<T> {
  const tracked: TrackedSettlement<T> = { state: "pending" };
  promise.then(
    (value) => { tracked.state = "resolved"; tracked.value = value; },
    (error: unknown) => { tracked.state = "rejected"; tracked.error = error; },
  );
  return tracked;
}

/** Drains pending promise reactions through one real (never mocked) macrotask turn. */
function flushEvents(): Promise<void> {
  return new Promise<void>((resolve) => { setImmediate(resolve); });
}

/**
 * Synthetic stand-in for the native driver's frame wait: the real shared
 * ChangeSignal core with MainPtyDriver.waitFrame's default single
 * EVENT_TIMEOUT_MS deadline, its owned-exit refusal, and its rejection that
 * carries the RAW current frame (which the fence must never forward).
 */
class SyntheticPostListFrames {
  readonly signal = new ChangeSignal();
  readonly waitArgumentCounts: number[] = [];
  text: string;
  ownedExit = false;
  frameRevision = SYNTHETIC_BASELINE.frameRevision;
  outputRevision = SYNTHETIC_BASELINE.outputRevision;

  constructor(text = "") {
    this.text = text;
  }

  show(text: string): void {
    this.text = text;
    this.frameRevision += 1;
    this.outputRevision += 1;
    this.signal.notify();
  }

  exit(): void {
    this.ownedExit = true;
    this.signal.notify();
  }

  source(overrides: Partial<PostListFrameSource> = {}): PostListFrameSource {
    return {
      waitFrame: (...args: Parameters<PostListFrameSource["waitFrame"]>) => {
        this.waitArgumentCounts.push(args.length);
        const [predicate, description] = args;
        return this.signal.waitFor(() => {
          if (this.ownedExit && !predicate(this.text)) {
            throw new Error("owned outer Main PTY exited before the expected frame was observed");
          }
          return predicate(this.text);
        }, EVENT_TIMEOUT_MS, description).catch((error: unknown) => {
          throw new Error(`${description}: ${error instanceof Error ? error.message : "bounded frame wait failed"}`
            + `\nActual owned Main frame:\n${this.text}`);
        });
      },
      exited: () => this.ownedExit,
      observe: () => ({
        frameRevision: this.frameRevision,
        outputRevision: this.outputRevision,
        redrawState: "clear",
        exited: this.ownedExit,
      }),
      ...overrides,
    };
  }
}

/** The existing synthetic roster rows with the list response marker in the native pane. */
function markedShellFrame(rows: readonly string[], native: readonly string[] = [POST_LIST_RESPONSE_MARKER]): string {
  return shellSampleFrame(rows, native);
}

const ERASED_STATUS_CARD = [SHELL_SAMPLE_CARD[0], "", SHELL_SAMPLE_CARD[2], SHELL_SAMPLE_CARD[3], SHELL_SAMPLE_CARD[4]] as const;

/** A bounded fence failure: fixed labels only, no raw frame, marker, title, or driver text. */
function assertBoundedFenceFailure(error: unknown, reason: string, forbidden: readonly string[] = []): string {
  assert.ok(error instanceof Error && !(error instanceof assert.AssertionError), "the fence fails closed with its own error");
  const message = error.message;
  assert.ok(message.startsWith(`${POST_LIST_FENCE_DESCRIPTION}: no eligible frame [#697 post-list fence] reason=${reason} `),
    `the fence failure names reason=${reason}`);
  assert.ok(message.length <= SHELL_SAMPLE_MESSAGE_MAX_CHARS, "the fence failure stays within the diagnostic cap");
  for (const raw of ["Actual owned Main frame", "owned outer Main PTY exited", "deadline exceeded", "bounded event predicate failed",
    POST_LIST_RESPONSE_MARKER, "BGT", "Welcome", ...forbidden]) {
    assert.equal(message.includes(raw), false, `the fence failure never forwards raw text (${raw.slice(0, 24)})`);
  }
  return message;
}

test("#697 post-list fence: an incomplete response-bearing repaint recovers to the one complete snapshot it captures", async () => {
  const staleZero = shellSampleFrame(shellSampleRows());
  assert.equal(originalShellAssertionError(staleZero), undefined,
    "the stale response-absent frame would pass the count assertion, so only the marker withholds readiness");
  const frames = new SyntheticPostListFrames(staleZero);
  const fenced = trackSettlement(awaitCompletePostListFrame(frames.source()));
  await flushEvents();
  assert.equal(fenced.state, "pending", "a stale complete known 0 without the list response is not readiness");

  frames.show(markedShellFrame(shellSampleRows(ERASED_STATUS_CARD)));
  await flushEvents();
  assert.equal(fenced.state, "pending", "an incomplete response-bearing repaint waits");

  const zeroMarked = markedShellFrame(shellSampleRows());
  frames.show(zeroMarked);
  await flushEvents();
  assert.equal(fenced.state, "resolved");
  const ready = fenced.value!;
  assert.equal(ready.text, zeroMarked);

  // The live frame changes after readiness; nothing re-samples it.
  frames.show(markedShellFrame(shellSampleRows(withShellRow("  bg tasks 0 | shells 3"))));
  assert.equal(ready.text, zeroMarked, "the captured snapshot is not re-sampled after the await");
  assert.doesNotThrow(() => assertKnownZeroShellSample(ready.text, SHELL_SAMPLE_MESSAGE, SYNTHETIC_BASELINE, () => {
    throw new Error("counters are read only on failure");
  }));
  assert.deepEqual(ready.observe(), { frameRevision: 102, outputRevision: 42, redrawState: "clear", exited: false },
    "the counters belong to the captured frame's own tick, not the later frame");
  assert.deepEqual(frames.waitArgumentCounts, [2], "exactly one wait with the driver's default single deadline");
  assert.equal(frames.signal.pendingWaiterCount, 0);
});

test("#697 post-list fence: complete incorrect owned states reach the strict assertion and a later zero cannot cure them", async () => {
  const duplicateCard = [...SHELL_SAMPLE_CARD, "BGT", "  Pi idle | input none", "  bg tasks 0 | shells 0", "", ""];
  const cases: ReadonlyArray<{ name: string; frame: string; outcome: RegExp }> = [
    { name: "nonzero", frame: markedShellFrame(shellSampleRows(withShellRow("  bg tasks 0 | shells 3"))),
      outcome: /^\[#697 single-sample diagnostic\] outcome=nonzero bgRow=none shells=3 roster=complete /u },
    { name: "unknown", frame: markedShellFrame(shellSampleRows(withShellRow("  bg tasks 0 | shells unknown"))),
      outcome: /outcome=shells-unknown bgRow=none shells=unknown roster=complete /u },
    { name: "missing", frame: markedShellFrame(shellSampleRows(
      ["Other", SHELL_SAMPLE_CARD[1], SHELL_SAMPLE_CARD[2], SHELL_SAMPLE_CARD[3], SHELL_SAMPLE_CARD[4]])),
      outcome: /outcome=missing bgRow=none shells=undefined roster=complete /u },
    { name: "duplicate", frame: markedShellFrame(shellSampleRows(duplicateCard, 2)),
      outcome: /outcome=duplicate bgRow=none shells=undefined roster=complete headerValid=true count=2 /u },
    { name: "N/A", frame: markedShellFrame(shellSampleRows(withShellRow("  bg tasks 0 | shells N/A"))),
      outcome: /outcome=unparseable-bg bgRow=N\/A shells=undefined roster=complete /u },
    { name: "clipped", frame: markedShellFrame(shellSampleRows(withShellRow("  bg tasks 1234567890123 | shell..."))),
      outcome: /outcome=unparseable-bg bgRow=clipped shells=undefined roster=complete /u },
  ];
  const zeroMarked = markedShellFrame(shellSampleRows());
  for (const { name, frame, outcome } of cases) {
    assert.equal(parseRosterFrame(frame, SIDEBAR_COLUMNS).complete, true, `${name}: the control is a complete roster`);
    const frames = new SyntheticPostListFrames(markedShellFrame(shellSampleRows(ERASED_STATUS_CARD)));
    const fenced = trackSettlement(awaitCompletePostListFrame(frames.source()));
    await flushEvents();
    assert.equal(fenced.state, "pending", `${name}: the incomplete repaint waits`);
    frames.show(frame);
    await flushEvents();
    assert.equal(fenced.state, "resolved", `${name}: a complete response-bearing frame is ready regardless of its count`);
    // A later known-zero frame arrives; it cannot replace the captured snapshot.
    frames.show(zeroMarked);
    assert.equal(frames.frameRevision, 102, `${name}: the live frame really advanced to the later zero`);
    assert.equal(originalShellAssertionError(frames.text), undefined, `${name}: the later live frame would have passed`);
    const ready = fenced.value!;
    assert.equal(ready.text, frame, `${name}: the incorrect complete snapshot is the one asserted`);
    const diagnostic = instrumentedShellFailure(ready.text, ready.observe);
    assert.match(diagnostic, outcome, `${name}: the original strict assertion fails with its classification`);
    assert.match(diagnostic, / frameRev=101\(\+1\) outputRev=41\(\+1\) redraw=clear exited=false /u,
      `${name}: the diagnostic counters belong to the captured tick, not the later zero frame`);
    assert.deepEqual(frames.waitArgumentCounts, [2], `${name}: one wait, never retried toward a desired count`);
  }

  // An already-complete incorrect frame is ready on the very first evaluation.
  const immediate = new SyntheticPostListFrames(cases[0]!.frame);
  const ready = await awaitCompletePostListFrame(immediate.source());
  assert.equal(ready.text, cases[0]!.frame);
  assert.throws(() => assertKnownZeroShellSample(ready.text, SHELL_SAMPLE_MESSAGE, SYNTHETIC_BASELINE, ready.observe),
    (error: unknown) => error instanceof assert.AssertionError && error.actual === 3 && error.expected === 0);

  // A throwing counter read on an eligible frame degrades to the fixed label only.
  const throwingObserve = new SyntheticPostListFrames(cases[0]!.frame);
  const degraded = await awaitCompletePostListFrame(throwingObserve.source({
    observe: () => { throw new Error("PRIVATE-SENTINEL /Users/someone"); },
  }));
  const degradedDiagnostic = instrumentedShellFailure(degraded.text, degraded.observe);
  assert.match(degradedDiagnostic, / counters=unavailable rows=/u);
  assert.equal(degradedDiagnostic.includes("PRIVATE-SENTINEL"), false);
});

test("#697 post-list fence: never-complete, stale, and no-output observations fail closed at the single unchanged deadline", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    // No output at all: the empty frame is never eligible.
    const silent = new SyntheticPostListFrames();
    const silentFence = trackSettlement(awaitCompletePostListFrame(silent.source()));
    t.mock.timers.tick(EVENT_TIMEOUT_MS - 1);
    await flushEvents();
    assert.equal(silentFence.state, "pending", "no early failure before the single deadline");
    t.mock.timers.tick(1);
    await flushEvents();
    assert.equal(silentFence.state, "rejected", "the unchanged single deadline fails closed");
    assert.match(assertBoundedFenceFailure(silentFence.error, "not-ready"),
      /reason=not-ready evaluations=1 marker=absent outcome=incomplete /u);

    // A stream of stale response-absent known zeros and incomplete response-bearing
    // repaints: notifications keep arriving, yet the deadline is never re-armed.
    const staleZero = shellSampleFrame(shellSampleRows());
    const incompleteMarked = markedShellFrame(shellSampleRows(ERASED_STATUS_CARD));
    const churn = new SyntheticPostListFrames(staleZero);
    const churnFence = trackSettlement(awaitCompletePostListFrame(churn.source()));
    for (let step = 0; step < 6; step += 1) {
      t.mock.timers.tick(Math.floor((EVENT_TIMEOUT_MS - 1) / 6));
      churn.show(step % 2 === 0 ? incompleteMarked : staleZero);
    }
    t.mock.timers.tick(EVENT_TIMEOUT_MS - 1 - 6 * Math.floor((EVENT_TIMEOUT_MS - 1) / 6));
    churn.show(incompleteMarked);
    await flushEvents();
    assert.equal(churnFence.state, "pending", "frames before the deadline neither satisfy nor extend the wait");
    t.mock.timers.tick(1);
    await flushEvents();
    assert.equal(churnFence.state, "rejected", "the deadline from the one original wait expires on schedule");
    assert.match(assertBoundedFenceFailure(churnFence.error, "not-ready"),
      /reason=not-ready evaluations=8 marker=present outcome=incomplete bgRow=none shells=undefined roster=incomplete /u);
    assert.deepEqual(churn.waitArgumentCounts, [2], "exactly one wait: no retry, no re-armed or longer deadline");
    assert.equal(churn.signal.pendingWaiterCount, 0);

    // A later complete zero after the deadline cannot resurrect the failed fence.
    churn.show(markedShellFrame(shellSampleRows()));
    await flushEvents();
    assert.equal(churnFence.state, "rejected");
  } finally {
    t.mock.timers.reset();
  }
});

test("#697 post-list fence: owned exit and predicate failure fail closed with bounded private-safe evidence", async () => {
  const SENTINELS = ["PRIVATE-SENTINEL", "/Users/", "sess-0123", "TOKEN="] as const;
  const privateNative = `${POST_LIST_RESPONSE_MARKER} PRIVATE-SENTINEL /Users/someone sess-0123 TOKEN=abc`;
  const privateRows = shellSampleRows(ERASED_STATUS_CARD);
  const privateIncomplete = shellSampleFrame(privateRows, privateRows.map(() => privateNative), "PRIVATE-SENTINEL header");

  // Owned exit while waiting on an incomplete repaint.
  const exiting = new SyntheticPostListFrames(privateIncomplete);
  const exitingFence = trackSettlement(awaitCompletePostListFrame(exiting.source()));
  await flushEvents();
  assert.equal(exitingFence.state, "pending");
  exiting.exit();
  await flushEvents();
  assert.equal(exitingFence.state, "rejected");
  assert.match(assertBoundedFenceFailure(exitingFence.error, "exited", SENTINELS),
    /reason=exited evaluations=\d+ marker=present outcome=incomplete /u);

  // An exited PTY never yields readiness, even over an otherwise eligible frame.
  const exitedEligible = new SyntheticPostListFrames(markedShellFrame(shellSampleRows()));
  exitedEligible.ownedExit = true;
  await assert.rejects(awaitCompletePostListFrame(exitedEligible.source()), (error: unknown) => {
    assertBoundedFenceFailure(error, "exited");
    return true;
  });

  // A throwing predicate input becomes the shared core's generic failure, then
  // this bounded label; neither the thrown text nor the frame escapes.
  const hostile = new SyntheticPostListFrames(privateIncomplete);
  await assert.rejects(awaitCompletePostListFrame(hostile.source({
    exited: () => { throw new Error("PRIVATE-SENTINEL /Users/someone TOKEN=abc"); },
  })), (error: unknown) => {
    assertBoundedFenceFailure(error, "predicate-error", SENTINELS);
    return true;
  });
  assert.equal(hostile.signal.pendingWaiterCount, 0);
});

/**
 * Explicit evidence preservation for disposable fixtures: `1` keeps them and
 * reports where, `0` or unset removes them. Any other value is refused before
 * the fixture is created rather than guessed.
 */
function scratchPreservationRequested(): boolean {
  const value = process.env.PI_TEST_SCRATCH_PRESERVE;
  if (value === undefined || value === "0") return false;
  if (value === "1") return true;
  throw new Error(`PI_TEST_SCRATCH_PRESERVE must be 1 or 0 when set; got ${JSON.stringify(value)}`);
}

interface PathContractEntryReceipt {
  readonly path: string;
  readonly kind: "directory" | "file" | "symlink";
  readonly dev: bigint;
  readonly ino: bigint;
  /** Exact link text recorded at creation (symlinks only). */
  readonly target?: string;
}

/**
 * Disposable root for the synthetic path-contract case, with one positive
 * receipt per entry it creates exclusively. A regular leaf (exclusive no-follow
 * open) and, on Linux/macOS, the root, the service directory (O_DIRECTORY|
 * O_NOFOLLOW) and the symlink itself (O_PATH|O_NOFOLLOW / O_SYMLINK) keep a
 * descriptor open until cleanup removes or retains them, so a replacement
 * cannot recycle their inodes. Cleanup
 * never follows a symlink, removes only receipted entries after revalidating
 * their identity and their parent's, uses rmdir so an unknown entry is never
 * erased, and fails visibly (retaining the root) whenever identity is uncertain.
 */
class PathContractFixture {
  private readonly entries: PathContractEntryReceipt[] = [];
  /** Open descriptors of pinned entries, including the fixture root, keyed by path. */
  private readonly heldEntries = new Map<string, number>();

  private constructor(readonly root: string, private readonly rootReceipt: BigIntStats) {}

  /** Adopt a root this invocation just allocated, or throw without removing it. */
  static adopt(root: string): PathContractFixture {
    const receipt = lstatSync(root, { bigint: true });
    if (!receipt.isDirectory() || receipt.isSymbolicLink() || realpathSync(root) !== root) {
      throw new Error("the allocated root is not a canonical real directory");
    }
    const fixture = new PathContractFixture(root, receipt);
    fixture.pinDirectory(root, receipt);
    return fixture;
  }

  mkdir(path: string): void {
    this.assertParentOwned(path); // never create inside a replaced parent
    mkdirSync(path, { mode: 0o700 }); // exclusive: an existing entry is never adopted
    this.record(path, "directory");
  }

  createFile(path: string): void {
    this.assertParentOwned(path); // never create inside a replaced parent
    const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
    this.holdLeaf(path, fd, "file");
  }

  symlink(target: string, path: string): void {
    this.assertParentOwned(path); // never create inside a replaced parent
    // Exclusive: fails on any existing entry. A genuine directory link — a
    // real junction on win32, the ordinary directory symlink elsewhere —
    // verified through lstat and exact realpath at creation.
    plantDirectoryLinkSync(target, path);
    // Pin the link itself (never its target) with a no-follow descriptor where
    // the platform offers one, so a replacement cannot recycle its inode.
    if (process.platform === "linux") {
      this.holdLeaf(path, openSync(path, 0o10000000 | constants.O_NOFOLLOW), "symlink", target); // O_PATH
    } else if (process.platform === "darwin") {
      this.holdLeaf(path, openSync(path, 0x00200000), "symlink", target); // O_SYMLINK
    } else {
      this.record(path, "symlink", target);
    }
  }

  /** Receipt an exclusively created leaf from its open descriptor and keep it open. */
  private holdLeaf(path: string, fd: number, kind: "file" | "symlink", target?: string): void {
    let held = false;
    try {
      const stats = fstatSync(fd, { bigint: true });
      const receipt: PathContractEntryReceipt = { path, kind, dev: stats.dev, ino: stats.ino, target };
      if (!PathContractFixture.matches(stats, receipt)) throw new Error(`created ${kind} ${path} has an unexpected type`);
      this.entries.push(receipt);
      this.heldEntries.set(path, fd);
      held = true;
    } finally {
      if (!held) closeSync(fd);
    }
  }

  cleanup(preserve: boolean): void {
    for (const entry of [...this.entries].reverse()) {
      this.assertParentOwned(entry.path);
      const current = lstatSync(entry.path, { bigint: true, throwIfNoEntry: false });
      if (!current || !PathContractFixture.matches(current, entry)) {
        throw new Error(`owned ${entry.kind} ${entry.path} is missing or changed identity`);
      }
      if (entry.kind === "symlink" && readlinkSync(entry.path) !== entry.target) {
        throw new Error(`owned symlink ${entry.path} changed its link text`);
      }
      if (entry.kind === "file" || this.heldEntries.has(entry.path)) {
        // The still-open descriptor pins the receipted inode, so a pathname with
        // the same device/inode is that exact leaf, never a recycled one.
        const fd = this.heldEntries.get(entry.path);
        const held = fd === undefined ? undefined : fstatSync(fd, { bigint: true });
        if (!held || !PathContractFixture.matches(held, entry)) {
          throw new Error(`owned entry ${entry.path} has no matching held descriptor`);
        }
      }
      if (!preserve) {
        if (entry.kind === "directory") rmdirSync(entry.path);
        else unlinkSync(entry.path); // never follows the owned symlink
        this.release(entry.path);
        this.entries.splice(this.entries.indexOf(entry), 1);
      }
    }
    this.assertRootOwned();
    const heldRoot = this.heldEntries.get(this.root);
    if (heldRoot !== undefined) {
      const held = fstatSync(heldRoot, { bigint: true });
      if (!held.isDirectory() || held.dev !== this.rootReceipt.dev || held.ino !== this.rootReceipt.ino) {
        throw new Error("the fixture root has no matching held descriptor");
      }
    }
    if (preserve) {
      // The non-preserve path detects unknown entries with rmdir. Do not let
      // preservation turn the same ownership uncertainty into a clean result.
      for (const directory of [this.root, ...this.entries.filter((entry) => entry.kind === "directory").map((entry) => entry.path)]) {
        this.assertParentOwned(join(directory, "fixture-entry"));
        const expected = this.entries.filter((entry) => dirname(entry.path) === directory).map((entry) => basename(entry.path)).sort();
        assert.deepEqual(readdirSync(directory).sort(), expected, `unexpected contents in retained fixture directory ${directory}`);
      }
    } else {
      rmdirSync(this.root); // refuses rather than erasing any unknown entry
      this.release(this.root);
    }
  }

  /** Close every held descriptor, including on refusal or preservation. */
  close(): void {
    for (const path of [...this.heldEntries.keys()]) this.release(path);
  }

  private release(path: string): void {
    const fd = this.heldEntries.get(path);
    if (fd === undefined) return;
    this.heldEntries.delete(path);
    closeSync(fd);
  }

  /**
   * Pin an owned directory with a no-follow descriptor on Linux/macOS so a
   * replacement empty directory cannot recycle its inode before cleanup.
   */
  private pinDirectory(path: string, expected: Pick<PathContractEntryReceipt, "dev" | "ino">): void {
    if (process.platform !== "linux" && process.platform !== "darwin") return;
    const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      const held = fstatSync(fd, { bigint: true });
      if (!held.isDirectory() || held.dev !== expected.dev || held.ino !== expected.ino) {
        throw new Error(`owned directory ${path} changed identity before it could be pinned`);
      }
      this.heldEntries.set(path, fd);
    } catch (error) {
      closeSync(fd);
      throw error;
    }
  }

  private record(path: string, kind: "directory" | "symlink", target?: string): void {
    const stats = lstatSync(path, { bigint: true });
    const receipt: PathContractEntryReceipt = { path, kind, dev: stats.dev, ino: stats.ino, target };
    if (!PathContractFixture.matches(stats, receipt)) {
      throw new Error(`created ${kind} ${path} has an unexpected type`);
    }
    if (kind === "directory") this.pinDirectory(path, receipt);
    this.entries.push(receipt);
  }

  private static matches(stats: BigIntStats, receipt: PathContractEntryReceipt): boolean {
    const kindMatches = receipt.kind === "symlink"
      ? stats.isSymbolicLink()
      : !stats.isSymbolicLink() && (receipt.kind === "directory" ? stats.isDirectory() : stats.isFile());
    return kindMatches && stats.dev === receipt.dev && stats.ino === receipt.ino;
  }

  private assertRootOwned(): void {
    const current = lstatSync(this.root, { bigint: true, throwIfNoEntry: false });
    if (!current || current.isSymbolicLink() || !current.isDirectory()
      || current.dev !== this.rootReceipt.dev || current.ino !== this.rootReceipt.ino
      || realpathSync(this.root) !== this.root) {
      throw new Error("the fixture root changed identity or now sits behind a symlinked ancestor");
    }
  }

  private assertParentOwned(path: string): void {
    this.assertRootOwned();
    const parent = dirname(path);
    if (parent === this.root) return;
    const owner = this.entries.find((entry) => entry.path === parent && entry.kind === "directory");
    const current = lstatSync(parent, { bigint: true, throwIfNoEntry: false });
    if (!owner || !current || !PathContractFixture.matches(current, owner) || realpathSync(parent) !== parent) {
      throw new Error(`the parent ${parent} of ${path} is not an unchanged owned directory`);
    }
  }
}

/**
 * Emit a bounded cleanup refusal on its own before throwing: a reporter may
 * render only the body error when both fail.
 */
function reportPathContractRefusal(t: { diagnostic(message: string): void }, root: string, error: unknown): Error {
  const detail = (error instanceof Error ? error.message : String(error)).slice(0, 1_024);
  const notice = `path-contract fixture cleanup refused; retained ${root}: ${detail}`.slice(0, 2_048);
  t.diagnostic(notice);
  process.stderr.write(`${notice}\n`);
  return new Error(notice, { cause: error });
}

test("the job fixture path contract refuses unsafe service directories before mutation", (t) => {
  assertOriginalEnvironmentAdmissible(process.env); // guard before any fixture mutation
  const preserve = scratchPreservationRequested();
  const validate = jobFixtureModule.validateServiceDir;

  // Non-absolute and over-bound paths are refused without touching the disk.
  assert.throws(() => validate("relative/dir"), /absolute/u);
  assert.throws(() => validate(join(tmpdir(), "x".repeat(128))), /bound/u);
  // The canonical disposable invocation base outside the checkout.
  const base = disposableFixtureBase();
  // Pre-register the refusal before creating the fixture: if the marker cannot
  // be created, the test fails without creating anything. It is resolved only
  // after confirmed removal or explicit preservation, so an uncertain cleanup
  // keeps the runner from deleting the retained evidence.
  const resolveRefusal = signalCleanupRefusal("background-counts path-contract fixture cleanup pending");
  let root: string;
  try {
    root = mkdtempSync(join(base, "pc-"));
  } catch (error) {
    resolveRefusal(); // nothing was allocated, so there is no fixture to protect
    throw error;
  }
  let fixture: PathContractFixture;
  try {
    fixture = PathContractFixture.adopt(root);
  } catch (error) {
    throw reportPathContractRefusal(t, root, error); // allocated but unverified: keep the refusal
  }

  let bodyFailed = false;
  let bodyError: unknown;
  try {
    // The fresh private root is empty, and this uncreated probe is shorter than
    // the service path admitted below, so it tests missing-directory refusal
    // rather than the independent 120-byte bound.
    assert.throws(() => validate(join(fixture.root, "missing")), /not inspectable/u);

    // The lexical tmpdir() may sit under a symlinked mount point (macOS /var ->
    // /private/var); only the canonical parent is admitted for construction.
    const tmpParent = realpathSync(tmpdir());
    assert.doesNotThrow(() => jobFixtureModule.validateAncestors(tmpParent),
      "the canonical temp parent passes the fixture's ancestor contract");

    // A well-formed confined directory is admitted; a pre-existing readiness
    // leaf is refused, never adopted or overwritten.
    const serviceDir = join(fixture.root, "bg-service-contract");
    fixture.mkdir(serviceDir);
    assert.equal(validate(serviceDir), join(serviceDir, jobFixtureModule.readinessLeafName));
    fixture.createFile(join(serviceDir, jobFixtureModule.readinessLeafName));
    assert.throws(() => validate(serviceDir), /pre-existing readiness leaf/u);

    // A symlinked service directory is refused even when its target is a real
    // confined directory.
    const linkDir = join(fixture.root, "bg-service-link");
    fixture.symlink(serviceDir, linkDir);
    assert.throws(() => validate(linkDir), /unsafe service dir ancestor/u);
  } catch (error) {
    bodyFailed = true;
    bodyError = error;
  }

  // Cleanup runs after passing, failing, and partially completed setup alike;
  // receipts cover exactly the entries that were actually created.
  let cleanupFailed = false;
  let cleanupError: unknown;
  try {
    try {
      fixture.cleanup(preserve);
      if (preserve) {
        process.stderr.write(`preserved path-contract fixture (PI_TEST_SCRATCH_PRESERVE=1): ${fixture.root}\n`);
      }
    } finally {
      fixture.close(); // held leaf descriptors close on removal, retention, and preservation alike
    }
    resolveRefusal();
  } catch (error) {
    cleanupFailed = true;
    cleanupError = reportPathContractRefusal(t, fixture.root, error);
  }
  if (bodyFailed && cleanupFailed) {
    throw new AggregateError([bodyError, cleanupError], "the path-contract assertions and the fixture cleanup both failed");
  }
  if (bodyFailed) throw bodyError;
  if (cleanupFailed) throw cleanupError;
});
