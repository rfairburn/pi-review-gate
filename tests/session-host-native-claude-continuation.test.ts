/**
 * Focused contract tests for the exact native Claude "continued-in" evidence
 * reader (#911). Every transcript here is a synthetic file this test created in
 * its own temporary directory: no provider, process, home directory, session
 * store, or watcher is involved.
 *
 * The record shape mirrors what real Claude Code 2.1.334 (Linux) appends to the
 * ORIGINAL conversation's transcript after a plain-Left Agents-view
 * continuation. The assertions pin that only the newest continuation in the
 * exact bound transcript decides, that only the exact pair inside the time
 * floor confirms it, and that every partial, stale, foreign, malformed, or
 * unreadable input is plainly false without touching the file.
 *
 * This is the POSIX reader contract. On native Windows the same question is
 * answered through the exact native handle reader instead (a `dev`/`ino` identity is
 * refused there, and fixture paths must be canonical), which
 * session-host-native-windows-claude-transcript-reader covers on a real
 * Windows runner; every case here skips on Windows by design.
 */

import assert from "node:assert/strict";
import { constants as fsConstants, promises as fsPromises } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import nodeTest, { afterEach } from "node:test";

const test = (process.platform === "win32" ? nodeTest.skip : nodeTest) as typeof nodeTest;

import {
  readClaudeConversationContinuation,
  type ClaudeConversationContinuationQuery,
} from "../src/session-host/native-claude-continuation";
import { MAX_NATIVE_JSONL_WINDOW_BYTES } from "../src/session-host/native-jsonl-tail";

const ORIGINAL = "0b9d6f1e-2c4a-4e8b-9f3d-7a1c5e2b8d40";
const FORK = "5e7a3c91-8d2f-4b6e-a1c0-3f9e8d7c6b52";
/** The unrelated helper SessionStart(source=startup) UUID seen on plain Left. */
const HELPER = "c3a8e1f0-6b2d-4f9a-8e7c-1d0b9a8f7e63";
const OTHER_FORK = "9a1b2c3d-4e5f-4a6b-8c7d-0e1f2a3b4c5d";

const NOW = Date.parse("2026-12-03T12:00:00.000Z");
const LAUNCH = NOW - 60_000;
const AT = "2026-12-03T11:59:30.250Z";

const dirs: string[] = [];

afterEach(async () => {
  for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

async function tempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "prg-native-claude-continuation-"));
  dirs.push(dir);
  return dir;
}

async function transcript(contents: string | Buffer, name = `${ORIGINAL}.jsonl`): Promise<string> {
  const dir = await tempDir();
  const file = path.join(dir, name);
  await fs.writeFile(file, contents);
  return file;
}

function line(value: unknown): string {
  return `${JSON.stringify(value)}\n`;
}

function continuedIn(overrides: Record<string, unknown> = {}): string {
  return line({
    type: "continued-in",
    timestamp: AT,
    sessionId: ORIGINAL,
    continuedInSessionId: FORK,
    ...overrides,
  });
}

const ORDINARY = line({ type: "user", sessionId: ORIGINAL, timestamp: "2026-12-03T11:58:00.000Z", message: { role: "user", content: "hi" } })
  + line({ type: "assistant", sessionId: ORIGINAL, timestamp: "2026-12-03T11:58:05.000Z", message: { role: "assistant", content: "hello" } });

function query(transcriptPath: string, overrides: Partial<ClaudeConversationContinuationQuery> = {}): ClaudeConversationContinuationQuery {
  return {
    transcriptPath,
    fromSessionId: ORIGINAL,
    toSessionId: FORK,
    notBeforeMs: LAUNCH,
    nowMs: NOW,
    ...overrides,
  };
}

test("confirms the exact continuation pair written in the original transcript", async () => {
  const file = await transcript(ORDINARY + continuedIn());
  assert.equal(await readClaudeConversationContinuation(query(file)), true);
});

