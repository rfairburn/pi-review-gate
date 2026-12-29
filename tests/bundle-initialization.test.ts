import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import test from "node:test";
import {
  createReviewBundle, createReviewerQuestionBundle, removeTransientWindowBundle, stageNativeReviewBundle,
  syncNativeReviewWindowArtifacts, syncReviewWindowArtifacts, type ReviewBundleInput,
} from "../src/bundle";
import type { ReviewExchangeContext } from "../src/state";
import { plantDirectoryLinkSync } from "./helpers/directory-link";

const mutableFs = createRequire(__filename)("node:fs") as typeof fs;
const mutableFsp = createRequire(__filename)("node:fs/promises") as typeof fsp;
const real = { ...fs, ...fsp, mkdirSync: fs.mkdirSync, mkdtempSync: fs.mkdtempSync, rmSync: fs.rmSync, writeFileSync: fs.writeFileSync, lstatSync: fs.lstatSync, renameSync: fs.renameSync };

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

async function within(promise: Promise<void>): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([promise, new Promise<void>((_, reject) => {
      timer = setTimeout(() => reject(new Error("initialization fixture did not reach its expected barrier")), 10_000);
    })]);
  } finally { if (timer) clearTimeout(timer); }
}

/** Builtin fault injection is scoped to one awaited invocation, with no child processes. */
async function fixture(run: (context: {
  parent: string;
  neighbor: string;
  roots: string[];
  warnings: unknown[][];
  input: ReviewBundleInput;
  patch: (module: object, name: string, replacement: unknown) => void;
}) => Promise<void>) {
  const parent = await fsp.mkdtemp(join(tmpdir(), "bundle-init-test-"));
  const neighbor = join(parent, "neighbor");
  const restores: Array<() => void> = [];
  const roots: string[] = [];
  const warnings: unknown[][] = [];
  const patch = (module: object, name: string, replacement: unknown) => {
    const record = module as Record<string, unknown>;
    const original = record[name];
    record[name] = replacement;
    restores.push(() => { record[name] = original; });
  };
  try {
    await fsp.mkdir(neighbor);
    await fsp.writeFile(join(neighbor, "sentinel"), "untouched");
    patch(mutableFs, "mkdtempSync", (prefix: string) => {
      const path = real.mkdtempSync(join(parent, basename(prefix)));
      roots.push(path);
      return path;
    });
    patch(console, "warn", (...args: unknown[]) => { warnings.push(args); });
    await run({ parent, neighbor, roots, warnings, patch, input: { cwd: parent, request: "request", submittedChanges: [], patch: "patch" } });
    assert.equal(await fsp.readFile(join(neighbor, "sentinel"), "utf8"), "untouched");
  } finally {
    for (const restore of restores.reverse()) restore();
    // All entries below this exclusive fixture parent are created by this test, including
    // deliberately substituted roots and preserved quarantine evidence. No prefix sweeping.
    await real.rm(parent, { recursive: true, force: true });
  }
}

function exchange(): ReviewExchangeContext {
  return { sequence: 1, startedAt: "test", endedAt: "test", workspaceChanges: [], sideEffectChanges: [], workspacePatch: "", sideEffectPatch: "", evidenceEvents: [], assistantSummaries: [], userRequests: [] };
}

function sha256(bytes: string | Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Bundle-relative location of these exact bytes, computed independently of the store. */
function stored(content: string): string {
  return join("content", sha256(content));
}

function change(oldContent: string, newContent: string, path = "large.ts") {
  return { path, status: "modified" as const, binary: false, oversized: false, oldContent, newContent };
}

/** Read one pass's or exchange's captured content the way a reviewer does: through its index only.
 * Digests of the bytes read keep failures legible. */
async function retrieve(dir: string): Promise<Record<string, string>> {
  const index = JSON.parse(await fsp.readFile(join(dir, "artifacts", "index.json"), "utf8")) as Array<{ kind: string; path: string; artifactPath: string }>;
  const contents: Record<string, string> = {};
  for (const entry of index) {
    assert.equal(isAbsolute(entry.artifactPath), false);
    contents[`${entry.kind} ${entry.path}`] = sha256(await fsp.readFile(join(dir, entry.artifactPath)));
  }
  return contents;
}

function digests(contents: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(contents).map(([label, content]) => [label, sha256(content)]));
}

