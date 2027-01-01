import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test, { afterEach } from "node:test";

import {
  NativeClaudeTranscriptLane,
  type NativeClaudeTranscriptFloor,
  type NativeClaudeTranscriptGapReason,
  type NativeClaudeTranscriptReadFactory,
  type NativeClaudeTranscriptWatchFailure,
  type NativeClaudeWatchFactory,
  type NativeClaudeWatchHandlers,
} from "../src/session-host/native-claude-transcript-lane";

const dirs: string[] = [];
const lanes: NativeClaudeTranscriptLane[] = [];

afterEach(async () => {
  for (const lane of lanes.splice(0)) lane.dispose();
  for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

interface WatchRecord {
  readonly path: string;
  readonly handlers: NativeClaudeWatchHandlers;
  closed: boolean;
}

interface ObservedRead {
  readonly from: number;
  settled: boolean;
  committed: boolean;
  gap: string | null;
}

function manualWatch(records: WatchRecord[]): NativeClaudeWatchFactory {
  return (watchPath, handlers) => {
    const record: WatchRecord = { path: watchPath, handlers, closed: false };
    records.push(record);
    return { close: () => { record.closed = true; } };
  };
}

function createLane(autoRead = true): {
  readonly lane: NativeClaudeTranscriptLane;
  readonly factory: NativeClaudeTranscriptReadFactory;
  readonly watches: WatchRecord[];
  readonly reads: ObservedRead[];
  readonly floors: NativeClaudeTranscriptFloor[];
  readonly floorGaps: NativeClaudeTranscriptGapReason[];
  readonly watchFailures: NativeClaudeTranscriptWatchFailure[];
} {
  const watches: WatchRecord[] = [];
  const reads: ObservedRead[] = [];
  const floors: NativeClaudeTranscriptFloor[] = [];
  const floorGaps: NativeClaudeTranscriptGapReason[] = [];
  const watchFailures: NativeClaudeTranscriptWatchFailure[] = [];
  let lane: NativeClaudeTranscriptLane;
  const factory: NativeClaudeTranscriptReadFactory = (snapshot) => {
    const boundPath = snapshot.path;
    if (boundPath === null) return null;
    const from = snapshot.cursor ?? 0;
    const observed: ObservedRead = { from, settled: false, committed: false, gap: null };
    reads.push(observed);
    return {
      from,
      ...(snapshot.identity === null ? {} : { expectIdentity: snapshot.identity }),
      settle: (readResult, ticket) => {
        observed.settled = true;
        const result = readResult.result;
        if (result !== null && result.ok) {
          observed.committed = ticket.commit({
            cursor: result.scannedTo,
            identity: result.identity,
            seenPath: boundPath,
          });
        } else {
          observed.gap = readResult.gap ?? "unreadable";
        }
      },
    };
  };
  lane = new NativeClaudeTranscriptLane({
    watchFile: manualWatch(watches),
    onRead: () => { if (autoRead) void lane.readTail(factory); },
    onFloor: (floor) => { floors.push(floor); },
    onFloorGap: (reason) => { floorGaps.push(reason); },
    onWatchFailure: (failure) => { watchFailures.push(failure); },
    readInterest: () => true,
  });
  lanes.push(lane);
  return { lane, factory, watches, reads, floors, floorGaps, watchFailures };
}

async function temporaryDirectory(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "prg-domain-transcript-"));
  dirs.push(dir);
  return dir;
}

function immediate(): Promise<void> {
  return new Promise((resolve) => { setImmediate(resolve); });
}

/** Drain only reads started by the lane, including a coalesced follow-up. */
async function drain(lane: NativeClaudeTranscriptLane): Promise<void> {
  for (let round = 0; round < 8; round += 1) {
    const current = lane.awaitRead();
    await current;
    await immediate();
    if (lane.awaitRead() === current) return;
  }
  throw new Error("transcript lane did not settle");
}

