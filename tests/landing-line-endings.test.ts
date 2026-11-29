/**
 * #806 landing line-ending regressions (real disposable checkouts).
 *
 * These tests drive the production `BackgroundExecutionController` — ordinary
 * reviewed landing, `SubtasksForceMerge`, and `SubtasksMarkClean` — against a
 * real disposable Git repository whose checkout state is the one the incident
 * report describes: Git's own clean/smudge conversion is active, so a tracked
 * text file is LF in the index and CRLF in the working tree
 * (`git ls-files --eol` → `i/lf w/crlf`) while the source has no real edit.
 *
 * Conversion is selected the way it is selected on an affected machine: an
 * explicit `core.autocrlf=true` in the Git configuration every `git` process
 * in this file sees (`GIT_CONFIG_GLOBAL`, with `GIT_CONFIG_SYSTEM` pinned to an
 * empty fixture so a developer or CI system config cannot change the outcome).
 * That is what Git for Windows installs by default, and it is exactly the
 * configuration the wave capture's private index and the worker worktree honor
 * too — which is why the capture stores LF blobs while the source worktree
 * holds CRLF bytes. Nothing here is platform-conditional: `core.autocrlf` is
 * Git's own cross-platform conversion, so the same file runs on Linux and on a
 * native Windows runner, and the executor transport is the Node executable
 * (`process.execPath`), never a shell script. Each fixture allocates one private
 * temp root and pins `TMPDIR`/`TEMP`/`TMP` to it, so the disposable repository
 * and every controller artifact — execution group, wave bundle, and review
 * bundle — live inside the single path teardown removes. Inherited Git *location*
 * variables (`GIT_DIR` and friends) are cleared for the whole test so the
 * disposable repository cannot be pointed at another checkout, and the teardown
 * that restores everything is registered before the root is canonicalized and
 * fails the test if any owned resource does not settle.
 *
 * The contract being pinned is the agreed #806 outcome:
 * - a clean subtask edit to an unchanged CRLF-checkout path lands (ordinary
 *   landing behind a real passing subtask review, and mechanical force-merge
 *   alike) with the checkout's configured working-tree line endings, and never
 *   as a false conflict;
 * - `eol=lf`, `eol=crlf`, and `-text`/binary paths keep their exact bytes;
 * - a real overlapping concurrent edit still gates, with one minimal diff3
 *   block, correct labels, CRLF-only line boundaries, and untouched context,
 *   and `SubtasksMarkClean` refuses until the real CRLF markers are resolved;
 * - genuinely diverged paths keep the existing guarded path-level conflict
 *   policy: disjoint edits on one path still conflict as a whole path.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import { normalizeConfig, type ReviewGateConfig } from "../src/config";
import { BackgroundExecutionController, type BackgroundInspection } from "../src/execution/background-controller";
import { createState } from "../src/state";
import { rmWithRetry } from "./helpers/temp-file-cleanup";

const execFileAsync = promisify(execFile);

type Bytes = string | Buffer;

function bytes(value: Bytes): Buffer {
  return typeof value === "string" ? Buffer.from(value, "utf8") : value;
}

/** Runs git in `cwd` with the ambient (fixture-pinned) Git configuration. */
async function git(cwd: string, ...args: string[]): Promise<string> {
  return (await execFileAsync("git", args, { cwd })).stdout;
}

/** Byte-exact git output for content comparisons. */
async function gitBytes(cwd: string, ...args: string[]): Promise<Buffer> {
  const result = await execFileAsync("git", args, { cwd, encoding: "buffer" });
  return Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.from(result.stdout as unknown as string, "binary");
}

/** One parsed `git ls-files --eol` record: index eol, worktree eol, attributes. */
interface EolRecord {
  index: string;
  worktree: string;
  attributes: string;
}

async function eolRecord(repo: string, path: string): Promise<EolRecord> {
  const line = (await git(repo, "ls-files", "--eol", "--", path)).split("\n")[0] ?? "";
  // "<index eol>  <worktree eol>  <attributes>\t<path>" — the attribute column
  // itself can contain spaces ("text eol=crlf"), so it is captured to the end.
  const record = /^(i\/\S+)\s+(w\/\S+)\s+(attr\/.*)$/.exec(line.split("\t")[0]!.trim());
  assert.ok(record, `unexpected git ls-files --eol record: ${line}`);
  const [, index, worktree, attributes] = record as unknown as [string, string, string, string];
  return { index, worktree, attributes: attributes.trim() };
}

/**
 * The machine-wide configuration an affected checkout has: `core.autocrlf=true`
 * for every `git` process this test file starts (the test fixture's own
 * commands, the wave capture's private index, the worker worktree checkout, and
 * `git merge-file`). An empty system config keeps the outcome identical on any
 * machine or runner. Inherited Git *location* variables are cleared at the same
 * time: an absolute `GIT_DIR` — or a work-tree, common-dir, index, or
 * object-store override — from the invoking environment would otherwise direct
 * `git init`, the fixture's `git config` writes, and every controller-side Git
 * child at a different repository no matter which `cwd` the fixture passes. The
 * controller's Git children inherit this process environment, so the isolation
 * covers them too, and every previous value is restored in teardown.
 *
 * The temporary-directory variables are pinned to the fixture's own private root
 * at the same time. Production allocates the execution group, the wave bundle,
 * and the review bundle through `os.tmpdir()`, so with `TMPDIR`/`TEMP`/`TMP` set
 * to the owned root (Linux, macOS, and native Windows all consult these) every
 * one of those artifacts lands inside it. Teardown then removes that one root
 * instead of inferring ownership from records that shutdown can delete first.
 */