async function contentNames(dir: string): Promise<string[]> {
  return (await fsp.readdir(join(dir, "content"))).sort();
}

function namesOf(...contents: string[]): string[] {
  return contents.map(sha256).sort();
}

const LARGE = Array.from({ length: 20_000 }, (_, line) => `export const value${line} = ${line};\n`).join("");
const EDIT_1 = LARGE.replace("value7 = 7;", "value7 = 'first edit';");
const EDIT_2 = EDIT_1.replace("value9 = 9;", "value9 = 'second edit \u2713';");

for (const question of [false, true]) {
  test(`failed ${question ? "question" : "review"} invocation mkdir removes only its newly owned root`, async () => {
    await fixture(async ({ input, patch, roots, warnings }) => {
      const failure = new Error("invocation mkdir failed");
      patch(mutableFsp, "mkdir", async () => { throw failure; });
      await assert.rejects(question ? createReviewerQuestionBundle({ ...input, question: "why?" }) : createReviewBundle(input), (error) => error === failure);
      assert.equal(roots.length, 2, "bundle plus private cleanup directory");
      for (const root of roots) assert.equal(fs.existsSync(root), false);
      assert.equal(warnings.length, 0);
    });
  });
}

test("failure drains late artifact and exchange writes before removing the root", async () => {
  await fixture(async ({ input, patch, roots, warnings }) => {
    const gate = deferred();
    const allNestedStarted = deferred();
    const started = new Set<string>();
    let settled = 0;
    const failure = new Error("initial write failed");
    patch(mutableFsp, "mkdir", async (path: string, ...args: unknown[]) => {
      const kind = basename(path) === "content" ? "artifact"
        : path.includes(join("exchanges", "0001")) ? "exchange" : undefined;
      if (kind) {
        started.add(kind);
        if (started.size === 2) allNestedStarted.resolve();
        await gate.promise;
      }
      return (real.mkdir as Function)(path, ...args);
    });
    patch(mutableFsp, "writeFile", async (path: string, ...args: unknown[]) => {
      if (path.endsWith(join("reviews", "0001", "request.md"))) throw failure;
      await (real.writeFile as Function)(path, ...args);
      if (path.includes(join("content", "")) || path.includes(join("exchanges", "0001"))) settled++;
    });
    const run = createReviewBundle({ ...input, exchanges: [exchange()], submittedChanges: [{ path: "late/file", status: "modified", binary: false, oversized: false, oldContent: "before", newContent: "after" }] });
    let finished = false;
    const observed = run.then(() => { finished = true; }, (error) => { finished = true; assert.equal(error, failure); });
    try {
      await within(allNestedStarted.promise);
      assert.equal(finished, false);
      assert.ok(fs.existsSync(roots[0]!));
      assert.equal(roots.length, 1, "cleanup cannot start while nested writes are outstanding");
    } finally {
      gate.resolve();
      await observed;
    }
    assert.ok(settled > 3);
    for (const root of roots) assert.equal(fs.existsSync(root), false);
    assert.equal(warnings.length, 0);
  });
});

test("a rejected nested artifact helper still drains its later sibling writes", async () => {
  await fixture(async ({ input, patch, roots }) => {
    const gate = deferred();
    const started = deferred();
    const failure = new Error("artifact failed");
    patch(mutableFsp, "writeFile", async (path: string, ...args: unknown[]) => {
      if (path.includes(stored("before"))) throw failure;
      if (path.includes(stored("after"))) { started.resolve(); await gate.promise; }
      return (real.writeFile as Function)(path, ...args);
    });
    let finished = false;
    const observed = createReviewBundle({ ...input, submittedChanges: [{ path: "late/file", status: "modified", binary: false, oversized: false, oldContent: "before", newContent: "after" }] })
      .then(() => assert.fail("expected failure"), (error) => { finished = true; assert.equal(error, failure); });
    try {
      await within(started.promise);
      assert.equal(finished, false);
      assert.equal(roots.length, 1);
    } finally { gate.resolve(); await observed; }
    for (const root of roots) assert.equal(fs.existsSync(root), false);
  });
});