test("the lane owns the floor, watcher, cursor commit, and coalesced follow-up", async () => {
  const dir = await temporaryDirectory();
  const transcript = path.join(dir, "transcript.jsonl");
  await fs.writeFile(transcript, "{\"old\":true}\n", "utf8");
  const initialSize = (await fs.stat(transcript)).size;
  const h = createLane();
  h.lane.bind(transcript);
  h.lane.sync(true);

  const initial = h.lane.snapshot();
  assert.equal(initial.path, transcript);
  assert.equal(initial.cursor, initialSize);
  assert.ok(initial.identity !== null);
  assert.equal(h.watches.length, 1);
  assert.equal(h.watches[0].path, transcript);

  await fs.appendFile(transcript, "{\"new\":true}\n", "utf8");
  const first = h.lane.readTail(h.factory);
  const joined = h.lane.readTail(h.factory);
  await joined;
  await drain(h.lane);
  await first;

  assert.equal(h.reads.length, 2, "the second request is drained, not dropped");
  assert.equal(h.reads[0].from, initialSize);
  assert.ok(h.reads[0].settled && h.reads[0].committed);
  assert.ok(h.reads[1].settled && h.reads[1].committed);
  const final = h.lane.snapshot();
  assert.ok(final.cursor !== null && final.cursor > initialSize);
  assert.equal(final.seenPath, transcript);
  h.lane.dispose();
  assert.ok(h.watches.every((watch) => watch.closed));
});

test("retirement fences an in-flight settlement and retires its watcher", async () => {
  const dir = await temporaryDirectory();
  const transcript = path.join(dir, "transcript.jsonl");
  await fs.writeFile(transcript, "{\"old\":true}\n", "utf8");
  const h = createLane(false);
  h.lane.bind(transcript);
  h.lane.sync(true);
  const before = h.lane.snapshot();

  const reading = h.lane.readTail(h.factory);
  h.lane.retire("scope");
  await reading;
  await drain(h.lane);

  assert.equal(h.reads.length, 1);
  assert.equal(h.reads[0].settled, true);
  assert.equal(h.reads[0].committed, false, "a stale ticket cannot commit its cursor");
  const after = h.lane.snapshot();
  assert.equal(after.cursor, null);
  assert.equal(after.identity, null);
  assert.ok(after.generation > before.generation);
  assert.equal(h.watches[0].closed, true);

  const reads = h.reads.length;
  const failures = h.watchFailures.length;
  h.watches[0].handlers.onChange();
  h.watches[0].handlers.onError(new Error("late watcher failure"));
  assert.equal(h.reads.length, reads);
  assert.equal(h.watchFailures.length, failures);
});

test("initial ENOENT uses the creation watch and starts at byte zero", async () => {
  const dir = await temporaryDirectory();
  const transcript = path.join(dir, "transcript.jsonl");
  const h = createLane();
  h.lane.bind(transcript);
  h.lane.sync(true);

  assert.equal(h.lane.snapshot().cursor, null);
  assert.equal(h.lane.snapshot().awaitedPath, transcript);
  assert.deepEqual(h.floorGaps, ["unavailable"]);
  assert.equal(h.watches.length, 1);
  assert.equal(h.watches[0].path, dir);

  await fs.writeFile(transcript, "{\"created\":true}\n", "utf8");
  h.watches[0].handlers.onChange();
  await drain(h.lane);

  assert.ok(h.floors.some((floor) => floor.path === transcript && floor.appeared && floor.cursor === 0));
  assert.ok(h.reads.length > 0);
  const final = h.lane.snapshot();
  assert.equal(final.seenPath, transcript);
  assert.equal(final.cursor, (await fs.stat(transcript)).size);
  assert.ok(h.watches.some((watch) => watch.path === transcript && !watch.closed));
});

test("a truncated read reports its gap without moving the lane cursor", async () => {
  const dir = await temporaryDirectory();
  const transcript = path.join(dir, "transcript.jsonl");
  await fs.writeFile(transcript, "{\"old\":true}\n", "utf8");
  const h = createLane(false);
  h.lane.bind(transcript);
  h.lane.sync(true);
  const before = h.lane.snapshot();
  assert.ok(before.cursor !== null);

  await fs.truncate(transcript, 0);
  const reading = h.lane.readTail(h.factory);
  await reading;
  await drain(h.lane);

  assert.equal(h.reads.length, 1);
  assert.equal(h.reads[0].gap, "truncated");
  assert.equal(h.reads[0].committed, false);
  const after = h.lane.snapshot();
  assert.equal(after.cursor, before.cursor);
  assert.deepEqual(after.identity, before.identity);
});