const GIT_LOCATION_ENV = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_NAMESPACE",
  "GIT_CONFIG",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_COUNT",
] as const;

/** Temporary-directory variables `os.tmpdir()` consults on POSIX and Windows. */
const TEMP_ENV = ["TMPDIR", "TEMP", "TMP"] as const;

/**
 * Pin this fixture's Git configuration, clear inherited Git location overrides,
 * and confine every temporary allocation to the fixture's own `root`. Returns a
 * restore closure that puts the whole pinned environment back.
 */
async function pinFixtureEnvironment(root: string): Promise<() => void> {
  const configDir = join(root, "gitconfig");
  await mkdir(configDir, { recursive: true });
  const globalConfig = join(configDir, "gitconfig");
  const systemConfig = join(configDir, "gitconfig-empty");
  await writeFile(globalConfig, "[core]\n\tautocrlf = true\n", "utf8");
  await writeFile(systemConfig, "", "utf8");
  const previous = new Map<string, string | undefined>();
  for (const name of [...GIT_LOCATION_ENV, "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", ...TEMP_ENV]) previous.set(name, process.env[name]);
  for (const name of GIT_LOCATION_ENV) delete process.env[name];
  process.env.GIT_CONFIG_GLOBAL = globalConfig;
  process.env.GIT_CONFIG_SYSTEM = systemConfig;
  for (const name of TEMP_ENV) process.env[name] = root;
  return () => {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
}

/** Base content of the CRLF-checkout path used by the landing regressions. */
const NOTES_CRLF = "alpha\r\nbravo line\r\ncharlie line\r\ndelta line\r\necho line\r\n";
const NOTES_LF = "alpha\nbravo line\ncharlie line\ndelta line\necho line\n";
const EOL_LF_TEXT = "lf one\nlf two\nlf three\n";
const EOL_CRLF_TEXT = "crlf one\r\ncrlf two\r\ncrlf three\r\n";
/** `-text` payload: a NUL byte plus both CRLF and bare LF inside one file. */
const PAYLOAD_BASE = Buffer.from([0x70, 0x61, 0x79, 0x00, 0x0a, 0x72, 0x0d, 0x0a]);
const PAYLOAD_WORKER = Buffer.from([0x70, 0x61, 0x79, 0x00, 0x0a, 0x72, 0x0d, 0x0a, 0x21, 0x00, 0x0d, 0x0a]);
const GITATTRIBUTES = "eol-lf.txt text eol=lf\neol-crlf.txt text eol=crlf\npayload.bin -text\n";

/**
 * A disposable checkout in the reported state: the worktree bytes are written
 * exactly as a converted checkout would hold them (CRLF where conversion says
 * CRLF), and `git add` normalizes the index through the same configuration —
 * so the committed state is `i/lf w/crlf` for `notes.txt` and `eol-crlf.txt`,
 * `i/lf w/lf` for `eol-lf.txt`, and byte-exact `-text` for `payload.bin`, with
 * a clean `git status`.
 */
async function makeCheckout(root: string, files: Record<string, Bytes>): Promise<string> {
  const repo = join(root, "repo");
  await mkdir(repo, { recursive: true });
  await git(repo, "init", "-q");
  await git(repo, "config", "user.email", "test@example.com");
  await git(repo, "config", "user.name", "Test");
  for (const [name, content] of Object.entries(files)) {
    const destination = join(repo, name);
    await mkdir(dirname(destination), { recursive: true });
    await writeFile(destination, bytes(content));
  }
  await git(repo, "add", "-A");
  await git(repo, "commit", "-qm", "base");
  return repo;
}

const BASE_FILES: Record<string, Bytes> = {
  "notes.txt": NOTES_CRLF,
  "eol-lf.txt": EOL_LF_TEXT,
  "eol-crlf.txt": EOL_CRLF_TEXT,
  "payload.bin": PAYLOAD_BASE,
  ".gitattributes": GITATTRIBUTES,
};

interface ExecutorAction {
  /** Prompt marker that selects this action. */
  sentinel: string;
  /** Candidate side: files written in the worker's own worktree (repo-relative). */
  workerFiles?: Record<string, Bytes>;
  /**
   * Current side: files written into the live source checkout during the turn.
   * The literal token `<repo>` in a key is replaced with the disposable
   * checkout's path, so a test can name a source path before the fixture
   * creates it.
   */
  sourceFiles?: Record<string, Bytes>;
  /** Keeps the executor turn open this long so the test can interrupt it. */
  holdMs?: number;
}

/**
 * Fake executor seam with the Node executable transport (no shell, no bash):
 * the adapter runs `process.execPath` on this script, which writes exact bytes
 * (base64-embedded, so CRLF/LF/NUL survive verbatim) for the action whose
 * sentinel appears in the prompt.
 */
async function writeExecutorScript(dir: string, name: string, repo: string, actions: ExecutorAction[]): Promise<string> {
  const script = join(dir, `${name}.cjs`);
  const payload = actions.map((action) => ({
    sentinel: action.sentinel,
    workerFiles: Object.fromEntries(Object.entries(action.workerFiles ?? {}).map(([p, c]) => [p, bytes(c).toString("base64")])),
    sourceFiles: Object.fromEntries(Object.entries(action.sourceFiles ?? {}).map(([p, c]) => [p.replace("<repo>", repo), bytes(c).toString("base64")])),
    holdMs: action.holdMs ?? 0,
  }));
  await writeFile(script, [
    "const fs=require('node:fs');",
    `const actions=${JSON.stringify(payload)};`,
    "const decode=(map)=>Object.entries(map||{}).map(([p,v])=>[p,Buffer.from(v,'base64')]);",
    "const finish=()=>{",
    "console.log(JSON.stringify({type:'session',sessionId:process.env.PI_REVIEW_EXECUTOR_SESSION_ID}));",
    "console.log(JSON.stringify({type:'assistant',text:'completed requested edit'}));};",
    "let prompt='';process.stdin.setEncoding('utf8');process.stdin.on('data',(c)=>{prompt+=c;});",
    "process.stdin.on('end',()=>{",
    "const matched=actions.filter((a)=>prompt.includes(a.sentinel));",
    "for(const action of matched){",
    "for(const [p,c] of decode(action.workerFiles)){fs.writeFileSync(p,c);}",
    "for(const [p,c] of decode(action.sourceFiles)){fs.writeFileSync(p,c);}}",
    "const hold=Math.max(0,...matched.map((a)=>a.holdMs));",
    "if(hold>0){setTimeout(finish,hold);}else{finish();}});",
  ].join("\n"), "utf8");
  return script;
}

function executionConfig(script: string, options?: { passingReviewer?: boolean }): ReviewGateConfig {
  return normalizeConfig({
    enabled: true,
    review: {
      // A legacy `activeReviewers` selection applies to the subtask review layer
      // too, so naming one passing external reviewer here makes the ordinary
      // landing path a genuinely reviewed landing rather than an unreviewed one.
      activeReviewers: options?.passingReviewer ? [{ source: "external" as const, id: "crlf-reviewer" }] : [],
    },
    externalAgents: {
      "crlf-fake": {
        adapter: "run-as-binary" as const,
        command: process.execPath,
        execution: { protocol: "pi-review-executor-jsonl-v1" as const, args: [script] },
      },
      ...(options?.passingReviewer ? {
        "crlf-reviewer": {
          adapter: "generic-cli" as const,
          command: process.execPath,
          args: [],
          review: {
            args: ["-e", "process.stdin.resume();process.stdin.on('end',()=>setTimeout(()=>process.stdout.write(JSON.stringify({verdict:'pass',summary:'fixture reviewer passed the candidate',findings:[]})),100))"],
            timeoutMs: 15_000,
          },
        },
      } : {}),
    },
    execution: {
      maxWorkers: 1,
      workerResources: { "default": { selection: { source: "external", id: "crlf-fake" }, maxConcurrent: 1 } },
      routes: { execute: [{ resourceId: "default" }], research: [] },
    },
    retainBundles: "always",
  });
}

function task(title: string, instructions: string): { title: string; instructions: string; acceptanceCriteria: string[] } {
  return { title, instructions, acceptanceCriteria: [`${title} marker landed`] };
}

async function waitUntil(predicate: () => boolean | Promise<boolean>, what: string): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((done) => setTimeout(done, 25));
  }
}

