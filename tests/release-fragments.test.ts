import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { loadReleaseModule, projectRoot } from "./helpers/release-scripts";
import type { ChangelogModule } from "./helpers/release-scripts";
import {
  BASE_CHANGELOG,
  addGitlink,
  applyPatchToTree,
  blobAt,
  checkoutState,
  cleanEnv,
  commitFiles,
  commitTree,
  fakeFetch,
  git,
  gitBuffer,
  lsTree,
  maintainerPr,
  sha256,
  treeOf,
  withRepo,
  withRepoAsync,
} from "./helpers/release-fragments-repo";

// Tests for the changelog-fragment release fold and backport validation
// (scripts/release/fragments.cjs). Synthetic local repositories only: no
// network, no remote mutation; GitHub metadata is a deterministic fake.

interface FragmentsModule {
  BACKPORT_ALREADY_LANDED: string;
  foldRelease(o: { repoRoot: string; base: string; n: number }): { target: string; notesSha256: string } | null;
  verifyReleaseFold(o: { repoRoot: string; base: string; target: string; n: number }): { notesSha256: string };
  verifyLandedBackport(o: { repoRoot: string; target: string; n: number; main: string }): boolean;
  expectedBackportTree(o: { repoRoot: string; target: string; n: number; main: string }): { tree: string; notesSha256: string };
  backportPatch(o: { repoRoot: string; target: string; n: number; main: string }): Buffer;
  verifyBackportHead(o: { repoRoot: string; target: string; n: number; main: string; head: string }): { notesSha256: string; tree: string };
  validateBackportTree(o: { repoRoot: string; target: string; n: number; base: string; tree: string }): { notesSha256: string };
  validateFragmentBytes(bytes: Buffer): string[];
  validatePullRequestTrees(o: { repoRoot: string; base: string; tested: string }): { kind: string; problems: string[]; added: string[] };
  detectBackportBuild(o: { repoRoot: string; base: string; tested: string }): number;
  runVerifyBackport(o: {
    repoRoot: string;
    args: string[];
    env: Record<string, string | undefined>;
    fetchImpl: unknown;
    publishedFoldVerifier?: ((o: Record<string, unknown>) => unknown) | null;
  }): Promise<{ number: number; notesSha256: string }>;
}

const fragments = loadReleaseModule<FragmentsModule>("fragments.cjs");
const changelog = loadReleaseModule<ChangelogModule>("changelog.cjs");
const branchPublisher = loadReleaseModule<{
  branchReleaseBody(eligibility: unknown, manifest: unknown, notesBlock: string): string;
  expectedAssetNames(tarball: string, n: number): string[];
}>("publish.cjs");
const branchPackaging = loadReleaseModule<{
  buildBranchProvenance(input: Record<string, unknown>): unknown;
}>("packaging.cjs");
const SCRIPT = join(projectRoot(), "scripts", "release", "fragments.cjs");

const A = "### Fixed\n\n- **Alpha (Refs #1):** First change.\n";
const B = "### Changed\n\n- Beta change with `a < b` in code.\n\n```text\n## not a heading inside a fence\n<summary>raw</summary>\n```\n";
const C = "### Added\n\n- Gamma arrived late.\n";

function section(n: number, ...bodies: string[]): string {
  return `## [0.1.0-dev.${n}]\n\n${bodies.join("\n")}\n`;
}

function insertBefore(text: string, marker: string, insertion: string): string {
  const index = text.indexOf(marker);
  assert.ok(index >= 0);
  return text.slice(0, index) + insertion + text.slice(index);
}

function baseRepo(root: string): string {
  return commitFiles(root, {
    "CHANGELOG.md": BASE_CHANGELOG,
    "README.md": "readme\n",
    "src/tool.sh": { exec: "#!/bin/sh\necho hi\n" },
    "docs/link.md": { symlink: "../README.md" },
  }, "base");
}

// ---------------------------------------------------------------------------
// Fold
// ---------------------------------------------------------------------------