test("ordinary records appended after the continuation never trump it", async () => {
  const file = await transcript(
    ORDINARY + continuedIn() + line({ type: "summary", summary: "x", leafUuid: HELPER }) + line([1, 2]) + line("text") + line(null),
  );
  assert.equal(await readClaudeConversationContinuation(query(file)), true);
});

test("the timestamp floor is inclusive and a default now accepts a real past record", async () => {
  const atMs = Date.parse(AT);
  const file = await transcript(ORDINARY + continuedIn());
  assert.equal(await readClaudeConversationContinuation(query(file, { notBeforeMs: atMs })), true);
  assert.equal(await readClaudeConversationContinuation(query(file, { notBeforeMs: atMs + 1 })), false);
  assert.equal(await readClaudeConversationContinuation(query(file, { nowMs: atMs })), true);
  // Default clock: fixture relative to the runner's real clock, not a fixed date.
  const realNow = Date.now();
  const recent = await transcript(ORDINARY + continuedIn({ timestamp: new Date(realNow - 5_000).toISOString() }));
  const { nowMs: _omitted, ...withoutNow } = query(recent, { notBeforeMs: realNow - 60_000 });
  assert.equal(await readClaudeConversationContinuation(withoutNow), true);
});

test("a stale continuation older than the launch floor is refused", async () => {
  const file = await transcript(ORDINARY + continuedIn({ timestamp: "2026-12-03T11:00:00.000Z" }));
  assert.equal(await readClaudeConversationContinuation(query(file)), false);
});

test("a future-dated continuation is refused", async () => {
  const file = await transcript(ORDINARY + continuedIn({ timestamp: "2026-12-03T12:00:00.001Z" }));
  assert.equal(await readClaudeConversationContinuation(query(file)), false);
  const realNow = Date.now();
  const farFuture = await transcript(ORDINARY + continuedIn({ timestamp: new Date(realNow + 3_600_000).toISOString() }));
  const { nowMs: _omitted, ...withoutNow } = query(farFuture, { notBeforeMs: realNow - 60_000 });
  assert.equal(await readClaudeConversationContinuation(withoutNow), false);
});

test("the helper startup UUID or any foreign successor is not the expected pair", async () => {
  const helper = await transcript(ORDINARY + continuedIn({ continuedInSessionId: HELPER }));
  assert.equal(await readClaudeConversationContinuation(query(helper)), false);
  const file = await transcript(ORDINARY + continuedIn());
  assert.equal(await readClaudeConversationContinuation(query(file, { toSessionId: HELPER })), false);
});

test("a continuation naming a foreign original is refused", async () => {
  const file = await transcript(ORDINARY + continuedIn({ sessionId: OTHER_FORK }));
  assert.equal(await readClaudeConversationContinuation(query(file)), false);
});

test("ids are compared exactly, not case-folded", async () => {
  const upperFork = await transcript(ORDINARY + continuedIn({ continuedInSessionId: FORK.toUpperCase() }));
  assert.equal(await readClaudeConversationContinuation(query(upperFork)), false);
  const upperOriginal = await transcript(ORDINARY + continuedIn({ sessionId: ORIGINAL.toUpperCase() }));
  assert.equal(await readClaudeConversationContinuation(query(upperOriginal)), false);
});

test("a newer different continuation is never searched past", async () => {
  const file = await transcript(
    ORDINARY + continuedIn() + line({ type: "user", sessionId: ORIGINAL }) + continuedIn({ continuedInSessionId: OTHER_FORK }) + ORDINARY,
  );
  assert.equal(await readClaudeConversationContinuation(query(file)), false);
});

test("a newer malformed continuation is never searched past", async () => {
  const file = await transcript(ORDINARY + continuedIn() + line({ type: "continued-in", sessionId: ORIGINAL }));
  assert.equal(await readClaudeConversationContinuation(query(file)), false);
});