interface Fixture {
  /** Fixture root: holds the pinned gitconfig, the executor script, and `repo`. */
  root: string;
  /** The autocrlf checkout that is the landing target. */
  repo: string;
  controller: BackgroundExecutionController;
  started: BackgroundInspection;
  taskId: string;
}

/** Message text for an unknown thrown value. */
function failureText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Fail-closed owned cleanup for one fixture, registered immediately after its
 * private temp root is allocated — before that root is canonicalized, so a
 * failure anywhere in setup still tears down what exists. Every registered
 * lifecycle step is attempted and the owned root removal is attempted, then any
 * collected failure is thrown: a lifecycle error (controller shutdown/detach or
 * environment restore) or an exhausted removal retry fails the test instead of
 * letting it pass while an executor, a controller artifact, or the fixture
 * survives. Because the temporary-directory variables are pinned to this root,
 * the execution group, wave bundles, and review bundle are all inside it and one
 * removal owns them all. Removal uses the repo's bounded-retry helper, which
 * tolerates the transient Windows handle contention a just-killed executor
 * leaves behind.
 */
function trackFixtureCleanup(t: TestContext, path: string): {
  /** Register a teardown step; steps run in registration order. */
  settle: (label: string, run: () => Promise<unknown>) => void;
} {
  const steps: Array<{ label: string; run: () => Promise<unknown> }> = [];
  t.after(async () => {
    const failures: string[] = [];
    for (const step of steps) {
      try {
        await step.run();
      } catch (error) {
        failures.push(`${step.label}: ${failureText(error)}`);
      }
    }
    try {
      await rmWithRetry(path, { recursive: true });
    } catch (error) {
      failures.push(`removal of ${path}: ${failureText(error)}`);
    }
    if (failures.length > 0) throw new Error(`fixture teardown failed — ${failures.join("; ")}`);
  });
  return {
    settle: (label: string, run: () => Promise<unknown>): void => {
      steps.push({ label, run });
    },
  };
}