test("fold inserts the exact raw fragment section, removes exactly the fragments, and preserves every other entry", () => {
  withRepo((root) => {
    baseRepo(root);
    commitFiles(root, { "changes/b-second.md": B, "changes/a-first.md": A }, "fragments");
    addGitlink(root, "vendor/sub", "1".repeat(40));
    git(root, "commit", "-q", "--no-verify", "-m", "gitlink");
    const base = git(root, "rev-parse", "HEAD");
    assert.ok(lsTree(root, base).some((l) => l.startsWith("160000 commit") && l.endsWith("\tvendor/sub")));
    const before = checkoutState(root);

    const result = fragments.foldRelease({ repoRoot: root, base, n: 5 });
    assert.ok(result);
    assert.equal(checkoutState(root), before, "fold never touches HEAD, refs, index, or worktree");

    const folded = blobAt(root, result.target, "CHANGELOG.md").toString("utf8");
    assert.equal(folded, insertBefore(BASE_CHANGELOG, "## [0.1.0-dev.4]", section(5, A, B)));
    assert.equal(result.notesSha256, sha256(`${A}\n${B}`.slice(0, -1)));
    assert.equal(changelog.deriveReleaseNotes({ text: folded, n: 5, tag: "b5" }).content, `${A}\n${B}`.slice(0, -1));

    assert.equal(git(root, "rev-list", "--parents", "-n", "1", result.target), `${result.target} ${base}`);
    const strip = (lines: string[]) => lines.filter((l) => !/\t(CHANGELOG\.md|changes(\/.*)?)$/.test(l));
    assert.deepEqual(strip(lsTree(root, result.target)), strip(lsTree(root, base)), "modes, symlinks, gitlinks, and subtrees unchanged");
    assert.ok(!lsTree(root, result.target).some((l) => /\tchanges(\/|$)/.test(l)));
    assert.ok(lsTree(root, result.target).some((l) => l.startsWith("100755 blob") && l.endsWith("\tsrc/tool.sh")));
    assert.ok(lsTree(root, result.target).some((l) => l.startsWith("120000 blob") && l.endsWith("\tdocs/link.md")));
    assert.ok(lsTree(root, result.target).some((l) => l.startsWith("160000 commit") && l.endsWith("\tvendor/sub")));

    const again = fragments.foldRelease({ repoRoot: root, base, n: 5 });
    assert.deepEqual(again, result, "deterministic commit for the same base and N");
    assert.deepEqual(fragments.verifyReleaseFold({ repoRoot: root, base, target: result.target, n: 5 }), { notesSha256: result.notesSha256 });
    assert.equal(checkoutState(root), before, "verification never touches HEAD, refs, index, or worktree");
  });
});

test("a base without fragments folds to null", () => {
  withRepo((root) => {
    const base = baseRepo(root);
    assert.equal(fragments.foldRelease({ repoRoot: root, base, n: 5 }), null);
  });
});

test("the real repository changelog history is preserved byte-for-byte", () => {
  withRepo((root) => {
    const legacy = readFileSync(join(projectRoot(), "CHANGELOG.md"));
    const parsed = changelog.parseChangelog(legacy.toString("utf8"));
    assert.ok(parsed.numbered.length > 300, "fixture is the full historical changelog");
    const n = parsed.numbered[0].n + 1;
    const base = commitFiles(root, { "CHANGELOG.md": legacy, "changes/note.md": A }, "legacy");
    const result = fragments.foldRelease({ repoRoot: root, base, n });
    assert.ok(result);
    const folded = blobAt(root, result.target, "CHANGELOG.md");
    const insertion = Buffer.from(section(n, A), "utf8");
    const offset = legacy.indexOf(Buffer.from(`## [0.1.0-dev.${n - 1}]\n`));
    assert.ok(offset > 0);
    assert.ok(folded.equals(Buffer.concat([legacy.subarray(0, offset), insertion, legacy.subarray(offset)])));
    const after = changelog.parseChangelog(folded.toString("utf8"));
    assert.deepEqual(after.numbered.slice(1).map((s) => [s.n, s.content]), parsed.numbered.map((s) => [s.n, s.content]));
  });
});

test("verifyReleaseFold rejects wrong parents, extra edits, and mode changes", () => {
  withRepo((root) => {
    baseRepo(root);
    const base = commitFiles(root, { "changes/a.md": A }, "fragment");
    const good = fragments.foldRelease({ repoRoot: root, base, n: 5 });
    assert.ok(good);
    const goodTree = treeOf(root, good.target);
    const other = commitFiles(root, { "README.md": "other\n" }, "other");
    assert.throws(() => fragments.verifyReleaseFold({ repoRoot: root, base, target: commitTree(root, goodTree, [other]), n: 5 }), /exactly one parent/);
    assert.throws(() => fragments.verifyReleaseFold({ repoRoot: root, base, target: commitTree(root, goodTree, [base, other]), n: 5 }), /exactly one parent/);
    assert.throws(() => fragments.verifyReleaseFold({ repoRoot: root, base, target: good.target, n: 6 }), /does not equal the exact fold/);

    // Same fold plus an unexpected mode change on an unrelated file.
    git(root, "read-tree", goodTree);
    git(root, "update-index", "--chmod=+x", "README.md");
    const modeTree = git(root, "write-tree");
    git(root, "read-tree", "HEAD");
    assert.throws(() => fragments.verifyReleaseFold({ repoRoot: root, base, target: commitTree(root, modeTree, [base]), n: 5 }), /does not equal the exact fold/);

    // Same fold but a fragment left behind.
    git(root, "read-tree", goodTree);
    git(root, "update-index", "--add", "--cacheinfo", `100644,${git(root, "rev-parse", `${base}:changes/a.md`)},changes/a.md`);
    const leftTree = git(root, "write-tree");
    git(root, "read-tree", "HEAD");
    assert.throws(() => fragments.verifyReleaseFold({ repoRoot: root, base, target: commitTree(root, leftTree, [base]), n: 5 }), /does not equal/);
  });
});

