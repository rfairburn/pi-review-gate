import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import { createPathSnapshot, type ChangedFile } from "../src/capture";
import { summarizeSideEffectChanges } from "../src/change-context";
import {
  buildEvidenceBundle, createEvidenceState, normalizeEvidenceEventPaths, recordObservedToolEventEvidence,
  recordToolCallEvidence, recordToolResultEvidence, redactOutsideSnapshot,
} from "../src/evidence";
import { runReview } from "../src/review";
import { isOutsideObservedPath } from "../src/review-evidence";
import { captureReviewCheckpoint } from "../src/review-checkpoint";
import { beginAgentRun, createState, rememberUserRequest, setReviewWindowCheckpointBaseline } from "../src/state";
import { disposableAgentDir, testCheckpointScope } from "./checkpoint-scope-helpers";
import { fakeNeedsChangesConfig } from "./helpers";
import { plantDirectoryLink } from "./helpers/directory-link";

// Windows can give a folder a second, "8.3" name such as SHORTN~1. Files under
// either name are the same files, so review evidence must name them one way.

const exec = promisify(execFile);
const limits = { maxFileBytes: 100_000, maxSnapshotBytes: 1_000_000 };
const windowsOnly = process.platform === "win32" ? false : "8.3 short names exist only on Windows";

/** A temporary folder removed when the test ends, under its full name. */
async function fullTempFolder(t: TestContext): Promise<string> {
  const folder = await realpath(await mkdtemp(join(tmpdir(), "prg-short-names-")));
  t.after(() => rm(folder, { recursive: true, force: true }));
  return folder;
}

/** The volume's own short name for an existing path. */
async function shortName(path: string): Promise<string> {
  const { stdout } = await exec("cmd.exe", ["/d", "/s", "/c", `"for %I in ("${path}") do @echo %~sI"`], { windowsVerbatimArguments: true });
  const short = stdout.trim();
  assert.notEqual(short, path, "this volume must provide 8.3 short names for the test to mean anything");
  assert.equal(await realpath(short), path, "both names are the same folder");
  return short;
}

test("a workspace file has one name whichever folder spelling the session and the workspace root use", { skip: windowsOnly }, async (t) => {
  const full = join(await fullTempFolder(t), "long workspace name");
  await mkdir(join(full, "src"), { recursive: true });
  await writeFile(join(full, "src", "index.ts"), "x\n");
  const short = await shortName(full);
  for (const [selectedCwd, workspaceRoot] of [[full, full], [short, full], [short, short], [full, short]] as const) {
    const state = createEvidenceState();
    for (const path of ["src\\index.ts", "src/index.ts", join(full, "src", "index.ts"), join(short, "src", "index.ts"), join(short, "src", "deleted.ts")]) {
      await recordToolCallEvidence({ state, cwd: selectedCwd, toolName: "write", toolInput: { path, content: "y\n" }, snapshotOptions: limits });
    }
    const expected = ["src/index.ts", "src/index.ts", "src/index.ts", "src/index.ts", "src/deleted.ts"];
    const where = `session ${selectedCwd}, root ${workspaceRoot}`;
    assert.deepEqual(normalizeEvidenceEventPaths(state.events, { selectedCwd, workspaceRoot }).flatMap((event) => event.candidatePaths), expected, where);
    const bundle = buildEvidenceBundle(state, [], undefined, { selectedCwd, workspaceRoot });
    assert.deepEqual([...new Set(bundle.candidates.map((candidate) => candidate.path))].sort(), ["src/deleted.ts", "src/index.ts"], where);
    for (const candidate of bundle.candidates) assert.equal(candidate.baselineSnapshot?.relativePath, candidate.path, where);
  }
});

test("a short name inside the workspace is shown in full", { skip: windowsOnly }, async (t) => {
  const full = await fullTempFolder(t);
  await mkdir(join(full, "long folder name"));
  await writeFile(join(full, "long folder name", "a long file name.ts"), "x\n");
  const short = await shortName(join(full, "long folder name", "a long file name.ts"));
  assert.equal((await createPathSnapshot(full, short, limits)).relativePath, "long folder name/a long file name.ts");
});