/**
 * One owned fixture: a private temp root holding the pinned Git configuration,
 * the autocrlf checkout of `BASE_FILES`, and the Node-transport fake executor,
 * plus a production controller bound to that checkout. The temporary-directory
 * variables are pinned to that root, so the repository and every controller
 * artifact — execution group, wave bundle, and review bundle — share this one
 * private root and nothing is written to the repository under test or to the
 * shared host temp directory. Cleanup is registered before the root is even
 * canonicalized, so it covers a failure anywhere in setup, and it fails the test
 * if any part of it does not settle.
 */
async function startFixture(
  t: TestContext,
  name: string,
  actions: ExecutorAction[],
  files: Record<string, Bytes> = BASE_FILES,
  options?: { passingReviewer?: boolean; beforeConflictMaterialization?: (repo: string) => Promise<void> },
): Promise<Fixture> {
  const created = await mkdtemp(join(tmpdir(), "eol-"));
  // Registered before the path is canonicalized: from this point the allocated
  // root is owned no matter how far setup gets.
  const cleanup = trackFixtureCleanup(t, created);
  const root = await realpath(created);
  let repo = "";
  let controller: BackgroundExecutionController | undefined;
  let restoreEnvironment: (() => void) | undefined;

  // Pinning happens before the first Git call and before the controller exists,
  // while the restore is registered as the last lifecycle step: shutdown and
  // detach still run with the fixture's configuration and private temp root, and
  // the process environment is back to its prior values before the root goes.
  restoreEnvironment = await pinFixtureEnvironment(root);
  cleanup.settle("controller shutdown", async () => {
    await controller?.shutdown();
  });
  cleanup.settle("controller detach", async () => {
    await controller?.detach();
  });
  cleanup.settle("environment restore", async () => {
    restoreEnvironment?.();
  });

  repo = await makeCheckout(root, files);
  const script = await writeExecutorScript(root, `executor-${name}`, repo, actions);
  controller = new BackgroundExecutionController({
    pi: {},
    config: executionConfig(script, options),
    state: createState(),
    cwd: () => repo,
    faults: { materializeLandingConflicts: () => options?.beforeConflictMaterialization?.(repo) },
  });
  const started = await controller.start([task(name, name.toUpperCase())], "execute", repo);
  const taskId = started.tasks[0]!.taskId;
  return { root, repo, controller, started, taskId };
}

/**
 * Waits until the worker's own worktree holds `path` WITH the candidate's edit
 * in it. Existence alone proves nothing: the path is already checked out from
 * the captured base, so only its content shows the executor actually wrote it.
 */
async function waitForWorkerEdit(fixture: Fixture, path: string, marker: string): Promise<void> {
  await waitUntil(async () => {
    const waveRoot = fixture.controller.inspect(fixture.started.executionId, fixture.taskId).tasks[0]?.waveRoot;
    if (!waveRoot) return false;
    return readFile(join(waveRoot, "workers", fixture.taskId, path), "utf8")
      .then((text) => text.includes(marker), () => false);
  }, `the worker worktree to hold the edited ${path}`);
}

/** Asserts every line of `text` ends CRLF: no bare LF and no lone CR. */
function assertCrlfOnlyLines(text: string, what: string): void {
  assert.doesNotMatch(text, /(?:^|[^\r])\n/, `${what} must not contain a line ending that is not CRLF`);
  assert.doesNotMatch(text, /\r(?!\n)/, `${what} must not contain a lone CR`);
}

test("fixture: an explicit core.autocrlf=true checkout keeps the index LF and the worktree CRLF before any landing", async (t) => {
  const created = await mkdtemp(join(tmpdir(), "eol-"));
  // Registered before the root is canonicalized, and it fails the test if the
  // environment restore or the owned removal does not settle.
  const cleanup = trackFixtureCleanup(t, created);
  const root = await realpath(created);
  let restoreEnvironment: (() => void) | undefined;
  restoreEnvironment = await pinFixtureEnvironment(root);
  cleanup.settle("environment restore", async () => {
    restoreEnvironment?.();
  });
  const repo = await makeCheckout(root, BASE_FILES);

  // The reported checkout state, verified rather than assumed: Git's index is
  // LF, the working tree is CRLF, and nothing is dirty before landing starts.
  assert.equal((await git(repo, "status", "--porcelain")).trim(), "", "the disposable checkout starts clean");
  assert.deepEqual(await eolRecord(repo, "notes.txt"), { index: "i/lf", worktree: "w/crlf", attributes: "attr/" });
  assert.deepEqual(await eolRecord(repo, "eol-crlf.txt"), { index: "i/lf", worktree: "w/crlf", attributes: "attr/text eol=crlf" });
  assert.deepEqual(await eolRecord(repo, "eol-lf.txt"), { index: "i/lf", worktree: "w/lf", attributes: "attr/text eol=lf" });
  assert.equal((await eolRecord(repo, "payload.bin")).attributes, "attr/-text");

  // Exact bytes on both sides of the conversion boundary.
  assert.deepEqual(await readFile(join(repo, "notes.txt")), bytes(NOTES_CRLF));
  assert.deepEqual(await readFile(join(repo, "eol-crlf.txt")), bytes(EOL_CRLF_TEXT));
  assert.deepEqual(await readFile(join(repo, "eol-lf.txt")), bytes(EOL_LF_TEXT));
  assert.deepEqual(await readFile(join(repo, "payload.bin")), PAYLOAD_BASE);
  assert.deepEqual(await gitBytes(repo, "cat-file", "-p", ":notes.txt"), bytes(NOTES_LF));
  assert.deepEqual(await gitBytes(repo, "cat-file", "-p", ":eol-crlf.txt"), bytes(EOL_CRLF_TEXT.replace(/\r\n/g, "\n")));
  assert.deepEqual(await gitBytes(repo, "cat-file", "-p", ":payload.bin"), PAYLOAD_BASE);
});

