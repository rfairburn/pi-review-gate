import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { readReviewerEvidence } from "./reviewer-evidence";
import { createWorkspaceSnapshot } from "../src/capture";
import { registerApplyPatchTool } from "../src/apply-patch/tool";
import {
  buildEvidenceBundle,
  renderEvidenceMarkdown,
  captureObservedToolPathAfterStates,
  createEvidenceState,
  recordObservedToolEventEvidence,
  recordToolCallEvidence,
  recordToolResultEvidence,
  restoreEvidenceState,
  serializeEvidenceState,
  type EvidenceState,
} from "../src/evidence";
import { persistObservedToolEvidence, restoreObservedToolEvidence } from "../src/execution/observed-evidence";
import { runReview } from "../src/review";
import { fakeNeedsChangesConfig } from "./helpers";

const execute = promisify(execFile);
const snapshotOptions = { maxFileBytes: 100_000, maxSnapshotBytes: 1_000_000 };

// The generic CLI actually reads the retained production bundle and its content
// artifacts. A passing helper-path match or an inline prompt alone cannot pass.
const reviewer = String.raw`
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const expected = JSON.parse(process.argv[1]);
process.stdin.resume();
process.stdin.on('end', () => {
  try {
    const root = path.join(process.env.PI_REVIEW_GATE_BUNDLE_DIR, 'reviews', '0001');
    const text = p => fs.readFileSync(path.join(root, p), 'utf8');
    const evidence = (${readReviewerEvidence.toString()})(root);
    const index = JSON.parse(text('artifacts/index.json'));
    const content = (kind, name) => {
      const entry = index.find(e => e.kind === kind && e.path === name);
      assert.ok(entry && entry.artifactPath, kind + ': ' + name);
      return text(entry.artifactPath);
    };
    if (expected.script) {
      const kind = expected.ignored ? 'side-effect' : 'submitted';
      assert.equal(content(kind + '-before', 'build/SCRIPT.sh'), 'SCRIPT-OLD\n');
      assert.equal(content(kind + '-after', 'build/SCRIPT.sh'), 'SCRIPT-NEW');
      assert.ok(evidence.events.some(e => e.candidatePaths.includes('build/SCRIPT.sh')), 'SCRIPT candidate retained');
      assert.ok(!evidence.events.some(e => e.candidatePaths.includes('build/REPORT')), 'quoted REPORT is not executable syntax');
      assert.ok(!evidence.candidates.some(c => c.path === 'build/REPORT'), 'no REPORT candidate');
      assert.ok(!index.some(e => e.kind.startsWith('side-effect') && e.path === 'build/REPORT'), 'no REPORT side-effect artifact');
      assert.ok(!text('side-effect.patch.diff').includes('INDEPENDENT-REPORT'), 'no REPORT side-effect bytes');
      if (!expected.ignored) {
        assert.equal(content('submitted-after', 'build/REPORT'), 'INDEPENDENT-REPORT');
        assert.ok(text('patch.diff').includes('+INDEPENDENT-REPORT'), 'snapshot default keeps concurrent workspace state');
      }
    }
    if (expected.envMove) {
      assert.equal(content('side-effect-before', 'build/SCRIPT.sh'), 'SCRIPT-OLD\n');
      assert.equal(content('side-effect-after', 'build/MOVED.sh'), 'SCRIPT-OLD\n');
      for (const name of ['build/SCRIPT.sh', 'build/MOVED.sh']) {
        assert.ok(evidence.events.some(e => e.candidatePaths.includes(name) && e.riskSignals.includes('shell_mv')), 'assignment-prefixed move: ' + name);
      }
      assert.ok(!evidence.events.some(e => e.candidatePaths.includes('build/REPORT')), 'quoted/escaped prefix-like executable names do not promote their arguments');
      assert.ok(!index.some(e => e.path === 'build/REPORT'), 'no REPORT side-effect artifact');
      assert.ok(text('side-effect.patch.diff').includes('-SCRIPT-OLD'));
      assert.ok(text('side-effect.patch.diff').includes('+SCRIPT-OLD'));
    }
    if (expected.envDeletion) {
      const candidate = evidence.candidates.find(c => c.path === expected.envDeletion);
      assert.equal(candidate?.baseline, 'unverified');
      assert.equal(candidate?.externalSideEffect, true);
      assert.equal(candidate?.afterSnapshot?.exists, false);
      assert.equal(evidence.requiresReview, true, 'external deletion requires review even without workspace changes');
      assert.ok(evidence.events.some(e => e.candidatePaths.includes(expected.envDeletion) && e.riskSignals.includes('shell_rm')));
      if (expected.negated) {
        assert.ok(evidence.events.some(e => e.phase === 'tool_result' && e.isError && e.riskSignals.includes('tool_result_error')), 'negated rm keeps its nonzero result and deletion evidence');
      }
      assert.equal(text('patch.diff'), '(no submitted workspace changes detected; review captured side effects below)');
      assert.equal(text('side-effect.patch.diff'), '', 'observation is not a fabricated before/after diff');
    }
    if (expected.partial) {
      assert.equal(content('side-effect-before', 'build/SCRIPT.sh'), 'SCRIPT-OLD\n');
      assert.equal(content('side-effect-after', 'build/SCRIPT.sh'), 'SCRIPT-NEW\n');
      assert.equal(content('side-effect-after', 'build/created.txt'), 'CREATED\n');
      assert.ok(evidence.events.some(e => e.phase === 'tool_result' && e.isError && e.detail.includes('failed at operation 3')));
      assert.ok(!index.some(e => e.path === 'build/not-attempted.txt' && e.kind === 'side-effect-after' && e.artifactPath));
      assert.ok(text('side-effect.patch.diff').includes('+CREATED'));
    }
    if (expected.timing) {
      const candidate = evidence.candidates.find(c => c.path === expected.timing);
      assert.equal(candidate?.afterSnapshot?.content, 'LATER-INDEPENDENT-WRITER');
      assert.equal(candidate?.baseline, 'unverified');
      assert.ok(text('evidence.md').includes('not a diff'));
      assert.equal(text('side-effect.patch.diff'), '', 'an after-observation is not a fabricated tool diff');
    }
    if (expected.exactIdentity) {
      assert.equal(evidence.candidates.length, 1);
      assert.equal(evidence.candidates[0].path, expected.exactIdentity);
      assert.equal(evidence.candidates[0].afterSnapshot?.content, 'SAFE-EXTERNAL');
      assert.equal(evidence.toolObservationsTruncated, expected.recordOmission === true);
      assert.ok(evidence.events.every(e => e.candidatePaths.includes(expected.exactIdentity)));
    }
    if (expected.genericArgs) {
      const detail = JSON.parse(evidence.events[0].detail);
      assert.equal(detail.url, 'https://example.test');
      if (evidence.events[0].adapter === 'claude-sdk') assert.equal(detail.command, 'opaque request');
      assert.equal(detail.options.method, 'POST');
      assert.equal(detail.options.headers.authorization, '[REDACTED]');
      assert.equal(detail.options.headers.accept, 'application/json');
      assert.deepEqual(detail.options.metadata, { source: 'adapter', labels: ['one', { name: 'two', secret: '[REDACTED]' }] });
      assert.equal(detail.options.body.password, '[REDACTED]');
      assert.equal(detail.options.body.message, 'token=[REDACTED]');
      assert.equal(detail.options.body.enabled, true);
      assert.equal(detail.options.body.count, 0);
      assert.equal(detail.options.body.empty, null);
      assert.deepEqual(detail.files, [{ name: 'payload', metadata: { secret: '[REDACTED]' } }]);
      assert.equal(evidence.toolObservationsTruncated, false);
      assert.equal(evidence.requiresReview, false);
      assert.equal(evidence.candidates.length, 0, 'generic arguments are not inferred file effects');
      assert.ok(evidence.events[0].summary.includes('POST'));
      assert.ok(text('evidence.md').includes('https://example.test'));
      for (const secret of ['GENERIC-HEADER-PRIVATE', 'GENERIC-NESTED-PRIVATE', 'GENERIC-PASSWORD-PRIVATE', 'GENERIC-TEXT-PRIVATE', 'GENERIC-FILE-PRIVATE']) {
        assert.ok(!text('evidence.json').includes(secret));
        assert.ok(!text('evidence.md').includes(secret));
      }
    }
    if (expected.genericOmissions) {
      assert.equal(evidence.requiresReview, false);
      assert.equal(evidence.toolObservationsTruncated, true);
      assert.ok(evidence.toolObservabilityNotes.some(n => /tool input evidence is incomplete/i.test(n)));
      assert.ok(text('evidence.md').includes('marked omissions'));
      assert.equal(evidence.candidates.length, 0);
      const details = evidence.events.map(e => JSON.parse(e.detail));
      assert.equal(details[0].url, 'https://example.test');
      assert.equal(details[0].options.method, 'POST');
      assert.match(details[0].options.large, /^x+[^]+truncated: characters [^]+LATE-GENERIC-STRING$/);
      assert.equal(details[0].options.accessor, '[... truncated ...]');
      assert.equal(details[0].options.items.length, 21);
      assert.match(details[0].options.items[10], /entries 11-11 of 21 omitted/);
      assert.equal(details[0].options.items[19], 'item-19');
      assert.equal(details[0].options.items[20], '[... truncated ...]');
      assert.equal(details[1].field29, 'kept-29');
      assert.equal(details[1].field30, '[... truncated ...]');
      assert.equal(details[2].options.field29, 'kept-29');
      assert.equal(details[2].options.field30, '[... truncated ...]');
      for (const omitted of ['OMITTED-GENERIC-FIELD', 'OMITTED-GENERIC-ITEM']) {
        assert.ok(!JSON.stringify(evidence).includes(omitted));
      }
    }
    if (expected.recordOmission) {
      assert.equal(evidence.requiresReview, true);
      assert.ok(evidence.toolObservabilityNotes.some(n => /tool input evidence is incomplete/i.test(n)));
      const detail = JSON.parse(evidence.events[0].detail);
      assert.equal(detail.metadata, '[... truncated ...]');
      assert.deepEqual(detail.edits, ['[... truncated ...]', ['[... truncated ...]']]);
      assert.deepEqual(detail.files, [null, expected.exactIdentity]);
      assert.ok(!text('evidence.json').includes('RAW-RECORD-NOT-RETAINED'));
    }
    if (expected.boundedIdentity) {
      assert.equal(evidence.requiresReview, true);
      assert.equal(evidence.toolObservationsTruncated, true);
      assert.ok(evidence.toolObservabilityNotes.some(n => /path.*unavailable.*bounded identity retention/i.test(n)));
      assert.ok(text('evidence.md').includes('unavailable'));
      assert.ok(text('evidence.md').includes('marked omissions'));
      assert.equal(evidence.candidates.length, 1, 'only the safely retained exact address is readable');
      const safe = evidence.candidates[0];
      assert.equal(safe.path, expected.boundedIdentity);
      assert.equal(safe.baseline, 'unverified');
      assert.equal(safe.afterSnapshot?.content, 'SAFE-EXTERNAL');
      assert.equal(text('side-effect.patch.diff'), '', 'no fabricated clean/missing-file diff');
      for (const forbidden of ['DECOY-PREFIX', 'ORIGINAL-UNRETAINED', 'beyond-limit']) {
        assert.ok(!JSON.stringify(evidence).includes(forbidden));
        assert.ok(!text('evidence.json').includes(forbidden), 'no substituted or unretained evidence: ' + forbidden);
        assert.ok(!text('evidence.md').includes(forbidden));
        assert.ok(!index.some(e => e.path.includes(forbidden)));
      }
      assert.ok(!index.some(e => e.path.includes('alias-decoy')), 'an unselected command alias is not an address');
    }
    if (expected.external || expected.unavailable) {
      if (expected.external) {
        const safe = evidence.candidates.find(c => c.path === expected.external);
        assert.equal(safe?.afterSnapshot?.content, 'SAFE-EXTERNAL');
        assert.equal(safe?.baseline, 'unverified');
        assert.equal(safe?.externalSideEffect, true);
      }
      assert.equal(evidence.candidates.length, expected.external ? 1 : 0, 'transformed addresses have no readable candidate');
      assert.equal(evidence.requiresReview, true);
      assert.equal(evidence.toolObservationsTruncated, true);
      assert.ok(evidence.toolObservabilityNotes.some(n => /path.*unavailable/i.test(n)), 'unavailable address disclosed');
      assert.ok(text('evidence.md').includes('REDACTED'), 'sanitized event stays visible');
      for (const forbidden of ['DECOY-REDACTED', 'DECOY-TRUNCATED', 'ORIGINAL-PRIVATE', 'harmless.txt']) {
        assert.ok(!text('evidence.json').includes(forbidden), 'private/decoy bytes absent: ' + forbidden);
        assert.ok(!text('side-effect.patch.diff').includes(forbidden));
      }
    }
    if (expected.details) {
      const digest = text('evidence.md');
      for (const [index, retained] of expected.details.entries()) {
        for (const value of retained) {
          assert.ok(evidence.events[index].detail.includes(value), 'event ' + index + ' detail keeps ' + value);
          assert.ok(!digest.includes(value), 'digest stays a preview: ' + value);
        }
      }
      for (const forbidden of expected.absent) {
        assert.ok(!text('evidence.json').includes(forbidden), 'absent from evidence.json: ' + forbidden);
        assert.ok(!digest.includes(forbidden), 'absent from evidence.md: ' + forbidden);
      }
      assert.equal(evidence.toolObservationsTruncated, false);
    }
    process.stdout.write(JSON.stringify({verdict:'pass',summary:'retained bundle content verified',findings:[]}));
  } catch (error) {
    process.stdout.write(JSON.stringify({verdict:'needs_changes',summary:error.message,findings:[{severity:'blocking',file:'evidence',line:null,issue:error.message,recommendation:'retain only correctly addressed evidence'}]}));
  }
});
`;

