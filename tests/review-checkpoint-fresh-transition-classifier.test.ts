/**
 * #875: focused fixtures for the two read-only classifications a FRESH execute
 * dispatch uses when the parent review window's checkpoint format no longer
 * matches the workspace.
 *
 * `freshRawCheckpointGuard` is the raw pre-task guard with exactly one added
 * outcome: a verified raw owner whose own canonical root positively gained
 * usable, same-root Git metadata. Everything else keeps the ordinary guard — one
 * verification, one comparison, and its typed refusal — including an owner that
 * is damaged, foreign, cancelled, or sitting at a path that is no longer the
 * directory it was armed in, and including Git metadata that is broken or that
 * belongs to an enclosing different root.
 *
 * `isProvenLostLiveArmedGitCheckpoint` is #758's Git-loss classifier plus a
 * binding to the exact descriptor field values recorded at arm time. The
 * positive control here is a genuine local loss; the refusals prove the binding
 * is real: a descriptor this process did not arm, a descriptor whose own fields
 * were altered in memory, and a cancelled call are never accepted. Nothing in
 * either classification revalidates bytes that are gone, and none of these
 * fixtures performs a branch operation.
 */
import assert from "node:assert/strict";
import { cp, lstat, mkdir, mkdtemp, open, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import test from "node:test";

import { decodeGitCheckpointDescriptor, encodeGitCheckpointDescriptor, loadGitCheckpoint } from "../src/git-checkpoint";
import { captureReviewCheckpoint, freshRawCheckpointGuard, loadReviewCheckpoint } from "../src/review-checkpoint";
import type { FreshRawCheckpointGuard } from "../src/review-checkpoint";
import { isProvenLostLiveArmedGitCheckpoint } from "../src/review-checkpoint-transition";
import { disposableAgentDir, testCheckpointScope } from "./checkpoint-scope-helpers";
import { initGitRepo } from "./helpers/background-controller-fixtures";
import { plantDirectoryLink } from "./helpers/directory-link";

const scope = testCheckpointScope(disposableAgentDir(), "fresh-transition-classifier");
/** The live `node:fs/promises` module object the production code calls through,
 * so one awaited step of a proof can be observed while it is still pending —
 * the same fixture seam #758's suite uses. Restored after every use. */
const fsp = require("node:fs/promises") as typeof import("node:fs/promises");

/** Run `run` with a one-shot hook on one `node:fs/promises` call. */
async function withOneShotFsHook<T>(
  method: "lstat" | "open" | "realpath",
  matches: (args: unknown[]) => boolean,
  hook: () => Promise<void>,
  run: () => Promise<T>,
): Promise<T> {
  const mutable = fsp as unknown as Record<string, unknown>;
  const original = mutable[method] as (...args: unknown[]) => Promise<unknown>;
  let armed = true;
  mutable[method] = async (...args: unknown[]) => {
    if (armed && matches(args)) { armed = false; await hook(); }
    return original(...args);
  };
  try { return await run(); }
  finally { mutable[method] = original; }
}

async function workspace(prefix: string): Promise<string> {
  return realpath(await mkdtemp(join(tmpdir(), prefix)));
}

async function fixtureRepository(): Promise<string> {
  const fixture = await workspace("pi-review-875-cls-fixture-");
  await initGitRepo(fixture, { "tracked.txt": "from the fixture\n" });
  return fixture;
}

/** The refusal's own diagnostic, or an empty string when it was no refusal. */
function detailOf(guard: FreshRawCheckpointGuard): string {
  return guard.kind === "refused" ? guard.detail : "";
}

async function armRaw(root: string, windowId: string) {
  const armed = await captureReviewCheckpoint(root, windowId, { scope });
  assert.equal(armed.status, "ok", JSON.stringify(armed));
  if (armed.status !== "ok" || armed.value.kind !== "raw") throw new Error(`raw arm failed: ${JSON.stringify(armed)}`);
  return armed.value;
}

test("#875: the fresh raw guard runs the ordinary comparison unchanged for a still-raw owner", async () => {
  const root = await workspace("pi-review-875-cls-raw-");
  try {
    const descriptor = await armRaw(root, "prg875-raw-plain");
    assert.deepEqual((await freshRawCheckpointGuard(root, descriptor, { scope })).kind, "compared");
    await writeFile(join(root, "edited.txt"), "parent edit\n", "utf8");
    const guard = await freshRawCheckpointGuard(root, descriptor, { scope });
    assert.equal(guard.kind, "compared", JSON.stringify(guard));
    if (guard.kind !== "compared") throw new Error("expected a comparison");
    assert.deepEqual([...guard.changed], ["edited.txt"]);
    // The owner is untouched: a guard is a guard, not a re-baseline.
    assert.equal((await loadReviewCheckpoint(root, descriptor, { scope })).status, "ok");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("#875: the fresh raw guard accepts a real same-root clone into the armed workspace", async () => {
  const root = await workspace("pi-review-875-cls-gain-");
  const fixture = await fixtureRepository();
  try {
    const descriptor = await armRaw(root, "prg875-raw-gain");
    execFileSync("git", ["clone", fixture, "."], { cwd: root });
    const guard = await freshRawCheckpointGuard(root, descriptor, { scope });
    assert.equal(guard.kind, "same-root-git", `expected a proven transition, got ${guard.kind}`);
    // Accepted as a transition, the raw owner and its durable evidence stay
    // exactly as they were — the classification never touches them.
    assert.equal((await loadReviewCheckpoint(root, descriptor, { scope })).status, "ok");
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(fixture, { recursive: true, force: true });
  }
});

test("#875: the fresh raw guard refuses broken, enclosing, foreign, replaced, and cancelled cases with their own diagnostics", async () => {
  const root = await workspace("pi-review-875-cls-refuse-");
  const base = await workspace("pi-review-875-cls-enclosing-");
  const recreated = join(base, "pkg");
  await mkdir(recreated);
  // A separate tree for the recreated-path case: `base` is a repository by
  // then, so an owner armed there is a Git owner, not a raw one.
  const replacedBase = await workspace("pi-review-875-cls-replaced-");
  const replaced = join(replacedBase, "pkg");
  await mkdir(replaced);
  const cancelled = await workspace("pi-review-875-cls-cancel-");
  const fixture = await fixtureRepository();
  try {
    // Broken Git metadata at the owner's own root.
    const broken = await armRaw(root, "prg875-raw-broken");
    await mkdir(join(root, ".git"));
    await writeFile(join(root, ".git", "HEAD"), "not a HEAD file\n", "utf8");
    assert.match(detailOf(await freshRawCheckpointGuard(root, broken, { scope })), /broken Git metadata/);
    await rm(join(root, ".git"), { recursive: true, force: true });

    // A usable repository that encloses a DIFFERENT root is not this root.
    const enclosed = await armRaw(recreated, "prg875-raw-enclosed");
    await initGitRepo(base, {});
    assert.match(detailOf(await freshRawCheckpointGuard(recreated, enclosed, { scope })), /different root/);

    // A descriptor belonging to another live session never justifies anything.
    const foreignScope = testCheckpointScope(scope.agentDir, "fresh-transition-classifier-foreign");
    const foreign = await captureReviewCheckpoint(root, "prg875-raw-foreign", { scope: foreignScope });
    assert.equal(foreign.status, "ok");
    if (foreign.status !== "ok") throw new Error("foreign arm failed");
    const foreignGuard = await freshRawCheckpointGuard(root, foreign.value, { scope });
    assert.equal(foreignGuard.kind, "refused", JSON.stringify(foreignGuard));
    assert.match(detailOf(foreignGuard), /wrong session/);

    // The same canonical path leading to a different directory is not the
    // workspace this process armed.
    const armed = await armRaw(replaced, "prg875-raw-replaced");
    await rename(replaced, join(replacedBase, "pkg-away"));
    execFileSync("git", ["clone", fixture, replaced]);
    assert.match(detailOf(await freshRawCheckpointGuard(replaced, armed, { scope })), /not the directory this checkpoint was armed in/);

    // A cancelled call refuses, whatever the workspace looks like.
    const abort = new AbortController();
    abort.abort();
    const stillRaw = await armRaw(cancelled, "prg875-raw-cancel");
    assert.equal((await freshRawCheckpointGuard(cancelled, stillRaw, { scope, signal: abort.signal })).kind, "refused");
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(base, { recursive: true, force: true });
    await rm(replacedBase, { recursive: true, force: true });
    await rm(cancelled, { recursive: true, force: true });
    await rm(fixture, { recursive: true, force: true });
  }
});

test("#875: the dispatch loss proof accepts a genuine live-armed local loss and refuses altered, reloaded, and cancelled descriptors", async () => {
  const root = await workspace("pi-review-875-cls-loss-");
  const away = await workspace("pi-review-875-cls-loss-away-");
  try {
    await initGitRepo(root, { "tracked.txt": "base\n" });
    const armed = await captureReviewCheckpoint(root, "prg875-git-loss", { scope });
    assert.equal(armed.status, "ok");
    if (armed.status !== "ok" || armed.value.kind !== "git") throw new Error(`git arm failed: ${JSON.stringify(armed)}`);
    const descriptor = armed.value.checkpoint;
    await rename(join(root, ".git"), join(away, "gitdir"));
    const loaded = await loadGitCheckpoint(root, descriptor);
    assert.equal(loaded.status, "unsupported", JSON.stringify(loaded));
    if (loaded.status !== "unsupported") throw new Error("expected a no-repository reload");
    assert.equal(loaded.reason, "not_a_git_repository");

    // Positive control: the genuine live-armed local loss is proven.
    assert.equal(await isProvenLostLiveArmedGitCheckpoint(root, descriptor, loaded), true);

    // The SAME live descriptor object, altered in place, is refused: once the
    // metadata is gone nothing about the lost bytes can be reverified, so the
    // proof only stands for the values this process armed. (A spread copy would
    // already be rejected by object identity and proves nothing here.)
    const armedFields = { ...descriptor };
    try {
      (descriptor as { armId: string }).armId = "0123456789abcdef";
      assert.equal(await isProvenLostLiveArmedGitCheckpoint(root, descriptor, loaded), false,
        "an altered live descriptor is not this workspace's proven loss");
      Object.assign(descriptor, armedFields);
      (descriptor as { digest: string }).digest = "a".repeat(64);
      assert.equal(await isProvenLostLiveArmedGitCheckpoint(root, descriptor, loaded), false,
        "an altered digest is refused as well");
      Object.assign(descriptor, armedFields);
      assert.equal(await isProvenLostLiveArmedGitCheckpoint(root, descriptor, loaded), true,
        "the restored descriptor proves the same loss again");

      // A value changed while the proof is AWAITING is refused too: the binding
      // is rechecked after the awaited classifier, not only before it.
      let mutated = false;
      const pending = await withOneShotFsHook("realpath", (args) => args[0] === root, async () => {
        mutated = true;
        (descriptor as { armId: string }).armId = "fedcba9876543210";
      }, () => isProvenLostLiveArmedGitCheckpoint(root, descriptor, loaded));
      assert.ok(mutated, "the hook must fire inside the awaited loss proof");
      assert.equal(pending, false, "a descriptor altered during the proof is refused");
    } finally {
      Object.assign(descriptor, armedFields);
    }

    // A descriptor reloaded from storage (or composed by an earlier advance) is
    // a different object with no arm-time provenance: it stays unverified.
    const reloaded = decodeGitCheckpointDescriptor(encodeGitCheckpointDescriptor(descriptor));
    assert.equal(await isProvenLostLiveArmedGitCheckpoint(root, reloaded, loaded), false);

    // Cancellation refuses, and the absent metadata is still absent.
    const abort = new AbortController();
    abort.abort();
    assert.equal(await isProvenLostLiveArmedGitCheckpoint(root, descriptor, loaded, abort.signal), false);
    assert.equal(await readFile(join(away, "gitdir", "HEAD"), "utf8").then(() => true, () => false), true,
      "the classification never consumed or moved the metadata it could not reverify");
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(away, { recursive: true, force: true });
  }
});

test("#875: the fresh raw guard refuses Git metadata swapped in while its final owner reload is pending", async () => {
  const root = await workspace("pi-review-875-cls-swap-");
  const fixture = await fixtureRepository();
  const other = await fixtureRepository();
  try {
    const descriptor = await armRaw(root, "prg875-raw-swap");
    execFileSync("git", ["clone", fixture, "."], { cwd: root });
    // The guard reads exactly one owned raw record, so its record file is the
    // only `record.json` this call can open.
    let opens = 0;
    let swapped = false;
    const guard = await withOneShotFsHook("open", (args) => String(args[0]).endsWith("record.json") && ++opens === 2, async () => {
      // Mid-reload of the external raw record: replace the workspace's metadata
      // with another repository's, which reports the very same top level. The
      // workspace directory itself, and the raw record, are untouched.
      await rename(join(root, ".git"), join(root, "git-original"));
      await rename(join(other, ".git"), join(root, ".git"));
      swapped = true;
    }, () => freshRawCheckpointGuard(root, descriptor, { scope }));
    assert.ok(swapped && opens === 2, `the hook must fire on the guard's final owner reload: opens=${opens}`);
    assert.equal(guard.kind, "refused", JSON.stringify(guard));
    assert.match(detailOf(guard), /changed during verification/);
    // The refusal consumed nothing: the raw owner is still its own intact record.
    assert.equal((await loadReviewCheckpoint(root, descriptor, { scope })).status, "ok");
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(fixture, { recursive: true, force: true });
    await rm(other, { recursive: true, force: true });
  }
});

test("#875: the fresh raw guard refuses an ancestor retargeted during its final Git observations", async () => {
  const base = await workspace("pi-review-875-cls-link-");
  const fixture = await fixtureRepository();
  try {
    // The raw owner is armed in `one/here`, but the path the caller SUPPLIES
    // reaches it through an ANCESTOR symlink — the spelling wave capture follows.
    const here = join(base, "one", "here");
    const elsewhere = join(base, "two", "here");
    const ancestor = join(base, "link");
    const supplied = join(ancestor, "here");
    await mkdir(here, { recursive: true });
    await plantDirectoryLink(join(base, "one"), ancestor);
    const descriptor = await armRaw(supplied, "prg875-raw-link");
    execFileSync("git", ["clone", fixture, here], { cwd: base });
    await mkdir(elsewhere, { recursive: true });
    await initGitRepo(elsewhere, { "tracked.txt": "foreign\n" });
    const canonical = descriptor.root;
    assert.equal(canonical, await realpath(supplied));

    // The closing bracket re-observes the workspace, then the Git discovery,
    // then the direct `.git` marker. Retarget the ancestor in the middle of
    // those final observations: every check aimed at the canonical directory is
    // still satisfied, so only re-resolving the SUPPLIED path can refuse.
    let opens = 0;
    let reloaded = false;
    let markers = 0;
    let retargeted = false;
    const guard = await withOneShotFsHook("open", (args) => String(args[0]).endsWith("record.json") && ++opens === 2, async () => {
      reloaded = true;
    }, () => withOneShotFsHook("lstat", (args) => reloaded && String(args[0]) === join(canonical, ".git") && ++markers === 1, async () => {
      await rm(ancestor);
      await plantDirectoryLink(join(base, "two"), ancestor);
      retargeted = true;
    }, () => freshRawCheckpointGuard(supplied, descriptor, { scope })));
    assert.ok(retargeted && reloaded && markers === 1 && opens === 2,
      `the retarget must land in the closing observations after the final owner reload: opens=${opens} markers=${markers}`);
    assert.equal(guard.kind, "refused", JSON.stringify(guard));
    assert.match(detailOf(guard), /the supplied workspace changed during verification/);
    // Neither workspace was disturbed beyond the fixture's own retarget.
    assert.equal((await loadReviewCheckpoint(here, descriptor, { scope })).status, "ok");
  } finally {
    await rm(base, { recursive: true, force: true });
    await rm(fixture, { recursive: true, force: true });
  }
});

test("#875: the fresh raw guard refuses a `.git` file retargeted to other metadata during its final owner reload", async () => {
  const base = await workspace("pi-review-875-cls-gitfile-");
  const fixture = await fixtureRepository();
  try {
    const root = join(base, "workspace");
    const gitdir = join(base, "gitdir");
    const marker = join(root, ".git");
    await mkdir(root);
    const descriptor = await armRaw(root, "prg875-raw-gitfile");
    // A same-root clone whose metadata lives OUTSIDE the workspace: the direct
    // marker is a file, so its inode can survive a retarget.
    execFileSync("git", ["clone", "--separate-git-dir", gitdir, fixture, root]);
    assert.ok((await lstat(marker)).isFile(), "the clone must leave a gitfile marker");
    const replacement = join(base, "gitdir-copy");
    if (process.platform === "win32") {
      // The external `cp -a` was missing on this native run, so Node's own
      // recursive copy, keeping timestamps and leaving symlinks verbatim,
      // archives the whole separate gitdir the same way.
      await cp(gitdir, replacement, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true });
    } else {
      execFileSync("cp", ["-a", gitdir, replacement]);
    }
    const before = await lstat(marker);

    let opens = 0;
    let retargeted = false;
    const replacementText = `gitdir: ${replacement}\n`;
    const guard = await withOneShotFsHook("open", (args) => String(args[0]).endsWith("record.json") && ++opens === 2, async () => {
      // Rewrite the marker IN PLACE during the owner reload: same marker inode,
      // same workspace, same reported top level — other metadata entirely.
      if (process.platform === "win32") {
        // The plain truncating write to this marker was refused on this native
        // run, so reopen the EXISTING marker r+ — no create, no replace — then
        // truncate and write, so the inode survives and the bytes are exactly
        // the replacement text.
        const handle = await open(marker, "r+");
        try {
          await handle.truncate(0);
          await handle.write(replacementText, 0, "utf8");
        } finally {
          await handle.close();
        }
      } else {
        await writeFile(marker, replacementText, "utf8");
      }
      retargeted = true;
    }, () => freshRawCheckpointGuard(root, descriptor, { scope }));
    assert.ok(retargeted && opens === 2, `the hook must fire on the guard's final owner reload: opens=${opens}`);
    assert.equal((await lstat(marker)).ino, before.ino, "the marker file itself was never replaced");
    assert.equal(await readFile(marker, "utf8"), replacementText, "the marker holds exactly the replacement bytes, newline included");
    assert.equal(guard.kind, "refused", JSON.stringify(guard));
    assert.match(detailOf(guard), /changed during verification/);
    assert.equal((await loadReviewCheckpoint(root, descriptor, { scope })).status, "ok");
  } finally {
    await rm(base, { recursive: true, force: true });
    await rm(fixture, { recursive: true, force: true });
  }
});

test("#875: the fresh raw guard refuses a branch target moved during its final owner reload", async () => {
  const root = await workspace("pi-review-875-cls-branch-");
  const fixture = await fixtureRepository();
  const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
  const git = (args: string[]): string => execFileSync("git", ["-C", root, ...args], { env: gitEnv, encoding: "utf8" }).trim();
  try {
    const descriptor = await armRaw(root, "prg875-raw-branch");
    execFileSync("git", ["clone", fixture, "."], { cwd: root });
    // A second commit object over the SAME tree, created without touching the
    // worktree, index, or HEAD: the guard's first probes verify the FIRST commit,
    // and only the branch target can move.
    const first = git(["rev-parse", "HEAD"]);
    const second = git(["commit-tree", `${first}^{tree}`, "-m", "second"]);
    assert.notEqual(first, second, "the fixture must offer two distinct commits");
    // The checked-out branch is a loose ref after a clone. Moving its target IN
    // PLACE changes nothing else: not HEAD, not the index, not the metadata
    // directory or its entry list — only what HEAD resolves to.
    const branch = execFileSync("git", ["-C", root, "symbolic-ref", "HEAD"], { encoding: "utf8" }).trim();
    const refPath = join(root, ".git", branch);
    assert.ok((await lstat(refPath)).isFile(), `the checked-out branch must be a loose ref: ${branch}`);
    const headPath = join(root, ".git", "HEAD");
    const headText = await readFile(headPath, "utf8");
    const stamp = async (path: string): Promise<string> => {
      const s = await lstat(path, { bigint: true });
      return `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
    };
    const stampsBefore = { git: await stamp(join(root, ".git")), index: await stamp(join(root, ".git", "index")), dir: await stamp(root), head: await stamp(headPath) };

    let opens = 0;
    let moved = false;
    const guard = await withOneShotFsHook("open", (args) => String(args[0]).endsWith("record.json") && ++opens === 2, async () => {
      await writeFile(refPath, `${second}\n`, "utf8");
      moved = true;
    }, () => freshRawCheckpointGuard(root, descriptor, { scope }));
    assert.ok(moved && opens === 2, `the hook must fire on the guard's final owner reload: opens=${opens}`);
    assert.equal(await readFile(headPath, "utf8"), headText, "HEAD itself was never rewritten");
    assert.deepEqual({ git: await stamp(join(root, ".git")), index: await stamp(join(root, ".git", "index")), dir: await stamp(root), head: await stamp(headPath) },
      stampsBefore, "nothing the file stamps observe moved: only the resolved commit did");
    assert.equal(execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: root, encoding: "utf8" }).trim(),
      (await realpath(root)).split(sep).join("/"), "Git still discovers the same top level");
    assert.equal(execFileSync("git", ["rev-parse", "--verify", "HEAD^{commit}"], { cwd: root, encoding: "utf8" }).trim(), second,
      "HEAD now resolves to the commit no integrity probe ever verified");
    assert.equal(guard.kind, "refused", JSON.stringify(guard));
    assert.match(detailOf(guard), /no longer names the state the integrity probe verified/);
    assert.equal((await loadReviewCheckpoint(root, descriptor, { scope })).status, "ok",
      "the refusal consumed nothing: the raw owner is still its own intact record");
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(fixture, { recursive: true, force: true });
  }
});

test("#875: a raw arm whose own bracket saw the workspace replaced never proves a later transition", async () => {
  const root = await workspace("pi-review-875-cls-armrace-");
  const aside = `${root}-aside`;
  const fixture = await fixtureRepository();
  try {
    let replaced = false;
    let before: bigint | undefined;
    const armed = await withOneShotFsHook("open", (args) => String(args[0]).endsWith("record.tmp"), async () => {
      // Publication is in flight: the empty workspace is renamed aside and a
      // NEW empty directory takes its exact path.
      before = (await lstat(root, { bigint: true })).ino;
      await rename(root, aside);
      await mkdir(root);
      replaced = true;
    }, () => captureReviewCheckpoint(root, "prg875-raw-armrace", { scope }));
    assert.ok(replaced, "the hook must fire inside raw publication");
    assert.equal(armed.status, "ok", JSON.stringify(armed));
    if (armed.status !== "ok" || armed.value.kind !== "raw") throw new Error(`raw arm failed: ${JSON.stringify(armed)}`);
    const descriptor = armed.value;
    // A failed live-arm bracket changes nothing about the published owner: it
    // still loads and still serves ordinary comparison.
    assert.equal((await loadReviewCheckpoint(root, descriptor, { scope })).status, "ok",
      "the published raw record still verifies after the replacement");
    assert.notEqual((await lstat(root, { bigint: true })).ino, before, "the path now holds a different directory");
    // What is withheld is the transition claim, and only on the fresh path.
    execFileSync("git", ["clone", fixture, "."], { cwd: root });
    const guard = await freshRawCheckpointGuard(root, descriptor, { scope });
    assert.equal(guard.kind, "refused", JSON.stringify(guard));
    assert.match(detailOf(guard), /not the directory this checkpoint was armed in/);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(aside, { recursive: true, force: true });
    await rm(fixture, { recursive: true, force: true });
  }
});

test("#875: the fresh raw guard refuses an index rewritten during its closing HEAD resolution", async () => {
  const root = await workspace("pi-review-875-cls-indexrace-");
  const fixture = await fixtureRepository();
  try {
    const descriptor = await armRaw(root, "prg875-raw-indexrace");
    execFileSync("git", ["clone", fixture, "."], { cwd: root });
    const headPath = join(root, ".git", "HEAD");
    const index = join(root, ".git", "index");
    const headText = await readFile(headPath, "utf8");
    // Each metadata observation pass touches this path twice (the resolved
    // metadata directory, then the direct marker), so the fourth hit is the
    // closing pass's marker lstat — after the awaited HEAD lookup returned and
    // immediately before the index stamp is taken.
    let hits = 0;
    let corrupted = false;
    const guard = await withOneShotFsHook("lstat", (args) => String(args[0]) === join(root, ".git") && ++hits === 4, async () => {
      // Damage the index IN PLACE here: HEAD itself, and every directory
      // identity, stay exactly as the probes observed them.
      await writeFile(index, "not an index\n", "utf8");
      corrupted = true;
    }, () => freshRawCheckpointGuard(root, descriptor, { scope }));
    assert.ok(corrupted && hits === 4,
      `the splice must land inside the closing metadata observations: hits=${hits}`);
    assert.equal(await readFile(headPath, "utf8"), headText, "HEAD was not touched");
    assert.equal(execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: root, encoding: "utf8" }).trim(),
      (await realpath(root)).split(sep).join("/"), "Git still discovers the same top level");
    assert.equal(guard.kind, "refused", JSON.stringify(guard));
    assert.match(detailOf(guard), /changed during verification/);
    assert.equal((await loadReviewCheckpoint(root, descriptor, { scope })).status, "ok",
      "the refusal consumed nothing: the raw owner is still its own intact record");
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(fixture, { recursive: true, force: true });
  }
});