test("ordinary reviewed landing applies a clean subtask edit to an unchanged CRLF-checkout path", async (t) => {
  // The incident's ordinary landing, with a real passing subtask review in
  // front of it: the source never edited notes.txt, the subtask added one line,
  // and the only difference between the workspace and the captured base was line
  // endings. Landing must apply the edit, not conflict, and must write it back
  // with the checkout's CRLF endings.
  const workerNotes = "alpha\nbravo line\ncharlie line\nworker added\ndelta line\necho line\n";
  const { repo, controller, started, taskId } = await startFixture(t, "ordinary-clean", [
    { sentinel: "ORDINARY-CLEAN", workerFiles: { "notes.txt": workerNotes } },
  ], undefined, { passingReviewer: true });

  await waitUntil(
    () => ["landed", "conflicted", "failed"].includes(controller.inspect(started.executionId, taskId).tasks[0]?.state ?? ""),
    "the reviewed landing to settle",
  );
  const inspection = controller.inspect(started.executionId, taskId);

  // The review happened and passed before any landing was attempted, so the
  // expected baseline conflict cannot be hiding a skipped review stage.
  const reviewCycles = inspection.tasks[0]?.result?.taskResults[0]?.reviewCycles ?? [];
  assert.ok(reviewCycles.length > 0, "the subtask reviewer must actually run before this landing is attempted");
  assert.equal(reviewCycles.at(-1)?.verdict, "pass", "a reviewed landing needs a passing final review cycle");
  assert.ok(
    inspection.tasks[0]?.reviewStatus?.reviewers.includes("crlf-reviewer") === true,
    "the passing reviewer is recorded on the durable task record",
  );

  assert.equal(inspection.tasks[0]?.state, "landed", "an unchanged CRLF-checkout path is not a source change, so the landing must not conflict");
  assert.equal(inspection.conflictGate, undefined, "no conflict gate may be installed by a clean landing");

  const expected = "alpha\r\nbravo line\r\ncharlie line\r\nworker added\r\ndelta line\r\necho line\r\n";
  assert.deepEqual(await readFile(join(repo, "notes.txt")), bytes(expected), "the landed file keeps the checkout's CRLF working-tree endings");
  assertCrlfOnlyLines(await readFile(join(repo, "notes.txt"), "utf8"), "the landed file");
  assert.doesNotMatch(await readFile(join(repo, "notes.txt"), "utf8"), /^<<<<<<< /m, "a clean landing writes no conflict markers");
  assert.deepEqual(await eolRecord(repo, "notes.txt"), { index: "i/lf", worktree: "w/crlf", attributes: "attr/" }, "landing must not flip the path's line endings in Git's own view");
});

test("mechanical force-merge applies an interrupted subtask's checkpoint to an unchanged CRLF-checkout path", async (t) => {
  // The reported force-merge: nothing changed in the source since capture, so
  // the forced transfer must land the checkpoint's edit with CRLF endings
  // instead of a whole-file conflict.
  const workerNotes = "alpha\nbravo line\ncharlie line\nworker added\ndelta line\necho line\n";
  const fixture = await startFixture(t, "force-merge-clean", [
    { sentinel: "FORCE-MERGE-CLEAN", workerFiles: { "notes.txt": workerNotes }, holdMs: 30_000 },
  ]);
  const { repo, controller, started, taskId } = fixture;

  await waitUntil(
    () => controller.inspect(started.executionId, taskId).tasks[0]?.state === "running",
    "the executor turn to start",
  );
  await waitForWorkerEdit(fixture, "notes.txt", "worker added");
  const interrupted = await controller.interrupt({
    executionId: started.executionId,
    taskId,
    mode: "interrupt_as_failure",
    instructionId: "crlf-force-merge-interrupt",
    actor: "user",
  });
  assert.equal(interrupted.tasks[0]?.state, "interrupted");

  const landed = await controller.forceMerge({
    executionId: started.executionId,
    taskId,
    mergeAnyhow: false,
    instructionId: "crlf-force-merge",
    actor: "user",
  });
  assert.equal(landed.tasks[0]?.state, "landed", "force-merge of an unchanged CRLF checkout must not report a conflict");
  assert.equal(landed.conflictGate, undefined, "a clean force-merge installs no conflict gate");

  const expected = "alpha\r\nbravo line\r\ncharlie line\r\nworker added\r\ndelta line\r\necho line\r\n";
  assert.deepEqual(await readFile(join(repo, "notes.txt")), bytes(expected), "the force-merged file keeps the checkout's CRLF working-tree endings");
  assertCrlfOnlyLines(await readFile(join(repo, "notes.txt"), "utf8"), "the force-merged file");
  assert.doesNotMatch(await readFile(join(repo, "notes.txt"), "utf8"), /^<<<<<<< /m, "a clean force-merge writes no conflict markers");
  assert.deepEqual(await eolRecord(repo, "notes.txt"), { index: "i/lf", worktree: "w/crlf", attributes: "attr/" }, "force-merge must not flip the path's line endings in Git's own view");
});

