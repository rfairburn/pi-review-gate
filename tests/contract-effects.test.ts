import assert from "node:assert/strict";
import test from "node:test";
import {
  BrowserInteractionEffectLifecycle,
  type BrowserInteractionResult,
} from "../src/web/browser-interaction-effects";
import { OperationDeadline } from "../src/web/browser-operations";

const identity = {
  session: "session-contract",
  tab: "tab-contract",
  generation: "generation-contract",
  url: "https://example.com/",
} as const;

function result(
  owner: BrowserInteractionEffectLifecycle,
  token: Parameters<BrowserInteractionEffectLifecycle["result"]>[0],
  operation: BrowserInteractionResult["operation"],
  consequence: BrowserInteractionResult["consequence"],
  approval: BrowserInteractionResult["approval"] = "not_required",
  navigated = false,
): BrowserInteractionResult {
  return owner.result(token, identity, operation, consequence, approval, "bounded_stable", navigated);
}

test("interaction effect owner isolates operation captures and guards completion by identity", () => {
  const owner = new BrowserInteractionEffectLifecycle();
  const upload = owner.beginUpload();
  owner.observe({ kind: "request" });
  owner.observe({ kind: "dialog" });

  const form = owner.beginForm();
  owner.observe({ kind: "navigation" });
  owner.observe({ kind: "popup", tab: "popup-tab" });
  owner.finish(upload);
  owner.observe({ kind: "request" });

  const click = owner.beginClick();
  const download = owner.observe({ kind: "download" });
  assert.ok(download);
  owner.retainDownload(download, "download-click");
  owner.finish(form);
  owner.observe({ kind: "request" });

  const uploaded = result(owner, upload, "upload", "file_upload", "human");
  assert.equal(uploaded.confirmed, true);
  assert.equal(uploaded.effects.navigation, "not_observed");
  assert.equal(uploaded.effects.observedDialogsDismissed, 1);
  assert.equal(uploaded.effects.network, "observed");
  assert.equal(uploaded.effects.download, "not_observed");

  const filled = result(owner, form, "fill", "local_editing", "not_required", true);
  assert.equal(filled.effects.navigation, "observed");
  assert.equal(filled.effects.observedPopupTabs, 1);
  assert.equal(filled.effects.observedDialogsDismissed, 0);
  assert.equal(filled.effects.network, "observed");

  const clickEffects = owner.effects(click, false, "bounded_stable");
  assert.equal(clickEffects.download, "retained");
  assert.deepEqual(clickEffects.retainedDownloadHandles, ["download-click"]);
  assert.equal(clickEffects.network, "observed", "a stale form finish leaves the click capture active");

  owner.finish(click);
  assert.equal(owner.observe({ kind: "dialog" }), undefined, "the current capture is cleared only by its own finish");
  assert.throws(
    () => result(owner, upload, "click", "unknown_or_mixed"),
    /does not match its capture token/u,
    "an operation token cannot be projected as a different operation family",
  );

  const saved = owner.downloadSaveResult(identity, "human");
  assert.equal(saved.operation, "download_save");
  assert.equal(saved.confirmed, true);
  assert.deepEqual(saved.effects, {
    navigation: "not_observed",
    observedPopupTabs: 0,
    observedOverflowPopupsClosed: 0,
    observedDialogsDismissed: 0,
    download: "not_observed",
    network: "not_observed",
    accounting: "bounded_stable",
  });
});

test("re-entrant dialog and download actions stamp the capture active at event entry", async () => {
  const owner = new BrowserInteractionEffectLifecycle();
  const first = owner.beginClick();
  const dialog = owner.observe({ kind: "dialog" });
  const download = owner.observe({ kind: "download" });
  assert.ok(dialog);
  assert.ok(download);

  const second = owner.beginUpload();
  const dialogFailure = new Error("dialog settlement sentinel");
  const dialogSettlement = Promise.reject(dialogFailure);
  void dialogSettlement.catch(() => undefined);
  owner.settle(dialog, dialogSettlement);
  owner.settle(download, Promise.resolve());
  owner.retainDownload(download, "download-original");

  const firstEffects = owner.effects(first, false, "bounded_stable");
  assert.deepEqual(firstEffects.retainedDownloadHandles, ["download-original"]);
  assert.equal(firstEffects.observedDialogsDismissed, 1);
  const secondResult = result(owner, second, "upload", "file_upload");
  assert.equal(secondResult.effects.download, "not_observed");
  assert.equal(secondResult.effects.retainedDownloadHandles, undefined);

  owner.finish(first);
  owner.observe({ kind: "request" });
  assert.equal(result(owner, second, "upload", "file_upload").effects.network, "observed");

  const deadline = new OperationDeadline("BrowserInteractionEffectContract", 500);
  try {
    await assert.rejects(
      owner.account(first, deadline),
      (error) => {
        assert.equal(error, dialogFailure, "the original capture drains its own rejected settlement");
        return true;
      },
    );
  } finally {
    deadline.dispose();
    owner.finish(second);
  }
});

test("accounting drains a popup settlement added while an earlier settlement settles", async () => {
  const owner = new BrowserInteractionEffectLifecycle();
  const capture = owner.beginClick();
  const dialog = owner.observe({ kind: "dialog" });
  assert.ok(dialog);

  const firstSettlement = Promise.resolve();
  const lateFailure = new Error("late popup settlement sentinel");
  const lateSettlement = Promise.reject(lateFailure);
  void lateSettlement.catch(() => undefined);
  owner.settle(dialog, firstSettlement);

  // Attach this reaction before accounting starts. It runs before the drain's
  // all-settled reaction for the already-resolved first batch, so the new
  // popup settlement is added after that batch was sliced but before drain
  // continues to the next batch.
  void firstSettlement.then(() => {
    const popup = owner.observe({ kind: "popup" });
    assert.ok(popup);
    owner.settle(popup, lateSettlement);
  });

  const deadline = new OperationDeadline("BrowserInteractionEffectContract", 500);
  try {
    await assert.rejects(
      owner.account(capture, deadline),
      (error) => {
        assert.equal(error, lateFailure, "the dynamically added settlement is drained");
        return true;
      },
    );
  } finally {
    deadline.dispose();
  }

  const projected = owner.effects(capture, false, "bounded_stable");
  assert.equal(projected.observedDialogsDismissed, 1);
  assert.equal(projected.observedOverflowPopupsClosed, 1);
  owner.finish(capture);
});
