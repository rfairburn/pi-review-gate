/**
 * Issue #609 regression: an incremental saved-conversation search must not
 * retain derived copies of every conversation's message text.
 *
 * The reported failure was the whole Saved picker dying while the user typed
 * `n`, then `l`, then `b`. This suite drives that exact production sequence —
 * real `Main`, real `SidebarController` Saved picker, real public native
 * `Input`, Main's real `saved-search` action handler, the real read-only
 * catalog (`listSavedSessions` + `searchSavedSessions`), and the real composed
 * frame — inside one owned child process started with a bounded V8 heap.
 *
 * Calibration (measured on this repository's compiled tree, Node 24.22.3,
 * synthetic corpus only): with the message-text views retained per record —
 * the pre-#609 shape, restored in a scratch edit to re-measure — the child
 * dies with a V8 heap exhaustion under `--max-old-space-size=176` (3 of 3
 * runs) and still dies at 256MB, never printing evidence. With the bounded
 * windowed message matcher of issue #749 (message text matched in fixed
 * windows that never materialize a whole-text lowered or normalized copy,
 * except the documented U+03A3 whole-text fallback) the child holds a
 * ~143MB retained live heap after indexing the corpus, its post-Mark-Compact
 * peak stayed at or below ~159MB across measurement rounds (151MB after the
 * literal and phrase scans were split), and it finishes the whole sequence:
 * 30 of 30 runs pass at 176MB with every CPU saturated by 30 owned spinners,
 * where the whole-text copies had reached 178MB live and aborted. Its own
 * minimum passing heap is 146MB (it fails at 145MB). The 176MB bound
 * therefore sits between the fixed peak and the retention the old shape
 * requires; it is a test budget, not a product limit, and nothing in the
 * product caps sizes, counts, or results.
 *
 * Everything the child indexes is independently invented synthetic text
 * generated in `./helpers/session-host-saved-search-memory-child.ts`: no real
 * saved conversation, corpus, home directory, configuration, model, or network
 * is read or required.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { listSavedSessions, searchSavedSessions } from "../src/session-host/saved-sessions";
import {
  matchSavedSessionFields,
  MESSAGE_TEXT_WINDOW_UNITS,
  parseSavedSearchQuery,
  type SavedSessionSearchFields,
} from "../src/session-host/saved-search";
import { makeMainTestDirectory } from "./helpers/session-host-main-harness";
import {
  CHILD_ENTRY,
  CHILD_FIXTURE_ROOT_ENV,
  EVIDENCE_PREFIX,
  SYNTHETIC_CONVERSATIONS,
  SYNTHETIC_TRANSCRIPT_UNITS,
} from "./helpers/session-host-saved-search-memory-child";

/** Bounded heap for the owned child, in MB (measured calibration above). */
const CHILD_HEAP_MB = 176;
/** Generous wall-clock bound; the child normally finishes in a few seconds. */
const CHILD_TIMEOUT_MS = 180_000;

interface ChildEvidence {
  ok: true;
  conversations: Array<{
    name: string;
    id: string;
    modified: string;
    nameCarriesFirstToken: boolean;
  }>;
  workspaces: Record<string, string>;
  listingCalls: number;
  transcriptUnits: number;
  steps: Array<{ label: string; query: string; captions: string[]; selected: string; focus: string }>;
  rosterMarkerAfterDismiss: string;
  creates: number;
  createdWorkspace: string | null;
  createdAdmission: boolean;
  createdSessionId: string | null;
  focusAfterOpen: string;
  pickerOpenAfterOpen: boolean;
  selectedIdAfterOpen: string | null;
  transcriptMarkerInFrames: boolean;
  messageTokenInFrames: boolean;
  heapUsedBytes: number;
  rssBytes: number;
}