async function fixture(run: (root: string, workspace: string) => Promise<void>): Promise<void> {
  // All fixture/config/content files are invocation-owned and outside the selected
  // capture tree. TMPDIR may be redirected by an isolated worker's test runner.
  const root = await mkdtemp(join(tmpdir(), "pi-evidence-fidelity-"));
  const env = {
    HOME: join(root, "home"), USERPROFILE: join(root, "home"),
    PI_CODING_AGENT_DIR: join(root, "home", "agent"),
    GIT_CONFIG_GLOBAL: join(root, "home", "gitconfig"), GIT_CONFIG_NOSYSTEM: "1",
  };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  try {
    const workspace = join(root, "workspace");
    await mkdir(workspace);
    await mkdir(join(root, "home"));
    Object.assign(process.env, env);
    // This invocation-owned fixture repository is not the managed worktree. Its
    // Git inventory lets the snapshot-default control include unignored build/.
    await execute("git", ["init", "--quiet"], { cwd: workspace, timeout: 10_000 });
    await run(root, workspace);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    // Every child below is awaited through execFile close or runReview settlement
    // before this cleanup, including nonzero exits and reviewer failures.
    await rm(root, { recursive: true, force: true });
  }
}

async function review(
  root: string, workspace: string,
  before: Awaited<ReturnType<typeof createWorkspaceSnapshot>>,
  evidence: ReturnType<typeof createEvidenceState>,
  expected: Record<string, unknown>,
): Promise<void> {
  const result = await runReview({
    cwd: workspace, before, evidence, request: "Review the recorded changes; workspace state is not proof of authorship.",
    config: fakeNeedsChangesConfig({
      ...snapshotOptions,
      retainBundles: "always",
      externalAgents: {
        fidelity: {
          adapter: "generic-cli", command: process.execPath, args: [],
          env: { HOME: join(root, "home"), PI_CODING_AGENT_DIR: join(root, "home", "agent") },
          review: { args: ["-e", reviewer, JSON.stringify(expected)], timeoutMs: 15_000 },
        },
      },
      review: { activeReviewers: [{ source: "external", id: "fidelity" }] },
    }),
  });
  try {
    assert.equal(result.bundleRetained, true);
    assert.equal(result.result?.verdict, "pass", JSON.stringify(result.result));
    assert.match(await readFile(join(result.bundleDir!, "reviews/0001/reviewers/fidelity/raw-output.txt"), "utf8"), /retained bundle content verified/);
  } finally {
    if (result.bundleDir) await rm(result.bundleDir, { recursive: true, force: true });
  }
}