test("fold fails closed on ambiguous paths, modes, markup, and numbering", () => {
  const cases: Array<[string, Record<string, unknown>, RegExp, number?]> = [
    ["nested directory", { "changes/sub/x.md": A }, /nested directories/],
    ["uppercase name", { "changes/README.md": A }, /fragment names must match/],
    ["non-markdown", { "changes/note.txt": A }, /fragment names must match/],
    ["executable fragment", { "changes/x.md": { exec: A } }, /regular 100644/],
    ["symlink fragment", { "changes/x.md": { symlink: "../README.md" } }, /regular 100644/],
    ["case-variant directory", { "Changes/x.md": A, "changes/y.md": A }, /case-variant/],
    ["level-two heading", { "changes/x.md": "## Sneaky\n\n- note\n" }, /level-one and level-two/],
    ["legacy Unreleased heading", { "changes/x.md": "- note\n\n##[Unreleased]\n" }, /reserved changelog heading/],
    ["indented Previous builds heading", { "changes/x.md": "- note\n\n    ## Previous builds\n" }, /reserved changelog heading/],
    ["unclosed fence", { "changes/x.md": "- note\n\n```\ncode\n" }, /unclosed code fence/],
    ["raw html", { "changes/x.md": "- note <!-- hidden\n" }, /raw HTML/],
    ["nbsp after closing fence", { "changes/x.md": "- note\n\n```\ncode\n```\u00a0\n" }, /unclosed code fence/],
    ["ambiguous close before a valid close", { "changes/x.md": "- note\n\n```\ncode\n```\u00a0\n## Unexpected\n```\n" }, /ambiguous code fence close/],
    ["list fence does not enclose a dedented comment", { "changes/x.md": "- item\n  ```text\n<!-- hidden\n```\n" }, /indented or malformed code fence/],
    ["html comment shaped like an email autolink", { "changes/x.md": "<!--@example.com>\n\n- note\n" }, /raw HTML/],
    ["existing newer section", { "changes/x.md": A }, /must be newer/, 4],
  ];
  for (const [label, files, pattern, n] of cases) {
    withRepo((root) => {
      baseRepo(root);
      const base = commitFiles(root, files as Record<string, string>, label);
      assert.throws(() => fragments.foldRelease({ repoRoot: root, base, n: n ?? 5 }), pattern, label);
    });
  }
});

test("fragment content rules accept ordinary notes and reject unsafe markup with minimum bounds", () => {
  const ok = (text: string) => assert.deepEqual(fragments.validateFragmentBytes(Buffer.from(text)), [], text);
  const bad = (bytes: Buffer | string, pattern: RegExp) => {
    const problems = fragments.validateFragmentBytes(Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes));
    assert.ok(problems.some((p) => pattern.test(p)), `${JSON.stringify(bytes.toString())}: ${JSON.stringify(problems)}`);
  };
  ok(A);
  ok(B);
  ok("- One line with an autolink <https://example.com/x> and `a < b`.\n");
  ok("- [example](https://example.com)\n\n```text\n<b>example</b>\n```\n");
  ok("- [example](https://example.com) and `a < b` stay fine.\n");
  bad("- `note\n  end` <b>raw</b> `\n", /inline backticks must balance/);
  bad("- `unbalanced code\n", /inline backticks must balance/);
  bad("- [example](https://example.com/a`b) <b>raw</b> `\n", /raw HTML/);
  bad("- [example](https://example.com) `<b>raw</b>`\n", /raw HTML/);
  ok("#### Deep heading\n\nText\n\n~~~~\n```\n## inside\n```\n~~~~\n");
  bad("", /empty/);
  bad("### Fixed\n", /no note content/);
  bad("- note", /single line feed/);
  bad("- note\n\n", /blank lines/);
  bad("\n- note\n", /non-indented, non-blank/);
  bad("  - indented start\n", /non-indented/);
  bad("- note\r\n", /carriage returns/);
  bad(Buffer.from([0xef, 0xbb, 0xbf, 0x2d, 0x20, 0x61, 0x0a]), /BOM/);
  bad(Buffer.from([0x2d, 0x20, 0xff, 0x0a]), /UTF-8/);
  bad("- bidi \u202e text\n", /bidirectional/);
  bad("# Title\n\n- x\n", /level-one/);
  bad("Title\n===\n", /setext/);
  bad("Title\n---\n", /setext/);
  bad("- x\n\n[ref]: https://example.com\n", /link reference/);
  bad("- x\n\n    ```\n    code\n", /indented or malformed code fence/);
  bad("- note " + "\\".repeat(2) + "<!-- hidden\n", /raw HTML/);
  bad("- note \\" + "`<!-- hidden`\n", /raw HTML/);
  bad("- note \\<https://example.com><!-- hidden\n", /raw HTML/);
  bad("- note " + "\\".repeat(4) + "<b>bold</b>\n", /raw HTML/);
  ok("- note \\<tag> and &lt;tag&gt; and `a < b` and `&lt;b&gt;`.\n");
  bad("- note `<tag>` in inline code.\n", /raw HTML/);
  ok("- note " + "\\".repeat(3) + "<tag> stays escaped.\n");
  ok("- note " + "\\".repeat(2) + "`code` after an escaped backslash.\n");
  // A backtick consumed by a valid email or URI autolink can never pair with a
  // later backtick into a code span that hides HTML.
  bad("- mail <user`@example.com> <!-- hidden `\n", /raw HTML/);
  // Email-autolink repro: the local part does not look like a tag, so only
  // removing the autolink (not pairing its backtick) exposes the HTML.
  bad("- mail <1`@example.com> <b>raw</b> `\n", /raw HTML/);
  bad("- mail <1`@example.com> <!-- hidden `\n", /raw HTML/);
  bad("- see <https://example.com/`> <b>raw</b> `\n", /raw HTML/);
  // HTML openers that also parse as email addresses stay visible.
  bad("<!--@example.com>\n\n- note\n", /raw HTML/);
  bad("- note\n\n<!DOCTYPE@example.com>\n", /raw HTML/);
  bad("- note\n\n<?php@example.com>\n", /raw HTML/);
  bad("- note\n\n</div@example.com>\n", /raw HTML/);
  ok("- mail <user`name@example.com> and `code`.\n");
  ok("- see <mailto:user@example.com> and <user@example.com> and <https://example.com/a>.\n");
  bad("- </details> escape\n", /raw HTML/);
  bad("- <script>alert(1)</script>\n", /raw HTML/);
  bad("- x\n\n## [0.1.0-dev.9]\n", /level-one and level-two/);
  bad("- x\n\n```\ncode\n```\u00a0\n", /unclosed code fence/);
  bad("- x\n\n~~~\ncode\n~~~\u00a0\n\n## swallowed\n", /unclosed code fence/);
  ok("- x\n\n```\ncode\n``` \t\n");
  bad(`- ${"x".repeat(20000)}\n`, /exceeds/);
});