test("synchronous nested artifact setup failure drains writes started before its array was returned", async () => {
  await fixture(async ({ input, patch, roots }) => {
    const gate = deferred();
    const setupFailed = deferred();
    const failure = new Error("nested content getter failed");
    let lateWriteCompleted = false;
    patch(mutableFsp, "mkdir", async (path: string, ...args: unknown[]) => {
      if (basename(path) === "content") await gate.promise;
      return (real.mkdir as Function)(path, ...args);
    });
    patch(mutableFsp, "writeFile", async (path: string, ...args: unknown[]) => {
      await (real.writeFile as Function)(path, ...args);
      if (path.includes(stored("before"))) lateWriteCompleted = true;
    });
    const change = {
      path: "late/file", status: "modified" as const, binary: false, oversized: false,
      oldContent: "before",
      get newContent(): string { setupFailed.resolve(); throw failure; },
    };
    const observed = assert.rejects(createReviewBundle({ ...input, submittedChanges: [change] }), (error) => error === failure);
    try {
      await within(setupFailed.promise);
      assert.equal(lateWriteCompleted, false);
      assert.equal(roots.length, 1);
    } finally { gate.resolve(); await observed; }
    assert.equal(lateWriteCompleted, true);
    for (const root of roots) assert.equal(fs.existsSync(root), false);
  });
});

test("synchronous metadata serialization failure drains writes already started", async () => {
  await fixture(async ({ input, patch, roots }) => {
    const gate = deferred();
    const failure = new Error("toJSON failed");
    let writes = 0;
    patch(mutableFsp, "writeFile", async (path: string, ...args: unknown[]) => {
      await gate.promise;
      await (real.writeFile as Function)(path, ...args);
      writes++;
    });
    const setupFailed = deferred();
    const metadata = { toJSON() { setupFailed.resolve(); throw failure; } };
    let finished = false;
    const observed = createReviewBundle({ ...input, metadata }).then(() => assert.fail("expected failure"), (error) => { finished = true; assert.equal(error, failure); });
    try {
      // Allocation and invocation mkdir have completed once the metadata serializer is called.
      await within(setupFailed.promise);
      assert.equal(finished, false);
    } finally { gate.resolve(); await observed; }
    assert.equal(writes, 4);
    for (const root of roots) assert.equal(fs.existsSync(root), false);
  });
});

test("synchronously throwing write setup preserves that error and drains earlier writes", async () => {
  await fixture(async ({ input, patch, roots }) => {
    const gate = deferred();
    const started = deferred();
    const failure = new Error("synchronous write setup");
    let completed = false;
    patch(mutableFsp, "writeFile", (path: string, ...args: unknown[]) => {
      if (path.endsWith("changed-files.json")) { started.resolve(); throw failure; }
      return gate.promise.then(async () => { await (real.writeFile as Function)(path, ...args); completed = true; });
    });
    const observed = assert.rejects(createReviewBundle(input), (error) => error === failure);
    try { await within(started.promise); assert.equal(completed, false); assert.equal(roots.length, 1); }
    finally { gate.resolve(); await observed; }
    assert.equal(completed, true);
    for (const root of roots) assert.equal(fs.existsSync(root), false);
  });
});

for (const substitution of ["directory", "symlink", "identity-unknown", "capture-unknown", "handle-unknown"] as const) {
  test(`${substitution}: cleanup refuses unsafe ownership without masking initialization failure`, async () => {
    await fixture(async ({ input, patch, roots, parent, neighbor, warnings }) => {
      const failure = new Error("initialization failed");
      let savedRoot: string | undefined;
      let failLookup = substitution === "capture-unknown";
      patch(mutableFs, "lstatSync", (path: string, options: unknown) => {
        if (path === roots[0] && failLookup) throw new Error("identity lookup denied");
        return (real.lstatSync as Function)(path, options);
      });
      if (substitution === "handle-unknown") patch(mutableFs, "openSync", () => { throw new Error("directory handles unsupported"); });
      patch(mutableFsp, "mkdir", async () => {
        if (substitution === "directory" || substitution === "symlink") {
          savedRoot = join(parent, "original-root");
          real.renameSync(roots[0]!, savedRoot);
          if (substitution === "directory") {
            real.mkdirSync(roots[0]!);
            real.writeFileSync(join(roots[0]!, "foreign"), "preserve");
          } else plantDirectoryLinkSync(neighbor, roots[0]!);
        }
        if (substitution === "identity-unknown") failLookup = true;
        throw failure;
      });
      await assert.rejects(createReviewBundle(input), (error) => error === failure);
      assert.equal(roots.length, 1, "refusal must precede allocating cleanup resources");
      assert.ok(warnings.length > 0);
      assert.ok(fs.existsSync(roots[0]!));
      if (savedRoot) assert.ok(fs.existsSync(savedRoot));
      if (substitution === "directory") assert.equal(await fsp.readFile(join(roots[0]!, "foreign"), "utf8"), "preserve");
      if (substitution === "symlink") assert.ok(fs.lstatSync(roots[0]!).isSymbolicLink());
    });
  });
}