for (const ignored of [true, false]) {
  for (const redirect of [" > ", ">", ">'", '>"']) {
    test(`production bundle: ${ignored ? "ignored side effect" : "snapshot default"}, redirect ${JSON.stringify(redirect)}`, async (t) => {
      if (process.platform === "win32") return t.skip("literal POSIX shell fixture; not a PowerShell parser claim");
      await fixture(async (root, workspace) => {
        await mkdir(join(workspace, "build"));
        if (ignored) await writeFile(join(workspace, ".gitignore"), "build/\n");
        await writeFile(join(workspace, "build/SCRIPT.sh"), "SCRIPT-OLD\n");
        const before = await createWorkspaceSnapshot(workspace, snapshotOptions);
        const evidence = createEvidenceState();
        const closeQuote = redirect.endsWith("'") ? "'" : redirect.endsWith('"') ? '"' : "";
        const command = `printf SCRIPT-NEW${redirect}build/SCRIPT.sh${closeQuote}; `
          + `printf '%s' "data touch build/REPORT end"; printf '%s' 'data rm build/REPORT end'; `
          + `printf '%s' data\\ touch\\ build/REPORT; printf '%s' "data > build/REPORT end"`;
        await recordToolCallEvidence({ state: evidence, cwd: workspace, toolName: "bash", toolInput: { command }, snapshotOptions });
        // Independent owned writer, same workspace, no event claiming its REPORT.
        await execute(process.execPath, ["-e", "require('node:fs').writeFileSync('build/REPORT','INDEPENDENT-REPORT')"], { cwd: workspace, timeout: 10_000 });
        await execute("/bin/bash", ["-c", command], { cwd: workspace, timeout: 10_000 });
        recordToolResultEvidence({ state: evidence, toolName: "bash", toolInput: { command }, result: "printed data", isError: false });
        await review(root, workspace, before, evidence, { script: true, ignored });
      });
    });
  }
}

test("production bundle retains an assignment-prefixed ignored-file move without matching assignment-like data", async (t) => {
  if (process.platform === "win32") return t.skip("literal POSIX assignment syntax");
  await fixture(async (root, workspace) => {
    await mkdir(join(workspace, "build"));
    await writeFile(join(workspace, ".gitignore"), "build/\n");
    await writeFile(join(workspace, "build/SCRIPT.sh"), "SCRIPT-OLD\n");
    await writeFile(join(workspace, "build/REPORT"), "INDEPENDENT-REPORT");
    // Quoted/escaped spellings name executables, not reserved prefixes or
    // assignments. Their arguments must not become executable rm commands.
    for (const name of ["LC_ALL=C", "{", "!"]) {
      await writeFile(join(workspace, name), "#!/bin/sh\nprintf '%s' \"$*\"\n");
      await chmod(join(workspace, name), 0o700);
    }
    const before = await createWorkspaceSnapshot(workspace, snapshotOptions);
    const evidence = createEvidenceState();
    const command = "LC_ALL=C EMPTY= NOTE='literal value' mv build/SCRIPT.sh build/MOVED.sh; "
      + "'LC_ALL=C' rm -f build/REPORT; LC\\_ALL=C rm -f build/REPORT; "
      + "'{' rm -f build/REPORT; \\{ rm -f build/REPORT; "
      + "'!' rm -f build/REPORT; \\! rm -f build/REPORT; "
      + "printf '%s' 'LC_ALL=C rm -f build/REPORT'";
    await recordToolCallEvidence({ state: evidence, cwd: workspace, toolName: "bash", toolInput: { command }, snapshotOptions });
    await execute("/bin/bash", ["-c", command], { cwd: workspace, timeout: 10_000, env: { ...process.env, PATH: `${workspace}:${process.env.PATH}` } });
    recordToolResultEvidence({ state: evidence, toolName: "bash", toolInput: { command }, result: "moved and printed data", isError: false });
    assert.equal(await readFile(join(workspace, "build/REPORT"), "utf8"), "INDEPENDENT-REPORT");
    await review(root, workspace, before, evidence, { envMove: true });
  });
});

for (const prefix of ["LC_ALL=C EMPTY=", "2>/dev/null", "LC_ALL=C EMPTY= 2>/dev/null", "{", "!"]) {
  test(`production bundle reviews an external-only deletion prefixed by ${prefix}`, async (t) => {
    if (process.platform === "win32") return t.skip("literal POSIX assignment/redirection syntax");
    await fixture(async (root, workspace) => {
      const before = await createWorkspaceSnapshot(workspace, snapshotOptions);
      const evidence = createEvidenceState();
      const path = join(root, "owned-external.txt");
      await writeFile(path, "OWNED-EXTERNAL");
      const command = `${prefix} rm -f '${path}'${prefix === "{" ? "; }" : ""}`;
      const observation = { state: evidence, cwd: workspace, selectedRoot: workspace, adapter: "pi-model", toolName: "bash", toolInput: { command } };
      recordObservedToolEventEvidence({ ...observation, stage: "start" });
      let isError = false;
      try {
        await execute("/bin/bash", ["-c", command], { cwd: workspace, timeout: 10_000 });
      } catch (error) {
        if (prefix !== "!") throw error;
        assert.equal((error as { code?: unknown }).code, 1);
        isError = true; // Negation reverses successful rm's status, not its effect.
      }
      recordObservedToolEventEvidence({ ...observation, stage: "end", result: "deleted", isError });
      await captureObservedToolPathAfterStates(evidence, workspace, snapshotOptions);
      await review(root, workspace, before, evidence, { envDeletion: path, negated: prefix === "!" });
    });
  });
}

test("production bundle retains successful ApplyPatch content when a later operation fails", async () => {
  await fixture(async (root, workspace) => {
    await mkdir(join(workspace, "build"));
    await writeFile(join(workspace, ".gitignore"), "build/\n");
    await writeFile(join(workspace, "build/SCRIPT.sh"), "SCRIPT-OLD\n");
    const before = await createWorkspaceSnapshot(workspace, snapshotOptions);
    const evidence = createEvidenceState();
    const toolInput = { patch: [
      "*** Begin Patch", "*** Update File: build/SCRIPT.sh", "@@", "-SCRIPT-OLD", "+SCRIPT-NEW",
      "*** Add File: build/created.txt", "+CREATED",
      "*** Update File: build/missing.txt", "@@", "-missing", "+replacement",
      "*** Add File: build/not-attempted.txt", "+NEVER", "*** End Patch",
    ].join("\n") };
    let executePatch: ((...args: any[]) => Promise<unknown>) | undefined;
    registerApplyPatchTool({ registerTool(tool: { execute: typeof executePatch }) { executePatch = tool.execute; } });
    assert.ok(executePatch);
    await recordToolCallEvidence({ state: evidence, cwd: workspace, toolName: "ApplyPatch", toolInput, snapshotOptions });
    let failure: unknown;
    try { await executePatch("partial", toolInput, undefined, undefined, { cwd: workspace }); }
    catch (error) { failure = error; }
    assert.ok(failure instanceof Error);
    assert.match(failure.message, /failed at operation 3/);
    recordToolResultEvidence({ state: evidence, toolName: "ApplyPatch", toolInput, isError: true, result: failure.message });
    await review(root, workspace, before, evidence, { partial: true });
  });
});