test("an older different continuation is superseded by the newest exact one", async () => {
  const file = await transcript(
    continuedIn({ continuedInSessionId: OTHER_FORK, timestamp: "2026-12-03T10:00:00.000Z" }) + ORDINARY + continuedIn() + ORDINARY,
  );
  assert.equal(await readClaudeConversationContinuation(query(file)), true);
});

test("malformed continuation shapes are refused", async () => {
  const cases: Array<Record<string, unknown>> = [
    { extra: true },
    { timestamp: undefined },
    { timestamp: Date.parse(AT) },
    { timestamp: "2026-12-03 11:59:30.250Z" },
    { timestamp: "2026-12-03T11:59:30.250+00:00" },
    { timestamp: "2026-02-30T11:59:30.250Z" },
    { timestamp: "not a time" },
    { sessionId: 42 },
    { continuedInSessionId: null },
    { continuedInSessionId: `${FORK} ` },
    { continuedInSessionId: `{${FORK}}` },
  ];
  for (const overrides of cases) {
    const file = await transcript(ORDINARY + continuedIn(overrides));
    assert.equal(await readClaudeConversationContinuation(query(file)), false, JSON.stringify(overrides));
  }
  const typeCase = await transcript(ORDINARY + line({ type: "Continued-In", timestamp: AT, sessionId: ORIGINAL, continuedInSessionId: FORK }));
  assert.equal(await readClaudeConversationContinuation(query(typeCase)), false);
});

test("a non-JSON line newer than the continuation fails closed; an older one does not", async () => {
  const newer = await transcript(ORDINARY + continuedIn() + "{\"type\":\"continued-in\",\n");
  assert.equal(await readClaudeConversationContinuation(query(newer)), false);
  const older = await transcript("garbage line\n" + ORDINARY + continuedIn());
  assert.equal(await readClaudeConversationContinuation(query(older)), true);
});

test("a trailing partial record is never decided past", async () => {
  const inFlight = await transcript(ORDINARY + continuedIn() + "{\"type\":\"continued-in\",\"timestamp\"");
  assert.equal(await readClaudeConversationContinuation(query(inFlight)), false);
  const partialMatch = await transcript(ORDINARY + continuedIn().slice(0, -1));
  assert.equal(await readClaudeConversationContinuation(query(partialMatch)), false);
  const halfMatch = await transcript(ORDINARY + continuedIn().slice(0, 40));
  assert.equal(await readClaudeConversationContinuation(query(halfMatch)), false);
});

test("no continuation at all, or an empty transcript, is false", async () => {
  assert.equal(await readClaudeConversationContinuation(query(await transcript(ORDINARY))), false);
  assert.equal(await readClaudeConversationContinuation(query(await transcript(""))), false);
});

test("a continuation pushed outside the bounded tail window is not guessed", async () => {
  const filler = line({ type: "assistant", text: "x".repeat(1000) });
  const repeats = Math.ceil((MAX_NATIVE_JSONL_WINDOW_BYTES + 4096) / filler.length);
  const file = await transcript(continuedIn() + filler.repeat(repeats));
  assert.equal(await readClaudeConversationContinuation(query(file)), false);
});

test("invalid UTF-8 in the window is unreadable, not repaired", async () => {
  const file = await transcript(Buffer.concat([
    Buffer.from(ORDINARY + continuedIn(), "utf8"),
    Buffer.from([0x7b, 0x22, 0xff, 0xfe, 0x22, 0x7d, 0x0a]),
  ]));
  assert.equal(await readClaudeConversationContinuation(query(file)), false);
});