/** Run the production-path child under the bounded heap and parse its evidence. */
async function runBoundedChild(): Promise<{
  code: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  spawnError: string | null;
  evidence: ChildEvidence | null;
  stdout: string;
  stderr: string;
}> {
  // This invocation owns exactly one fresh fixture root and hands that exact
  // path to the child. Cleanup below removes only that directory, never an
  // entry another concurrent invocation created.
  const fixtureRoot = makeMainTestDirectory("saved-search-memory");
  try {
    const child = spawn(process.execPath, [`--max-old-space-size=${CHILD_HEAP_MB}`, CHILD_ENTRY], {
      cwd: process.cwd(),
      env: { ...process.env, [CHILD_FIXTURE_ROOT_ENV]: fixtureRoot },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.on("data", (chunk: string) => { stderr += chunk; });
    // Settles only once the child is actually gone (a timeout kills it first and
    // then waits for its close), so the owned fixture tree is never removed
    // while the child is still running against it.
    const settled = await new Promise<{
      code: number | null;
      signal: NodeJS.Signals | null;
      timedOut: boolean;
      spawnError: string | null;
    }>((resolve) => {
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGKILL");
      }, CHILD_TIMEOUT_MS);
      child.once("error", (error) => {
        clearTimeout(timer);
        resolve({ code: null, signal: null, timedOut, spawnError: error instanceof Error ? error.message : String(error) });
      });
      child.once("close", (code, signal) => {
        clearTimeout(timer);
        resolve({ code, signal, timedOut, spawnError: null });
      });
    });
    const line = stdout.split("\n").find((entry) => entry.startsWith(EVIDENCE_PREFIX));
    return {
      ...settled,
      evidence: line === undefined ? null : JSON.parse(line.slice(EVIDENCE_PREFIX.length)) as ChildEvidence,
      stdout,
      stderr,
    };
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
}

test(`a bounded-heap Saved search survives n, l, b, and a phrase with ${SYNTHETIC_CONVERSATIONS} synthetic conversations`, async () => {
  const { code, signal, timedOut, spawnError, evidence, stderr } = await runBoundedChild();
  assert.ok(evidence !== null,
    `the production saved-search path reached a fatal failure under the bounded heap`
    + ` (exit ${code}, signal ${signal}${timedOut ? `, timed out after ${CHILD_TIMEOUT_MS}ms` : ""}`
    + `${spawnError === null ? "" : `, spawn error: ${spawnError}`}):\n${stderr.slice(-4_000)}`);
  assert.equal(code, 0, `the child must exit cleanly (stderr: ${stderr.slice(-2_000)})`);

  // The bounded heap really did carry the invented corpus, so a pass cannot be
  // vacuous: the child's own heap already exceeds half of the indexed text.
  assert.equal(evidence.transcriptUnits, SYNTHETIC_TRANSCRIPT_UNITS);
  assert.ok(evidence.heapUsedBytes >= SYNTHETIC_CONVERSATIONS * SYNTHETIC_TRANSCRIPT_UNITS / 2,
    `the child must still hold the indexed corpus, saw ${(evidence.heapUsedBytes / 1048576).toFixed(1)}MB`);

  const newestFirst = [...evidence.conversations].sort((a, b) => Date.parse(b.modified) - Date.parse(a.modified));
  const nameLiteralFirst = [
    ...newestFirst.filter((conversation) => conversation.nameCarriesFirstToken),
    ...newestFirst.filter((conversation) => !conversation.nameCarriesFirstToken),
  ];
  assert.equal(newestFirst[0]?.nameCarriesFirstToken, false,
    "the conversation whose name never carries the first keystroke is the newest, so a broken tier order would rank it first");
  assert.equal(evidence.conversations.length, SYNTHETIC_CONVERSATIONS);

  const step = (label: string): ChildEvidence["steps"][number] => {
    const found = evidence.steps.find((entry) => entry.label === label);
    assert.ok(found, `the child recorded the ${label} step`);
    return found;
  };

  // The picker lists the whole catalog in the existing recency order.
  assert.deepEqual(step("opened").captions, newestFirst.map((conversation) => conversation.name));
  assert.equal(step("opened").focus, "form");

  // The reported incremental keystrokes: fresh results and the native tier order
  // after every refinement, never a stale or empty pane.
  assert.equal(step("query-n").query, "n");
  // Every name-literal hit outranks the newest conversation whose name never
  // carries the token, whatever the fuzzy scores inside that tier look like.
  assert.deepEqual(step("query-n").captions.length, newestFirst.length);
  assert.equal(step("query-n").captions.at(-1), newestFirst[0].name,
    `the name-literal tier keeps ranking above a message-text hit: ${step("query-n").captions}`);
  assert.deepEqual(
    [...step("query-n").captions].sort(),
    [...nameLiteralFirst.map((conversation) => conversation.name)].sort(),
    "the same minted conversations answer, none dropped or suppressed",
  );
  assert.equal(step("query-nl").query, "nl");
  assert.deepEqual(step("query-nl").captions, newestFirst.map((conversation) => conversation.name));
  assert.equal(step("query-nlb").query, "nlb");
  assert.deepEqual(step("query-nlb").captions, newestFirst.map((conversation) => conversation.name));

  // A quoted phrase whose only home is message text with irregular whitespace,
  // and a mixed literal-token plus phrase query, keep matching and ranking.
  assert.deepEqual(step("phrase").captions, newestFirst.map((conversation) => conversation.name));
  assert.equal(step("mixed").query, `nlb ${step("phrase").query}`);
  assert.deepEqual(step("mixed").captions, newestFirst.map((conversation) => conversation.name));
  assert.deepEqual(step("cleared").captions, newestFirst.map((conversation) => conversation.name));
  assert.deepEqual(step("cleared-again").captions, newestFirst.map((conversation) => conversation.name));

  // Query editing, navigation, and dismissal stay usable.
  assert.equal(step("down").selected, newestFirst[1].name);
  assert.equal(step("down-again").selected, newestFirst[2].name);
  assert.equal(step("up").selected, newestFirst[1].name);
  assert.equal(step("dismissed").focus, "sidebar");
  assert.deepEqual(step("dismissed").captions, []);
  assert.equal(evidence.rosterMarkerAfterDismiss, "> Saved conversations", "dismissal leaves the roster where it was");
  assert.equal(step("reopened").focus, "form");
  assert.deepEqual(step("reopened").captions, newestFirst.map((conversation) => conversation.name));
  assert.equal(step("reopened-down").selected, newestFirst[1].name);

  // Selection semantics are unchanged: the deliberate Enter opens exactly one
  // child, from a branded admission receipt, for the highlighted conversation.
  assert.equal(evidence.listingCalls, 2, "the picker listed the real catalog once per open");
  assert.equal(evidence.creates, 1, "searching, navigating, and dismissing never spawn a child");
  assert.equal(evidence.createdAdmission, true, "the open still carries a branded saved-session admission");
  assert.equal(evidence.createdSessionId, newestFirst[1].id);
  assert.equal(evidence.createdWorkspace, evidence.workspaces[newestFirst[1].id ?? ""],
    "the opened child uses the highlighted conversation's recorded workspace");
  assert.equal(evidence.focusAfterOpen, "main", "the restored child becomes the Main owner");
  assert.equal(evidence.selectedIdAfterOpen, "native-1");
  assert.equal(evidence.pickerOpenAfterOpen, false, "a completed open dismisses the picker");

  // No indexed message text ever entered the rendered picker.
  assert.equal(evidence.transcriptMarkerInFrames, false, "private message text never reaches the display");
  assert.equal(evidence.messageTokenInFrames, false, "a message-text token never reaches the display");
});

/**
 * The small semantic floor behind that memory change: deriving the message
 * views per invocation must keep the exact transformations the retained copies
 * produced — case folding (never accent folding), whitespace collapse inside a
 * quoted phrase, and per-field matching of a mixed token-plus-phrase query.
 */
test("the invocation-local message views keep phrase, mixed-token, and case-folding semantics", async () => {
  const root = makeMainTestDirectory("saved-search-message-views");
  try {
    const agentDir = join(root, "agent");
    mkdirSync(join(agentDir, "sessions", "proj"), { recursive: true });
    const mintFile = (id: string): string => {
      const file = join(agentDir, "sessions", "proj", `${id}.jsonl`);
      writeFileSync(file, `${JSON.stringify({
        type: "session", version: 3, id, timestamp: "2025-01-01T00:00:00.000Z", cwd: root,
      })}\n`, "utf8");
      return file;
    };
    const accentedFile = mintFile("views-accented");
    const plainFile = mintFile("views-plain");
    const catalog = await listSavedSessions({
      agentDir,
      listAll: async () => [
        {
          path: accentedFile, id: "views-accented", cwd: "/synthetic/views-a", name: "Rollout Note",
          allMessagesText: "prefix caf\u00e9 \u00dcber   transcript\tend",
          modified: new Date("2025-01-02T00:00:00.000Z"),
        },
        {
          path: plainFile, id: "views-plain", cwd: "/synthetic/views-b", name: "Rollout Other",
          allMessagesText: "prefix cafe uber transcript end",
          modified: new Date("2025-01-01T00:00:00.000Z"),
        },
      ],
    });
    const idsFor = (query: string): string[] => searchSavedSessions(catalog, query).map((row) => row.id);

    // A quoted phrase still matches the whitespace-collapsed, case-folded view
    // of complete message text, including non-ASCII case folding.
    assert.deepEqual(idsFor('"caf\u00C9 \u00dcBER   TRANSCRIPT"'), ["views-accented"],
      "a quoted phrase keeps matching the normalized message view");
    assert.deepEqual(idsFor('"cafe uber transcript"'), ["views-plain"],
      "folding stays case-only: an unaccented phrase matches only unaccented text");
    // A name token and a message phrase may match different fields of the same
    // conversation, and one phrase never crosses a field boundary.
    assert.deepEqual(idsFor('note "caf\u00e9 \u00fcber transcript"'), ["views-accented"],
      "a mixed token-plus-phrase query still matches field by field");
    assert.deepEqual(idsFor('other "caf\u00e9 \u00fcber transcript"'), [],
      "a phrase found in no field matches nothing, whatever else matched");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/**
 * Issue #749: message-text matching runs in bounded windows instead of
 * materializing whole-text `toLowerCase()` / whitespace-normalized copies,
 * and must stay EXACTLY equal to the whole-text reference:
 *
 * - literal/fuzzy token: `fields.messages.toLowerCase().includes(lowerValue)`
 * - phrase: `normalizeSearchWhitespace(fields.messages.toLowerCase()).includes(phrase)`
 *
 * With empty id/name/cwd a single non-empty token or phrase can match only
 * the message text (fuzzy matching against an empty field never matches), and
 * a message hit always scores `TIER_TEXT`, so each expectation below is the
 * whole-text reference's own verdict. Coverage: matches spanning window
 * boundaries; whitespace runs longer than a window crossing boundaries;
 * mixed `\t`/`\n`/unicode whitespace; a surrogate pair at a boundary;
 * U+0130 (expanding lowercase) near a boundary; the U+03A3 whole-text
 * fallback (final sigma mid-word and word-final); non-matching cases; and a
 * deterministic-seed randomized differential check against the reference.
 */
test("bounded message-text windows match the whole-text message reference exactly", () => {
  const W = MESSAGE_TEXT_WINDOW_UNITS;
  const referenceLower = (text: string): string => text.toLowerCase();
  const referenceNormalized = (text: string): string =>
    text.toLowerCase().replace(/\s+/g, " ").trim();
  const messageFields = (messages: string): SavedSessionSearchFields =>
    ({ id: "", name: "", messages, cwd: "" });
  const expectMessageHit = (
    messages: string,
    query: string,
    referenceHit: boolean,
    note: string,
  ): void => {
    assert.deepEqual(
      matchSavedSessionFields(messageFields(messages), parseSavedSearchQuery(query)),
      referenceHit ? { matches: true, score: 1_000_000 } : { matches: false, score: 0 },
      `${note} (window ${W})`,
    );
  };
  /** A literal token: the reference is the whole lowered text. */
  const lit = (text: string, needle: string, note: string): void =>
    expectMessageHit(text, needle, referenceLower(text).includes(needle.toLowerCase()), note);
  /** A quoted phrase (already normalized): the reference is the whole normalized text. */
  const phr = (text: string, phrase: string, note: string): void =>
    expectMessageHit(text, `"${phrase}"`, referenceNormalized(text).includes(phrase), note);

  // Literal matches spanning one window boundary, from several offsets, and a
  // case-folded match that exists only in the lowered text across the boundary.
  for (const offset of [W - 1, W - 5, W, W - 17]) {
    const text = "x".repeat(offset) + "crossingneedle" + "y".repeat(W);
    lit(text, "crossingneedle", `literal spans the boundary at offset ${offset}`);
  }
  lit("x".repeat(W - 6) + "CROSSINGNEEDLE" + "y".repeat(64), "crossingneedle",
    "case-folded literal spans the boundary");
  // A match beyond the first window, and one spanning two window boundaries
  // (a needle longer than a window is legal: nothing caps lengths).
  lit("a".repeat(2 * W - 3) + "crossingneedle" + "a".repeat(32), "crossingneedle",
    "literal spans the second-window boundary");
  const longNeedle = "z".repeat(W + 10);
  lit("a".repeat(5) + longNeedle + "a".repeat(5), longNeedle, "needle longer than one window matches");
  // Non-matches: the boundary must not invent a match either.
  lit("x".repeat(W - 5) + "crossingneedlq" + "y".repeat(W), "crossingneedle", "near-miss across the boundary");
  lit("x".repeat(W - 5) + "crossiNgneedle" + "y".repeat(W), "crossingneedle", "case-mismatched near-miss");
  lit("", "x", "empty message text matches nothing");
  lit("x".repeat(W * 2), "needle", "absent needle stays absent");

  // Surrogate pairs are never split at a window boundary: the pair sits so
  // the fixed cut would land exactly between the high and low surrogate.
  lit("p".repeat(W - 1) + "\u{1F680}" + "tail", "\u{1F680}tail", "surrogate pair at the boundary, match after it");
  lit("p".repeat(W - 1) + "\u{1F680}" + "tail", "p\u{1F680}", "surrogate pair at the boundary, match before it");
  lit("p".repeat(W - 1) + "\u{1F680}\u{1F600}" + "t", "\u{1F680}\u{1F600}", "two surrogate pairs at the boundary");
  phr("p".repeat(W - 1) + "  \u{1F680}  tail", "p \u{1F680} tail", "normalized phrase across a boundary surrogate");

  // U+0130 lowercases to two UTF-16 code units (i + combining dot above):
  // a lowered match of length L comes from at most L source units, so the
  // carry must survive the expansion right at a boundary.
  lit("q".repeat(W - 1) + "\u0130" + "z", "i\u0307z", "U+0130 expands at the window end");
  lit("q".repeat(W - 2) + "\u0130z", "i\u0307z", "U+0130 expands just before the window end");
  phr("q".repeat(W - 1) + "\u0130 z", "i\u0307 z", "normalized phrase across an expanding U+0130");

  // Whitespace runs longer than a window, crossing one or more boundaries,
  // with mixed ASCII and unicode whitespace: the collapse must equal the
  // whole-text form exactly.
  phr("alpha" + " ".repeat(W + 100) + "omega", "alpha omega", "whitespace run longer than a window");
  phr("alpha" + "\t \n\u00a0\u2028".repeat(Math.ceil(W / 5) + 20) + "omega", "alpha omega",
    "mixed unicode whitespace run longer than a window");
  phr("a".repeat(W - 2) + "   " + "b", "a b", "whitespace run starts at the boundary");
  phr("a" + " ".repeat(W) + "b", "a b", "whitespace run ends at the boundary");
  phr("\t \n\u00a0".repeat(W) + "hello world" + "  \t ", "hello world",
    "leading and trailing whitespace collapse and trim away");
  phr("start\u00a0\u2028\tfoo\uFEFFbar\nend", "start foo bar end", "unicode whitespace mid-text");
  phr("x".repeat(W - 4) + "roll out" + "x".repeat(64), "roll out", "normalized phrase spans the boundary");
  // Non-matching phrases: no accidental space, no accidental boundary join.
  phr("a".repeat(W) + "b", "a b", "no space across the boundary means no match");
  phr("a".repeat(W - 1) + " b", "b a", "reversed phrase does not match across the boundary");
  const longPhrase = "k".repeat(W) + " l";
  phr("z".repeat(7) + longPhrase + "z".repeat(7), longPhrase, "phrase longer than one window matches");
  expectMessageHit("x".repeat(W * 2), '"needle"', false, "absent phrase stays absent");

  // U+03A3 fallback: a text carrying a capital sigma takes the whole-text
  // path, so the Final_Sigma context is honored exactly, including when the
  // sigma sits at a window boundary and for both mid-word and word-final use.
  lit("\u039f\u0394\u03a5\u03a3\u03a3\u0395\u0399\u0391", "\u03c3\u03b5\u03b9", "mid-word sigma lowercases to sigma, not final sigma");
  lit("\u039f \u03a3", "\u03c2", "word-final sigma lowercases to final sigma");
  lit("\u03a3", "\u03c3", "isolated capital sigma lowercases to plain sigma (Final_Sigma needs a preceding cased letter)");
  lit("o".repeat(W - 1) + "\u03a3" + " \u03b1", "\u03c2", "final sigma at the window boundary");
  lit("o".repeat(W - 1) + "\u03a3\u03b1", "\u03c3\u03b1", "non-final sigma at the window boundary");
  lit("o".repeat(W - 1) + "\u03a3\u03b1", "\u03c2\u03b1", "non-final sigma is not final sigma at the boundary");
  phr("\u039f \u03a3", "\u03bf \u03c2", "normalized phrase with a final sigma");
  // The fallback is per invocation: a sigma far from the match still routes
  // the whole invocation through the exact whole-text path.
  lit("x".repeat(3 * W) + "crossingneedle" + "\u03a3", "crossingneedle",
    "sigma far away still routes the invocation through the whole-text path");

  // Deterministic randomized differential check against the reference.
  const mulberry32 = (seed: number): (() => number) => {
    let state = seed >>> 0;
    return () => {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = state;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
    };
  };
  const rng = mulberry32(749);
  const alphabet = ["a", "b", "z", "-", " ", "\t", "\n", "\u00a0", "\u2028",
    "\u03a3", "\u03c2", "\u03c3", "\u0130", "i", "\u0307", "\u{1F680}", "\u{1F600}"];
  // Texts carrying U+03A3 take the whole-text fallback, so most random texts
  // are built from a sigma-free alphabet to keep driving the windowed path.
  const windowAlphabet = alphabet.filter((character) => character !== "\u03a3");
  const nonWhitespace = alphabet.filter((character) => !/\s/.test(character));
  const pick = <T>(values: readonly T[]): T => values[Math.floor(rng() * values.length)]!;
  for (let iteration = 0; iteration < 240; iteration += 1) {
    const length = Math.floor(rng() * (2 * W + 64));
    const source = rng() < 0.8 ? windowAlphabet : alphabet;
    let text = "";
    for (let unit = 0; unit < length; unit += 1) text += pick(source);
    if (rng() < 0.5) {
      // Phrase query: a normalized slice of the text itself from a random
      // offset (no leading or trailing space, as a parsed phrase never has
      // one), so random phrases cross window boundaries; or a fixed one.
      const normalized = referenceNormalized(text);
      const from = Math.floor(rng() * (normalized.length + 1));
      let phrase = normalized.slice(from, from + Math.floor(rng() * 40)).replace(/^ +| +$/g, "");
      if (!phrase) phrase = "a b";
      phr(text, phrase, `randomized phrase iteration ${iteration}`);
    } else {
      // Literal token: a whitespace-free slice of the text, uppercased half
      // the time, or a random whitespace-free needle.
      let needle = "";
      if (rng() < 0.7 && text.length > 0) {
        const from = Math.floor(rng() * text.length);
        needle = text.slice(from, from + 1 + Math.floor(rng() * 30)).replace(/\s+/g, "");
      }
      if (!needle) needle = `${pick(nonWhitespace)}${pick(nonWhitespace)}`;
      if (/\s/.test(needle)) continue;
      if (rng() < 0.5) needle = needle.toUpperCase();
      lit(text, needle, `randomized literal iteration ${iteration}`);
    }
  }
});