test("production bundle refuses transformed/marker external addresses, retaining safe external after-content", async () => {
  await fixture(async (root, workspace) => {
    const before = await createWorkspaceSnapshot(workspace, snapshotOptions);
    const evidence = createEvidenceState();
    const safe = join(root, "safe.txt");
    const privatePath = join(root, "token=harmless.txt");
    const redactedDecoy = join(root, "token=[REDACTED]");
    // Long redundant spelling resolves to an existing file without requiring a
    // filesystem that permits paths over 2048 bytes (macOS does not).
    const longPath = `${root}/${"./".repeat(1100)}long.txt`;
    const truncatedDecoy = join(root, "short\n[... truncated ...]");
    // Windows file names cannot contain LF, so the materialized DECOY-TRUNCATED
    // file there keeps only the exact bracketed marker without the separator.
    // The observed files input retains the literal LF spelling on every
    // platform, and the marker check refuses both spellings regardless of LF.
    const markerDecoy = join(root, "short[... truncated ...]");
    const truncatedSpellings = process.platform === "win32" ? [truncatedDecoy, markerDecoy] : [truncatedDecoy];
    for (const [path, content] of [
      [safe, "SAFE-EXTERNAL"], [privatePath, "ORIGINAL-PRIVATE"], [redactedDecoy, "DECOY-REDACTED"],
      [join(root, "long.txt"), "ORIGINAL-PRIVATE"],
      [process.platform === "win32" ? markerDecoy : truncatedDecoy, "DECOY-TRUNCATED"],
    ]) {
      await writeFile(path!, content!);
    }
    // Exercise structured paths, shell targets, and patch headers through the same
    // production observation entry point; nothing new persists a raw address.
    for (const [toolName, toolInput] of [
      ["write", { path: privatePath }],
      ["bash", { command: `printf data > '${privatePath}'` }],
      ["ApplyPatch", { patch: `*** Begin Patch\n*** Delete File: ${privatePath}\n*** End Patch` }],
      ["write", { files: [longPath, redactedDecoy, ...truncatedSpellings, safe] }],
      ["bash", { command: `printf '%s' 'token=unused' > '${safe}'` }],
    ] as Array<[string, Record<string, unknown>]>) {
      recordObservedToolEventEvidence({ state: evidence, cwd: workspace, selectedRoot: workspace, adapter: "pi-model", stage: "start", toolName, toolInput });
    }
    await captureObservedToolPathAfterStates(evidence, workspace, snapshotOptions);
    assert.ok(!JSON.stringify(serializeEvidenceState(evidence)).includes("harmless.txt"), "no sensitive raw address in durable state");
    await review(root, workspace, before, evidence, { external: safe });
  });
});

test("unavailable external address alone still reaches the production reviewer with no invented missing-file state", async () => {
  await fixture(async (root, workspace) => {
    const before = await createWorkspaceSnapshot(workspace, snapshotOptions);
    const evidence = createEvidenceState();
    const path = join(root, "token=harmless.txt");
    await writeFile(path, "ORIGINAL-PRIVATE");
    await writeFile(join(root, "token=[REDACTED]"), "DECOY-REDACTED");
    recordObservedToolEventEvidence({ state: evidence, cwd: workspace, selectedRoot: workspace, adapter: "pi-model", stage: "end", toolName: "write", toolInput: { path }, result: "written", isError: true });
    await captureObservedToolPathAfterStates(evidence, workspace, snapshotOptions);
    await review(root, workspace, before, evidence, { unavailable: true });
  });
});

for (const kind of ["command", "patch", "path", "paths", "files"] as const) {
  test(`production bundle: bounded raw ${kind} ingestion never reads a clipped prefix or omitted target`, async () => {
    await fixture(async (root, workspace) => {
      const before = await createWorkspaceSnapshot(workspace, snapshotOptions);
      const evidence = createEvidenceState();
      const safe = join(root, "safe.txt");
      const decoy = join(root, "prefix-decoy");
      await writeFile(safe, "SAFE-EXTERNAL");
      await writeFile(decoy, "DECOY-PREFIX");
      await writeFile(`${decoy}-original`, "ORIGINAL-UNRETAINED");
      const alias = join(root, "alias-decoy");
      await writeFile(alias, "DECOY-PREFIX");
      let toolName = "write";
      let toolInput: Record<string, unknown>;
      if (kind === "command") {
        // The 20k boundary lands exactly after a real, existing decoy's name.
        const tail = `printf observed > ${decoy}`;
        const command = `${" ".repeat(20_000 - tail.length)}${tail}-original`;
        toolName = "bash";
        toolInput = { command, cmd: `touch ${alias}` };
      } else if (kind === "patch") {
        const head = "*** Begin Patch\n*** Add File: padding.txt\n+";
        const tail = `\n*** Delete File: ${decoy}`;
        toolName = "ApplyPatch";
        toolInput = { patch: `${head}${"x".repeat(20_000 - head.length - tail.length)}${tail}-original\n*** End Patch` };
      } else if (kind === "path") {
        // Redundant spelling keeps the resolved path portable on macOS while
        // making the raw identity unsupported (>2000 characters).
        toolInput = { path: `${root}/${"./".repeat(1100)}prefix-decoy-original` };
      } else {
        // A sparse huge collection must be bounded BEFORE iteration/copying.
        // Access beyond the retained prefix (or via its iterator) fails the test.
        const paths = new Array<string>(1_000_000_000);
        paths[99] = safe; // The full supported 100-item prefix remains usable.
        Object.defineProperty(paths, "100", { get() { throw new Error("beyond-limit item was inspected"); } });
        Object.defineProperty(paths, Symbol.iterator, { value() { throw new Error("raw collection was iterated"); } });
        toolInput = { [kind]: paths };
      }
      recordObservedToolEventEvidence({ state: evidence, cwd: workspace, selectedRoot: workspace, adapter: "pi-model", stage: "start", toolName, toolInput });
      if (kind !== "paths" && kind !== "files") {
        assert.deepEqual(evidence.events[0]?.candidatePaths, [], "no clipped or alternate identity is extracted");
        recordObservedToolEventEvidence({ state: evidence, cwd: workspace, selectedRoot: workspace, adapter: "pi-model", stage: "end", toolName: "write", toolInput: { path: safe }, result: "written" });
      }
      await captureObservedToolPathAfterStates(evidence, workspace, snapshotOptions);
      assert.equal(evidence.candidates.size, 1);
      const persisted = serializeEvidenceState(evidence);
      assert.ok(!JSON.stringify(persisted.candidates).includes("prefix-decoy"), "a clipped display must never become a target");
      if (kind === "command" || kind === "patch") {
        assert.match(persisted.events[0]!.detail!, /truncated: characters [^]+prefix-decoy-original/);
      }
      await review(root, workspace, before, evidence, { boundedIdentity: safe });
    });
  });
}

test("production bundle retains an exact path when raw input or nested records refuse enumeration", async () => {
  await fixture(async (root, workspace) => {
    const before = await createWorkspaceSnapshot(workspace, snapshotOptions);
    const evidence = createEvidenceState();
    const safe = join(root, "safe.txt");
    await writeFile(safe, "SAFE-EXTERNAL");
    const noEnumeration = {
      ownKeys(): never { throw new Error("raw record keys were enumerated"); },
    };
    const metadata = new Proxy({ secret: "RAW-RECORD-NOT-RETAINED" }, noEnumeration);
    const rawInput = {
      path: safe,
      metadata,
      edits: [metadata, [metadata]],
      files: [metadata, safe],
    };
    Object.defineProperty(rawInput, "unsupported", {
      enumerable: true,
      get(): never { throw new Error("unsupported raw field was inspected"); },
    });
    const toolInput = new Proxy(rawInput, noEnumeration);
    recordObservedToolEventEvidence({ state: evidence, cwd: workspace, selectedRoot: workspace, adapter: "pi-model", stage: "start", toolName: "write", toolInput });
    assert.equal(evidence.externalObservationRevision, 1);
    assert.deepEqual(evidence.events[0]?.candidatePaths, [safe], "omission markers never become path candidates");
    await captureObservedToolPathAfterStates(evidence, workspace, snapshotOptions);
    await review(root, workspace, before, evidence, { exactIdentity: safe, recordOmission: true });
  });
});