test("the path must be absolute and named exactly for the original UUID", async () => {
  const file = await transcript(ORDINARY + continuedIn());
  const dir = path.dirname(file);
  assert.equal(await readClaudeConversationContinuation(query(path.relative(process.cwd(), file))), false);
  assert.equal(await readClaudeConversationContinuation(query(`${file}/`)), false);

  const forkNamed = await transcript(ORDINARY + continuedIn(), `${FORK}.jsonl`);
  assert.equal(await readClaudeConversationContinuation(query(forkNamed)), false);
  for (const name of [`${ORIGINAL.toUpperCase()}.jsonl`, `${ORIGINAL}.jsonl.bak`, `x${ORIGINAL}.jsonl`, `${ORIGINAL}.json`]) {
    const other = path.join(dir, name);
    await fs.writeFile(other, ORDINARY + continuedIn());
    assert.equal(await readClaudeConversationContinuation(query(other)), false, name);
  }
});

test("ids must be distinct exact native UUIDs and the floor a finite epoch", async () => {
  const file = await transcript(ORDINARY + continuedIn());
  assert.equal(await readClaudeConversationContinuation(query(file, { toSessionId: ORIGINAL })), false);
  assert.equal(await readClaudeConversationContinuation(query(file, { toSessionId: ORIGINAL.toUpperCase() })), false);
  assert.equal(await readClaudeConversationContinuation(query(file, { toSessionId: "latest" })), false);
  assert.equal(await readClaudeConversationContinuation(query(file, { fromSessionId: "../x" })), false);
  for (const notBeforeMs of [Number.NaN, Number.POSITIVE_INFINITY, -1]) {
    assert.equal(await readClaudeConversationContinuation(query(file, { notBeforeMs })), false);
  }
  assert.equal(await readClaudeConversationContinuation(query(file, { nowMs: Number.NaN })), false);
  const bogus = { ...query(file), notBeforeMs: "0" } as unknown as ClaudeConversationContinuationQuery;
  assert.equal(await readClaudeConversationContinuation(bogus), false);
});

test("absent, directory, and symlinked transcripts are false", async () => {
  const dir = await tempDir();
  assert.equal(await readClaudeConversationContinuation(query(path.join(dir, `${ORIGINAL}.jsonl`))), false);

  const asDir = path.join(await tempDir(), `${ORIGINAL}.jsonl`);
  await fs.mkdir(asDir);
  assert.equal(await readClaudeConversationContinuation(query(asDir)), false);

  const target = await transcript(ORDINARY + continuedIn(), "target.jsonl");
  const link = path.join(await tempDir(), `${ORIGINAL}.jsonl`);
  await fs.symlink(target, link);
  assert.equal(await readClaudeConversationContinuation(query(link)), false);
});

test("an expected file identity must still match the opened file", async () => {
  const file = await transcript(ORDINARY + continuedIn());
  const stats = await fs.stat(file, { bigint: true });
  assert.equal(await readClaudeConversationContinuation(query(file, { expectIdentity: { dev: stats.dev, ino: stats.ino } })), true);
  assert.equal(await readClaudeConversationContinuation(query(file, { expectIdentity: { dev: stats.dev, ino: stats.ino + 1n } })), false);
});

test("reading changes nothing in the transcript or its directory", async () => {
  const contents = ORDINARY + continuedIn();
  const file = await transcript(contents);
  const dir = path.dirname(file);
  const before = await fs.stat(file);
  assert.equal(await readClaudeConversationContinuation(query(file)), true);
  assert.equal(await readClaudeConversationContinuation(query(file, { toSessionId: HELPER })), false);
  const after = await fs.stat(file);
  assert.equal(await fs.readFile(file, "utf8"), contents);
  assert.equal(after.mtimeMs, before.mtimeMs);
  assert.equal(after.size, before.size);
  assert.equal(after.ino, before.ino);
  assert.deepEqual(await fs.readdir(dir), [`${ORIGINAL}.jsonl`]);
});

const RAW_MATCH = `{"type":"continued-in","timestamp":"${AT}","sessionId":"${ORIGINAL}","continuedInSessionId":"${FORK}"}`;