test("a clean landing to an explicit eol=lf path keeps exact LF bytes in an autocrlf checkout", async (t) => {
  // `text eol=lf` overrides core.autocrlf in both directions: the index and the
  // working tree are LF, so the path is not source drift and the landed bytes
  // stay bare LF. This also guards the fix against over-converting: normalization
  // must never turn an LF path into CRLF.
  const workerLf = "lf one\nlf two\nlf three\nworker lf line\n";
  const { repo, controller, started, taskId } = await startFixture(t, "eol-lf", [
    { sentinel: "EOL-LF", workerFiles: { "eol-lf.txt": workerLf } },
  ]);

  await waitUntil(
    () => ["landed", "conflicted", "failed"].includes(controller.inspect(started.executionId, taskId).tasks[0]?.state ?? ""),
    "the eol=lf landing to settle",
  );
  const inspection = controller.inspect(started.executionId, taskId);
  assert.equal(inspection.tasks[0]?.state, "landed", "an explicit eol=lf path is not source drift, so the landing must not conflict");
  assert.equal(inspection.conflictGate, undefined, "no conflict gate may be installed by a clean landing");

  assert.deepEqual(
    await readFile(join(repo, "eol-lf.txt")),
    bytes("lf one\nlf two\nlf three\nworker lf line\n"),
    "an eol=lf path keeps bare LF bytes",
  );
  assert.deepEqual(await eolRecord(repo, "eol-lf.txt"), { index: "i/lf", worktree: "w/lf", attributes: "attr/text eol=lf" });
});

test("a clean landing to an explicit eol=crlf path keeps exact CRLF bytes", async (t) => {
  // `text eol=crlf` is the explicit-attribute twin of the autodetected case:
  // the index holds LF while the working tree holds CRLF, so a clean subtask
  // edit must still land — with CRLF bytes.
  const workerCrlf = "crlf one\ncrlf two\ncrlf three\nworker crlf line\n";
  const { repo, controller, started, taskId } = await startFixture(t, "eol-crlf", [
    { sentinel: "EOL-CRLF", workerFiles: { "eol-crlf.txt": workerCrlf } },
  ]);

  await waitUntil(
    () => ["landed", "conflicted", "failed"].includes(controller.inspect(started.executionId, taskId).tasks[0]?.state ?? ""),
    "the eol=crlf landing to settle",
  );
  const inspection = controller.inspect(started.executionId, taskId);
  assert.equal(inspection.tasks[0]?.state, "landed", "an explicit eol=crlf path is not source drift, so the landing must not conflict");
  assert.equal(inspection.conflictGate, undefined, "no conflict gate may be installed by a clean landing");

  assert.deepEqual(
    await readFile(join(repo, "eol-crlf.txt")),
    bytes("crlf one\r\ncrlf two\r\ncrlf three\r\nworker crlf line\r\n"),
    "an eol=crlf path keeps CRLF bytes",
  );
  assert.deepEqual(await eolRecord(repo, "eol-crlf.txt"), { index: "i/lf", worktree: "w/crlf", attributes: "attr/text eol=crlf" });
});

test("a clean landing to a -text (binary) path transfers exact bytes and converts nothing", async (t) => {
  // `-text` paths never take part in line-ending conversion: the workspace side
  // is byte-identical to the captured blob, so the worker's bytes land verbatim
  // (NUL byte, CRLF, and bare LF included).
  const { repo, controller, started, taskId } = await startFixture(t, "binary-text", [
    { sentinel: "BINARY-TEXT", workerFiles: { "payload.bin": PAYLOAD_WORKER } },
  ]);

  await waitUntil(
    () => ["landed", "conflicted", "failed"].includes(controller.inspect(started.executionId, taskId).tasks[0]?.state ?? ""),
    "the -text landing to settle",
  );
  const inspection = controller.inspect(started.executionId, taskId);
  assert.equal(inspection.tasks[0]?.state, "landed", "a byte-identical -text path is not source drift, so the landing must not conflict");
  assert.equal(inspection.conflictGate, undefined, "no conflict gate may be installed by a clean landing");

  assert.deepEqual(await readFile(join(repo, "payload.bin")), PAYLOAD_WORKER, "a -text path lands byte-for-byte");
  assert.equal((await eolRecord(repo, "payload.bin")).attributes, "attr/-text", "the -text attribute stays in force after landing");
});