test("zero inode is uncertain ownership, never deletion authority", async () => {
  await fixture(async ({ input, patch, roots, warnings }) => {
    patch(mutableFs, "lstatSync", (path: string, options: unknown) => {
      const stats = (real.lstatSync as Function)(path, options);
      if (path === roots[0]) stats.ino = 0n;
      return stats;
    });
    const failure = new Error("initialization failed");
    patch(mutableFsp, "mkdir", async () => { throw failure; });
    await assert.rejects(createReviewBundle(input), (error) => error === failure);
    assert.ok(fs.existsSync(roots[0]!));
    assert.equal(roots.length, 1);
    assert.ok(warnings.length);
  });
});

for (const substitution of ["directory", "symlink"] as const) {
  test(`${substitution} substitution at the rename boundary is preserved in quarantine, never deleted`, async () => {
    await fixture(async ({ input, patch, roots, parent, neighbor, warnings }) => {
      const failure = new Error("initialization failed");
      patch(mutableFsp, "mkdir", async () => { throw failure; });
      let relocated: string | undefined;
      patch(mutableFs, "renameSync", (from: string, to: string) => {
        real.renameSync(from, join(parent, "original-root"));
        if (substitution === "directory") {
          real.mkdirSync(from);
          real.writeFileSync(join(from, "foreign"), "preserve");
        } else plantDirectoryLinkSync(neighbor, from);
        relocated = to;
        real.renameSync(from, to);
      });
      await assert.rejects(createReviewBundle(input), (error) => error === failure);
      if (substitution === "directory") assert.equal(await fsp.readFile(join(relocated!, "foreign"), "utf8"), "preserve");
      else assert.ok(fs.lstatSync(relocated!).isSymbolicLink());
      assert.ok(fs.existsSync(join(parent, "original-root")));
      assert.ok(fs.existsSync(roots[1]!));
      // The warning is compared inside its serialized JSON, so the expected
      // path must be matched in its exact JSON-encoded form (a native
      // Windows path's backslashes are escaped there), not normalized.
      assert.ok(warnings.some((warning) => JSON.stringify(warning).includes(JSON.stringify(relocated!).slice(1, -1))));
    });
  });
}

for (const fault of ["rename", "remove", "absence-proof", "quarantine-identity", "moved-identity"] as const) {
  test(`${fault} cleanup failure is observable and preserves the original error`, async () => {
    await fixture(async ({ input, patch, roots, warnings }) => {
      const failure = Object.freeze(new Error("original initialization failure"));
      patch(mutableFsp, "mkdir", async () => { throw failure; });
      if (fault === "rename") patch(mutableFs, "renameSync", () => { throw new Error("rename denied"); });
      if (fault === "remove") patch(mutableFs, "rmSync", () => { throw new Error("cleanup denied"); });
      if (fault === "absence-proof") patch(mutableFs, "rmSync", () => {});
      if (fault === "quarantine-identity") patch(mutableFs, "lstatSync", (path: string, options: unknown) => {
        if (path === roots[1]) throw new Error("quarantine identity unavailable");
        return (real.lstatSync as Function)(path, options);
      });
      if (fault === "moved-identity") patch(mutableFs, "lstatSync", (path: string, options: unknown) => {
        if (path === join(roots[1] ?? "", "bundle")) throw new Error("moved root identity unavailable");
        return (real.lstatSync as Function)(path, options);
      });
      await assert.rejects(createReviewBundle(input), (error) => error === failure);
      assert.ok(warnings.length);
      const retained = fault === "remove" || fault === "absence-proof" || fault === "moved-identity" ? join(roots[1]!, "bundle") : roots[0]!;
      assert.ok(fs.existsSync(retained));
      assert.match(String(warnings[0]?.[0]), /unconfirmed/);
    });
  });
}