test("an oversized newer conflicting continuation is seen, not silently skipped", async () => {
  const pad = " ".repeat(300 * 1024);
  const conflicting = `{"type":"continued-in",${pad}"timestamp":"${AT}","sessionId":"${ORIGINAL}","continuedInSessionId":"${OTHER_FORK}"}\n`;
  const file = await transcript(ORDINARY + continuedIn() + conflicting);
  assert.equal(await readClaudeConversationContinuation(query(file)), false);
});

test("an equally large ordinary record does not hide a valid match", async () => {
  const large = line({ type: "assistant", sessionId: ORIGINAL, text: "y".repeat(300 * 1024) });
  const after = await transcript(ORDINARY + continuedIn() + large);
  assert.equal(await readClaudeConversationContinuation(query(after)), true);
  const before = await transcript(large + ORDINARY + continuedIn());
  assert.equal(await readClaudeConversationContinuation(query(before)), true);
});

test("duplicate top-level properties make a continuation ambiguous", async () => {
  const conflictingSuccessor = `{"type":"continued-in","timestamp":"${AT}","sessionId":"${ORIGINAL}","continuedInSessionId":"${OTHER_FORK}","continuedInSessionId":"${FORK}"}\n`;
  const a = await transcript(ORDINARY + conflictingSuccessor);
  assert.equal(await readClaudeConversationContinuation(query(a)), false);

  const escapedDuplicate = `{"type":"continued-in","timestamp":"${AT}","sessionId":"${ORIGINAL}","continuedInSessionId":"${OTHER_FORK}","continuedIn\\u0053essionId":"${FORK}"}\n`;
  const b = await transcript(ORDINARY + escapedDuplicate);
  assert.equal(await readClaudeConversationContinuation(query(b)), false);

  const duplicateOriginal = `{"type":"continued-in","timestamp":"${AT}","sessionId":"${OTHER_FORK}","sessionId":"${ORIGINAL}","continuedInSessionId":"${FORK}"}\n`;
  const c = await transcript(ORDINARY + duplicateOriginal);
  assert.equal(await readClaudeConversationContinuation(query(c)), false);
});

test("a newer record hiding a continuation type behind a duplicate is not skipped", async () => {
  const masked = `{"type":"continued-in","timestamp":"${AT}","sessionId":"${ORIGINAL}","continuedInSessionId":"${OTHER_FORK}","type":"user"}\n`;
  const file = await transcript(ORDINARY + RAW_MATCH + "\n" + masked);
  assert.equal(await readClaudeConversationContinuation(query(file)), false);
});

test("an ordinary record with duplicate keys after a match never trumps it", async () => {
  const ordinaryDuplicate = `{"type":"assistant","text":"a","text":"b"}\n`;
  const file = await transcript(ORDINARY + RAW_MATCH + "\n" + ordinaryDuplicate);
  assert.equal(await readClaudeConversationContinuation(query(file)), true);
  const escapedType = `{"typ\\u0065":"continued-in","sessionId":"${ORIGINAL}","sessionId":"${ORIGINAL}"}\n`;
  const masked = await transcript(ORDINARY + RAW_MATCH + "\n" + escapedType);
  assert.equal(await readClaudeConversationContinuation(query(masked)), false);
});

test("sub-millisecond timestamp precision is refused rather than rounded down", async () => {
  const atMs = Date.parse(AT);
  const file = await transcript(ORDINARY + continuedIn({ timestamp: "2026-12-03T11:59:30.250001Z" }));
  assert.equal(await readClaudeConversationContinuation(query(file, { nowMs: atMs })), false);
  assert.equal(await readClaudeConversationContinuation(query(file)), false);
  const seconds = await transcript(ORDINARY + continuedIn({ timestamp: "2026-12-03T11:59:30Z" }));
  assert.equal(await readClaudeConversationContinuation(query(seconds)), true);
});