/**
 * A real concurrent edit of one CRLF-checkout file: the subtask and the source
 * change the SAME line, so the conflict is genuine and must still gate. What
 * #806 requires is the shape of what gets written — one minimal labeled diff3
 * block inside the checkout's own CRLF endings, with the surrounding context
 * untouched — and MarkClean validating exactly those bytes.
 */
const OVERLAP_WORKER = "alpha\nbravo line\ncharlie line\nworker rewrote delta\necho line\n";
const OVERLAP_USER = "alpha\r\nbravo line\r\ncharlie line\r\nuser rewrote delta\r\necho line\r\n";

/**
 * The complete conflicted file the fix must produce: an unchanged CRLF prefix,
 * one minimal diff3 block carrying only the overlapping line from each side, the
 * unchanged CRLF suffix, and a final CRLF. Comparing the whole file is what makes
 * LF or mixed endings, a whole-file block, or displaced context fail — a marker
 * regex alone accepts all three.
 */
function expectedOverlapConflict(taskId: string): Buffer {
  return bytes([
    "alpha\r\n",
    "bravo line\r\n",
    "charlie line\r\n",
    "<<<<<<< current workspace\r\n",
    "user rewrote delta\r\n",
    "||||||| subtask base\r\n",
    "delta line\r\n",
    "=======\r\n",
    "worker rewrote delta\r\n",
    `>>>>>>> subtask ${taskId}\r\n`,
    "echo line\r\n",
  ].join(""));
}

test("a real overlapping CRLF edit writes one minimal CRLF diff3 block that MarkClean refuses until that exact conflict is resolved", async (t) => {
  const fixture = await startFixture(t, "overlap", [
    { sentinel: "OVERLAP", workerFiles: { "notes.txt": OVERLAP_WORKER }, sourceFiles: { "<repo>/notes.txt": OVERLAP_USER } },
  ]);
  const { repo, controller, started, taskId } = fixture;
  await waitUntil(
    () => controller.inspect(started.executionId, taskId).tasks[0]?.state === "conflicted",
    "the overlapping conflict to materialize in the source workspace",
  );

  const gate = controller.inspect(started.executionId, taskId).conflictGate;
  assert.ok(gate, "a real overlapping conflict must activate a gate");
  assert.deepEqual([...gate!.paths], ["notes.txt"]);

  // The whole conflicted file, byte for byte: CRLF-only line boundaries, the
  // ordinary landing's labels, only the overlapping line inside the block, the
  // untouched context in its original position, and the final CRLF.
  const conflicted = await readFile(join(repo, "notes.txt"));
  assertCrlfOnlyLines(conflicted.toString("utf8"), "the conflicted file");
  assert.deepEqual(
    conflicted,
    expectedOverlapConflict(taskId),
    "one minimal labeled diff3 block between an unchanged CRLF prefix and suffix",
  );

  // MarkClean validates those exact bytes: it refuses, leaves the file
  // untouched, and keeps the gate installed.
  await assert.rejects(controller.markClean(), /Conflict markers remain in: .*notes\.txt/);
  assert.deepEqual(await readFile(join(repo, "notes.txt")), conflicted, "a refused MarkClean must not rewrite the conflict bytes");
  assert.deepEqual(
    [...controller.inspect(started.executionId).conflictGate!.paths],
    ["notes.txt"],
    "the gate stays installed while the markers remain",
  );
  assert.equal(controller.inspect(started.executionId, taskId).tasks[0]?.state, "conflicted");

  // Only a manual resolution that really removes the markers clears the gate.
  await writeFile(join(repo, "notes.txt"), OVERLAP_USER, "utf8");
  const outcome = await controller.markClean();
  assert.ok(outcome.cleared, "MarkClean clears once the CRLF markers are really resolved");
  assert.ok(outcome.paths.includes("notes.txt"));
  assert.equal(controller.inspect(started.executionId).conflictGate, undefined, "the gate is released after clearance");
  assert.equal(controller.inspect(started.executionId, taskId).tasks[0]?.state, "landed");
});

