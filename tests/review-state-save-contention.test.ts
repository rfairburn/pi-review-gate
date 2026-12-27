import assert from "node:assert/strict";
import { closeSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import { reviewStateSaveNotice } from "../src/replace-file";
import { SessionStateStore } from "../src/session-state";
import { createState } from "../src/state";
import { writeReviewDeliveryReceipt } from "../src/transmission";

const NO_WORK = { waveRoots: [], bundles: [] };

/** Hold `path` open, as a scanner would, while `run` starts; release it after `ms`. */
async function whileOpen<T>(path: string, ms: number, run: () => Promise<T>): Promise<T> {
  const fd = openSync(path, "r");
  const released = new Promise<void>((resolve) => {
    setTimeout(() => { closeSync(fd); resolve(); }, ms);
  });
  try {
    return await run();
  } finally {
    await released;
  }
}

function fixture(): { root: string; store: SessionStateStore } {
  const root = mkdtempSync(join(tmpdir(), "review-state-contention-"));
  return { root, store: new SessionStateStore({ sessionId: "contention", sessionFile: join(root, "conversation.jsonl"), cwd: root }) };
}

test("saving review state waits out another program that briefly has the file open", async () => {
  const { root, store } = fixture();
  try {
    await store.save(createState(), NO_WORK);
    assert.equal(await whileOpen(store.path, 80, () => store.save(createState(), NO_WORK)), true);
    assert.equal((JSON.parse(readFileSync(store.path, "utf8")) as { revision: number }).revision, 2, "the new state was saved");
    assert.deepEqual(readdirSync(root), [basename(store.path)]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("recording a review delivery waits out another program that briefly has the file open", async () => {
  const root = mkdtempSync(join(tmpdir(), "review-delivery-contention-"));
  try {
    await writeReviewDeliveryReceipt(root, "passed", "first");
    await whileOpen(join(root, "delivery.json"), 80, () => writeReviewDeliveryReceipt(root, "passed", "second"));
    const saved = JSON.parse(readFileSync(join(root, "delivery.json"), "utf8")) as { deliveries: unknown[] };
    assert.equal(saved.deliveries.length, 2, "both deliveries are recorded");
    assert.deepEqual(readdirSync(root), ["delivery.json"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("review state that stays open elsewhere fails the save, keeps the old state and leaves no temporary file", async () => {
  const { root, store } = fixture();
  try {
    await store.save(createState(), NO_WORK);
    const before = readFileSync(store.path, "utf8");
    const fd = openSync(store.path, "r");
    try {
      if (process.platform === "win32") {
        await assert.rejects(store.save(createState(), NO_WORK), (error) => {
          assert.match(reviewStateSaveNotice(error), /could not be saved \((EPERM|EBUSY|EACCES)\); recovery is not confirmed$/);
          return true;
        });
        assert.equal(readFileSync(store.path, "utf8"), before);
      } else {
        assert.equal(await store.save(createState(), NO_WORK), true, "other platforms replace an open file");
      }
    } finally {
      closeSync(fd);
    }
    assert.deepEqual(readdirSync(root), [basename(store.path)]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the save warning names the error code but never the private path", () => {
  const plain = "review gate: automatic review state could not be saved; recovery is not confirmed";
  const denied = Object.assign(new Error("EPERM: rename 'C:\\private\\x'"), { code: "EPERM" });
  assert.equal(reviewStateSaveNotice(denied), "review gate: automatic review state could not be saved (EPERM); recovery is not confirmed");
  assert.equal(reviewStateSaveNotice(), plain);
  assert.equal(reviewStateSaveNotice(new Error("private detail")), plain);
  assert.equal(reviewStateSaveNotice(Object.assign(new Error("x"), { code: "E C:\\private" })), plain);
});