// ---------------------------------------------------------------------------
// Backport
// ---------------------------------------------------------------------------

interface Released {
  base: string;
  release: string;
}

// Main at M1 carries fragments A and B; release b5 folds them. Main then
// advances with the late fragment C (prepared before the release, merged
// after it) to M2.
function releasedWithLateC(root: string): Released & { late: string } {
  baseRepo(root);
  const base = commitFiles(root, { "changes/a.md": A, "changes/b.md": B }, "A and B");
  const result = fragments.foldRelease({ repoRoot: root, base, n: 5 });
  assert.ok(result);
  git(root, "tag", "b5", result.target);
  const late = commitFiles(root, { "changes/c.md": C }, "late C");
  return { base, release: result.target, late };
}

test("A/B release with late C: backport patch is exact, leaves C, and the next fold takes only C", () => {
  withRepo((root) => {
    const { release, late } = releasedWithLateC(root);
    const before = checkoutState(root);
    assert.equal(fragments.verifyLandedBackport({ repoRoot: root, target: release, n: 5, main: late }), false);
    const expected = fragments.expectedBackportTree({ repoRoot: root, target: release, n: 5, main: late });
    const patch = fragments.backportPatch({ repoRoot: root, target: release, n: 5, main: late });
    assert.equal(checkoutState(root), before, "backport computation never touches the checkout");
    assert.equal(applyPatchToTree(root, late, patch), expected.tree, "patch applies exactly against that main");
    const text = patch.toString("utf8");
    assert.match(text, /deleted file mode 100644\n.*\n--- a\/changes\/a\.md/);
    assert.doesNotMatch(text, /changes\/c\.md/);

    const head = commitTree(root, expected.tree, [late], "Backport b5 changelog");
    assert.equal(fragments.verifyBackportHead({ repoRoot: root, target: release, n: 5, main: late, head }).tree, expected.tree);
    git(root, "update-ref", "refs/heads/main", head);
    assert.equal(fragments.verifyLandedBackport({ repoRoot: root, target: release, n: 5, main: head }), true);
    assert.throws(() => fragments.backportPatch({ repoRoot: root, target: release, n: 5, main: head }), /already landed/);

    const next = fragments.foldRelease({ repoRoot: root, base: head, n: 6 });
    assert.ok(next);
    const folded = blobAt(root, next.target, "CHANGELOG.md").toString("utf8");
    assert.equal(folded, insertBefore(BASE_CHANGELOG, "## [0.1.0-dev.4]", `${section(6, C)}${section(5, A, B)}`));
    assert.equal(next.notesSha256, sha256(C.slice(0, -1)), "shipped b5 notes are never amended by C");
  });
});

test("preflight is blocked while a backport stays open on a newer main and passes after it merges without history edits", () => {
  withRepo((root) => {
    baseRepo(root);
    const m1 = commitFiles(root, { "changes/a.md": A, "changes/b.md": B }, "A and B");
    const result = fragments.foldRelease({ repoRoot: root, base: m1, n: 5 });
    assert.ok(result);
    const release = result.target;
    // The backport pull request is opened against M1 ...
    const openHead = commitTree(root, fragments.expectedBackportTree({ repoRoot: root, target: release, n: 5, main: m1 }).tree, [m1], "backport");
    // ... then main advances with C while it is still open.
    const m2 = commitFiles(root, { "changes/c.md": C }, "late C");
    assert.equal(fragments.verifyLandedBackport({ repoRoot: root, target: release, n: 5, main: m2 }), false, "next-release preflight is blocked");
    assert.throws(() => fragments.verifyBackportHead({ repoRoot: root, target: release, n: 5, main: m2, head: openHead }), /exactly one parent equal to main/);

    // The open head still merges cleanly into the newer main without a rebase,
    // and the tested merge tree is exactly the backport of the newer main.
    const mergeTree = git(root, "merge-tree", "--write-tree", m2, openHead);
    assert.equal(mergeTree, fragments.expectedBackportTree({ repoRoot: root, target: release, n: 5, main: m2 }).tree);
    assert.deepEqual(
      fragments.validateBackportTree({ repoRoot: root, target: release, n: 5, base: m2, tree: mergeTree }),
      { notesSha256: result.notesSha256 },
    );
    const m3 = commitTree(root, mergeTree, [m2], "Backport b5 changelog (#7)");
    git(root, "update-ref", "refs/heads/main", m3);

    // Rerun: the same release verifies as landed and the next fold proceeds.
    assert.equal(fragments.verifyLandedBackport({ repoRoot: root, target: release, n: 5, main: m3 }), true);
    assert.deepEqual(fragments.verifyReleaseFold({ repoRoot: root, base: m1, target: release, n: 5 }), { notesSha256: result.notesSha256 });
    const next = fragments.foldRelease({ repoRoot: root, base: m3, n: 6 });
    assert.ok(next);
    assert.equal(next.notesSha256, sha256(C.slice(0, -1)));
    assert.equal(git(root, "merge-base", "--is-ancestor", m1, m3), "");
  });
});

