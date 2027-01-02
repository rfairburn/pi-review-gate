/**
 * The staged review basis owns three reversible window transitions: a Git-loss
 * replacement, a Git-loss Tools-only fallback, and a snapshot recovery. These
 * tests drive the owner with the real window functions, then drive recovery
 * through the real settlement and a real raw checkpoint.
 */
import assert from "node:assert/strict";
import { mkdtemp, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { loadReviewCheckpoint, reviewCheckpointSessionDirectory } from "../src/review-checkpoint";
import { settleReviewEvidence, type SettledBaseline } from "../src/review-evidence-settlement";
import { PrivateReviewBasis, StagedReviewBasis, type StagedCompletionRule } from "../src/staged-review-basis";
import {
  beginAgentRun,
  completeActiveExchange,
  createState,
  rememberUserRequest,
  setReviewWindowCheckpointBaseline,
  type ReviewBaseline,
  type ReviewExchangeContext,
  type ReviewWindow,
} from "../src/state";
import { disposableAgentDir, testCheckpointScope } from "./checkpoint-scope-helpers";
import { fakeNeedsChangesConfig } from "./helpers";

const RULES: readonly StagedCompletionRule[] = ["recorded_exchange", "next_bound_sequence"];
const ROOT = join(tmpdir(), "contract-basis");
/** These tests leave a release pending, so an unexpected wait on it must fail, not hang. */
const HELD = { timeout: 5_000 };

function toolBasis(cwd: string, capturedAt: string): Extract<ReviewBaseline, { kind: "tool" }> {
  return { kind: "tool", cwd, capturedAt };
}

/** A window with one live exchange and one request that exchange has not settled. */
function liveWindow(cwd = ROOT) {
  const state = createState();
  rememberUserRequest(state, "change the file");
  beginAgentRun(state);
  const original = toolBasis(cwd, "2026-01-01T00:00:00.000Z");
  setReviewWindowCheckpointBaseline(state, original);
  const window = state.reviewWindow!;
  const exchange = window.activeExchange!;
  assert.equal(exchange.baseline, original);
  return { state, window, exchange, original };
}

function complete(window: ReviewWindow): ReviewExchangeContext {
  const completed = completeActiveExchange(window, {
    workspaceChanges: [], sideEffectChanges: [], workspacePatch: "", sideEffectPatch: "",
  });
  assert.ok(completed);
  return completed;
}

/** A private basis whose release stays pending until `settle` is called. */
function heldBasis() {
  const basis = toolBasis(ROOT, "2026-01-02T00:00:00.000Z");
  let releases = 0;
  let settle = (): void => undefined;
  const settled = new Promise<void>((resolve) => { settle = resolve; });
  const held = new PrivateReviewBasis(basis, () => { releases += 1; return settled; });
  return { basis, held, settle, releases: () => releases };
}

/** Move both bases the way a settlement's publication does. */
function publishTo(window: ReviewWindow, basis: ReviewBaseline): void {
  window.baseline = basis;
  if (window.activeExchange) window.activeExchange.baseline = basis;
}

// --- The private release right -------------------------------------------------

test("a private basis starts its release synchronously and only once, even while it is pending", HELD, async () => {
  const { held, settle, releases } = heldBasis();
  const first = held.release();
  assert.equal(releases(), 1, "the release starts before the caller yields");
  await held.release();
  assert.equal(releases(), 1, "an overlapping release neither repeats nor waits");
  settle();
  await first;
  await held.release();
  assert.equal(releases(), 1);
});

test("a strict release replaces the ordinary one, reports its failure and spends the right", HELD, async () => {
  const { held, releases } = heldBasis();
  await assert.rejects(held.release(async () => { throw new Error("unconfirmed"); }), /^Error: unconfirmed$/);
  await held.release();
  assert.equal(releases(), 0, "the warning-only release never follows a failed strict one");
});

test("a transferred basis is never released, strictly or otherwise", HELD, async () => {
  const { held, releases } = heldBasis();
  held.transfer();
  await held.release();
  await held.release(async () => { throw new Error("must not run"); });
  assert.equal(releases(), 0);
});

// --- Cancellation ---------------------------------------------------------------

for (const rule of RULES) {
  test(`cancel (${rule}) restores every original synchronously, before its release settles`, HELD, async () => {
    const { state, window, exchange, original } = liveWindow();
    const requestIndex = window.nextExchangeRequestIndex;
    const { basis, held, settle, releases } = heldBasis();
    const staged = new StagedReviewBasis(window, held, rule);
    publishTo(window, basis);
    staged.recordCompletion(complete(window));
    rememberUserRequest(state, "a request that arrived later");
    assert.notEqual(window.nextExchangeRequestIndex, requestIndex);

    const cancelling = staged.cancel();
    assert.equal(window.baseline, original);
    assert.equal(window.activeExchange, exchange, "the original exchange object is live again");
    assert.equal(exchange.baseline, original);
    assert.deepEqual(window.exchanges, []);
    assert.equal(window.nextExchangeRequestIndex, requestIndex);
    assert.equal(window.requestHistory.length, 2, "later requests are kept");
    assert.equal(releases(), 1);

    assert.equal(await staged.cancel(), false, "a repeated cancellation does not wait for the first");
    settle();
    assert.equal(await cancelling, true);
    assert.equal(releases(), 1);
  });

  test(`cancel (${rule}) before any completion restores only the bases`, async () => {
    const { window, exchange, original } = liveWindow();
    const { basis, held, settle } = heldBasis();
    settle();
    const staged = new StagedReviewBasis(window, held, rule);
    publishTo(window, basis);
    assert.equal(await staged.cancel(), true);
    assert.equal(window.baseline, original);
    assert.equal(window.activeExchange, exchange);
    assert.equal(exchange.baseline, original);
  });

  test(`cancel (${rule}) leaves newer bases and a newer active exchange alone`, async () => {
    const { state, window } = liveWindow();
    const { held, settle, releases } = heldBasis();
    settle();
    const staged = new StagedReviewBasis(window, held, rule);
    const completed = complete(window);
    staged.recordCompletion(completed);
    beginAgentRun(state);
    const newer = window.activeExchange!;
    const newerBasis = toolBasis(ROOT, "2026-01-03T00:00:00.000Z");
    publishTo(window, newerBasis);
    const requestIndex = window.nextExchangeRequestIndex;

    assert.equal(await staged.cancel(), true);
    assert.equal(window.baseline, newerBasis);
    assert.equal(window.activeExchange, newer);
    assert.equal(newer.baseline, newerBasis);
    assert.deepEqual(window.exchanges, [completed]);
    assert.equal(window.nextExchangeRequestIndex, requestIndex);
    assert.equal(releases(), 1, "the private record is still released");
  });
}

test("the recorded rule refuses a lookalike completion that the sequence rule accepts", async () => {
  for (const rule of RULES) {
    const { window, exchange } = liveWindow();
    const staged = new StagedReviewBasis(window, new PrivateReviewBasis(toolBasis(ROOT, "x")), rule);
    const own = complete(window);
    staged.recordCompletion(own);
    const lookalike = { ...own };
    window.exchanges[0] = lookalike;
    const accepts = rule === "next_bound_sequence";
    assert.equal(staged.ownsCompletedExchange(), accepts, rule);
    await staged.cancel();
    assert.deepEqual(window.exchanges, accepts ? [] : [lookalike], rule);
    assert.equal(window.activeExchange, accepts ? exchange : undefined, rule);
  }
});

test("the sequence rule refuses a different sequence and more than one appended exchange", async () => {
  for (const tamper of [
    (window: ReviewWindow) => { window.exchanges[0] = { ...window.exchanges[0]!, sequence: 99 }; },
    (window: ReviewWindow) => { window.exchanges.unshift({ ...window.exchanges[0]!, sequence: 99 }); },
  ]) {
    const { window } = liveWindow();
    const staged = new StagedReviewBasis(window, new PrivateReviewBasis(toolBasis(ROOT, "x")), "next_bound_sequence");
    complete(window);
    tamper(window);
    const before = [...window.exchanges];
    assert.equal(staged.ownsCompletedExchange(), false);
    await staged.cancel();
    assert.deepEqual(window.exchanges, before);
    assert.equal(window.activeExchange, undefined);
  }
});

test("the recorded rule undoes nothing until this run records its completion", async () => {
  const { window } = liveWindow();
  const staged = new StagedReviewBasis(window, new PrivateReviewBasis(toolBasis(ROOT, "x")), "recorded_exchange");
  const unrecorded = complete(window);
  assert.equal(staged.ownsCompletedExchange(), false);
  await staged.cancel();
  assert.deepEqual(window.exchanges, [unrecorded]);
  assert.equal(window.activeExchange, undefined);
});

test("completion ownership requires no active exchange and, without an original one, no new completion", () => {
  const { state, window } = liveWindow();
  const live = new StagedReviewBasis(window, new PrivateReviewBasis(toolBasis(ROOT, "x")), "recorded_exchange");
  assert.equal(live.ownsCompletedExchange(), false, "the original exchange is still active");
  live.recordCompletion(complete(window));
  assert.equal(live.ownsCompletedExchange(), true);

  const idle = new StagedReviewBasis(window, new PrivateReviewBasis(toolBasis(ROOT, "y")), "recorded_exchange");
  assert.equal(idle.ownsCompletedExchange(), true, "nothing was active and nothing completed since");
  beginAgentRun(state);
  assert.equal(idle.ownsCompletedExchange(), false);
  complete(window);
  assert.equal(idle.ownsCompletedExchange(), false, "another run completed an exchange since staging");
  assert.equal(live.ownsCompletedExchange(), false, "a newer completion took the last position");
});

// --- Commitment -----------------------------------------------------------------

test("a committed transition publishes once, cannot be cancelled and never releases its record", HELD, async () => {
  const { window } = liveWindow();
  const { basis, held, releases } = heldBasis();
  const staged = new StagedReviewBasis(window, held, "recorded_exchange");
  const completed = complete(window);
  staged.recordCompletion(completed);
  const published: Array<ReviewExchangeContext | undefined> = [];
  const publish = (own: ReviewExchangeContext | undefined): void => { published.push(own); window.baseline = basis; };
  assert.equal(staged.commit(publish), "committed");
  assert.equal(staged.commit(publish), "already_committed");
  assert.equal(published.length, 1);
  assert.equal(published[0], completed, "the publication receives this run's exact completion");
  assert.equal(await staged.cancel(), false);
  assert.equal(staged.revert(), false);
  await held.release();
  assert.equal(releases(), 0);
  assert.equal(window.baseline, basis);
  assert.deepEqual(window.exchanges, [completed]);
});

test("a publication that throws midway keeps its error and stays cancellable", async () => {
  const { window, exchange, original } = liveWindow();
  const { basis, held, settle, releases } = heldBasis();
  settle();
  const staged = new StagedReviewBasis(window, held, "recorded_exchange");
  staged.recordCompletion(complete(window));
  const failure = new Error("ownership changed");
  assert.throws(() => staged.commit(() => { window.baseline = basis; throw failure; }), (error) => error === failure);
  assert.equal(releases(), 0, "a failed commit does not release by itself");
  assert.equal(await staged.cancel(), true);
  assert.equal(window.baseline, original);
  assert.equal(window.activeExchange, exchange);
  assert.equal(releases(), 1);
});

test("a publication that threw can be retried", () => {
  const { window } = liveWindow();
  const staged = new StagedReviewBasis(window, new PrivateReviewBasis(toolBasis(ROOT, "x")), "recorded_exchange");
  assert.throws(() => staged.commit(() => { throw new Error("not yet"); }), /not yet/);
  assert.equal(staged.commit(() => undefined), "committed");
});

test("a cancelled or reverted transition never publishes", async () => {
  for (const undo of [(staged: StagedReviewBasis) => staged.cancel(), async (staged: StagedReviewBasis) => staged.revert()]) {
    const staged = new StagedReviewBasis(liveWindow().window, new PrivateReviewBasis(toolBasis(ROOT, "x")), "next_bound_sequence");
    assert.equal(await undo(staged), true);
    assert.equal(staged.commit(() => assert.fail("must not publish")), "cancelled");
  }
});

test("revert restores the originals but leaves the release to its caller", async () => {
  const { window, original } = liveWindow();
  const { basis, held, settle, releases } = heldBasis();
  settle();
  const staged = new StagedReviewBasis(window, held, "next_bound_sequence");
  publishTo(window, basis);
  assert.equal(staged.revert(), true);
  assert.equal(window.baseline, original);
  assert.equal(releases(), 0);
  assert.equal(await staged.cancel(), false);
  assert.equal(releases(), 0, "an earlier revert already decided the outcome");
  await held.release();
  assert.equal(releases(), 1);
});

test("a transition without a window still owns its phase and release", async () => {
  const { held, settle, releases } = heldBasis();
  settle();
  const staged = new StagedReviewBasis(undefined, held, "recorded_exchange");
  assert.equal(staged.ownsCompletedExchange(), false);
  assert.equal(await staged.cancel(), true);
  assert.equal(releases(), 1);
});

// --- Recovery through the real settlement ----------------------------------------

async function settleRecovery(t: TestContext, options: {
  defer: boolean;
  windowless?: boolean;
  signal?: AbortSignal;
  notify?: (message: string) => void;
}) {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "prg-basis-")));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await writeFile(join(cwd, "kept.txt"), "kept\n");
  const opened = liveWindow(cwd);
  const scope = testCheckpointScope(disposableAgentDir());
  const settle = async (): Promise<SettledBaseline> => {
    const settled = await settleReviewEvidence({
      cwd, request: "recover", before: opened.original, window: options.windowless ? undefined : opened.window, config: fakeNeedsChangesConfig(),
      checkpointScope: scope, signal: options.signal, notify: options.notify,
      evidencePolicy: { toolOnly: false, snapshotFailureFallback: true, scope: "worktree" },
    }, { deferRecoveredBaselinePromotion: options.defer });
    assert.ok(!("evidenceUnavailable" in settled));
    return settled;
  };
  const recordExists = async (settled: SettledBaseline): Promise<boolean> => {
    const basis = settled.reviewedBaseline;
    assert.ok(basis?.kind === "checkpoint");
    return (await loadReviewCheckpoint(cwd, basis.descriptor, { scope })).status === "ok";
  };
  /** Published records, whoever owns them; the directory appears with the first. */
  const recordCount = async (): Promise<number> =>
    (await readdir(reviewCheckpointSessionDirectory(scope), { recursive: true })).filter((path) => path.endsWith("record.json")).length;
  return { ...opened, settle, recordExists, recordCount, directory: reviewCheckpointSessionDirectory(scope) };
}