test("#875: the fresh raw guard refuses a Git index corrupted in place during its final owner reload", async () => {
  const root = await workspace("pi-review-875-cls-index-");
  const fixture = await fixtureRepository();
  try {
    const descriptor = await armRaw(root, "prg875-raw-index");
    execFileSync("git", ["clone", fixture, "."], { cwd: root });
    const index = join(root, ".git", "index");
    let opens = 0;
    let corrupted = false;
    const guard = await withOneShotFsHook("open", (args) => String(args[0]).endsWith("record.json") && ++opens === 2, async () => {
      // Overwrite the index the eligibility probe had just read, IN PLACE: the
      // metadata directory's identity and change time are untouched by this.
      await writeFile(index, "not an index\n", "utf8");
      corrupted = true;
    }, () => freshRawCheckpointGuard(root, descriptor, { scope }));
    assert.ok(corrupted && opens === 2, `the hook must fire on the guard's final owner reload: opens=${opens}`);
    assert.equal(execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: root, encoding: "utf8" }).trim(),
      (await realpath(root)).split(sep).join("/"), "Git still discovers the same top level; only the index it reads is damaged");
    assert.equal(guard.kind, "refused", JSON.stringify(guard));
    assert.match(detailOf(guard), /changed during verification/);
    assert.equal((await loadReviewCheckpoint(root, descriptor, { scope })).status, "ok",
      "the refusal consumed nothing: the raw owner is still its own intact record");
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(fixture, { recursive: true, force: true });
  }
});