test("caller-owned root never enters failure cleanup", async () => {
  await fixture(async ({ input, patch, roots, neighbor, warnings }) => {
    const failure = new Error("caller initialization failed");
    patch(mutableFsp, "writeFile", async () => { throw failure; });
    await assert.rejects(createReviewBundle({ ...input, dir: neighbor }), (error) => error === failure);
    assert.ok(fs.existsSync(neighbor));
    assert.equal(roots.length, 0);
    assert.equal(warnings.length, 0);
  });
});

test("successful review/question initialization and transient retention are unchanged", async () => {
  await fixture(async ({ input, roots, warnings }) => {
    const review = await createReviewBundle(input);
    const question = await createReviewerQuestionBundle({ ...input, dir: review.dir, reviewSequence: 2, question: "why?" });
    assert.equal(question.dir, review.dir);
    assert.equal(await fsp.readFile(join(question.invocationDir, "question.md"), "utf8"), "why?");
    assert.equal(roots.length, 1);
    const window = { bundleDir: review.dir, retainBundleAfterClose: true };
    await removeTransientWindowBundle(window);
    assert.equal(window.bundleDir, review.dir);
    assert.ok(fs.existsSync(review.dir));
    window.retainBundleAfterClose = false;
    await removeTransientWindowBundle(window);
    assert.equal(window.bundleDir, undefined);
    assert.equal(fs.existsSync(review.dir), false);
    assert.equal(warnings.length, 0);
  });
});

test("unchanged and repeated file content is stored once across passes, exchanges and questions", async () => {
  await fixture(async ({ input, parent }) => {
    const first = await createReviewBundle({ ...input, submittedChanges: [change(LARGE, EDIT_1)] });
    const exchanges: ReviewExchangeContext[] = [{ ...exchange(), workspaceChanges: [change(EDIT_1, EDIT_2)], sideEffectChanges: [change(LARGE, "", "/outside/copy.ts")] }];
    const later = { ...input, dir: first.dir, exchanges, submittedChanges: [change(LARGE, EDIT_2)] };
    await createReviewBundle({ ...later, reviewSequence: 2 });
    await createReviewerQuestionBundle({ ...later, reviewSequence: 3, question: "why?" });
    exchanges.push({ ...exchange(), sequence: 2, workspaceChanges: [change(EDIT_2, EDIT_1)] });
    await syncReviewWindowArtifacts({ dir: first.dir, cwd: parent, currentReviewSequence: 3, exchanges });

    // The references depend on nothing outside the bundle, including its location.
    const moved = join(parent, "moved");
    real.renameSync(first.dir, moved);
    assert.deepEqual(await contentNames(moved), namesOf(LARGE, EDIT_1, EDIT_2, ""));
    assert.deepEqual(await retrieve(join(moved, "reviews", "0001")),
      digests({ "submitted-before large.ts": LARGE, "submitted-after large.ts": EDIT_1 }), "the earlier change stays inspectable");
    for (const invocation of [join("reviews", "0002"), join("questions", "0003")]) {
      assert.deepEqual(await retrieve(join(moved, invocation)), digests({ "submitted-before large.ts": LARGE, "submitted-after large.ts": EDIT_2 }));
    }
    assert.deepEqual(await retrieve(join(moved, "exchanges", "0001")), digests({
      "submitted-before large.ts": EDIT_1, "submitted-after large.ts": EDIT_2,
      "side-effect-before /outside/copy.ts": LARGE, "side-effect-after /outside/copy.ts": "",
    }));
    assert.deepEqual(await retrieve(join(moved, "exchanges", "0002")), digests({ "submitted-before large.ts": EDIT_2, "submitted-after large.ts": EDIT_1 }));
  });
});