test("a windowless recovery can retry an unconfirmed orphan release", async (t) => {
  const warnings: string[] = [];
  const { settle, recordExists, directory } = await settleRecovery(t, {
    defer: false, windowless: true, notify: (message) => { warnings.push(message); },
  });
  const settled = await settle();
  assert.ok(settled.releaseOrphan);
  const records = (await readdir(directory, { recursive: true })).filter((file) => file.endsWith("record.json"));
  assert.equal(records.length, 1);
  const record = join(directory, records[0]);
  warnings.length = 0;
  await rename(record, `${record}.held`);
  try {
    await settled.releaseOrphan();
    assert.match(warnings.join("\n"), /releasing the recovered review checkpoint/);
  } finally {
    await rename(`${record}.held`, record);
  }
  assert.equal(await recordExists(settled), true);
  await settled.releaseOrphan();
  assert.equal(await recordExists(settled), false);
});

test("a deferred recovery cancelled after its exchange completed restores the window and deletes its record", async (t) => {
  const { window, exchange, original, settle, recordExists } = await settleRecovery(t, { defer: true });
  const settled = await settle();
  assert.equal(window.baseline, original, "the recovered basis stays private until its commit");
  assert.equal(await recordExists(settled), true);
  complete(window);

  const cancelling = settled.cancelSettlement!();
  assert.equal(window.baseline, original);
  assert.equal(window.activeExchange, exchange);
  assert.deepEqual(window.exchanges, []);
  assert.equal(await cancelling, true);
  assert.equal(await recordExists(settled), false);
  assert.equal(await settled.cancelSettlement!(), false);
  assert.throws(() => settled.promoteBaseline!(), { message: "review gate: a cancelled recovery baseline cannot be committed" });
  assert.equal(window.baseline, original);
});