for (const adapter of ["pi-model", "claude-sdk", "codex-cli"]) {
  test(`production bundle retains redacted generic MCP arguments from ${adapter}`, async () => {
    await fixture(async (root, workspace) => {
      const before = await createWorkspaceSnapshot(workspace, snapshotOptions);
      const evidence = createEvidenceState();
      recordObservedToolEventEvidence({
        state: evidence, cwd: workspace, selectedRoot: workspace, adapter, stage: "start", toolName: "mcp__example__request",
        toolInput: {
          url: "https://example.test",
          ...(adapter === "claude-sdk" ? { command: "opaque request" } : {}),
          options: {
            method: "POST", headers: { authorization: "GENERIC-HEADER-PRIVATE", accept: "application/json" },
            metadata: { source: "adapter", labels: ["one", { name: "two", secret: "GENERIC-NESTED-PRIVATE" }] },
            body: { password: "GENERIC-PASSWORD-PRIVATE", message: "token=GENERIC-TEXT-PRIVATE", enabled: true, count: 0, empty: null },
          },
          files: [{ name: "payload", metadata: { secret: "GENERIC-FILE-PRIVATE" } }],
        },
      });
      assert.equal(evidence.externalObservationRevision, 0, "complete generic history does not invent external effects");
      assert.ok(!JSON.stringify(serializeEvidenceState(evidence)).includes("GENERIC-HEADER-PRIVATE"));
      // A normal workspace delta opens review; generic argument history alone
      // must not invent an external filesystem effect or require review.
      await writeFile(join(workspace, "submitted.txt"), "NORMAL-WORKSPACE-DELTA");
      await review(root, workspace, before, evidence, { genericArgs: true });
      recordObservedToolEventEvidence({
        state: evidence, cwd: workspace, selectedRoot: workspace, adapter, stage: "end", toolName: "mcp__example__request",
        result: { report: "password=fixture-secret\nFAILURE-1260\nretry later" }, isError: true,
      });
      const saved = serializeEvidenceState(evidence).events.at(-1)!;
      assert.equal(JSON.parse(saved.detail!).report, "password=[REDACTED]\nFAILURE-1260\nretry later");
      assert.match(saved.summary, /FAILURE-1260/);
      assert.doesNotMatch(JSON.stringify(saved), /fixture-secret/);
      // A redaction marker elsewhere must not exempt sensitive suffix keys.
      evidence.events.at(-1)!.detail = JSON.stringify({ report: "password=[REDACTED]\nFAILURE", myToken: "suffix-secret" });
      assert.doesNotMatch(serializeEvidenceState(evidence).events.at(-1)!.detail!, /suffix-secret/);
    });
  });
}

test("production bundle discloses generic field, array, string and accessor omissions", async () => {
  await fixture(async (root, workspace) => {
    const before = await createWorkspaceSnapshot(workspace, snapshotOptions);
    const evidence = createEvidenceState();
    const items = Array.from({ length: 21 }, (_, index) => `item-${index}`);
    items[20] = "OMITTED-GENERIC-ITEM";
    Object.defineProperty(items, "20", { get(): never { throw new Error("out-of-bounds item read"); } });
    const options = { method: "POST", large: `${"x".repeat(40_000)}LATE-GENERIC-STRING`, items };
    Object.defineProperty(options, "accessor", { enumerable: true, get(): never { throw new Error("accessor invoked"); } });
    const fields = Object.fromEntries(Array.from({ length: 31 }, (_, index) => [`field${index}`, index === 30 ? "OMITTED-GENERIC-FIELD" : `kept-${index}`]));
    Object.defineProperty(fields, "field30", { enumerable: true, get(): never { throw new Error("out-of-bounds field read"); } });
    for (const [, toolInput] of [{ url: "https://example.test", options }, fields, { options: fields }].entries()) {
      recordObservedToolEventEvidence({ state: evidence, cwd: workspace, selectedRoot: workspace, adapter: "codex-cli", stage: "start", toolName: "mcp__example__request", toolInput });
      assert.equal(evidence.externalObservationRevision, 0, "an omitted field is not a write");
    }
    // The disclosure accompanies independent reviewable work; an omitted
    // generic argument alone must not start a review.
    await writeFile(join(workspace, "REPORT"), "independent workspace change");
    await review(root, workspace, before, evidence, { genericOmissions: true });
  });
});

test("generic JSON capture bounds depth and a shared node budget before redaction", async () => {
  await fixture(async (_root, workspace) => {
    const state = createEvidenceState();
    const cycle: Record<string, unknown> = { retained: "visible" };
    cycle.self = cycle;
    const leaf = Object.fromEntries(Array.from({ length: 30 }, (_, index) => [`leaf${index}`, "visible"]));
    const branch = Object.fromEntries(Array.from({ length: 30 }, (_, index) => [`branch${index}`, leaf]));
    const tree = Object.fromEntries(Array.from({ length: 30 }, (_, index) => [`tree${index}`, branch]));
    for (const toolInput of [{ cycle }, { tree }]) {
      recordObservedToolEventEvidence({ state, cwd: workspace, selectedRoot: workspace, adapter: "pi-model", stage: "start", toolName: "unknown", toolInput });
    }
    assert.equal(state.toolObservationsTruncated, true);
    assert.equal(state.requiresReview, false);
    assert.equal(state.externalObservationRevision, 0);
    assert.equal(state.candidates.size, 0);
    assert.ok(state.events.every(event => event.detail!.includes("visible")));
    assert.ok(state.events[0]!.detail!.includes("[... truncated ...]"));
    assert.match(state.events[1]!.detail!, /\[\.\.\. truncated: characters \d+-\d+ of \d+ omitted \.\.\.\]/);
    assert.ok(state.events.every(event => event.detail!.length <= 20_000));
  });
});

test("serialized generic detail overflow is explicitly incomplete even within field and node limits", async () => {
  await fixture(async (_root, workspace) => {
    const state = createEvidenceState();
    const record = Object.fromEntries(Array.from({ length: 30 }, (_, index) => [`field${index}`, "v".repeat(500)]));
    recordObservedToolEventEvidence({ state, cwd: workspace, selectedRoot: workspace, adapter: "pi-model", stage: "start", toolName: "unknown", toolInput: { first: record, second: record } });
    assert.equal(state.requiresReview, false);
    assert.equal(state.toolObservationsTruncated, true);
    assert.equal(state.externalObservationRevision, 0);
    assert.equal(state.candidates.size, 0);
    const detail = JSON.parse(state.events[0]!.detail!);
    for (const part of [detail.first, detail.second]) {
      assert.deepEqual(Object.keys(part), Object.keys(record), "no fields disappear into a serialized text gap");
      for (const value of Object.values<string>(part)) {
        if (value === record.field0) continue;
        const match = /^(v+)\n\[\.\.\. truncated: characters (\d+)-(\d+) of 500 omitted \.\.\.\]\n(v+)$/.exec(value);
        assert.ok(match);
        assert.equal(Number(match[2]), match[1]!.length + 1);
        assert.equal(Number(match[3]), 500 - match[4]!.length);
      }
    }
    assert.match(detail.second.field29, /truncated: characters/);
    assert.ok(state.events[0]!.detail!.length <= 20_000);
    assert.ok(state.toolObservabilityNotes?.some(note => /tool input evidence is incomplete/i.test(note)));
  });
});

test("unsupported values and failing reflection never execute accessors or lose safe identity", async () => {
  await fixture(async (root, workspace) => {
    const safe = join(root, "safe.txt");
    await writeFile(safe, "SAFE-EXTERNAL");
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();
    const throwingArray = new Proxy(["unused"], { getOwnPropertyDescriptor(): never { throw new Error("array reflection unavailable"); } });
    const cases: Record<string, unknown>[] = [
      { path: safe, metadata: revoked.proxy }, { path: safe, metadata: throwingArray }, { path: safe, metadata: () => "unsupported" },
      { path: safe, metadata: 1n }, { path: safe, metadata: new Date(0) },
      new Proxy({ path: safe }, { getOwnPropertyDescriptor(target, key) { if (key !== "path") throw new Error("reflection unavailable"); return Object.getOwnPropertyDescriptor(target, key); } }),
    ];
    const accessorInput = { path: safe, cmd: `touch '${join(root, "alias-decoy")}'` };
    Object.defineProperty(accessorInput, "command", { enumerable: true, get(): never { throw new Error("identity getter invoked"); } });
    cases.push(accessorInput);
    for (const toolInput of cases) {
      const state = createEvidenceState();
      recordObservedToolEventEvidence({ state, cwd: workspace, selectedRoot: workspace, adapter: "pi-model", stage: "start", toolName: "write", toolInput });
      assert.equal(state.requiresReview, true);
      assert.equal(state.toolObservationsTruncated, true);
      assert.equal(state.externalObservationRevision, 1);
      assert.deepEqual(state.events[0]?.candidatePaths, [safe]);
      assert.equal(state.candidates.size, 1);
      await captureObservedToolPathAfterStates(state, workspace, snapshotOptions);
      assert.equal(state.candidates.get(safe)?.afterSnapshot?.content, "SAFE-EXTERNAL");
    }
    const shellState = createEvidenceState();
    recordObservedToolEventEvidence({ state: shellState, cwd: workspace, selectedRoot: workspace, adapter: "pi-model", stage: "start", toolName: "bash", toolInput: accessorInput });
    assert.deepEqual(shellState.events[0]?.candidatePaths, [], "an unreadable command cannot select its cmd alias instead");
    assert.equal(shellState.candidates.size, 0);
    assert.equal(shellState.requiresReview, false);
    assert.equal(shellState.toolObservationsTruncated, true);
    assert.equal(shellState.externalObservationRevision, 0);
  });
});