test("a file inside the workspace under its other folder name is not treated as an outside write", { skip: windowsOnly }, async (t) => {
  const full = join(await fullTempFolder(t), "long workspace name");
  await mkdir(full);
  const file = join(full, "settings.txt");
  await writeFile(file, "x\n");
  const short = await shortName(full);
  const state = createEvidenceState();
  recordObservedToolEventEvidence({ state, cwd: short, selectedRoot: short, adapter: "codex-cli",
    stage: "start", toolName: "write", toolInput: { path: file, content: "x\n" } });
  assert.deepEqual([...state.candidates.values()].map((candidate) => candidate.externalSideEffect), [undefined]);
  assert.equal(isOutsideObservedPath(file, short, short), false);
  assert.equal(isOutsideObservedPath(join(short, "settings.txt"), full, full), false);
  assert.equal(isOutsideObservedPath(join(short, "..", "other.txt"), full, full), true, "a neighbour is still outside");
  const secret = { ...(await createPathSnapshot(short, file, limits)), content: "password=hunter2hunter2\n" };
  assert.equal(redactOutsideSnapshot(secret, short).content, secret.content, "inside content is kept as it is for either name");
});

test("a temporary or workspace file keeps its location label whichever folder spelling is used", { skip: windowsOnly }, async (t) => {
  const base = await fullTempFolder(t);
  const temporary = join(base, "long temporary name");
  const workspace = join(base, "long workspace name");
  const elsewhere = join(base, "long permanent name");
  for (const folder of [temporary, workspace, elsewhere]) await mkdir(folder);
  const shortTemporary = await shortName(temporary);
  const shortWorkspace = await shortName(workspace);
  // Links are not followed: one that leads into the temporary folder does not
  // make its own location temporary.
  await plantDirectoryLink(temporary, join(elsewhere, "TEMPOR~1"));
  const saved = { TEMP: process.env.TEMP, TMP: process.env.TMP, TMPDIR: process.env.TMPDIR };
  t.after(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  const label = (cwd: string, path: string) => summarizeSideEffectChanges(cwd, [
    { path, status: "added", binary: false, oversized: false } as ChangedFile,
  ])[0]!.locationKind;
  for (const root of [temporary, shortTemporary]) {
    process.env.TEMP = process.env.TMP = process.env.TMPDIR = root;
    for (const cwd of [workspace, shortWorkspace]) {
      const where = `temp ${root}, session ${cwd}`;
      for (const folder of [temporary, shortTemporary]) assert.equal(label(cwd, join(folder, "scratch.txt")), "external_temp_like", where);
      for (const folder of [workspace, shortWorkspace]) assert.equal(label(cwd, join(folder, "ignored.log")), "workspace_unsubmitted", where);
      for (const folder of [elsewhere, join(elsewhere, "TEMPOR~1")]) assert.equal(label(cwd, join(folder, "kept.txt")), "external_persistent", where);
    }
  }
});

test("a settled review matches a changed file named through the other folder spelling", { skip: windowsOnly, timeout: 60_000 }, async (t) => {
  const base = await fullTempFolder(t);
  const full = join(base, "long workspace name");
  // The session works below the repository root, so a label taken from the
  // session folder cannot match the patch by accident.
  await mkdir(join(full, "long package name"), { recursive: true });
  const story = join(full, "long package name", "story.txt");
  const ignored = join(full, "long package name", "ignored.log");
  await writeFile(story, "before\n");
  await writeFile(ignored, "before\n");
  await writeFile(join(full, ".gitignore"), "*.log\n");
  const git = async (...args: string[]) => { await exec("git", args, { cwd: full, env: {
    ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(base, "absent-gitconfig"),
    GIT_AUTHOR_NAME: "Short Names", GIT_COMMITTER_NAME: "Short Names",
    GIT_AUTHOR_EMAIL: "fixture@example.invalid", GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  } }); };
  await git("init", "-q");
  await git("add", ".");
  await git("commit", "-qm", "seed");
  const cwd = await shortName(join(full, "long package name"));

  const scope = testCheckpointScope(disposableAgentDir(), "short-names");
  const captured = await captureReviewCheckpoint(cwd, `window-${randomUUID()}`, { scope });
  if (captured.status !== "ok") throw new Error(`git arm failed: ${JSON.stringify(captured)}`);
  const before = { kind: "checkpoint" as const, descriptor: captured.value, cwd, capturedAt: new Date().toISOString() };
  const state = createState();
  rememberUserRequest(state, "edit the story");
  beginAgentRun(state);
  setReviewWindowCheckpointBaseline(state, before);
  const window = state.reviewWindow!;
  const exchange = window.activeExchange!;
  exchange.baseline = before;
  // One write is named relative to the session, the other by the session's short folder name.
  for (const [path, file] of [["story.txt", story], [join(cwd, "ignored.log"), ignored]] as const) {
    const write = { toolName: "write", toolInput: { path, content: "after\n" } };
    await recordToolCallEvidence({ state: window.evidence, cwd, ...write, snapshotOptions: limits, exchangeSequence: exchange.sequence });
    await writeFile(file, "after\n");
    recordToolResultEvidence({ state: window.evidence, ...write, result: { content: [{ type: "text", text: "written" }] }, exchangeSequence: exchange.sequence });
  }

  const reviewed = await runReview({
    cwd, request: "edit the story", before, window, evidence: window.evidence, checkpointScope: scope,
    evidencePolicy: { toolOnly: false, snapshotFailureFallback: true, scope: "primary" },
    config: fakeNeedsChangesConfig({ retainBundles: "always" }),
  });
  assert.equal(reviewed.result?.error, undefined, JSON.stringify(reviewed.result?.error ?? reviewed.noReviewReason));
  t.after(() => rm(reviewed.bundleDir!, { recursive: true, force: true }));
  assert.deepEqual(reviewed.changes.map((change) => change.path).sort(),
    ["long package name/ignored.log", "long package name/story.txt"], "each file is reviewed once, under its workspace name");
  const sideEffects = await readFile(join(reviewed.invocationDir!, "side-effect.patch.diff"), "utf8");
  assert.doesNotMatch(sideEffects, /story\.txt/, "the workspace change is not repeated as a side effect");
  const evidence = await readFile(join(reviewed.invocationDir!, "evidence.md"), "utf8");
  assert.match(evidence, /long package name\/story\.txt/);
  assert.match(evidence, /long package name\/ignored\.log/);
});

test("a link never makes an outside file count as inside the workspace, and a tilde in a real name is kept", async (t) => {
  const base = await fullTempFolder(t);
  const workspace = join(base, "workspace");
  const outside = join(base, "outside folder name");
  await mkdir(join(workspace, "KEEPME~1"), { recursive: true });
  await mkdir(outside);
  await writeFile(join(outside, "file.ts"), "x\n");
  await writeFile(join(workspace, "KEEPME~1", "file.ts"), "x\n");
  // Both links look like short names; neither may be replaced by its target.
  await plantDirectoryLink(outside, join(workspace, "OUTSID~1"));
  await plantDirectoryLink(workspace, join(base, "WORKSP~9"));
  const label = async (path: string) => (await createPathSnapshot(workspace, path, limits)).relativePath;
  assert.equal(await label(join(workspace, "KEEPME~1", "file.ts")), "KEEPME~1/file.ts");
  assert.equal(await label(join(workspace, "OUTSID~1", "file.ts")), "OUTSID~1/file.ts", "the path inside the workspace is not swapped for the link's target");
  for (const path of [join(outside, "file.ts"), join(base, "WORKSP~9", "KEEPME~1", "file.ts")]) {
    const state = createEvidenceState();
    recordObservedToolEventEvidence({ state, cwd: workspace, selectedRoot: workspace, adapter: "codex-cli",
      stage: "start", toolName: "write", toolInput: { path, content: "x\n" } });
    assert.deepEqual([...state.candidates.values()].map((candidate) => candidate.externalSideEffect), [true], path);
  }
});