test("watch failure is fenced and permits only one same-file resume", async () => {
  const dir = await temporaryDirectory();
  const transcript = path.join(dir, "transcript.jsonl");
  await fs.writeFile(transcript, "{\"old\":true}\n", "utf8");
  const h = createLane(false);
  h.lane.bind(transcript);
  h.lane.sync(true);
  const first = h.watches[0];

  first.handlers.onError(new Error("manual watch failure"));
  assert.equal(first.closed, true);
  assert.deepEqual(h.watchFailures, [{ kind: "file", reason: "watch-error" }]);
  assert.equal(h.lane.resumeWatcher({ allowed: true, floor: 0 }), true);
  assert.equal(h.watches.length, 2);
  assert.equal(h.lane.resumeWatcher({ allowed: true, floor: 0 }), false);

  const second = h.watches[1];
  h.lane.retire("turn");
  assert.equal(second.closed, true);
  const reads = h.reads.length;
  const failures = h.watchFailures.length;
  second.handlers.onChange();
  second.handlers.onError(new Error("late watcher failure"));
  assert.equal(h.reads.length, reads);
  assert.equal(h.watchFailures.length, failures);
});

test("a missing path during adoption does not skip rows appended before the path returns", async () => {
  const dir = await temporaryDirectory();
  const transcript = path.join(dir, "transcript.jsonl");
  await fs.writeFile(transcript, "{\"old\":true}\n", "utf8");
  const h = createLane(false);
  h.lane.bind(transcript);
  h.lane.sync(true);
  const floor = h.lane.snapshot();
  assert.equal(floor.cursor, (await fs.stat(transcript)).size);
  h.lane.bind(null);
  h.lane.sync(false);
  await fs.appendFile(transcript, "{\"new\":true}\n", "utf8");
  h.lane.bind(transcript);
  h.lane.sync(true);
  assert.deepEqual(h.lane.snapshot().identity, floor.identity);
  await h.lane.readTail(h.factory);
  assert.equal(h.reads[0].from, floor.cursor);
  assert.equal(h.reads[0].committed, true);
  assert.equal(h.lane.snapshot().cursor, (await fs.stat(transcript)).size);
  h.lane.dispose();
});

test("a read already in flight settles while adoption leaves the root path absent", async () => {
  const dir = await temporaryDirectory();
  const transcript = path.join(dir, "transcript.jsonl");
  await fs.writeFile(transcript, "{\"old\":true}\n", "utf8");
  const h = createLane(false);
  h.lane.bind(transcript);
  h.lane.sync(true);
  await fs.appendFile(transcript, "{\"new\":true}\n", "utf8");
  const pending = h.lane.readTail(h.factory);
  h.lane.bind(null);
  h.lane.sync(false);
  await pending;
  assert.equal(h.reads[0].committed, true);
  assert.equal(h.lane.snapshot().path, null);
  assert.equal(h.lane.snapshot().seenPath, transcript);
  assert.equal(h.lane.snapshot().cursor, (await fs.stat(transcript)).size);
});

test("scope retirement fences an old read even when the same path returns", async () => {
  const dir = await temporaryDirectory();
  const transcript = path.join(dir, "transcript.jsonl");
  await fs.writeFile(transcript, "{\"old\":true}\n", "utf8");
  const h = createLane(false);
  const childEpoch = h.lane.epoch();
  h.lane.bind(transcript);
  assert.equal(h.lane.isEpochCurrent(childEpoch), true, "learning the first root path preserves child reads");
  h.lane.sync(true);

  const reading = h.lane.readTail(h.factory);
  h.lane.retire("scope");
  h.lane.bind(null);
  assert.equal(h.lane.isEpochCurrent(childEpoch), false);
  assert.equal(h.watches[0].closed, true);
  h.lane.bind(transcript);
  await reading;
  await drain(h.lane);

  assert.equal(h.reads.length, 1);
  assert.equal(h.reads[0].committed, false);
  assert.equal(h.lane.snapshot().path, transcript);
  assert.equal(h.lane.snapshot().cursor, null);
});