test("landed-backport checks throw on ambiguous partial or changed state", () => {
  withRepo((root) => {
    const { release, late } = releasedWithLateC(root);
    const expected = fragments.expectedBackportTree({ repoRoot: root, target: release, n: 5, main: late }).tree;
    const changedA = commitFiles(root, { "changes/a.md": `${A}- edited\n` }, "edit A");
    assert.throws(() => fragments.verifyLandedBackport({ repoRoot: root, target: release, n: 5, main: changedA }), /removed or changed/);
    assert.throws(() => fragments.backportPatch({ repoRoot: root, target: release, n: 5, main: changedA }), /removed or changed/);
    const removedA = commitTree(root, (() => {
      git(root, "read-tree", late);
      git(root, "update-index", "--force-remove", "changes/a.md");
      const tree = git(root, "write-tree");
      git(root, "read-tree", "HEAD");
      return tree;
    })(), [late]);
    assert.throws(() => fragments.verifyLandedBackport({ repoRoot: root, target: release, n: 5, main: removedA }), /removed or changed/);
    const partial = commitTree(root, (() => {
      git(root, "read-tree", expected);
      git(root, "update-index", "--add", "--cacheinfo", `100644,${git(root, "rev-parse", `${late}:changes/a.md`)},changes/a.md`);
      const tree = git(root, "write-tree");
      git(root, "read-tree", "HEAD");
      return tree;
    })(), [late]);
    assert.throws(() => fragments.verifyLandedBackport({ repoRoot: root, target: release, n: 5, main: partial }), /consumed fragments remain/);
    const wrongSection = commitFiles(root, {
      "CHANGELOG.md": insertBefore(BASE_CHANGELOG, "## [0.1.0-dev.4]", section(5, "- Different notes.\n")),
      "changes/a.md": null,
      "changes/b.md": null,
    }, "wrong section");
    assert.throws(() => fragments.verifyLandedBackport({ repoRoot: root, target: release, n: 5, main: wrongSection }), /not the exact released section/);
  });
});

test("backport refuses a main that does not descend from the release base", () => {
  withRepo((root) => {
    const { release } = releasedWithLateC(root);
    const orphanTree = treeOf(root, release);
    const orphan = commitTree(root, orphanTree, [], "unrelated");
    assert.throws(() => fragments.verifyLandedBackport({ repoRoot: root, target: release, n: 5, main: orphan }), /not an ancestor/);
    assert.throws(() => fragments.verifyLandedBackport({ repoRoot: root, target: orphan, n: 5, main: orphan }), /exactly one parent/);
  });
});

test("backport-patch CLI writes the exact patch, requires the local lightweight tag, and reports landed backports", () => {
  withRepo((root) => {
    const { release, late } = releasedWithLateC(root);
    const run = (args: string[]) => spawnSync(process.execPath, [SCRIPT, ...args], { cwd: root, env: cleanEnv() });
    const ok = run(["backport-patch", "5", release, late]);
    assert.equal(ok.status, 0, ok.stderr.toString());
    assert.ok(Buffer.from(ok.stdout).equals(fragments.backportPatch({ repoRoot: root, target: release, n: 5, main: late })));
    git(root, "tag", "-d", "b5");
    const missing = run(["backport-patch", "5", release, late]);
    assert.equal(missing.status, 1);
    assert.match(missing.stderr.toString(), /local tag b5 is missing/);
    git(root, "tag", "-a", "-m", "annotated", "b5", release);
    const annotated = run(["backport-patch", "5", release, late]);
    assert.equal(annotated.status, 1);
    assert.match(annotated.stderr.toString(), /not a lightweight tag/);
    git(root, "tag", "-d", "b5");
    git(root, "tag", "b5", release);
    const landedTree = fragments.expectedBackportTree({ repoRoot: root, target: release, n: 5, main: late }).tree;
    const landed = commitTree(root, landedTree, [late]);
    const already = run(["backport-patch", "5", release, landed]);
    assert.equal(already.status, 3);
    assert.match(already.stderr.toString(), /already landed/);
    assert.equal(run(["backport-patch", "05", release, late]).status, 1);
    assert.equal(run(["bogus"]).status, 2);
  });
});