test("a genuinely diverged path keeps the existing path-level conflict policy even when the edits are disjoint", async (t) => {
  // Guard against "fixing" #806 by weakening the guard: line-ending-only drift
  // is not a source change, but a real edit is. Here the subtask and the source
  // change DIFFERENT lines of one file, which the existing policy still treats
  // as a whole-path conflict rather than silently merging the two edits.
  const workerNotes = "alpha\nworker rewrote bravo\ncharlie line\ndelta line\necho line\n";
  const userNotes = "alpha\r\nbravo line\r\ncharlie line\r\ndelta line\r\nuser rewrote echo\r\n";
  const { repo, controller, started, taskId } = await startFixture(t, "disjoint-drift", [
    { sentinel: "DISJOINT-DRIFT", workerFiles: { "notes.txt": workerNotes }, sourceFiles: { "<repo>/notes.txt": userNotes } },
  ]);

  await waitUntil(
    () => controller.inspect(started.executionId, taskId).tasks[0]?.state === "conflicted",
    "the diverged path to conflict in the source workspace",
  );
  const inspection = controller.inspect(started.executionId, taskId);
  assert.equal(inspection.tasks[0]?.state, "conflicted", "a real source edit on a wave-touched path stays a path-level conflict");
  assert.deepEqual([...inspection.conflictGate!.paths], ["notes.txt"]);

  const text = await readFile(join(repo, "notes.txt"), "utf8");
  assert.match(text, /^<<<<<<< current workspace\r?$/m, "the diverged path carries ordinary diff3 markers");
  // Both real edits are preserved for the human resolver: neither side is
  // silently dropped, and the source's own line is still present.
  assert.match(text, /user rewrote echo/);
  assert.match(text, /worker rewrote bravo/);
  assert.match(text, /bravo line/);

  // And the gate keeps refusing until that real conflict is resolved.
  await assert.rejects(controller.markClean(), /Conflict markers remain in: .*notes\.txt/);
});

test("reviewed landing preserves exact bytes when a governing rule changes to -text", async (t) => {
  const raw = Buffer.from("raw\r\nbytes\n");
  const { repo, controller, started, taskId } = await startFixture(t, "attributes-change", [{
    sentinel: "ATTRIBUTES-CHANGE",
    workerFiles: {
      ".gitattributes": GITATTRIBUTES.replace("eol-crlf.txt text eol=crlf", "eol-crlf.txt -text"),
      "eol-crlf.txt": raw,
    },
  }], undefined, { passingReviewer: true });
  await waitUntil(() => ["landed", "conflicted", "failed"].includes(
    controller.inspect(started.executionId, taskId).tasks[0]?.state ?? ""), "the reviewed attribute change to settle");
  const inspection = controller.inspect(started.executionId, taskId);
  assert.equal(inspection.tasks[0]?.state, "landed");
  assert.equal(inspection.tasks[0]?.result?.taskResults[0]?.reviewCycles?.at(-1)?.verdict, "pass");
  assert.equal((await eolRecord(repo, "eol-crlf.txt")).attributes, "attr/-text");
  assert.deepEqual(await readFile(join(repo, "eol-crlf.txt")), raw);
});

test("an LF diff3 conflict preserves a carriage return stored in the worker blob", async (t) => {
  const { repo, controller, started, taskId } = await startFixture(t, "stored-cr", [{
    sentinel: "STORED-CR",
    workerFiles: { "eol-lf.txt": "lf one\nlf worker\r\r\nlf three\n" },
    sourceFiles: { "<repo>/eol-lf.txt": "lf one\nlf user\r\nlf three\n" },
  }]);
  await waitUntil(() => controller.inspect(started.executionId, taskId).tasks[0]?.state === "conflicted", "the LF conflict to materialize");
  assert.deepEqual(await readFile(join(repo, "eol-lf.txt")), Buffer.from([
    "lf one\n<<<<<<< current workspace\nlf user\r\n||||||| subtask base\nlf two\n=======\n",
    `lf worker\r\n>>>>>>> subtask ${taskId}\nlf three\n`,
  ].join("")));
});

test("ForceMerge refuses post-plan drift on a clean CRLF path alongside a conflict", async (t) => {
  const concurrent = NOTES_CRLF.replace("delta line", "edited after planning");
  let hookRan = false;
  const fixture = await startFixture(t, "mixed-drift", [{
    sentinel: "MIXED-DRIFT",
    workerFiles: {
      "notes.txt": NOTES_LF.replace("delta line", "worker edit"),
      "eol-lf.txt": EOL_LF_TEXT.replace("lf two", "worker conflict"),
    },
    sourceFiles: { "<repo>/eol-lf.txt": EOL_LF_TEXT.replace("lf two", "user conflict") },
    holdMs: 30_000,
  }], undefined, {
    beforeConflictMaterialization: async (repo) => {
      assert.deepEqual(await readFile(join(repo, "notes.txt")), bytes(NOTES_CRLF));
      await writeFile(join(repo, "notes.txt"), concurrent);
      hookRan = true;
    },
  });
  const { repo, controller, started, taskId } = fixture;
  await waitForWorkerEdit(fixture, "notes.txt", "worker edit");
  await waitForWorkerEdit(fixture, "eol-lf.txt", "worker conflict");
  const interrupted = await controller.interrupt({
    executionId: started.executionId, taskId, mode: "interrupt_as_failure", instructionId: "mixed-drift-interrupt", actor: "user",
  });
  assert.equal(interrupted.tasks[0]?.state, "interrupted");
  await assert.rejects(controller.forceMerge({
    executionId: started.executionId, taskId, mergeAnyhow: false, instructionId: "mixed-drift-merge", actor: "user",
  }), /Path drift: notes\.txt/);
  assert.equal(hookRan, true);
  assert.deepEqual(await readFile(join(repo, "notes.txt")), bytes(concurrent));
  assert.deepEqual(await readFile(join(repo, "eol-lf.txt")), bytes(EOL_LF_TEXT.replace("lf two", "user conflict")));
  assert.equal(controller.inspect(started.executionId, taskId).conflictGate, undefined);
});