test("late incomplete generic observations do not advance revisions even with a full event window", async () => {
  await fixture(async (_root, workspace) => {
    const state = createEvidenceState();
    const observation = { state, cwd: workspace, selectedRoot: workspace, adapter: "pi-model", stage: "start" as const, toolName: "mcp__example__request" };
    for (let index = 0; index < 200; index++) recordObservedToolEventEvidence({ ...observation, toolInput: { url: "https://example.test" } });
    assert.equal(state.externalObservationRevision, 0);
    for (let index = 0; index < 2; index++) {
      recordObservedToolEventEvidence({ ...observation, toolInput: { options: { large: "x".repeat(20_001) } } });
      assert.equal(state.events.length, 201 + index);
      assert.equal(state.externalObservationRevision, 0);
      assert.equal(state.requiresReview, false);
      assert.equal(state.toolObservationsTruncated, true);
    }
  });
});

test("late path-free observations do not invalidate identity when the event ledger overflows", async () => {
  await fixture(async (_root, workspace) => {
    const evidence = createEvidenceState();
    const observation = { state: evidence, cwd: workspace, selectedRoot: workspace, adapter: "pi-model", stage: "start" as const, toolName: "mcp__example__request" };
    for (let index = 0; index < 200; index++) {
      recordObservedToolEventEvidence({ ...observation, toolInput: { action: "retained request" } });
    }
    assert.equal(evidence.externalObservationRevision, 0);
    assert.equal(evidence.toolObservationRevision, 0);
    for (const [index, action] of ["first late request", "second late request"].entries()) {
      recordObservedToolEventEvidence({ ...observation, toolInput: { action } });
      assert.equal(evidence.events.length, 201 + index);
      assert.equal(evidence.candidates.size, 0, "generic requests do not invent filesystem candidates");
      assert.equal(evidence.toolObservationRevision, 0, "no mutation path was observed");
      assert.equal(evidence.requiresReview, false);
      assert.equal(evidence.toolObservationsTruncated, false);
      assert.equal(serializeEvidenceState(evidence).externalObservationRevision, 0,
        "retaining late requests is not positive write evidence");
      assert.ok(evidence.events.at(-1)?.detail?.includes(action));
    }
  });
});

test("fully retained 20k raw commands and patches still supply exact safe addresses", async () => {
  await fixture(async (root, workspace) => {
    const before = await createWorkspaceSnapshot(workspace, snapshotOptions);
    const evidence = createEvidenceState();
    const safe = join(root, "safe.txt");
    await writeFile(safe, "SAFE-EXTERNAL");
    const commandTail = `printf '%s' 'token=unused' > '${safe}'`;
    const patchHead = `*** Begin Patch\n*** Add File: ${safe}\n+`;
    const patchTail = "\n*** End Patch";
    for (const [toolName, toolInput] of [
      ["bash", { command: `${" ".repeat(20_000 - commandTail.length)}${commandTail}` }],
      ["ApplyPatch", { patch: `${patchHead}${"x".repeat(20_000 - patchHead.length - patchTail.length)}${patchTail}` }],
    ] as Array<[string, Record<string, unknown>]>) {
      recordObservedToolEventEvidence({ state: evidence, cwd: workspace, selectedRoot: workspace, adapter: "pi-model", stage: "start", toolName, toolInput });
    }
    assert.equal(evidence.externalObservationRevision, 2);
    await captureObservedToolPathAfterStates(evidence, workspace, snapshotOptions);
    await review(root, workspace, before, evidence, { exactIdentity: safe });
  });
});

test("distinct late identity-unavailable observations advance canonical revisions even with a full event window", async () => {
  await fixture(async (_root, workspace) => {
    const evidence = createEvidenceState();
    const observation = { state: evidence, cwd: workspace, selectedRoot: workspace, adapter: "pi-model", stage: "start" as const };
    for (let index = 0; index < 200; index++) {
      recordObservedToolEventEvidence({ ...observation, toolName: "other", toolInput: {} });
    }
    assert.equal(evidence.externalObservationRevision, 0);
    for (const [index, target] of ["late-first", "late-second"].entries()) {
      recordObservedToolEventEvidence({ ...observation, toolName: "bash", toolInput: { command: `${" ".repeat(20_000)}touch ../${target}` } });
      assert.equal(evidence.events.length, 201 + index);
      assert.equal(evidence.candidates.size, 0);
      assert.equal(evidence.requiresReview, false);
      assert.equal(evidence.toolObservationsTruncated, true);
      assert.equal(serializeEvidenceState(evidence).externalObservationRevision, 0,
        "an unavailable command alone cannot invalidate a prior pass");
    }
  });
});

test("external after-state retains later same-path bytes without claiming tool authorship or a verified diff", async () => {
  await fixture(async (root, workspace) => {
    const before = await createWorkspaceSnapshot(workspace, snapshotOptions);
    const evidence = createEvidenceState();
    const path = join(root, "timing.txt");
    await writeFile(path, "OBSERVED-WRITER");
    recordObservedToolEventEvidence({ state: evidence, cwd: workspace, selectedRoot: workspace, adapter: "pi-model", stage: "end", toolName: "write", toolInput: { path }, result: "written" });
    await execute(process.execPath, ["-e", "require('node:fs').writeFileSync(process.argv[1], 'LATER-INDEPENDENT-WRITER')", path], { cwd: workspace, timeout: 10_000 });
    await captureObservedToolPathAfterStates(evidence, workspace, snapshotOptions);
    await review(root, workspace, before, evidence, { timing: path });
  });
});

/** Record worker observations, then save and reload them as a worker continuation does. */
async function savedWorkerEvidence(root: string, workspace: string, observations: Array<Record<string, unknown>>): Promise<EvidenceState> {
  const state = createEvidenceState();
  for (const observation of observations) {
    recordObservedToolEventEvidence({
      state, cwd: workspace, selectedRoot: workspace, adapter: "pi-model", stage: "end", toolName: "bash", ...observation,
    });
  }
  const artifacts = join(root, "artifacts");
  await mkdir(artifacts, { recursive: true });
  await persistObservedToolEvidence(state, artifacts);
  const restored = createEvidenceState();
  await restoreObservedToolEvidence(restored, artifacts, workspace, { required: true });
  return restored;
}

test("worker evidence keeps the late failure of a 1204-character command log for the reviewer", async () => {
  await fixture(async (root, workspace) => {
    const before = await createWorkspaceSnapshot(workspace, snapshotOptions);
    const secret = "sk-abcdefghijklmnopqrstuvwxyz012345";
    const failure = "LATE-FAILURE: expected 3, got 4";
    // The secret crosses the old 500-character cut.
    const head = `${"a".repeat(480)} ${secret} `;
    const log = `${head}${"b".repeat(1204 - head.length - failure.length - 1)}\n${failure}`;
    assert.equal(log.length, 1204);
    const evidence = await savedWorkerEvidence(root, workspace, [
      { result: { content: [{ type: "text", text: log }], details: { privateField: "PI-PRIVATE-DETAILS" } }, isError: true },
      { adapter: "claude-sdk", toolName: "Bash", result: log, isError: true },
      { adapter: "claude-sdk", toolName: "Bash", result: [{ type: "text", text: log }], isError: true },
      { adapter: "codex-cli", result: { output: log, exitCode: 1, status: "failed" }, isError: true },
    ]);
    assert.equal(evidence.requiresReview, false, "a longer detail is not a write");
    assert.equal(JSON.parse(evidence.events[3]!.detail!).output, log.replace(secret, "[REDACTED]"));
    assert.equal(JSON.parse(evidence.events[3]!.detail!).exitCode, 1);
    assert.ok(evidence.events.every((event) => event.summary.length < 700));
    await writeFile(join(workspace, "submitted.txt"), "CHANGE");
    await review(root, workspace, before, evidence, {
      details: evidence.events.map(() => [failure]), absent: [secret, "sk-abc", "PI-PRIVATE-DETAILS"],
    });
  });
});