// ---------------------------------------------------------------------------
// Trusted verify-backport (independent GitHub metadata + whole tree)
// ---------------------------------------------------------------------------

test("verify-backport independently checks main, immutable published tag, provenance, maintainer PR, exact parent, and whole tree", async () => {
  await withRepoAsync(async (root) => {
    const { release, late } = releasedWithLateC(root);
    const tree = fragments.expectedBackportTree({ repoRoot: root, target: release, n: 5, main: late }).tree;
    const head = commitTree(root, tree, [late], "backport");
    const env = { GITHUB_TOKEN: "test-token" };
    const args = ["5", release, late, head];
    const base = { n: 5, releaseSha: release, mainSha: late, prs: [maintainerPr(head)] };

    // Stand-in for the shared published-fold.cjs verifyPublishedFold helper:
    // it records exactly what the trusted command binds the provenance to.
    const seen: Array<Record<string, unknown>> = [];
    const provenanceOk = async (o: Record<string, unknown>) => {
      seen.push(o);
      return { ok: true };
    };
    const fetchOk = fakeFetch(base);
    const ok = await fragments.runVerifyBackport({ repoRoot: root, args, env, fetchImpl: fetchOk, publishedFoldVerifier: provenanceOk });
    assert.equal(ok.number, 7);
    assert.ok(fetchOk.calls.every((c) => c.method === "GET"), "read-only");
    assert.equal(seen.length, 1);
    assert.equal(seen[0].target, release);
    assert.equal(seen[0].n, 5);
    assert.equal(seen[0].repoRoot, root);
    assert.equal((seen[0].release as { tag_name?: string }).tag_name, "b5");
    assert.equal((seen[0].fragments as { verifyReleaseFold: unknown }).verifyReleaseFold, fragments.verifyReleaseFold);

    const reject = async (
      overrides: Record<string, unknown>,
      pattern: RegExp,
      runArgs = args,
      runEnv: Record<string, string | undefined> = env,
      publishedFoldVerifier: ((o: Record<string, unknown>) => unknown) | null = provenanceOk,
    ) => {
      await assert.rejects(
        fragments.runVerifyBackport({ repoRoot: root, args: runArgs, env: runEnv, fetchImpl: fakeFetch({ ...base, ...overrides }), publishedFoldVerifier }),
        pattern,
      );
    };
    // Tag, PR author, parent, and tree all match, but the published provenance
    // is missing, mismatched, or cannot be verified at all: never success.
    await reject({}, /published provenance does not match.*provenance\.json asset is missing/, args, env, async () => {
      throw new Error("provenance.json asset is missing");
    });
    await reject({}, /published provenance does not match the exact b5 fold$/, args, env, async () => false);
    await reject({}, /published provenance verification .* is unavailable/, args, env, null);
    await reject({ release: { id: 1, tag_name: "b5", draft: false, immutable: true, prerelease: false, target_commitish: release } }, /not a numbered prerelease/);
    await reject({ release: { id: 1, tag_name: "b5", draft: false, immutable: true, prerelease: true, target_commitish: "main" } }, /target_commitish is not exactly/);
    await reject({}, /GITHUB_TOKEN is required/, args, {});
    await reject({ mainSha: release }, /main is at/);
    await reject({ release: null }, /no published release/);
    await reject({ release: { id: 1, tag_name: "b5", draft: true, immutable: true } }, /not a published release/);
    await reject({ release: { id: 1, tag_name: "b5", draft: false, immutable: false } }, /not immutable/);
    await reject({ tagType: "tag" }, /lightweight/);
    await reject({ releaseSha: late }, /points at/);
    await reject({ role: "write" }, /not a maintainer/);
    await reject({ prs: [maintainerPr(head, { head: { sha: head, repo: { full_name: "fork/pi-review-gate" } } })] }, /same-repository/);
    await reject({ prs: [maintainerPr(head, { author_association: "CONTRIBUTOR" })] }, /not associated/);
    await reject({ prs: [] }, /exactly one open pull request/);
    await reject({ prs: [maintainerPr(head, { state: "closed" })] }, /exactly one open pull request/);

    // A head with a stale parent or any extra change never verifies.
    const staleHead = commitTree(root, tree, [git(root, "rev-parse", `${late}^`)], "stale");
    await reject({ prs: [maintainerPr(staleHead)] }, /exactly one parent equal to main/, ["5", release, late, staleHead]);
    git(root, "read-tree", tree);
    git(root, "update-index", "--chmod=+x", "README.md");
    const extraTree = git(root, "write-tree");
    git(root, "read-tree", "HEAD");
    const extraHead = commitTree(root, extraTree, [late], "extra");
    await reject({ prs: [maintainerPr(extraHead)] }, /does not equal the expected backport tree/, ["5", release, late, extraHead]);

    // After the backport lands, there is nothing left to exempt.
    await reject({ mainSha: head, prs: [maintainerPr(head)] }, /already landed/, ["5", release, head, head]);
  });
});

// ---------------------------------------------------------------------------
// Ordinary pull request tree validation
// ---------------------------------------------------------------------------

