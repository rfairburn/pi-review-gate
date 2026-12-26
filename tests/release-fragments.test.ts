import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { copyReleaseFixtureTree, loadReleaseModule, projectRoot, reuseGitObjectAnswers, withEveryGitCall } from "./helpers/release-scripts";
import type { ChangelogModule } from "./helpers/release-scripts";
import {
  BASE_CHANGELOG,
  addGitlink,
  blobAt,
  checkoutState,
  commitFiles,
  commitTree,
  git,
  gitBuffer,
  lsTree,
  sha256,
  treeOf,
  withRepo,
} from "./helpers/release-fragments-repo";

// Tests for the changelog-fragment release fold and backport validation
// (scripts/release/fragments.cjs). Synthetic local repositories only: no
// network, no remote mutation; GitHub metadata is a deterministic fake API.

interface FragmentsModule {
  foldRelease(o: { repoRoot: string; base: string; n: number }): { target: string; notesSha256: string } | null;
  verifyReleaseFold(o: { repoRoot: string; base: string; target: string; n: number }): { notesSha256: string };
  verifyLandedBackport(o: { repoRoot: string; target: string; n: number; main: string }): boolean;
  expectedBackportTree(o: { repoRoot: string; target: string; n: number; main: string }): { tree: string; notesSha256: string };
  validateBackportTree(o: { repoRoot: string; target: string; n: number; base: string; tree: string }): { notesSha256: string };
  validateFragmentBytes(bytes: Buffer): string[];
  validatePullRequestTrees(o: { repoRoot: string; base: string; tested: string }): { kind: string; problems: string[]; added: string[] };
  detectBackportBuild(o: { repoRoot: string; base: string; tested: string }): number;
  pendingFragmentCount(o: { repoRoot: string; base: string }): number;
}

reuseGitObjectAnswers();
const fragments = loadReleaseModule<FragmentsModule>("fragments.cjs");
const changelog = loadReleaseModule<ChangelogModule>("changelog.cjs");

const A = "### Fixed\n\n- **Alpha (Refs #1):** First change.\n";
const B = "### Changed\n\n- Beta change with `a < b` in code.\n\n```text\n## not a heading inside a fence\n<summary>raw</summary>\n```\n";
const C = "### Added\n\n- Gamma arrived late.\n";
// Content of the permanent changes/README.md documentation file. Any text works;
// it must never be read as fragment bytes, so nothing here is fragment-shaped.
const README_DOCS = "# Changelog fragments\n\nPermanent naming and writing guidance; not a fragment.\n";

function section(n: number, ...bodies: string[]): string {
  return `## [0.1.0-dev.${n}]\n\n${bodies.join("\n")}\n`;
}

function insertBefore(text: string, marker: string, insertion: string): string {
  const index = text.indexOf(marker);
  assert.ok(index >= 0);
  return text.slice(0, index) + insertion + text.slice(index);
}

let baseTemplate: { dir: string; sha: string } | undefined;

// Every caller passes a fresh repository and needs the same base commit. Build
// it once, then give each repository its own physical copy of .git. The
// worktree is restored by Git because it holds a symlink on hosts that support one.
function baseRepo(root: string): string {
  if (baseTemplate) {
    rmSync(join(root, ".git"), { recursive: true, force: true });
    copyReleaseFixtureTree(join(baseTemplate.dir, ".git"), join(root, ".git"));
    git(root, "reset", "-q", "--hard", baseTemplate.sha);
    return baseTemplate.sha;
  }
  const sha = commitFiles(root, {
    "CHANGELOG.md": BASE_CHANGELOG,
    "README.md": "readme\n",
    "src/tool.sh": { exec: "#!/bin/sh\necho hi\n" },
    "docs/link.md": { symlink: "../README.md" },
  }, "base");
  const dir = mkdtempSync(join(tmpdir(), "release-fragments-base-"));
  process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
  copyReleaseFixtureTree(join(root, ".git"), join(dir, ".git"));
  baseTemplate = { dir, sha };
  return sha;
}