test("native staging references published content, and discard or rollback leaves it untouched", async () => {
  await fixture(async ({ input, patch, roots, warnings }) => {
    const { dir } = await createReviewBundle({ ...input, submittedChanges: [change(LARGE, EDIT_1)] });
    const second = { ...input, dir, reviewSequence: 2, submittedChanges: [change(LARGE, EDIT_2)],
      exchanges: [{ ...exchange(), workspaceChanges: [change(EDIT_1, EDIT_2)] }] };
    const unpublished = async () => {
      assert.deepEqual(await contentNames(dir), namesOf(LARGE, EDIT_1));
      assert.deepEqual(await retrieve(join(dir, "reviews", "0001")), digests({ "submitted-before large.ts": LARGE, "submitted-after large.ts": EDIT_1 }));
      assert.equal(fs.existsSync(join(dir, "reviews", "0002")), false);
      assert.equal(fs.existsSync(join(dir, "exchanges")), false);
    };

    const discarded = await stageNativeReviewBundle(second);
    assert.deepEqual(await contentNames(roots.at(-1)!), namesOf(EDIT_2), "only content the bundle lacks is staged");
    discarded.discard();
    await unpublished();

    const refused = await stageNativeReviewBundle(second);
    const failure = new Error("publication refused");
    let refuse = true;
    patch(mutableFs, "renameSync", (from: string, to: string) => {
      if (refuse && to === join(dir, "manifest.json")) { refuse = false; throw failure; }
      real.renameSync(from, to);
    });
    assert.throws(refused.publish, (error) => error === failure);
    refused.discard();
    await unpublished();

    // Two stages can both hold content that neither found published.
    const [winner, sibling] = [await stageNativeReviewBundle(second), await stageNativeReviewBundle({ ...second, reviewSequence: 3 })];
    winner.publish(); winner.discard();
    sibling.publish(); sibling.discard();
    assert.deepEqual(await contentNames(dir), namesOf(LARGE, EDIT_1, EDIT_2));
    for (const review of ["0002", "0003"]) {
      assert.deepEqual(await retrieve(join(dir, "reviews", review)), digests({ "submitted-before large.ts": LARGE, "submitted-after large.ts": EDIT_2 }));
    }
    assert.deepEqual(await retrieve(join(dir, "exchanges", "0001")), digests({ "submitted-before large.ts": EDIT_1, "submitted-after large.ts": EDIT_2 }));
    for (const root of roots.slice(1)) assert.equal(fs.existsSync(root), false, "every staging and cleanup root is gone");
    assert.equal(warnings.length, 0);
  });
});

test("rollback of a first native content directory removes it", async () => {
  await fixture(async ({ input, patch }) => {
    const { dir } = await createReviewBundle(input);
    const stage = await stageNativeReviewBundle({ ...input, dir, reviewSequence: 2, submittedChanges: [change("a", "b")] });
    const failure = new Error("publication refused");
    patch(mutableFs, "renameSync", (from: string, to: string) => {
      if (to === join(dir, "REVIEW.md") && !from.includes(".publish-backups")) throw failure;
      real.renameSync(from, to);
    });
    assert.throws(stage.publish, (error) => error === failure);
    stage.discard();
    assert.equal(fs.existsSync(join(dir, "content")), false);
  });
});

test("a native no-review exchange publishes only new content and stages nothing for a completed one", async () => {
  await fixture(async ({ input, parent, roots }) => {
    const { dir } = await createReviewBundle({ ...input, submittedChanges: [change(LARGE, EDIT_1)] });
    const window = { dir, cwd: parent, currentReviewSequence: 1, exchanges: [{ ...exchange(), workspaceChanges: [change(EDIT_1, EDIT_2)] }] };
    await assert.rejects(syncNativeReviewWindowArtifacts(window, () => { throw new Error("no longer owned"); }), /no longer owned/);
    assert.deepEqual(await contentNames(dir), namesOf(LARGE, EDIT_1));
    await syncNativeReviewWindowArtifacts(window, (publish) => publish());
    assert.deepEqual(await contentNames(dir), namesOf(LARGE, EDIT_1, EDIT_2));

    window.exchanges[0]!.workspaceChanges = [change(EDIT_1, "replacement")];
    await syncNativeReviewWindowArtifacts(window, (publish) => {
      assert.deepEqual(fs.readdirSync(roots.at(-1)!).sort(), ["REVIEW.md", "manifest.json"]);
      publish();
    });
    assert.deepEqual(await contentNames(dir), namesOf(LARGE, EDIT_1, EDIT_2), "no unreferenced content is published");
    assert.deepEqual(await retrieve(join(dir, "exchanges", "0001")), digests({ "submitted-before large.ts": EDIT_1, "submitted-after large.ts": EDIT_2 }));
  });
});