test("trusted backport validates the real immutable provenance asset", async () => {
  await withRepoAsync(async (root) => {
    const { release, late } = releasedWithLateC(root);
    const n = 5;
    const tag = "b5";
    const version = "0.1.0-dev.5";
    const base = git(root, "rev-parse", `${release}^1`);
    const { notesSha256 } = fragments.verifyReleaseFold({ repoRoot: root, base, target: release, n });
    const bytes = blobAt(root, release, "CHANGELOG.md");
    const { notesBlock } = changelog.deriveReleaseNotes({ text: bytes.toString("utf8"), n, tag });
    const repository = "rfairburn/pi-review-gate";
    const tarballFilename = `pi-review-gate-${version}.tgz`;
    const eligibility = { mode: "branch", base, target: release, n, tag, version, branch: "release/b5-41-1", notesSha256,
      runId: "41", attempt: "1", mainCiRunId: "40", mainCiAttempt: "2" };
    const manifest = branchPackaging.buildBranchProvenance({ ...eligibility, repository,
      tree: treeOf(root, release), changelogSha256: sha256(bytes), notesBlockSha256: sha256(Buffer.from(notesBlock)),
      releaseRunId: eligibility.runId, releaseAttempt: eligibility.attempt,
      releaseWorkflowRef: `${repository}/.github/workflows/release.yml@refs/heads/main`,
      tarballFilename, tarballSha256: "d".repeat(64), tarballSize: 42 });
    const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
    const published = { id: 33, tag_name: tag, draft: false, immutable: true, prerelease: true, target_commitish: release,
      published_at: "2026-12-01T00:00:00Z", body: branchPublisher.branchReleaseBody(eligibility, manifest, notesBlock),
      assets: branchPublisher.expectedAssetNames(tarballFilename, n).map((name) => name === "provenance.json"
        ? { name, state: "uploaded", id: 66, size: manifestBytes.length, digest: `sha256:${sha256(manifestBytes)}` }
        : { name, state: "uploaded" }) };
    const head = commitTree(root, fragments.expectedBackportTree({ repoRoot: root, target: release, n, main: late }).tree, [late], "backport");
    const verify = (payload: Buffer) => {
      const fetcher = fakeFetch({ n, releaseSha: release, mainSha: late, prs: [maintainerPr(head)], release: published });
      return fragments.runVerifyBackport({ repoRoot: root, args: [String(n), release, late, head], env: { GITHUB_TOKEN: "test-token" },
        fetchImpl: async (url: string, init?: { method?: string }) => url.endsWith("/releases/assets/66")
          ? new Response(new Uint8Array(payload)) : fetcher(url, init) });
    };
    assert.deepEqual(await verify(manifestBytes), { number: 7, notesSha256 });
    const corrupt = Buffer.from(manifestBytes);
    corrupt[5] = corrupt[5]! ^ 1;
    await assert.rejects(verify(corrupt), /published provenance does not match the exact b5 fold/);
  });
});

test("ordinary pull request validation compares the tested tree with the event base", () => {
  withRepo((root) => {
    baseRepo(root);
    const base = commitFiles(root, { "changes/a.md": A }, "base with A");
    const check = (files: Record<string, unknown>) => {
      git(root, "reset", "-q", "--hard", base);
      const tested = commitFiles(root, files as Record<string, string>, "pr");
      return fragments.validatePullRequestTrees({ repoRoot: root, base, tested });
    };
    assert.deepEqual(check({ "changes/b.md": B, "src/x.ts": "x\n" }), { kind: "ordinary", problems: [], added: ["changes/b.md"] });
    const none = check({ "src/x.ts": "x\n" });
    assert.equal(none.kind, "ordinary");
    assert.match(none.problems.join("\n"), /add a changelog fragment/);
    assert.equal(check({ "changes/a.md": `${A}- edited\n`, "changes/b.md": B }).kind, "backport-candidate");
    assert.equal(check({ "changes/a.md": null, "changes/b.md": B }).kind, "backport-candidate");
    assert.equal(check({ "CHANGELOG.md": `${BASE_CHANGELOG}\n- edit\n`, "changes/b.md": B }).kind, "backport-candidate");
    assert.match(check({ "changes/b.md": { exec: B } }).problems.join("\n"), /regular 100644/);
    assert.match(check({ "changes/B.md": B }).problems.join("\n"), /fragment names must match/);
    assert.match(check({ "changes/b.md": "## Heading\n\n- x\n" }).problems.join("\n"), /level-one and level-two/);
    assert.match(check({ "changes/nested/b.md": B }).problems.join("\n"), /nested directories/);
    const directEdit = (() => {
      git(root, "reset", "-q", "--hard", base);
      return commitFiles(root, { "CHANGELOG.md": `${BASE_CHANGELOG}\n- edit\n` }, "direct");
    })();
    assert.throws(() => fragments.detectBackportBuild({ repoRoot: root, base, tested: directEdit }), /direct CHANGELOG\.md edits/);
    git(root, "reset", "-q", "--hard", base);
    assert.equal(gitBuffer(root, ["status", "--porcelain"]).length, 0);
  });
});