test("#875: the fresh raw guard refuses a HEAD rewritten in place during its final owner reload", async () => {
  const root = await workspace("pi-review-875-cls-head-");
  const fixture = await fixtureRepository();
  try {
    const descriptor = await armRaw(root, "prg875-raw-head");
    execFileSync("git", ["clone", fixture, "."], { cwd: root });
    const head = join(root, ".git", "HEAD");
    let opens = 0;
    let rewritten = false;
    const guard = await withOneShotFsHook("open", (args) => String(args[0]).endsWith("record.json") && ++opens === 2, async () => {
      // IN PLACE, to an object id that is syntactically valid but exists
      // nowhere: discovery still recognizes the directory, and the index and
      // every directory identity stay exactly as they were.
      await writeFile(head, `${"0".repeat(40)}\n`, "utf8");
      rewritten = true;
    }, () => freshRawCheckpointGuard(root, descriptor, { scope }));
    assert.ok(rewritten && opens === 2, `the hook must fire on the guard's final owner reload: opens=${opens}`);
    assert.equal(execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: root, encoding: "utf8" }).trim(),
      (await realpath(root)).split(sep).join("/"), "Git still discovers the same top level");
    assert.throws(() => execFileSync("git", ["rev-parse", "--verify", "HEAD^{commit}"], { cwd: root, stdio: "pipe" }),
      "HEAD no longer names a commit that exists");
    assert.equal(guard.kind, "refused", JSON.stringify(guard));
    assert.match(detailOf(guard), /changed during verification/);
    assert.equal((await loadReviewCheckpoint(root, descriptor, { scope })).status, "ok",
      "the refusal consumed nothing: the raw owner is still its own intact record");
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(fixture, { recursive: true, force: true });
  }
});