test("a failed window sync settles its started writes before a retry can seal the exchange", async () => {
  await fixture(async ({ patch, parent, neighbor }) => {
    const gate = deferred();
    const held = deferred();
    const failure = new Error("submitted patch failed");
    const dir = join(neighbor, "exchanges", "0001");
    const summary = join(dir, "assistant-summary.md");
    const sync = (text: string) => syncReviewWindowArtifacts({
      dir: neighbor, cwd: parent, currentReviewSequence: 1, exchanges: [{ ...exchange(), assistantSummaries: [text] }],
    });
    let firstAttempt = true;
    let lateWriteCompleted = false;
    patch(mutableFsp, "writeFile", async (path: string, ...args: unknown[]) => {
      if (firstAttempt && path === join(dir, "submitted.patch")) throw failure;
      if (!firstAttempt || path !== summary) return (real.writeFile as Function)(path, ...args);
      held.resolve();
      await gate.promise;
      await (real.writeFile as Function)(path, ...args);
      lateWriteCompleted = true;
    });
    let finished = false;
    const observed = sync("old").then(() => assert.fail("expected failure"), (error) => {
      finished = true;
      assert.equal(error, failure);
    });
    try {
      await within(held.promise);
      // The patch write has already failed. Its rejection needs only microtasks to reach the caller.
      await new Promise<void>((resolve) => { setImmediate(resolve); });
      assert.equal(finished, false, "the held write keeps the failed sync pending");
      assert.equal(fs.existsSync(summary), false);
    } finally { gate.resolve(); await observed; }
    assert.equal(lateWriteCompleted, true, "the failure is reported only after the held write lands");
    assert.equal(await fsp.readFile(summary, "utf8"), "old");
    assert.equal(fs.existsSync(join(dir, ".complete")), false);

    firstAttempt = false;
    await sync("new");
    assert.equal(await fsp.readFile(summary, "utf8"), "new");
    assert.ok(fs.existsSync(join(dir, ".complete")));
  });
});

test("an interrupted or damaged content write is never referenced by a later pass", async () => {
  await fixture(async ({ input, patch, neighbor }) => {
    const review = { ...input, dir: neighbor, submittedChanges: [change(LARGE, EDIT_1)] };
    const failure = new Error("disk full");
    let interrupt = true;
    patch(mutableFsp, "writeFile", async (path: string, ...args: unknown[]) => {
      // Not even a killed process may leave partial bytes under a content name.
      assert.ok(![LARGE, EDIT_1, EDIT_2].some((content) => path.endsWith(stored(content))));
      if (interrupt && path.includes(stored(EDIT_1))) {
        await real.writeFile(path, EDIT_1.slice(0, 100));
        throw failure;
      }
      return (real.writeFile as Function)(path, ...args);
    });
    // The bundle belongs to the caller, so the failed pass does not remove it.
    await assert.rejects(createReviewBundle(review), (error) => error === failure);
    interrupt = false;
    assert.equal(fs.existsSync(join(neighbor, stored(EDIT_1))), false, "partial bytes never take a content name");
    await createReviewBundle(review);
    assert.deepEqual(await contentNames(neighbor), namesOf(LARGE, EDIT_1));

    await real.writeFile(join(neighbor, stored(LARGE)), "damaged");
    const stage = await stageNativeReviewBundle({ ...review, reviewSequence: 2 });
    stage.publish(); stage.discard();
    assert.equal(sha256(await fsp.readFile(join(neighbor, stored(LARGE)))), sha256(LARGE));
    await real.writeFile(join(neighbor, stored(LARGE)), "damaged");
    const third = await createReviewBundle({ ...review, reviewSequence: 3 });
    assert.deepEqual(await retrieve(third.invocationDir), digests({ "submitted-before large.ts": LARGE, "submitted-after large.ts": EDIT_1 }));

    const concurrent = await Promise.all([4, 5, 6].map((reviewSequence) =>
      createReviewBundle({ ...review, reviewSequence, submittedChanges: [change(EDIT_1, EDIT_2)] })));
    for (const { invocationDir } of concurrent) {
      assert.deepEqual(await retrieve(invocationDir), digests({ "submitted-before large.ts": EDIT_1, "submitted-after large.ts": EDIT_2 }));
    }
    assert.deepEqual(await contentNames(neighbor), namesOf(LARGE, EDIT_1, EDIT_2));
  });
});