test("a committed recovery keeps its basis and record through repeated commits and cancellation", async (t) => {
  const { window, settle, recordExists, recordCount } = await settleRecovery(t, { defer: true });
  const settled = await settle();
  const completed = complete(window);
  settled.promoteBaseline!();
  settled.promoteBaseline!();
  assert.equal(await settled.cancelSettlement!(), false);
  assert.equal(window.baseline, settled.reviewedBaseline);
  assert.deepEqual(window.exchanges, [completed]);
  assert.equal(await recordExists(settled), true);
  assert.equal(await recordCount(), 1);
});

test("an undeferred recovery commits both bases before the settlement returns", async (t) => {
  const { window, exchange, settle, recordExists } = await settleRecovery(t, { defer: false });
  const settled = await settle();
  assert.equal(window.baseline, settled.reviewedBaseline);
  assert.equal(exchange.baseline, settled.reviewedBaseline);
  assert.equal(settled.ownershipTransferred, true);
  assert.equal(settled.releaseOrphan, undefined, "the window owns the record");
  assert.equal(await settled.cancelSettlement!(), false);
  assert.equal(await recordExists(settled), true);
});

test("a recovery whose mandatory warning fails keeps that error, the original bases and no record", async (t) => {
  const failure = new Error("the warning could not be shown");
  const { window, exchange, original, settle, recordCount } = await settleRecovery(t, {
    defer: true, notify: () => { throw failure; },
  });
  await assert.rejects(settle(), (error) => error === failure);
  assert.equal(window.baseline, original);
  assert.equal(window.activeExchange, exchange);
  assert.equal(exchange.baseline, original);
  assert.equal(await recordCount(), 0, "the capture published before the warning was released");
});