test("worker evidence keeps long file edits and provider diffs for the reviewer", async () => {
  await fixture(async (root, workspace) => {
    const before = await createWorkspaceSnapshot(workspace, snapshotOptions);
    const secret = "hunter2-private-value";
    const long = (tail: string) => `password=${secret}\n${"const line = 1;\n".repeat(60)}${tail}`;
    const start = { stage: "start" };
    const evidence = await savedWorkerEvidence(root, workspace, [
      { ...start, toolName: "edit", toolInput: { path: "a.ts", edits: [{ oldText: long("OLD-TAIL"), newText: long("NEW-TAIL") }] } },
      { ...start, adapter: "claude-sdk", toolName: "Edit", toolInput: { file_path: "b.ts", old_string: long("OLD-STRING"), new_string: long("NEW-STRING") } },
      { ...start, toolName: "write", toolInput: { content: long("WRITE-TAIL"), path: "c.ts" } },
      { adapter: "codex-cli", toolName: "write", toolInput: { files: ["d.ts"] },
        result: { type: "fileChange", id: "change-1", changes: [{ path: "d.ts", kind: { type: "update" }, diff: long("+DIFF-TAIL") }], status: "completed" } },
    ]);
    assert.deepEqual(evidence.events.map((event) => event.candidatePaths), [["a.ts"], ["b.ts"], ["c.ts"], ["d.ts"]]);
    assert.ok(evidence.events[0]!.summary.includes("[... truncated ...]"), "the digest still names omitted text");
    await writeFile(join(workspace, "submitted.txt"), "CHANGE");
    await review(root, workspace, before, evidence, {
      details: [["OLD-TAIL", "NEW-TAIL"], ["OLD-STRING", "NEW-STRING"], ["WRITE-TAIL"], ["+DIFF-TAIL"]], absent: [secret],
    });
  });
});

test("worker detail preserves original wide collection ranges when escaped edits exceed the display budget", async () => {
  await fixture(async (root, workspace) => {
    const edits = (fill: string) => Array.from({ length: 150 }, (_, index) => ({
      oldText: `OLD-${index}-${fill}`, newText: `${fill}-NEW-${index}`,
    }));
    const fields = Object.fromEntries(Array.from({ length: 150 }, (_, index) =>
      [`field${index}`, `VALUE-${index}-${'"'.repeat(480)}`]));
    const inputs = [
      { edits: edits("x".repeat(480)) },
      { description: "d".repeat(18_000), edits: edits('"'.repeat(480)) },
      { fields },
    ];
    const { events } = await savedWorkerEvidence(root, workspace,
      inputs.map(toolInput => ({ stage: "start", toolName: "mcp__example__request", toolInput })));
    assert.equal(events.length, inputs.length);
    for (const [index, event] of events.entries()) {
      const detail = event.detail!;
      assert.ok(detail.length <= 20_000);
      assert.equal(detail.match(/of 150 omitted/g)?.length, 1);
      assert.doesNotMatch(detail, /of (?:21|31) omitted/);
      const shown = JSON.parse(detail);
      if (index === 2) {
        assert.match(shown.fields.field0, /^VALUE-0-/);
        assert.match(shown.fields.field149, /^VALUE-149-/);
        assert.match(detail, /entries 16-135 of 150 omitted/);
      } else {
        assert.match(shown.edits[0].oldText, /^OLD-0-/);
        assert.match(shown.edits.at(-1).newText, /-NEW-149$/);
        assert.match(detail, /entries 11-140 of 150 omitted/);
      }
    }
  });
});