test("nested duplicates and unique escaped names stay unambiguous", async () => {
  const nested = `{"type":"user","message":{"a":1,"a":2},"list":[{"k":"}"},"]\\""]}\n`;
  const file = await transcript(ORDINARY + RAW_MATCH + "\n" + nested);
  assert.equal(await readClaudeConversationContinuation(query(file)), true);
  const spaced = `{ "type" : "continued-in" , "timestamp" : "${AT}" , "sessionId" : "${ORIGINAL}" , "continuedInSessionId" : "${FORK}" }\n`;
  const spacedFile = await transcript(ORDINARY + spaced);
  assert.equal(await readClaudeConversationContinuation(query(spacedFile)), true);
});

type OpenArgs = Parameters<typeof fsPromises.open>;
type OpenResult = Awaited<ReturnType<typeof fsPromises.open>>;
type MockContext = { readonly mock: { method: (object: object, name: string, impl: (...args: never[]) => unknown) => unknown } };

/**
 * Deterministic open mocks (no FIFO, no subprocess). Assertions run outside the
 * helper so its catch cannot swallow them.
 */
function spyOpens(t: MockContext, replace?: (state: { readCalls: number; closed: boolean }) => OpenResult): { opens: OpenArgs[]; state: { readCalls: number; closed: boolean } } {
  const realOpen = fsPromises.open.bind(fsPromises);
  const opens: OpenArgs[] = [];
  const state = { readCalls: 0, closed: false };
  t.mock.method(fsPromises, "open", (async (...args: OpenArgs) => {
    opens.push(args);
    return replace === undefined ? realOpen(...args) : replace(state);
  }) as (...args: never[]) => unknown);
  return { opens, state };
}

function fakeHandle(state: { readCalls: number; closed: boolean }, stats: Record<string, unknown>): OpenResult {
  return {
    stat: async () => stats,
    read: async () => {
      state.readCalls += 1;
      throw new Error("refused handle must not be read");
    },
    close: async () => {
      state.closed = true;
    },
  } as unknown as OpenResult;
}

function assertNonblockingNoFollow(flags: unknown): void {
  assert.equal(Number(flags) & fsConstants.O_NONBLOCK, fsConstants.O_NONBLOCK);
  if (fsConstants.O_NOFOLLOW) assert.equal(Number(flags) & fsConstants.O_NOFOLLOW, fsConstants.O_NOFOLLOW);
}

test("a confirmation opens the transcript exactly once, nonblocking and no-follow", { skip: !fsConstants.O_NONBLOCK }, async (t) => {
  const file = await transcript(ORDINARY + continuedIn());
  const { opens } = spyOpens(t);
  assert.equal(await readClaudeConversationContinuation(query(file)), true);
  assert.deepEqual(opens.map(([opened]) => opened), [file]);
  assertNonblockingNoFollow(opens[0]?.[1]);
});

test("a non-regular handle from the single open is refused without reading", { skip: !fsConstants.O_NONBLOCK }, async (t) => {
  const file = await transcript(ORDINARY + continuedIn());
  const spy = spyOpens(t, (state) => fakeHandle(state, { isFile: () => false, dev: 1, ino: 2, size: 10 }));
  const { state } = spy;
  assert.equal(await readClaudeConversationContinuation(query(file)), false);
  assert.deepEqual(spy.opens.map(([opened]) => opened), [file]);
  assertNonblockingNoFollow(spy.opens[0]?.[1]);
  assert.equal(state.readCalls, 0);
  assert.equal(state.closed, true);
});

test("expectIdentity is compared on the same handle that would be read", { skip: !fsConstants.O_NONBLOCK }, async (t) => {
  const file = await transcript(ORDINARY + continuedIn());
  const spy = spyOpens(t, (state) => fakeHandle(state, { isFile: () => true, dev: 7n, ino: 9n, size: 4096n }));
  const { state } = spy;
  assert.equal(await readClaudeConversationContinuation(query(file, { expectIdentity: { dev: 7n, ino: 8n } })), false);
  assert.equal(spy.opens.length, 1);
  assert.equal(state.readCalls, 0);
  assert.equal(state.closed, true);
});