// ---------------------------------------------------------------------------
// Review regressions: name reuse, raw section bytes, duplicate tree entries
// ---------------------------------------------------------------------------

test("an ordinary pull request cannot reuse a fragment name consumed by a landed backport", () => {
  withRepo((root) => {
    const { release, late } = releasedWithLateC(root);
    const landedTree = fragments.expectedBackportTree({ repoRoot: root, target: release, n: 5, main: late }).tree;
    const landed = commitTree(root, landedTree, [late], "Backport b5 changelog");
    git(root, "update-ref", "refs/heads/main", landed);
    git(root, "reset", "-q", "--hard", landed);
    assert.equal(fragments.verifyLandedBackport({ repoRoot: root, target: release, n: 5, main: landed }), true);

    const reuse = commitFiles(root, { "changes/a.md": "- A different note at a consumed path.\n" }, "reuse a.md");
    const rejected = fragments.validatePullRequestTrees({ repoRoot: root, base: landed, tested: reuse });
    assert.equal(rejected.kind, "ordinary");
    assert.match(rejected.problems.join("\n"), /changes\/a\.md: this fragment name already exists in main history/);

    git(root, "reset", "-q", "--hard", landed);
    const fresh = commitFiles(root, { "changes/a-followup.md": "- A fresh note.\n" }, "fresh name");
    assert.deepEqual(fragments.validatePullRequestTrees({ repoRoot: root, base: landed, tested: fresh }), {
      kind: "ordinary",
      problems: [],
      added: ["changes/a-followup.md"],
    });
    // Had the reuse merged, the next release preflight would be wedged.
    assert.throws(() => fragments.verifyLandedBackport({ repoRoot: root, target: release, n: 5, main: reuse }), /consumed fragments remain/);
  });
});

test("a landed section with altered separators is not exact even when an exact copy sits in a fence", () => {
  withRepo((root) => {
    const { release, late } = releasedWithLateC(root);
    const exact = section(5, A, B);
    const altered = `## [0.1.0-dev.5]\n\n\n${A}\n${B}\n\n`;
    let text = insertBefore(BASE_CHANGELOG, "## [0.1.0-dev.4]", altered);
    text = insertBefore(text, "## [0.1.0-dev.3]", `~~~~markdown\n${exact}~~~~\n\n`);
    const parsed = changelog.parseChangelog(text);
    assert.equal(parsed.numbered.filter((s) => s.n === 5).length, 1, "the fenced copy is not a section");
    assert.ok(text.includes(exact), "an exact copy of the insertion is present inside the fence");
    const main = commitFiles(root, { "CHANGELOG.md": text, "changes/a.md": null, "changes/b.md": null }, "altered separators");
    assert.throws(() => fragments.verifyLandedBackport({ repoRoot: root, target: release, n: 5, main }), /not the exact released section/);
    void late;
  });
});

function rawTree(root: string, entries: Array<[string, string, string]>): string {
  const bytes = Buffer.concat(entries.map(([mode, name, oid]) => Buffer.concat([Buffer.from(`${mode} ${name}\0`, "utf8"), Buffer.from(oid, "hex")])));
  return gitBuffer(root, ["hash-object", "-t", "tree", "--literally", "-w", "--stdin"], bytes).toString("utf8").trim();
}

test("duplicate raw tree entry names are rejected by the ordinary check and the fold", () => {
  withRepo((root) => {
    baseRepo(root);
    const base = commitFiles(root, { "changes/a.md": A }, "base with A");
    const changelogOid = git(root, "rev-parse", `${base}:CHANGELOG.md`);
    const aOid = git(root, "rev-parse", `${base}:changes/a.md`);
    const otherOid = gitBuffer(root, ["hash-object", "-w", "--stdin"], "- Hidden duplicate.\n").toString("utf8").trim();
    const bOid = gitBuffer(root, ["hash-object", "-w", "--stdin"], B).toString("utf8").trim();
    const dupChanges = rawTree(root, [["100644", "a.md", aOid], ["100644", "a.md", otherOid], ["100644", "b.md", bOid]]);
    const dupFragmentsRoot = rawTree(root, [["100644", "CHANGELOG.md", changelogOid], ["40000", "changes", dupChanges]]);
    const tested = commitTree(root, dupFragmentsRoot, [base], "duplicate fragment entries");
    assert.throws(() => fragments.validatePullRequestTrees({ repoRoot: root, base, tested }), /duplicate entry name "a\.md"/);
    assert.throws(() => fragments.foldRelease({ repoRoot: root, base: tested, n: 5 }), /duplicate entry name "a\.md"/);

    const goodChanges = rawTree(root, [["100644", "a.md", aOid]]);
    const dupRoot = rawTree(root, [["100644", "CHANGELOG.md", changelogOid], ["100644", "CHANGELOG.md", otherOid], ["40000", "changes", goodChanges]]);
    const dupRootCommit = commitTree(root, dupRoot, [base], "duplicate root entries");
    assert.throws(() => fragments.foldRelease({ repoRoot: root, base: dupRootCommit, n: 5 }), /duplicate entry name "CHANGELOG\.md"/);
    assert.throws(() => fragments.validatePullRequestTrees({ repoRoot: root, base, tested: dupRootCommit }), /duplicate entry name/);
  });
});