test("worker detail limits keep result metadata and redact before clipping oversized inputs and results", async () => {
  await fixture(async (root, workspace) => {
    const secret = "sk-abcdefghijklmnopqrstuvwxyz012345";
    // Stay over budget even after stripping terminal formatting.
    const escaped = `HEAD${"\u001b[31mred\u001b[0m\n".repeat(15_000)}TAIL`;
    const rows = Array.from({ length: 700 }, (_, index) => ({ id: index, text: "r".repeat(60) }));
    const fields = Object.fromEntries(Array.from({ length: 900 }, (_, index) => [`field${index}`, "f".repeat(60)]));
    const long = `HEAD ${"x".repeat(24_500)} ${secret} ${"x".repeat(40_000)} ${secret} TAIL`;
    const observations = [
      { adapter: "codex-cli", result: { output: escaped, exitCode: 7, status: "failed" }, isError: true },
      { adapter: "codex-cli", toolName: "write", toolInput: { files: ["one", "two"] },
        result: { changes: [{ path: "one", diff: `HEAD${"x".repeat(60_000)}TAIL` }, { path: "two", diff: `HEAD${"y".repeat(600)}TAIL` }], status: "completed" } },
      { result: { content: [{ type: "text", text: long }] } },
      { adapter: "claude-sdk", toolName: "Bash", result: long },
      { toolName: "mcp__example__list", result: { rows, status: "partial" } },
      { toolName: "mcp__example__fields", result: fields },
      { stage: "start", toolName: "write", toolInput: { content: `HEAD${"\n".repeat(19_000)}TAIL`, path: "three" } },
      { stage: "start", toolName: "write", toolInput: { content: "z".repeat(40_001), path: "four" } },
    ];
    const { events } = await savedWorkerEvidence(root, workspace, observations);
    const details = events.map((event) => event.detail!);
    assert.ok(details.slice(0, 6).every((detail) => detail.length <= 50_000) && details.slice(6).every((detail) => detail.length <= 20_000));
    assert.ok(!details.join("").includes("sk-abc"), "no part of a secret survives a clip");
    const cut = /^HEAD[^]+\n\[\.\.\. truncated: characters \d+-\d+ of \d+ omitted \.\.\.\]\n[^]+TAIL$/;

    const command = JSON.parse(details[0]!);
    assert.match(command.output, cut);
    assert.ok(command.output.length > 25_000);
    assert.doesNotMatch(command.output, /\u001b/);
    assert.match(command.output, /of 60008 omitted/);
    assert.deepEqual([command.exitCode, command.status], [7, "failed"]);
    const { changes, status } = JSON.parse(details[1]!);
    assert.match(changes[0].diff, cut);
    assert.ok(changes[0].diff.length > 45_000);
    assert.match(changes[1].diff, cut, "a long diff leaves later files visible");
    assert.deepEqual([changes[1].path, status], ["two", "completed"]);

    // The stated range is exactly what is missing from the redacted text.
    const redacted = long.replaceAll(secret, "[REDACTED]");
    for (const detail of details.slice(2, 4)) {
      const [, head, from, to, total, tail] = detail.match(/^([^]+)\n\[\.\.\. truncated: characters (\d+)-(\d+) of (\d+) omitted \.\.\.\]\n([^]+)$/)!;
      assert.equal(Number(total), redacted.length);
      assert.equal(head, redacted.slice(0, Number(from) - 1));
      assert.equal(tail, redacted.slice(Number(to)));
      assert.ok(detail.length > 49_900);
    }

    const list = JSON.parse(details[4]!);
    const gap = list.rows.findIndex((row: unknown) => typeof row === "string");
    assert.equal(list.rows[gap], `[... truncated: items ${gap + 1}-${700 - (list.rows.length - gap - 1)} of 700 omitted ...]`);
    assert.deepEqual([list.rows[0].id, list.rows.at(-1).id, list.status], [0, 699, "partial"]);
    assert.ok(list.rows.length > 300, "an oversized list fills the budget");
    const record = JSON.parse(details[5]!);
    assert.ok("field0" in record && "field899" in record && !("field450" in record));
    assert.match(record["[... truncated ...]"], /^fields \d+-\d+ of 900 omitted$/);

    assert.match(details[6]!, /^\{\n  "path": "three"[^]+HEAD[^]+truncated: characters \d+-\d+ of \d+ omitted[^]+TAIL"\n\}$/);
    assert.equal(JSON.parse(details[7]!).path, "four");
    assert.match(JSON.parse(details[7]!).content, /^z+[^]+truncated: characters [^]+z+$/);
  });
});

test("worker evidence keeps discovery, collaboration, and extension payloads and redacted peer input", async () => {
  await fixture(async (root, workspace) => {
    const before = await createWorkspaceSnapshot(workspace, snapshotOptions);
    const secret = "hunter2-private-value";
    const peerMessage = `build 12345 is ready; use C:\\build\\12345; password=${secret}`;
    const long = (tail: string) => `${"p".repeat(600)} password=${secret} ${tail}`;
    const tools = [{ toolName: "grep" }, { toolName: "Agent" }, { toolName: "mcp__example__request" }, { toolName: "write", extensionTool: true }];
    // More entries than the preview shows, still inside the detail budget.
    const matches = Array.from({ length: 40 }, (_, index) => ({ file: `src/${index}.ts`, note: index === 39 ? long("LAST-MATCH") : "hit" }));
    const evidence = await savedWorkerEvidence(root, workspace, [
      ...tools.filter((tool) => tool.toolName !== "write").map((tool) => ({ ...tool, stage: "start", toolInput: { prompt: long("INPUT-TAIL"), options: { body: long("NESTED-TAIL") } } })),
      ...tools.map((tool) => ({ ...tool, result: { content: [{ type: "text", text: long("RESULT-TAIL") }] } })),
      { toolName: "mcp__example__search", extensionTool: true, result: { matches } },
      { toolName: "SessionSend", stage: "start", toolInput: { message: peerMessage } },
      { toolName: "SessionSend", toolInput: { message: peerMessage }, result: { content: [{ type: "text", text: "PEER-MESSAGE" }] } },
      { toolName: "mcp__host__SessionSend", toolInput: { message: peerMessage }, result: "PEER-MESSAGE refused", isError: true },
      { toolName: "unknown", result: undefined },
    ]);
    assert.match(evidence.events.at(-1)!.summary, /payload not captured.*outcome not reported/);
    assert.equal(evidence.requiresReview, false, "kept payloads do not change what needs review");
    assert.ok(evidence.events.every((event) => event.candidatePaths.length === 0));
    const peerCall = evidence.events[8]!;
    assert.equal(peerCall.phase, "tool_call");
    assert.match(peerCall.detail!, /build 12345/);
    assert.match(peerCall.detail!, /password=\[REDACTED\]/);
    assert.ok(peerCall.detail!.includes("C:\\\\build\\\\12345"), "ordinary paths in the message survive");
    for (const event of [evidence.events[9]!, evidence.events[10]!]) {
      assert.equal(event.phase, "tool_result");
      assert.doesNotMatch(`${event.summary}\n${event.detail ?? ""}`, /build 12345|password=|PEER-MESSAGE/);
    }
    await writeFile(join(workspace, "submitted.txt"), "CHANGE");
    await review(root, workspace, before, evidence, {
      details: [...Array(3).fill(["INPUT-TAIL", "NESTED-TAIL"]), ...Array(4).fill(["RESULT-TAIL"]), ["LAST-MATCH"]],
      absent: [secret, "PEER-MESSAGE"],
    });
  });
});

test("tool evidence omits image bytes but keeps image paths, types, and failures", async () => {
  await fixture(async (root, workspace) => {
    const bytes = "iVBORw0KGgoAAAANSUhEUg";
    const url = `data:image/png;base64,${bytes}`;
    const accessor = Object.defineProperty({ type: "image", mimeType: "image/png" }, "data", {
      enumerable: true, get(): never { throw new Error("accessor invoked"); },
    });
    const results: Array<[string, unknown]> = [
      ["read", { content: [{ type: "image", data: bytes, mimeType: "image/png" }] }],
      ["Read", [{ type: "image", source: { type: "base64", media_type: "image/png", data: bytes } }]],
      ["mcp__shots__take", { content: [{ type: "resource", resource: { uri: "file:///shot.png", mimeType: "image/png", blob: bytes } }] }],
      ["mcp__shots__take", [{ type: "input_image", image_url: url }]],
      ["read", { content: [{ type: "text", text: `/tmp/shot.png failed: ${url} is too large` }] }],
      ["read", { content: [accessor] }],
      ["read", { type: "image", path: "/tmp/shot.png", bytes: Buffer.from(bytes) }],
      ["render", { b64_json: bytes, imageBytes: bytes, path: "/tmp/shot.png", data: "useful data" }],
    ];
    const primary = createEvidenceState();
    for (const [toolName, result] of results) recordToolResultEvidence({ state: primary, toolName, result, isError: true });
    await recordToolCallEvidence({ state: primary, cwd: workspace, toolName: "mcp__shots__compare", toolInput: { path: "/tmp/shot.png", image: url }, snapshotOptions });
    const worker = await savedWorkerEvidence(root, workspace, [
      ...results.map(([toolName, result]) => ({ toolName, result, isError: true })),
      { stage: "start", toolName: "mcp__shots__compare", toolInput: { path: "/tmp/shot.png", image: url } },
    ]);
    for (const { events } of [primary, worker]) {
      const saved = JSON.stringify(events);
      assert.ok(!saved.includes(bytes) && !saved.includes(Buffer.from(bytes).toString("base64")));
      assert.ok(events.slice(0, 5).every((event) => event.detail!.includes("[media bytes omitted]") && event.isError));
      assert.ok([0, 1, 2].every((index) => events[index]!.detail!.includes("image/png")));
      assert.ok(events[2]!.detail!.includes("file:///shot.png"));
      assert.match(events[4]!.detail!, /^\/tmp\/shot\.png failed: .* is too large$/);
      assert.ok([6, 7, 8].every((index) => events[index]!.detail!.includes("/tmp/shot.png")));
      assert.match(events[7]!.detail!, /useful data/);
    }
  });
});

test("child agent attribution survives saving and keeps children apart from the root agent", async () => {
  await fixture(async (root, workspace) => {
    const call = { adapter: "codex-cli", observationId: "call-1" };
    const long = "c".repeat(200);
    const evidence = await savedWorkerEvidence(root, workspace, [
      { ...call, stage: "start", toolInput: { command: "npm test" }, childAgentId: "child-a" },
      { ...call, result: "ok", childAgentId: "child-a" },
      { ...call, identityOnly: true, toolName: "wait" },
      { ...call, identityOnly: true, toolName: "wait", childAgentId: "child-a" },
      { ...call, identityOnly: true, toolName: "wait", childAgentId: "child-b" },
      ...[`${long}1`, `${long}2`, "token=PRIVATE-ONE", "token=PRIVATE-TWO", "line\nbreak", ""].map((childAgentId) => ({ ...call, result: "ok", childAgentId })),
    ]);
    const ids = evidence.events.map((event) => event.childAgentId);
    assert.deepEqual(ids.slice(0, 5), ["child-a", "child-a", undefined, "child-a", "child-b"]);
    assert.ok(ids.slice(5, 10).every((id) => /^sha256:[0-9a-f]{64}$/.test(id!)));
    assert.equal(new Set(ids.slice(5)).size, 6, "unusable spellings never merge children");
    assert.equal(ids[10], "unidentified-child", "an unusable id is not the root agent");
    assert.equal(evidence.requiresReview, false);
    assert.equal(evidence.externalObservationRevision, 0);

    const markdown = renderEvidenceMarkdown(buildEvidenceBundle(evidence, []));
    assert.ok(markdown.includes("tool_call codex-cli/bash id=call-1 child=child-a: npm test"));
    assert.ok(markdown.includes("- wait id=call-1: outcome not reported"));
    assert.ok(markdown.includes("- wait id=call-1 child=child-a: outcome not reported"));
    assert.ok(markdown.includes("- wait id=call-1 child=child-b: outcome not reported"));
    assert.ok(markdown.includes("the others by the root agent"));
    assert.ok(!markdown.includes("PRIVATE-"));

    // Malformed attribution is dropped and disclosed, never shown as root work.
    const saved = serializeEvidenceState(evidence) as unknown as { events: Array<Record<string, unknown>> };
    saved.events[0]!.childAgentId = 7;
    const restored = createEvidenceState();
    restoreEvidenceState(restored, saved, workspace);
    assert.equal(restored.events.length, evidence.events.length - 1);
    assert.equal(restored.toolObservationsTruncated, true);
  });
});