// ---------------------------------------------------------------------------
// Fold
// ---------------------------------------------------------------------------

test("fold inserts the exact raw fragment section, removes exactly the fragments, and preserves every other entry", () => withEveryGitCall(() => {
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
}));

test("a base without fragments folds to null", () => {
  withRepo((root) => {
    const base = baseRepo(root);
    assert.equal(fragments.foldRelease({ repoRoot: root, base, n: 5 }), null);
  });
});

test("a changes/ tree holding only the permanent README means no pending fragments", () => {
  withRepo((root) => {
    baseRepo(root);
    const readmeOnly = commitFiles(root, { "changes/README.md": README_DOCS }, "README only");
    assert.equal(fragments.pendingFragmentCount({ repoRoot: root, base: readmeOnly }), 0,
      "the README is documentation, not a pending fragment");
    assert.equal(fragments.foldRelease({ repoRoot: root, base: readmeOnly, n: 5 }), null,
      "a README-only base folds to null, exactly like a base with no changes/ directory");
    // The README must be the exact regular-file spelling: other modes are not
    // the permanent file and never read as "nothing pending".
    const nonRegular: Array<[string, { exec: string } | { symlink: string }]> = [
      ["executable", { exec: README_DOCS }],
      ["symlink", { symlink: "../README.md" }],
    ];
    for (const [label, spec] of nonRegular) {
      git(root, "reset", "-q", "--hard", readmeOnly);
      const notPermanent = commitFiles(root, { "changes/README.md": spec }, `README ${label}`);
      assert.throws(() => fragments.pendingFragmentCount({ repoRoot: root, base: notPermanent }), /regular 100644/, label);
      assert.throws(() => fragments.foldRelease({ repoRoot: root, base: notPermanent, n: 5 }), /regular 100644/, label);
      git(root, "reset", "-q", "--hard", readmeOnly);
    }
  });
});

test("a fold with the permanent README releases only fragments and keeps the README byte-identical", () => {
  withRepo((root) => {
    baseRepo(root);
    const base = commitFiles(root, { "changes/README.md": README_DOCS, "changes/7-note.md": A }, "README + fragment");
    assert.equal(fragments.pendingFragmentCount({ repoRoot: root, base }), 1, "only the real fragment is pending");
    const before = checkoutState(root);
    const fold = fragments.foldRelease({ repoRoot: root, base, n: 5 });
    assert.ok(fold);
    assert.equal(checkoutState(root), before, "the fold still never touches the checkout");
    assert.equal(fold.notesSha256, sha256(A.slice(0, -1)), "README bytes never enter notesSha256");
    const folded = blobAt(root, fold.target, "CHANGELOG.md").toString("utf8");
    assert.equal(folded, insertBefore(BASE_CHANGELOG, "## [0.1.0-dev.4]", section(5, A)), "notes contain only the fragment");
    assert.ok(!folded.includes("Permanent naming"), "the README text never reaches CHANGELOG.md");
    const readmeLines = (commit: string) => lsTree(root, commit).filter((l) => l.endsWith("\tchanges/README.md"));
    assert.deepEqual(readmeLines(fold.target), readmeLines(base), "changes/ survives with the byte-identical README entry (mode, oid, name)");
    assert.ok(!lsTree(root, fold.target).some((l) => l.endsWith("\tchanges/7-note.md")), "the consumed fragment is removed");
    const strip = (lines: string[]) => lines.filter((l) => !/\t(CHANGELOG\.md|changes(\/.*)?)$/.test(l));
    assert.deepEqual(strip(lsTree(root, fold.target)), strip(lsTree(root, base)), "every other entry stays untouched");
    assert.deepEqual(fragments.verifyReleaseFold({ repoRoot: root, base, target: fold.target, n: 5 }), { notesSha256: fold.notesSha256 });
    // Without the README, folding the last fragment removes changes/ entirely, as before.
    git(root, "reset", "-q", "--hard", base);
    const noReadme = commitFiles(root, { "changes/README.md": null }, "README removed");
    const plainFold = fragments.foldRelease({ repoRoot: root, base: noReadme, n: 5 });
    assert.ok(plainFold);
    assert.ok(!lsTree(root, plainFold.target).some((l) => /\tchanges(\/|$)/.test(l)), "with no README and no fragments, changes/ is removed");
  });
});

test("fixture symlink and executable entries reach the tree as exact Git objects on any host", () => {
  withRepo((root) => {
    const base = baseRepo(root);
    const entries = lsTree(root, base);
    assert.ok(entries.some((l) => l.startsWith("120000 blob") && l.endsWith("\tdocs/link.md")), "the symlink fixture records mode 120000");
    assert.ok(entries.some((l) => l.startsWith("100755 blob") && l.endsWith("\tsrc/tool.sh")), "the executable fixture records mode 100755");
    assert.equal(blobAt(root, base, "docs/link.md").toString("utf8"), "../README.md", "the link blob is exactly the target bytes");
    assert.equal(blobAt(root, base, "src/tool.sh").toString("utf8"), "#!/bin/sh\necho hi\n", "the executable blob is exactly the file bytes");
    assert.equal(git(root, "status", "--porcelain=v1", "-uall"), "", "the seeded worktree representation stays clean");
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
    // The fixture is the real checkout, which materializes with its own line
    // endings, so locate the first history heading at start-of-line with its
    // actual LF or CRLF terminator instead of assuming an LF one.
    const heading = Buffer.from(`## [0.1.0-dev.${n - 1}]`);
    let offset = -1;
    for (let at = legacy.indexOf(heading); at >= 0; at = legacy.indexOf(heading, at + 1)) {
      if (at > 0 && legacy[at - 1] !== 0x0a) continue;
      const end = at + heading.length;
      if (legacy[end] === 0x0a || (legacy[end] === 0x0d && legacy[end + 1] === 0x0a)) {
        offset = at;
        break;
      }
    }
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
    ["uppercase name", { "changes/NOTES.md": A }, /fragment names must match/],
    ["non-markdown", { "changes/note.txt": A }, /fragment names must match/],
    ["executable fragment", { "changes/x.md": { exec: A } }, /regular 100644/],
    ["symlink fragment", { "changes/x.md": { symlink: "../README.md" } }, /regular 100644/],
    // The permanent README exception is only the exact regular 100644 file.
    ["executable permanent-name README", { "changes/README.md": { exec: README_DOCS } }, /regular 100644/],
    ["symlink permanent-name README", { "changes/README.md": { symlink: "../README.md" } }, /regular 100644/],
    ["directory named README.md", { "changes/README.md/x.md": A }, /nested directories/],
    ["case-variant of the permanent README", { "changes/readme.md": A }, /ambiguous case-variant/],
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

test("A/B release with late C: backport tree is exact, leaves C, and the next fold takes only C", () => {
  withRepo((root) => {
    const { release, late } = releasedWithLateC(root);
    const before = checkoutState(root);
    assert.equal(fragments.verifyLandedBackport({ repoRoot: root, target: release, n: 5, main: late }), false);
    const expected = fragments.expectedBackportTree({ repoRoot: root, target: release, n: 5, main: late });
    assert.equal(checkoutState(root), before, "backport computation never touches the checkout");
    assert.equal(expected.notesSha256, sha256(`${A}\n${B}`.slice(0, -1)), "backport notes equal the released b5 notes");

    // Whole-tree contents: only CHANGELOG.md and the consumed A/B fragments
    // differ from main; late C and every other entry keep mode and blob.
    const expectedCommit = commitTree(root, expected.tree, [late], "expected backport");
    assert.equal(
      blobAt(root, expectedCommit, "CHANGELOG.md").toString("utf8"),
      insertBefore(BASE_CHANGELOG, "## [0.1.0-dev.4]", section(5, A, B)),
    );
    const ignored = (l: string) => l.endsWith("\tCHANGELOG.md") || l.endsWith("\tchanges");
    assert.deepEqual(
      lsTree(root, expectedCommit).filter((l) => !ignored(l)),
      lsTree(root, late).filter((l) => !ignored(l) && !/\tchanges\/[ab]\.md$/.test(l)),
    );
    assert.deepEqual(lsTree(root, expectedCommit).filter((l) => l.includes("\tchanges/")),
      lsTree(root, late).filter((l) => l.endsWith("\tchanges/c.md")), "late C is preserved byte-identically");

    const head = commitTree(root, expected.tree, [late], "Backport b5 changelog");
    // Even an extra executable bit fails whole-tree validation.
    git(root, "read-tree", expected.tree);
    git(root, "update-index", "--chmod=+x", "README.md");
    const extraTree = git(root, "write-tree");
    git(root, "read-tree", "HEAD");
    assert.throws(() => fragments.validateBackportTree({ repoRoot: root, target: release, n: 5, base: late, tree: extraTree }),
      /does not equal the expected b5 backport/);
    git(root, "update-ref", "refs/heads/main", head);
    assert.equal(fragments.verifyLandedBackport({ repoRoot: root, target: release, n: 5, main: head }), true);
    assert.throws(() => fragments.expectedBackportTree({ repoRoot: root, target: release, n: 5, main: head }), /already landed/);

    const next = fragments.foldRelease({ repoRoot: root, base: head, n: 6 });
    assert.ok(next);
    const folded = blobAt(root, next.target, "CHANGELOG.md").toString("utf8");
    assert.equal(folded, insertBefore(BASE_CHANGELOG, "## [0.1.0-dev.4]", `${section(6, C)}${section(5, A, B)}`));
    assert.equal(next.notesSha256, sha256(C.slice(0, -1)), "shipped b5 notes are never amended by C");
  });
});

test("backporting a README-bearing fold keeps the README and newer pending fragments", () => {
  withRepo((root) => {
    baseRepo(root);
    const base = commitFiles(root, { "changes/README.md": README_DOCS, "changes/a.md": A, "changes/b.md": B }, "A, B, README");
    const result = fragments.foldRelease({ repoRoot: root, base, n: 5 });
    assert.ok(result);
    assert.ok(lsTree(root, result.target).some((l) => l.endsWith("\tchanges/README.md")), "the release commit keeps the README");
    git(root, "tag", "b5", result.target);
    // Main advances with a late fragment and a README edit on top of the
    // README-bearing base: the backport must keep main's newer README bytes,
    // not the release base's.
    const editedReadme = `${README_DOCS}\nEdited on main after the release base.\n`;
    const late = commitFiles(root, { "changes/c.md": C, "changes/README.md": editedReadme }, "late C and README edit");
    assert.notEqual(blobAt(root, late, "changes/README.md").toString("utf8"), blobAt(root, result.target, "changes/README.md").toString("utf8"),
      "main's README differs from the released fold's README");
    assert.equal(fragments.verifyLandedBackport({ repoRoot: root, target: result.target, n: 5, main: late }), false);
    const expected = fragments.expectedBackportTree({ repoRoot: root, target: result.target, n: 5, main: late });
    const expectedCommit = commitTree(root, expected.tree, [late], "expected backport");
    const changesOf = (commit: string) => lsTree(root, commit).filter((l) => /\tchanges\/[^/]+$/.test(l)).sort();
    assert.deepEqual(
      changesOf(expectedCommit),
      changesOf(late).filter((l) => /\tchanges\/(README\.md|c\.md)$/.test(l)),
      "the README and late C both survive the backport byte-identically; only consumed fragments go",
    );
    assert.deepEqual(
      fragments.validateBackportTree({ repoRoot: root, target: result.target, n: 5, base: late, tree: expected.tree }),
      { notesSha256: result.notesSha256 },
    );
    const head = commitTree(root, expected.tree, [late], "Backport b5 changelog");
    git(root, "update-ref", "refs/heads/main", head);
    assert.equal(fragments.verifyLandedBackport({ repoRoot: root, target: result.target, n: 5, main: head }), true);
    assert.equal(fragments.pendingFragmentCount({ repoRoot: root, base: head }), 1, "README + late C means one pending fragment");
    // After the backport the README still rides through the next fold of C.
    const next = fragments.foldRelease({ repoRoot: root, base: head, n: 6 });
    assert.ok(next);
    assert.equal(next.notesSha256, sha256(C.slice(0, -1)));
    assert.deepEqual(lsTree(root, next.target).filter((l) => /\tchanges\//.test(l)), changesOf(head).filter((l) => l.endsWith("\tchanges/README.md")),
      "the next fold removes C and keeps the README as the only changes/ entry");
  });
});

test("preflight is blocked while a backport stays open on a newer main and passes after it merges without history edits", () => {
  withRepo((root) => {
    baseRepo(root);
    const m1 = commitFiles(root, { "changes/a.md": A, "changes/b.md": B }, "A and B");
    const result = fragments.foldRelease({ repoRoot: root, base: m1, n: 5 });
    assert.ok(result);
    const release = result.target;
    // The backport PR points to the exact release even as main advances.
    const m2 = commitFiles(root, { "changes/c.md": C }, "late C");
    assert.equal(fragments.verifyLandedBackport({ repoRoot: root, target: release, n: 5, main: m2 }), false, "next-release preflight is blocked");

    // The open head still merges cleanly into the newer main without a rebase,
    // and the tested merge tree is exactly the backport of the newer main.
    const mergeTree = git(root, "merge-tree", "--write-tree", m2, release);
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
    assert.throws(() => fragments.expectedBackportTree({ repoRoot: root, target: release, n: 5, main: changedA }), /removed or changed/);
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

// ---------------------------------------------------------------------------
// Ordinary pull request tree validation
// ---------------------------------------------------------------------------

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

test("the permanent README is never a fragment in ordinary pull request validation", () => {
  withRepo((root) => {
    const base = baseRepo(root);
    const readmeBase = commitFiles(root, { "changes/README.md": README_DOCS }, "README lands");
    const checkFrom = (from: string, files: Record<string, unknown>, message: string) => {
      git(root, "reset", "-q", "--hard", from);
      const tested = commitFiles(root, files as Record<string, string>, message);
      return fragments.validatePullRequestTrees({ repoRoot: root, base: from, tested });
    };
    // Adding the README where none exists is an ordinary docs change: never
    // counted in `added`, so it cannot satisfy the required-fragment rule.
    const added = checkFrom(base, { "changes/README.md": README_DOCS }, "pr adds README");
    assert.equal(added.kind, "ordinary");
    assert.deepEqual(added.added, []);
    assert.match(added.problems.join("\n"), /add a changelog fragment/);
    // Editing only the README is ordinary too — never a backport candidate,
    // and the README bytes are never validated as fragment content.
    const edited = checkFrom(readmeBase, { "changes/README.md": `${README_DOCS}## Deeper heading with - raw text\n` }, "pr edits README");
    assert.equal(edited.kind, "ordinary");
    assert.deepEqual(edited.added, []);
    assert.match(edited.problems.join("\n"), /add a changelog fragment/);
    // Deleting only the README likewise stays ordinary.
    const deleted = checkFrom(readmeBase, { "changes/README.md": null }, "pr deletes README");
    assert.equal(deleted.kind, "ordinary");
    assert.deepEqual(deleted.added, []);
    assert.match(deleted.problems.join("\n"), /add a changelog fragment/);
    // README plus a valid issue-named fragment passes counting only the fragment.
    assert.deepEqual(checkFrom(readmeBase, { "changes/7-note.md": B }, "pr with fragment"), {
      kind: "ordinary", problems: [], added: ["changes/7-note.md"],
    });
    // Invalid README spellings and shapes are still rejected exactly as any
    // other unexpected entry, and never read as the permanent file. Case
    // variants are built with plumbing (like the duplicate-entry regression)
    // because a case-insensitive filesystem cannot materialize two names at
    // once through the worktree.
    const badCases: Array<[string, Record<string, unknown>, RegExp]> = [
      ["executable README", { "changes/README.md": { exec: README_DOCS } }, /regular 100644/],
      ["symlinked README", { "changes/README.md": { symlink: "../README.md" } }, /regular 100644/],
      ["README directory", { "changes/README.md/x.md": A }, /nested directories/],
      ["uppercase fragment still rejected", { "changes/NOTES.md": B }, /fragment names must match/],
    ];
    for (const [label, files, pattern] of badCases) {
      const from = label === "README directory" ? base : readmeBase;
      const result = checkFrom(from, files, `pr ${label}`);
      assert.match(result.problems.join("\n"), pattern, label);
      assert.equal(result.kind, "ordinary", label);
      assert.deepEqual(result.added, [], label);
    }
    for (const variant of ["readme.md", "Readme.md", "rEADME.MD"]) {
      const readmeOid = git(root, "rev-parse", `${readmeBase}:changes/README.md`);
      const variantOid = gitBuffer(root, ["hash-object", "-w", "--stdin"], A).toString("utf8").trim();
      const changesRaw = rawTree(root, [["100644", "README.md", readmeOid], ["100644", variant, variantOid]]);
      const rootRaw = rawTree(root, [
        ["100644", "CHANGELOG.md", git(root, "rev-parse", `${readmeBase}:CHANGELOG.md`)],
        ["40000", "changes", changesRaw],
      ]);
      const tested = commitTree(root, rootRaw, [readmeBase], `README case variant ${variant}`);
      const result = fragments.validatePullRequestTrees({ repoRoot: root, base: readmeBase, tested });
      assert.match(result.problems.join("\n"), /ambiguous case-variant/, variant);
      assert.equal(result.kind, "ordinary", variant);
      assert.deepEqual(result.added, [], variant);
    }
    git(root, "reset", "-q", "--hard", readmeBase);
    assert.equal(gitBuffer(root, ["status", "--porcelain"]).length, 0);
  });
});

// ---------------------------------------------------------------------------
// Review regressions: name reuse, raw section bytes, duplicate tree entries
// ---------------------------------------------------------------------------

test("an ordinary pull request can reuse a fragment name consumed by a landed backport", () => {
  withRepo((root) => {
    const { release, late } = releasedWithLateC(root);
    const landedTree = fragments.expectedBackportTree({ repoRoot: root, target: release, n: 5, main: late }).tree;
    const landed = commitTree(root, landedTree, [late], "Backport b5 changelog");
    git(root, "update-ref", "refs/heads/main", landed);
    git(root, "reset", "-q", "--hard", landed);
    assert.equal(fragments.verifyLandedBackport({ repoRoot: root, target: release, n: 5, main: landed }), true);

    const reuse = commitFiles(root, { "changes/a.md": "- A different note at a consumed path.\n" }, "reuse a.md");
    assert.deepEqual(fragments.validatePullRequestTrees({ repoRoot: root, base: landed, tested: reuse }), {
      kind: "ordinary", problems: [], added: ["changes/a.md"],
    });
    assert.equal(blobAt(root, reuse, "CHANGELOG.md").toString("utf8"), blobAt(root, landed, "CHANGELOG.md").toString("utf8"));

    git(root, "reset", "-q", "--hard", landed);
    const fresh = commitFiles(root, { "changes/a-followup.md": "- A fresh note.\n" }, "fresh name");
    assert.deepEqual(fragments.validatePullRequestTrees({ repoRoot: root, base: landed, tested: fresh }), {
      kind: "ordinary",
      problems: [],
      added: ["changes/a-followup.md"],
    });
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
