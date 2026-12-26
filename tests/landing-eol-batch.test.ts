/**
 * #806 focused tests for the batched native-Git line-ending module.
 *
 * The oracle for every equivalence claim is native Git itself: a separate
 * repository, different file names, a real `git add` / `git checkout`. These
 * tests assert that the batch agrees with Git, and that it declines everything
 * Git's evidence does not settle — not that it matches a reimplementation.
 */

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync, mkdirSync, mkdtempSync, existsSync, lstatSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, sep } from "node:path";
import {
  createLandingEolBatch,
  type CheckoutEolConfig,
  type EolCheckoutResult,
  type EolCleanResult,
  type EolDeclineReason,
  type LandingEolBatch,
} from "../src/execution/landing-eol-batch.js";
import { roundFileIds } from "./helpers/rounded-file-ids";
import { canCreateTestSymlink } from "./helpers/test-symlink-capability";

const NO_EOL: CheckoutEolConfig = { autocrlf: "", eol: "" };
const CRLF_RULE = "*.txt text eol=crlf\n";

/** Deterministic git for the harness itself: no system or global config. */
function git(cwd: string, args: readonly string[], input?: Buffer): { code: number; stdout: string } {
  const result = spawnSync("git", [...args], {
    cwd,
    input,
    encoding: "buffer",
    env: {
      PATH: process.env.PATH,
      HOME: cwd,
      XDG_CONFIG_HOME: join(cwd, ".no-config"),
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_ATTR_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: join(cwd, ".no-config-file"),
      GIT_OPTIONAL_LOCKS: "0",
    },
  });
  return { code: result.status ?? -1, stdout: (result.stdout ?? Buffer.alloc(0)).toString("utf8") };
}

let counter = 0;
function tempDir(t: TestContext, prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `eol-batch-${prefix}-${counter++}-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Write each file under `root`, creating their directories, and list their names. */
function writeAll(root: string, files: Record<string, string | Buffer>): string[] {
  for (const [path, bytes] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), bytes);
  }
  return Object.keys(files);
}

const raw = (text: string): Buffer => Buffer.from(text, "utf8");

/** The same host path spelled the way Git itself accepts on every platform:
 *  only the host separator is rewritten, so a literal POSIX backslash inside
 *  a name stays the ordinary character it is and names the same file. */
const toGitPath = (path: string): string => (sep === "\\" ? path.replace(/\\/g, "/") : path);

/** One path as a single-quoted POSIX shell word: no shell expansion reaches
 *  it, and an embedded quote closes the word, escapes, and reopens it. */
const shQuote = (path: string): string => `'${path.replace(/'/g, "'\\''")}'`;

/** A blob id, computed here rather than by Git: hashing is not conversion. */
const blobOid = (bytes: Buffer): string =>
  createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");

/** Put bytes in a repository's object store exactly as given: no check-in conversion. */
function store(root: string, bytes: string | Buffer): string {
  const buffer = typeof bytes === "string" ? raw(bytes) : bytes;
  const oid = git(root, ["hash-object", "-w", "--no-filters", "--stdin"], buffer).stdout.trim();
  assert.equal(oid, blobOid(buffer), "these bytes are stored without conversion");
  return oid;
}

/** Give `path` a stage-0 entry of `oid` without touching its worktree copy. */
function stage(root: string, oid: string, path: string, mode = "100644"): void {
  assert.equal(git(root, ["update-index", "--add", "--cacheinfo", `${mode},${oid},${path}`]).code, 0);
}

/** `<mode> <oid> <stage>\t<path>` records, newline- or NUL-framed, keyed by path. */
function listedOids(listed: string, expected: readonly string[]): Map<string, string> {
  const oids = new Map<string, string>();
  for (const entry of listed.split(/[\n\0]/)) {
    const match = /^\d{6} ([0-9a-f]{40}) [0-3]\t(.+)$/.exec(entry);
    if (match) oids.set(match[2]!, match[1]!);
  }
  const missing = expected.filter((path) => !oids.has(path));
  assert.equal(oids.size, expected.length, `no listing for ${missing.join(", ")} in ${listed}`);
  return oids;
}

/** The blob ids Git actually stores for the working-tree files of a checkout. */
const storedOids = (root: string, paths: readonly string[]): Map<string, string> =>
  listedOids(git(root, ["ls-files", "-s", "-z", "--", ...paths]).stdout, paths);

/** Read a blob's bytes straight from a repository. */
function blobBytes(root: string, oid: string): Buffer {
  const result = spawnSync("git", ["cat-file", "blob", oid], {
    cwd: root,
    env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(root, "none") },
  });
  assert.equal(result.status, 0, `git cat-file blob ${oid} failed`);
  return result.stdout;
}

interface Source {
  readonly root: string;
  readonly config: CheckoutEolConfig;
}

/** A source checkout with the given attributes, files, and local settings. */
function source(t: TestContext, input: {
  attrs?: string;
  infoAttrs?: string;
  files?: Record<string, string | Buffer>;
  config?: Partial<CheckoutEolConfig>;
}): Source {
  const root = tempDir(t, "src");
  const config: CheckoutEolConfig = { autocrlf: "", eol: "", ...input.config };
  git(root, ["init", "-q", "--template=", "--initial-branch=main"]);
  if (input.attrs !== undefined) writeFileSync(join(root, ".gitattributes"), input.attrs);
  writeAll(root, input.files ?? {});
  if (config.autocrlf !== "") git(root, ["config", "core.autocrlf", config.autocrlf]);
  if (config.eol !== "") git(root, ["config", "core.eol", config.eol]);
  if (input.infoAttrs !== undefined) {
    mkdirSync(join(root, ".git", "info"), { recursive: true });
    writeFileSync(join(root, ".git", "info", "attributes"), input.infoAttrs);
  }
  assert.equal(git(root, ["add", "-A"]).code, 0);
  return { root, config };
}

function openBatch(t: TestContext, src: Source): LandingEolBatch {
  const batch = createLandingEolBatch({ sourceRoot: src.root, config: src.config });
  t.after(() => batch.close());
  return batch;
}

/** One check-in answer, so a test states the answer rather than the plumbing. */
async function cleanOne(batch: LandingEolBatch, path: string, bytes: string | Buffer): Promise<EolCleanResult> {
  const [result] = await batch.canonical([{ path, bytes: typeof bytes === "string" ? raw(bytes) : bytes }]);
  assert.ok(result !== undefined);
  return result;
}

/** One check-out rendering of `oid`; the inert one when `rawOnly` is set. */
async function renderOne(batch: LandingEolBatch, path: string, oid: string, rawOnly = false): Promise<EolCheckoutResult> {
  const [result] = await batch.checkout([{ path, oid, rawOnly }]);
  assert.ok(result !== undefined);
  return result;
}

/** Every answer carries this one reason; the actual reasons come out on failure. */
function reasons(results: readonly { reason: EolDeclineReason | null }[], expected: EolDeclineReason | null, note = ""): void {
  assert.ok(results.every((result) => result.reason === expected), `${note} ${JSON.stringify(results.map((r) => r.reason))}`);
}

const readOut = (path: string | null): Buffer => {
  assert.ok(path !== null, "expected a rendered output path");
  return readFileSync(path);
};

/** Compare against real `git add` in an independent repository. */
function addedOids(t: TestContext, attrs: string, files: Record<string, Buffer>, config: CheckoutEolConfig = NO_EOL): Map<string, string> {
  return storedOids(source(t, { attrs, files, config }).root, Object.keys(files));
}

/** Checkout through porcelain, seeding the index directly for stored-byte tests. */
function checkedOutBytes(t: TestContext, attrs: string, files: Record<string, Buffer>, stored = false): Map<string, Buffer> {
  const { root } = source(t, { attrs, files: stored ? undefined : files });
  const names = Object.keys(files);
  if (stored) for (const [name, bytes] of Object.entries(files)) stage(root, store(root, bytes), name);
  else for (const name of names) rmSync(join(root, name));
  assert.equal(git(root, ["checkout", "--", ...names]).code, 0);
  return new Map(names.map((name) => [name, readFileSync(join(root, name))]));
}

const CONTENT: Record<string, string> = {
  lf: "one\ntwo\n",
  crlf: "one\r\ntwo\r\n",
  mixed: "one\r\ntwo\nthree",
  cr: "one\rtwo\r",
  empty: "",
  "no-final-newline": "one\ntwo",
  "utf8-bom": "\uFEFFone\n",
  "utf8-multibyte": "h\u00E9llo w\u00F6rld \u2603\n",
  "long-lines": `${"x".repeat(9000)}\n${"y".repeat(9000)}\r\n`,
};

const RULES: Record<string, string> = {
  "bare-text": "*.txt text\n",
  "text-auto": "*.txt text=auto\n",
  "eol-lf": "*.txt text eol=lf\n",
  "eol-crlf": CRLF_RULE,
  "auto-eol-lf": "*.txt text=auto eol=lf\n",
  "auto-eol-crlf": "*.txt text=auto eol=crlf\n",
  "legacy-crlf": "*.txt crlf\n",
  "bare-eol": "*.txt eol=crlf\n",
  "text-false": "*.txt text=false\n",
  "not-text": "*.txt -text\n",
  "parent-dir": "sub/ text eol=crlf\n",
};

const LF_FILE: Record<string, string> = { "file.txt": CONTENT.lf };
const LF_TWO_FILES: Record<string, string> = { "file.txt": CONTENT.lf, "keep.txt": CONTENT.lf };

const shapes = (prefix: string): Record<string, Buffer> =>
  Object.fromEntries(Object.entries(CONTENT).map(([shape, text]) => [`${prefix}${shape}.txt`, raw(text)]));

/**
 * Shapes whose stored blob Git itself classifies as binary (`i/-text`), so the
 * conservative carriage-return guard declines them by design instead of asking
 * Git to normalize a binary path.
 */
const BINARY_STAGE0 = new Set(["cr"]);
const shapeOf = (path: string): string => path.slice(path.lastIndexOf("/") + 1, -4).replace(/^f-/, "");
const expectedReason = (shape: string): EolDeclineReason | null =>
  BINARY_STAGE0.has(shape) ? "stage0-binary" : null;
// ── check-in and check-out equivalence ───────────────────────────────────────

test("check-in and check-out equal a real git add and git checkout for every rule and shape", async (t) => {
  for (const [ruleName, attrs] of Object.entries(RULES)) {
    const files = shapes(ruleName === "parent-dir" ? "sub/f-" : "f-");
    const names = Object.keys(files);
    const src = source(t, { attrs, files });
    const batch = openBatch(t, src);
    const added = addedOids(t, attrs, files);
    const checkedOut = checkedOutBytes(t, attrs, files);
    const inputs = Object.entries(files).map(([path, bytes]) => ({ path, bytes }));
    const stored = storedOids(src.root, names);
    const cleaned = await batch.canonical(inputs);
    const rendered = await batch.checkout(names.map((path) => ({ path, oid: stored.get(path)! })));
    assert.deepEqual(cleaned.map(({ path }) => path), names, ruleName);
    assert.deepEqual(rendered.map(({ path }) => path), names, ruleName);
    for (const [index, path] of names.entries()) {
      const why = expectedReason(shapeOf(path));
      const [clean, checkout] = [cleaned[index]!, rendered[index]!];
      assert.deepEqual([clean.reason, checkout.reason], [why, why], `${ruleName}/${path}`);
      assert.equal(clean.canonicalOid, why === null ? added.get(path) : null, `${ruleName}/${path}`);
      assert.deepEqual(checkout.out && readOut(checkout.out), why === null ? checkedOut.get(path) : null, `${ruleName}/${path}`);
    }
  }
});

test("check-in answers follow the checkout configuration Git is given", async (t) => {
  const configs: CheckoutEolConfig[] = [
    { autocrlf: "input", eol: "" }, { autocrlf: "true", eol: "" }, { autocrlf: "false", eol: "" },
    { autocrlf: "true", eol: "crlf" }, { autocrlf: "", eol: "native" }, NO_EOL,
  ];
  for (const config of configs) {
    const label = `autocrlf=${config.autocrlf} eol=${config.eol}`;
    const files = shapes("f-");
    const results = await openBatch(t, source(t, { files, config }))
      .canonical(Object.entries(files).map(([path, bytes]) => ({ path, bytes })));
    const expected = addedOids(t, "", files, config);
    for (const [index, result] of results.entries()) {
      const path = Object.keys(files)[index]!;
      const why = expectedReason(shapeOf(path));
      assert.equal(result.reason, why, `${label} ${path}: ${result.reason}`);
      assert.equal(result.canonicalOid, why === null ? expected.get(path) : null, label);
    }
  }
});

test("stage-0 history gets Git's own content guard, as a rule and as a setting", async (t) => {
  // The actual stage-0 bytes, not just attributes, determine auto normalization.
  const crlf = raw(CONTENT.crlf);
  const autoModes: Array<{ attrs?: string; config: CheckoutEolConfig }> = [
    { attrs: "*.txt text=auto\n", config: NO_EOL },
    { config: { autocrlf: "true", eol: "" } }, { config: { autocrlf: "input", eol: "" } },
  ];
  for (const { attrs, config } of autoModes) {
    const label = attrs ?? `core.autocrlf=${config.autocrlf}`;
    const src = source(t, { attrs, files: LF_FILE, config });
    stage(src.root, store(src.root, crlf), "file.txt");
    assert.match(git(src.root, ["ls-files", "--eol", "--", "file.txt"]).stdout, /^i\/crlf/, label);
    const mine = await cleanOne(openBatch(t, src), "file.txt", crlf);
    assert.deepEqual({ canonicalOid: mine.canonicalOid, reason: mine.reason },
      { canonicalOid: blobOid(crlf), reason: null }, `${label}: Git keeps carriage returns it already stores`);
    // The oracle is a real `git add` here, over the same stage 0 and the same bytes.
    writeFileSync(join(src.root, "file.txt"), CONTENT.crlf);
    assert.equal(git(src.root, ["add", "--", "file.txt"]).code, 0, label);
    assert.equal(storedOids(src.root, ["file.txt"]).get("file.txt"), mine.canonicalOid, label);
    // Without that history the same bytes are normalized.
    const fresh = source(t, { attrs, files: { "file.txt": CONTENT.crlf }, config });
    assert.match(git(fresh.root, ["ls-files", "--eol", "--", "file.txt"]).stdout, /^i\/lf/, `${label}: no carriage return survived`);
    const other = await cleanOne(openBatch(t, fresh), "file.txt", crlf);
    assert.deepEqual({ canonicalOid: other.canonicalOid, reason: other.reason },
      { canonicalOid: blobOid(raw(CONTENT.lf)), reason: null }, label);
  }
});

test("check-out renders what git checkout writes, and rawOnly renders the blob", async (t) => {
  const batch = openBatch(t, source(t, { attrs: CRLF_RULE, files: LF_FILE }));
  const oid = blobOid(raw(CONTENT.lf));
  const [converted, plain, rawOnly] = await batch.checkout([
    { path: "file.txt", oid }, { path: "file.txt", oid }, { path: "file.txt", oid, rawOnly: true },
  ]);
  assert.ok(converted !== undefined && plain !== undefined && rawOnly !== undefined);
  assert.deepEqual([converted.reason, rawOnly.reason], [null, null], `reasons: ${converted.reason}, ${rawOnly.reason}`);
  const expected = raw(CONTENT.crlf);
  assert.deepEqual(readOut(converted.out), expected);
  assert.deepEqual(readOut(plain.out), expected);
  assert.deepEqual(readOut(rawOnly.out), raw(CONTENT.lf));
  assert.equal(rawOnly.outOid, oid);
  assert.equal(converted.size, expected.length);
  assert.equal(new Set([converted.out, plain.out, rawOnly.out]).size, 3, "each rendering owns its output");
});

test("a stored carriage return checks out unchanged under the auto guard", async (t) => {
  // `text=auto` refuses to rewrite content it already stores with carriage returns,
  // so the rendering is byte-identical — unlike an explicit `eol=crlf` rule, which
  // rewrites mixed content instead (covered by the rule table).
  const src = source(t, { attrs: "*.txt text=auto\n", files: LF_FILE });
  const oid = store(src.root, CONTENT.mixed);
  stage(src.root, oid, "file.txt");
  const rendered = await renderOne(openBatch(t, src), "file.txt", oid);
  assert.deepEqual({ out: readOut(rendered.out), reason: rendered.reason }, { out: raw(CONTENT.mixed), reason: null });
});

test("rawOnly renders a symlink target's bytes as an ordinary file", async (t) => {
  const target = raw("../somewhere/else");
  const src = source(t, { files: LF_FILE });
  stage(src.root, store(src.root, target), "link.txt", "120000");
  const rendered = await renderOne(openBatch(t, src), "link.txt", blobOid(target), true);
  assert.equal(rendered.reason, null, `result: ${rendered.reason}`);
  assert.equal(statSync(rendered.out!).isFile(), true, "never a symlink");
  assert.deepEqual(readOut(rendered.out), target);
});

test("renderings are verified: an unreadable object declines and never renders", async (t) => {
  const src = source(t, { attrs: CRLF_RULE, files: LF_FILE });
  const stored = storedOids(src.root, ["file.txt"]).get("file.txt")!;
  const results = await openBatch(t, src).checkout([
    { path: "file.txt", oid: "0".repeat(40) }, { path: "file.txt", oid: `${stored}deadbeef` },
    { path: "file.txt", oid: `${stored.slice(0, 39)}f` }, { path: "file.txt", oid: stored },
  ]);
  assert.deepEqual(results.map((result) => [result.out === null, result.reason]),
    [[true, "object-unreadable"], [true, "object-unreadable"], [true, "object-unreadable"], [false, null]]);
});

// ── binary content ───────────────────────────────────────────────────────────

test("NUL-bearing content keeps exact bytes in both directions", async (t) => {
  const bytes = Buffer.from("one\r\ntwo\r\n\u0000binary\r\n", "binary");
  // Check-in: the path's own evidence is sound (a plain text stage-0 blob), yet
  // NUL-bearing input keeps exact bytes, because an explicit `text`/`eol` rule
  // makes Git convert it — which landing must not do to binary content.
  const src = source(t, { attrs: CRLF_RULE, files: LF_FILE });
  const batch = openBatch(t, src);
  const clean = await cleanOne(batch, "file.txt", bytes);
  assert.deepEqual({ canonicalOid: clean.canonicalOid, reason: clean.reason }, { canonicalOid: null, reason: "binary-content" });
  // Check-out: Git really does convert a NUL-bearing blob under the same rule,
  // which is exactly why the converted rendering is refused while the raw one
  // stays available. The path's own stage-0 evidence stays sound text here, so
  // what refuses the rendering is the content being rendered.
  const oid = store(src.root, bytes);
  const [converted, rawOnly] = await batch.checkout([{ path: "file.txt", oid }, { path: "file.txt", oid, rawOnly: true }]);
  assert.ok(converted !== undefined && rawOnly !== undefined);
  assert.deepEqual({ out: converted.out, reason: converted.reason }, { out: null, reason: "binary-content" });
  assert.equal(rawOnly.reason, null, `rawOnly: ${rawOnly.reason}`);
  assert.equal(rawOnly.outOid, oid);
  assert.deepEqual(readOut(rawOnly.out), bytes, "the raw rendering stays exact");
});

test("a path whose stored blob is binary declines instead of guessing or converting", async (t) => {
  // The same stage-0 evidence is reached through an explicit rule and through the
  // auto mode, and both decline rather than asking Git to normalize a binary path.
  const bytes = Buffer.from("one\r\ntwo\r\n\u0000binary\r\n", "binary");
  for (const attrs of [CRLF_RULE, "*.txt text=auto\n"]) {
    const src = source(t, { attrs, files: { "file.txt": bytes } });
    const oid = storedOids(src.root, ["file.txt"]).get("file.txt")!;
    assert.equal(blobBytes(src.root, oid).includes(0), true, attrs);
    const batch = openBatch(t, src);
    const clean = await cleanOne(batch, "file.txt", bytes);
    assert.deepEqual([clean.canonicalOid, clean.reason], [null, "stage0-binary"], attrs);
    if (attrs.includes("eol=crlf")) {
      // The explicit rule converted the carriage returns on the way in, and the
      // stored binary blob then refuses any converted rendering.
      assert.notEqual(oid, blobOid(bytes), "Git normalized the carriage returns on the way in");
      const rendered = await renderOne(batch, "file.txt", oid);
      assert.deepEqual({ out: rendered.out, reason: rendered.reason }, { out: null, reason: "stage0-binary" });
    }
  }
});

// ── declines on incomplete or unsafe evidence ────────────────────────────────

test("filter, ident, and working-tree-encoding decline without running a driver", async (t) => {
  const marker = join(tempDir(t, "marker"), "driver-ran");
  const src = source(t, {
    attrs: "*.dat filter=marker\nid.txt ident\nenc.txt working-tree-encoding=ISO-8859-1\n",
    files: { "a.dat": CONTENT.lf, "id.txt": "$Id$\n", "enc.txt": "caf\u00E9\n" },
  });
  git(src.root, ["config", "filter.marker.clean", `sh -c 'touch ${marker}; cat'`]);
  git(src.root, ["config", "filter.marker.smudge", "cat"]);
  git(src.root, ["config", "filter.marker.required", "true"]);
  const results = await openBatch(t, src).canonical([
    { path: "a.dat", bytes: raw("one\r\ntwo\r\n") }, { path: "id.txt", bytes: raw("$Id$\n") },
    { path: "enc.txt", bytes: raw("caf\u00E9\n") },
  ]);
  assert.deepEqual(results.map((result) => [result.reason, result.canonicalOid]),
    [["conversion-managed", null], ["conversion-managed", null], ["conversion-managed", null]]);
  assert.equal(existsSync(marker), false, "a filter driver must never be executed");
});




test("unsafe names decline without asking Git", async (t) => {
  const batch = openBatch(t, source(t, { attrs: CRLF_RULE, files: LF_FILE }));
  // A NUL cannot survive a NUL-framed field, and a name so long that its own
  // governing `.gitattributes` argument would outgrow the whole argument-vector
  // budget cannot be probed at all: both are refused up front, never sent and lost.
  const names = ["", "../escape", "a/../b", "./file.txt", "file.txt/", "/abs",
    "nul\u0000name", ".git/config", "trailing/", "..", "a//b", "y".repeat(40_000)];
  const cleaned = await batch.canonical(names.map((path) => ({ path, bytes: raw("x\n") })));
  assert.deepEqual(cleaned.map((result) => result.path), names);
  assert.ok(cleaned.every((result) => result.reason === "unsafe-path" && result.canonicalOid === null));
  const rendered = await batch.checkout(names.map((path) => ({ path, oid: blobOid(raw("x\n")), rawOnly: true })));
  assert.deepEqual(rendered.map((result) => result.path), names);
  assert.ok(rendered.every((result) => result.reason === "unsafe-path" && result.out === null));
});

test("incomplete index and attribute evidence declines in every direction that needs it", async (t) => {
  // Inert reads do not depend on the path evidence needed to convert.
  const unmerged = (path: string): string => [[1, "base\n"], [2, "ours\n"], [3, "theirs\n"]]
    .map(([stage, text]) => `100644 ${blobOid(raw(String(text)))} ${stage}\t${path}\n`).join("");
  const attrs = CRLF_RULE;
  const index = (root: string, ...lines: string[]): void =>
    assert.equal(git(root, ["update-index", "--index-info"], raw(lines.join(""))).code, 0);
  const cases: Array<{ name: string; path: string; attrs?: string; files?: Record<string, string>;
    config?: CheckoutEolConfig; setup: (root: string) => void; reason: EolDeclineReason | null;
    clean?: boolean; render?: boolean; raw?: boolean;
    /** The type of the real filesystem symlink `setup` plants, if any. */
    link?: "file" | "dir" }> = [
    { name: "unmerged path", path: "file.txt", attrs, files: LF_FILE,
      setup: (root) => index(root, unmerged("file.txt"), unmerged(".gitattributes")),
      reason: "index-evidence-incomplete", clean: true, render: true, raw: true },
    { name: "unmerged attribute file", path: "other.txt", attrs, files: { "other.txt": CONTENT.lf },
      setup: (root) => index(root, unmerged(".gitattributes")),
      reason: "attr-evidence-incomplete", clean: true, render: true, raw: true },
    { name: "staged symlink", path: "link.txt", attrs, files: LF_FILE,
      setup: (root) => stage(root, blobOid(raw("target")), "link.txt", "120000"),
      reason: "index-evidence-incomplete", clean: true, render: true, raw: true },
    { name: "staged gitlink", path: "sub", attrs, files: LF_FILE,
      setup: (root) => stage(root, blobOid(raw("gitlink")), "sub", "160000"),
      reason: "index-evidence-incomplete", clean: true, render: true, raw: true },
    { name: "untracked symlink", link: "file", path: "untracked.txt", attrs, files: { "keep.txt": CONTENT.lf },
      setup: (root) => symlinkSync(join(root, "keep.txt"), join(root, "untracked.txt")),
      reason: "index-evidence-incomplete", clean: true, render: true, raw: true },
    { name: "tracked file replaced by a symlink", link: "file", path: "file.txt", attrs, files: LF_TWO_FILES,
      setup: (root) => { rmSync(join(root, "file.txt")); symlinkSync(join(root, "keep.txt"), join(root, "file.txt")); },
      reason: "index-evidence-incomplete", clean: true, render: true, raw: true },
    { name: "dangling directory symlink", link: "file", path: "dangling/missing.txt", attrs, files: LF_FILE,
      setup: (root) => symlinkSync(join(root, "nowhere"), join(root, "dangling")),
      reason: "index-evidence-incomplete", clean: true, render: true, raw: true },
    { name: "entry inside a symlinked directory", link: "dir", path: "linkdir/x.txt", attrs, files: { "keep.txt": CONTENT.lf },
      setup: (root) => { mkdirSync(join(root, "real")); writeFileSync(join(root, "real", "x.txt"), CONTENT.lf); symlinkSync("real", join(root, "linkdir"), "dir"); },
      reason: "index-evidence-incomplete", clean: true, render: true, raw: true },
    { name: "incoming governed only by a staged attribute file", path: "new.txt", attrs, files: LF_FILE,
      setup: (root) => rmSync(join(root, ".gitattributes")),
      reason: "attr-evidence-incomplete", clean: true, render: true },
    { name: "tracked path whose attribute file only the index still holds", path: "file.txt", attrs, files: LF_FILE,
      setup: (root) => rmSync(join(root, ".gitattributes")), reason: null, clean: true, render: true },
    { name: "attribute file is a directory", path: "file.txt", attrs, files: LF_TWO_FILES,
      setup: (root) => { rmSync(join(root, ".gitattributes")); mkdirSync(join(root, ".gitattributes")); },
      reason: "attr-evidence-incomplete", clean: true },
    { name: "attribute file is a symlink", link: "file", path: "file.txt", attrs, files: LF_TWO_FILES,
      setup: (root) => { rmSync(join(root, ".gitattributes")); symlinkSync(join(root, "keep.txt"), join(root, ".gitattributes")); },
      reason: "attr-evidence-incomplete", clean: true },
    { name: "stage-0 object the source cannot read", path: "file.txt", files: LF_FILE,
      config: { autocrlf: "input", eol: "" }, setup: (root) => stage(root, "2".repeat(40), "file.txt"),
      reason: "object-unreadable", clean: true },
    { name: "stage-0 object under an auto rule", path: "file.txt", attrs: "*.txt text=auto\n", files: LF_FILE,
      setup: (root) => stage(root, "2".repeat(40), "file.txt"), reason: "object-unreadable", clean: true },
    { name: "incoming path governed by a filter", path: "sub/incoming.bin", attrs, files: { "keep.txt": CONTENT.lf },
      setup: (root) => { mkdirSync(join(root, "sub")); writeFileSync(join(root, "sub", ".gitattributes"), "*.bin filter=marker\n"); },
      reason: "conversion-managed", clean: true },
  ];
  // Link cases run last: a capability skip marks the whole test, so every
  // independent case must already have been asserted by then. Each kind the
  // matrix needs is probed exactly once, just before the first case that
  // plants that kind, and the kind is passed literally so the manifest's AST
  // drift guard binds this case to the gate; later cases of the same kind
  // reuse the one verdict instead of reporting the same skip again.
  let fileLinks: boolean | undefined;
  let dirLinks: boolean | undefined;
  for (const c of [...cases.filter((entry) => !entry.link), ...cases.filter((entry) => entry.link)]) {
    if (c.link === "file" && fileLinks === undefined) fileLinks = canCreateTestSymlink(t, "file");
    if (c.link === "dir" && dirLinks === undefined) dirLinks = canCreateTestSymlink(t, "dir");
    if ((c.link === "file" && !fileLinks) || (c.link === "dir" && !dirLinks)) continue;
    const src = source(t, { attrs: c.attrs, files: c.files, config: c.config });
    c.setup(src.root);
    const batch = openBatch(t, src);
    const { reason } = c;
    const bytes = raw(CONTENT.lf);
    const oid = store(src.root, bytes);
    if (c.clean) {
      const clean = await cleanOne(batch, c.path, bytes);
      assert.deepEqual({ name: c.name, reason: clean.reason, keptOid: clean.canonicalOid === null },
        { name: c.name, reason, keptOid: reason !== null });
    }
    if (c.render) {
      const rendered = await renderOne(batch, c.path, oid);
      assert.deepEqual([rendered.reason, rendered.out && readOut(rendered.out)],
        [reason, reason === null ? raw(CONTENT.crlf) : null], c.name);
    }
    if (c.raw) {
      const rawOnly = await renderOne(batch, c.path, oid, true);
      assert.deepEqual({ name: c.name, outOid: rawOnly.outOid, reason: rawOnly.reason }, { name: c.name, outOid: oid, reason: null });
      assert.deepEqual(readOut(rawOnly.out), bytes, c.name);
    }
  }
});

test("untracked, ignored, and info/attributes-governed names are answered as a real git add would", async (t) => {
  const cases: Array<{ name: string; attrs?: string; infoAttrs?: string; files?: Record<string, string>;
    setup?: (root: string) => void; path: string; oracleAttrs: string }> = [
    { name: "untracked", attrs: CRLF_RULE, files: { "keep.txt": CONTENT.lf },
      setup: (root) => writeFileSync(join(root, "new.txt"), CONTENT.lf), path: "new.txt",
      oracleAttrs: CRLF_RULE },
    { name: "ignored", attrs: "*.log text eol=crlf\n", files: { "keep.txt": CONTENT.lf },
      setup: (root) => { writeFileSync(join(root, ".gitignore"), "ignored.log\n"); writeFileSync(join(root, "ignored.log"), CONTENT.lf); },
      path: "ignored.log", oracleAttrs: "*.log text eol=crlf\n" },
    { name: "info/attributes", infoAttrs: "file.txt text eol=crlf\n", files: LF_FILE,
      path: "file.txt", oracleAttrs: "file.txt text eol=crlf\n" },
  ];
  for (const c of cases) {
    const src = source(t, { attrs: c.attrs, infoAttrs: c.infoAttrs, files: c.files });
    c.setup?.(src.root);
    const batch = openBatch(t, src);
    const clean = await cleanOne(batch, c.path, CONTENT.crlf);
    assert.deepEqual({ name: c.name, canonicalOid: clean.canonicalOid, reason: clean.reason },
      { name: c.name, canonicalOid: addedOids(t, c.oracleAttrs, { [c.path]: raw(CONTENT.crlf) }).get(c.path), reason: null });
  }
});

test("Git's own normalized attribute tokens are followed verbatim", async (t) => {
  for (const spelling of ["text=bogus", "text=auto eol=bogus", "text eol=native",
    "text eol=crlf bogus", "-text eol=crlf", "crlf"]) {
    const attrs = `*.txt ${spelling}\n`;
    const src = source(t, { attrs, files: { "file.txt": CONTENT.mixed } });
    const batch = openBatch(t, src);
    const clean = await cleanOne(batch, "file.txt", CONTENT.mixed);
    assert.deepEqual({ spelling, canonicalOid: clean.canonicalOid, reason: clean.reason },
      { spelling, canonicalOid: addedOids(t, attrs, { "f.txt": raw(CONTENT.mixed) }).get("f.txt"), reason: null });
    assert.deepEqual(readOut((await renderOne(batch, "file.txt", store(src.root, CONTENT.lf))).out),
      checkedOutBytes(t, attrs, { "f.txt": raw(CONTENT.lf) }, true).get("f.txt"), spelling);
  }
});



test("an info/attributes outside the worktree governs rendering", async (t) => {
  const root = tempDir(t, "sep-src");
  const gitDir = join(tempDir(t, "sep-git"), "gitdir");
  mkdirSync(gitDir, { recursive: true });
  assert.equal(git(root, ["init", "-q", "--template=", "--separate-git-dir", gitDir]).code, 0);
  writeFileSync(join(root, "file.txt"), CONTENT.lf);
  assert.equal(git(root, ["add", "-A"]).code, 0);
  mkdirSync(join(gitDir, "info"), { recursive: true });
  const infoFile = join(gitDir, "info", "attributes");
  writeFileSync(infoFile, "file.txt text eol=crlf\n");

  const batch = openBatch(t, { root, config: NO_EOL });
  const oid = store(root, CONTENT.lf);
  assert.deepEqual(readOut((await renderOne(batch, "file.txt", oid)).out), raw(CONTENT.crlf));
  writeFileSync(infoFile, "file.txt text eol=lf\n");
  assert.deepEqual(readOut((await renderOne(batch, "file.txt", oid)).out), raw(CONTENT.lf));
});

test("an incoming file absent from the source is checked out converted", async (t) => {
  const batch = openBatch(t, source(t, { attrs: CRLF_RULE, files: { "keep.txt": CONTENT.lf } }));
  const bytes = raw(CONTENT.lf);
  const oid = blobOid(bytes);
  const converted = await renderOne(batch, "new/dir/new.txt", oid);
  assert.deepEqual({ out: readOut(converted.out), reason: converted.reason },
    { out: checkedOutBytes(t, CRLF_RULE, { "f.txt": bytes }).get("f.txt")!, reason: null },
    "native checkout bytes for a name Git has never seen");
  assert.deepEqual(readOut((await renderOne(batch, "new/dir/new.txt", oid, true)).out), bytes);
  const clean = await cleanOne(batch, "new/dir/new.txt", CONTENT.mixed);
  assert.deepEqual({ canonicalOid: clean.canonicalOid, reason: clean.reason },
    { canonicalOid: addedOids(t, CRLF_RULE, { "f.txt": raw(CONTENT.mixed) }).get("f.txt"), reason: null });
});

test("an incoming name obeys an untracked nested attribute file and the non-EOL guards", async (t) => {
  const src = source(t, { attrs: CRLF_RULE, files: { "keep.txt": CONTENT.lf } });
  mkdirSync(join(src.root, "sub"));
  writeFileSync(join(src.root, "sub", ".gitattributes"), "*.txt text eol=lf\n*.bin filter=marker\n");
  git(src.root, ["config", "filter.marker.clean", "cat"]);
  git(src.root, ["config", "filter.marker.smudge", "cat"]);
  const batch = openBatch(t, src);
  const lf = store(src.root, CONTENT.lf);
  const [nested, filtered, root] = await batch.checkout(["sub/incoming.txt", "sub/incoming.bin", "keep.txt"]
    .map((path) => ({ path, oid: lf })));
  assert.deepEqual([readOut(nested!.out), filtered!.reason, filtered!.out, readOut(root!.out)],
    [raw(CONTENT.lf), "conversion-managed", null, raw(CONTENT.crlf)]);
  const oid = store(src.root, CONTENT.mixed);
  const rendered = await renderOne(batch, "sub/incoming.txt", oid);
  assert.deepEqual({ out: readOut(rendered.out), reason: rendered.reason, outOid: rendered.outOid },
    { out: raw(CONTENT.mixed), reason: null, outOid: oid }, "eol=lf leaves LF bytes alone");
});

test("an incoming name gets Git's own action, not a decoding of attribute values", async (t) => {
  // `check-attr` cannot express these actions: it prints bare `text` and literal
  // `text=set` identically (`set`) although Git converts them differently, and it
  // prints no action at all for the legacy `crlf=input` or for `-crlf eol=crlf`. So
  // the rule for a name Git has never heard of comes from Git's own resolution, and
  // both directions are compared against real Git over the same spellings.
  const attrs = ["in-text.txt text", "in-textset.txt text=set", "in-crlfinput.txt crlf=input",
    "in-nocrlf.txt -crlf eol=crlf"].join("\n") + "\n";
  const names = ["in-text.txt", "in-textset.txt", "in-crlfinput.txt", "in-nocrlf.txt"];
  const bytes = raw(CONTENT.crlf);
  const src = source(t, { attrs, files: { "keep.txt": CONTENT.lf } });
  const batch = openBatch(t, src);
  const results = await batch.canonical(names.map((path) => ({ path, bytes })));
  assert.ok(results.every((result) => result.reason === null && result.canonicalOid !== null),
    JSON.stringify(results.map((result) => result.reason)));
  const added = addedOids(t, attrs, Object.fromEntries(names.map((name) => [name, bytes])));
  assert.deepEqual(results.map((result) => result.canonicalOid), names.map((name) => added.get(name)!),
    "check-in equals a real git add of the same bytes under the same spelling");
  assert.notEqual(added.get("in-text.txt"), added.get("in-textset.txt"), "bare text converts and text=set does not");
  const oid = store(src.root, bytes);
  const rendered = await batch.checkout(names.map((path) => ({ path, oid })));
  reasons(rendered, null);
  const checkedOut = checkedOutBytes(t, attrs, Object.fromEntries(names.map((name) => [name, bytes])), true);
  assert.deepEqual(rendered.map((result) => readOut(result.out)), names.map((name) => checkedOut.get(name)!),
    "check-out equals a real git checkout of the same blob under the same spelling");
});



// ── paths that need no quoting ───────────────────────────────────────────────

test("spaces, glob metacharacters, and unicode are ordinary path characters", async (t) => {
  // The portable names here are all legal on NTFS, so this case runs natively on
  // the Windows lane too. NTFS can hold neither `*` nor `?`, so on Windows the
  // glob arm carries the ordinary meaning of real bracket metacharacters instead
  // of the impossible spelling; every name still travels as its own argv entry
  // or as a NUL-framed field.
  const globName = process.platform === "win32" ? "glob/[abc].txt" : "glob/[abc]*?.txt";
  const paths = ["we ird dir/file name.txt", globName, "brace/{a,b}.txt", "caret/^$&+.txt",
    "unicode/\u00E9\u2603.txt", "hash/#frag.txt", " space/ leading.txt"];
  // Git allows TAB and LF inside a name, so they are ordinary characters too.
  // TAB, LF, colon, and a literal backslash are Windows-invalid, so those four
  // names stay POSIX-only.
  if (process.platform !== "win32")
    paths.push("tab\tin\tname.txt", "new\nline.txt", ":(glob)literal.txt", "back\\slash.txt");
  const files: Record<string, Buffer> = Object.fromEntries(paths.map((path) => [path, raw(CONTENT.lf)]));
  const batch = openBatch(t, source(t, { attrs: CRLF_RULE, files }));
  const oid = blobOid(raw(CONTENT.lf));
  const rendered = await batch.checkout(paths.map((path) => ({ path, oid })));
  const expectedOut = checkedOutBytes(t, CRLF_RULE, { "f.txt": raw(CONTENT.lf) }).get("f.txt")!;
  assert.deepEqual(rendered.map((result) => [result.path, result.reason, readOut(result.out)]),
    paths.map((path) => [path, null, expectedOut]));
  const bytes = raw(CONTENT.crlf);
  const cleaned = await batch.canonical(paths.map((path) => ({ path, bytes })));
  const expected = addedOids(t, CRLF_RULE, { "f.txt": bytes }).get("f.txt")!;
  // CRLF in, LF stored: the id can only come from Git's conversion, never from
  // simply hashing the bytes that were handed over.
  assert.notEqual(expected, blobOid(bytes));
  assert.deepEqual(cleaned.map((result) => [result.path, result.reason, result.canonicalOid]),
    paths.map((path) => [path, null, expected]));
});

// ── configuration ────────────────────────────────────────────────────────────

test("ambient git configuration does not reach the conversion", async (t) => {
  const bytes = raw(CONTENT.crlf);
  const src = source(t, { files: LF_FILE });
  // The ambient environment claims input conversion; the caller says otherwise.
  process.env.GIT_CONFIG_GLOBAL = join(src.root, "ambient-config");
  t.after(() => delete process.env.GIT_CONFIG_GLOBAL);
  writeFileSync(process.env.GIT_CONFIG_GLOBAL!, "[core]\n\tautocrlf = input\n");
  const clean = await cleanOne(openBatch(t, src), "file.txt", bytes);
  assert.deepEqual({ canonicalOid: clean.canonicalOid, reason: clean.reason },
    { canonicalOid: blobOid(bytes), reason: null }, "the passed configuration decides, not the ambient one");
  assert.notEqual(addedOids(t, "", { "f.txt": bytes }, { autocrlf: "input", eol: "" }).get("f.txt"), blobOid(bytes));
});

test("only the answers that depend on core.autocrlf and core.eol decline when they are unestablished", async (t) => {
  // A rule that names an explicit `eol` needs neither setting; a bare `text`, an
  // auto mode, or no rule at all does, and an unusable value then declines only
  // the direction that would have consulted it.
  const cases: Array<[string, string, CheckoutEolConfig, EolDeclineReason | null, EolDeclineReason | null]> = [
    ["no rule, garbage autocrlf", "*.other text\n", { autocrlf: "maybe", eol: "" }, "config-untrusted", "config-untrusted"],
    ["bare text, garbage eol", "*.txt text\n", { autocrlf: "", eol: "crunchy" }, null, "config-untrusted"],
    ["text=auto, garbage eol", "*.txt text=auto\n", { autocrlf: "", eol: "sideways" }, null, "config-untrusted"],
    ["explicit eol=crlf, garbage everything", CRLF_RULE, { autocrlf: "maybe", eol: "crunchy" }, null, null],
  ];
  for (const [name, attrs, config, cleanReason, renderReason] of cases) {
    const src = source(t, { attrs, files: LF_FILE, config: { autocrlf: "false", eol: "lf" } });
    const batch = openBatch(t, { root: src.root, config });
    const clean = await cleanOne(batch, "file.txt", CONTENT.lf);
    assert.equal(clean.reason, cleanReason, `${name} (check-in)`);
    if (cleanReason === null) {
      assert.equal(clean.canonicalOid, addedOids(t, attrs, { "f.txt": raw(CONTENT.lf) }).get("f.txt"), name);
    } else assert.equal(clean.canonicalOid, null, name);
    const rendered = await renderOne(batch, "file.txt", blobOid(raw(CONTENT.lf)));
    assert.equal(rendered.reason, renderReason, `${name} (check-out)`);
    if (renderReason === null) assert.deepEqual(readOut(rendered.out), raw("one\r\ntwo\r\n"), name);
    else assert.equal(rendered.out, null, name);
  }
});

test("each conversion re-probes effective worktree and index attributes", async (t) => {
  const moves: Array<{ name: string; path: string; files: Record<string, string>; rule: string;
    change: (root: string) => void; prepare?: (root: string) => void; indexFixed?: boolean }> = [
    { name: "unstaged worktree edit", path: "file.txt", files: LF_FILE, rule: "text",
      change: (root) => writeFileSync(join(root, ".gitattributes"), "*.txt text\n"), indexFixed: true },
    { name: "untracked nested file", path: "sub/f.txt", files: { "sub/f.txt": CONTENT.lf }, rule: "text eol=lf",
      change: (root) => writeFileSync(join(root, "sub", ".gitattributes"), "*.txt text eol=lf\n") },
    { name: "deleted attribute file", path: "file.txt", files: LF_FILE, rule: "text eol=crlf",
      change: (root) => rmSync(join(root, ".gitattributes")) },
    { name: "staged attribute blob", path: "file.txt", files: LF_FILE, rule: "text",
      prepare: (root) => rmSync(join(root, ".gitattributes")),
      change: (root) => stage(root, git(root, ["hash-object", "-w", "--stdin"], raw("*.txt text\n")).stdout.trim(), ".gitattributes") },
  ];
  for (const move of moves) {
    const src = source(t, { attrs: CRLF_RULE, files: move.files, config: { eol: "lf" } });
    move.prepare?.(src.root);
    const stagedBefore = git(src.root, ["ls-files", "-s", "--", ".gitattributes"]).stdout;
    const batch = openBatch(t, src);
    const oid = store(src.root, CONTENT.lf);
    assert.deepEqual(readOut((await renderOne(batch, move.path, oid)).out), raw(CONTENT.crlf), move.name);
    move.change(src.root);
    if (move.indexFixed) {
      assert.equal(git(src.root, ["ls-files", "-s", "--", ".gitattributes"]).stdout, stagedBefore,
        "the index entry never moved; only the worktree file did");
    }
    const bytes = raw(CONTENT.lf);
    assert.equal((await cleanOne(batch, move.path, bytes)).canonicalOid, oid, move.name);
    assert.deepEqual(readOut((await renderOne(batch, move.path, oid)).out),
      move.rule === "text eol=crlf" ? raw(CONTENT.crlf) : bytes, move.name);
  }
});

test("an attribute fallback Git cannot read declines the paths it governs", async (t) => {
  const src = source(t, { attrs: CRLF_RULE, files: LF_FILE });
  const missing = blobOid(raw("nothing stores these bytes\n"));
  assert.equal(git(src.root, ["update-index", "-z", "--index-info"], raw(`100644 ${missing}\t.gitattributes\0`)).code, 0);
  const batch = openBatch(t, src);
  const oid = blobOid(raw(CONTENT.lf));
  for (const hasWorktreeCopy of [true, false]) {
    if (!hasWorktreeCopy) rmSync(join(src.root, ".gitattributes"));
    const clean = await cleanOne(batch, "file.txt", CONTENT.crlf);
    assert.deepEqual({ canonicalOid: clean.canonicalOid, reason: clean.reason },
      { canonicalOid: null, reason: "attr-evidence-incomplete" }, `worktree copy: ${hasWorktreeCopy}`);
    const [rendered, rawOnly] = await batch.checkout([{ path: "file.txt", oid }, { path: "file.txt", oid, rawOnly: true }]);
    assert.ok(rendered !== undefined && rawOnly !== undefined);
    assert.deepEqual({ out: rendered.out, reason: rendered.reason },
      { out: null, reason: "attr-evidence-incomplete" }, `worktree copy: ${hasWorktreeCopy}`);
    assert.equal(rawOnly.outOid, oid, "the inert rendering still verifies its own bytes");
  }
});

/** Put a landing's own attribute bytes where only that landing's store can read them. */
/** A source whose configured `core.attributesFile` is the `.gitattributes` a
 *  landing replaces: the staged copy says `text`, the worktree copy still
 *  carries the `text eol=crlf` rule being replaced, and `core.eol=lf` makes the
 *  two answers differ byte for byte. */
function configuredAttrSource(t: TestContext): Source {
  const src = source(t, { attrs: "*.txt text\n", files: LF_FILE, config: { eol: "lf" } });
  assert.equal(git(src.root, ["config", "core.attributesFile", ".gitattributes"]).code, 0);
  writeFileSync(join(src.root, ".gitattributes"), "*.txt text eol=crlf\n");
  return src;
}

function incomingAttr(t: TestContext, text: string): { readonly alternates: readonly string[]; readonly oid: string } {
  const root = tempDir(t, "incoming");
  git(root, ["init", "-q", "--template=", "--initial-branch=main"]);
  return { alternates: [join(root, ".git", "objects")], oid: store(root, text) };
}

test("a declared attribute install renders with the rule it installs, over the source's own files", async (t) => {
  // The transaction rewrites the root `.gitattributes` only. Everything else
  // the source itself decided — an untracked nested rule file, the repository's
  // info/attributes — keeps its own precedence over the installed rule, exactly
  // as Git reads them once the landing has written the file.
  const src = source(t, {
    attrs: "*.txt text eol=lf\n",
    files: { "sub/file.txt": CONTENT.lf, "sub/keep.txt": CONTENT.lf },
    infoAttrs: "info.txt text eol=lf\n",
  });
  writeFileSync(join(src.root, "sub", ".gitattributes"), "keep.txt text eol=lf\n");
  const wave = incomingAttr(t, "*.txt text eol=crlf\n");
  const batch = createLandingEolBatch({ sourceRoot: src.root, config: src.config, alternates: wave.alternates,
    attrChanges: [{ path: ".gitattributes", oid: wave.oid }] });
  t.after(() => batch.close());
  const oid = store(src.root, CONTENT.lf);
  const [installed, untouched, fromInfo, inert] = await batch.checkout([
    { path: "sub/file.txt", oid }, { path: "sub/keep.txt", oid }, { path: "info.txt", oid },
    { path: "sub/file.txt", oid, rawOnly: true },
  ]);
  const rendered = [installed!, untouched!, fromInfo!, inert!];
  reasons(rendered, null, JSON.stringify(rendered.map((result) => result.reason)));
  assert.deepEqual(readOut(installed!.out),
    checkedOutBytes(t, "*.txt text eol=crlf\n", { "f.txt": raw(CONTENT.lf) }).get("f.txt")!,
    "the installed rule, not the one still on disk, is Git's own answer");
  assert.deepEqual(readOut(untouched!.out), raw(CONTENT.lf), "a deeper source rule the landing never touches still governs");
  assert.deepEqual(readOut(fromInfo!.out), raw(CONTENT.lf), "info/attributes outranks the installed root rule");
  assert.deepEqual(readOut(inert!.out), raw(CONTENT.lf), "the raw companion is the stored blob itself");
});

test("a declared attribute deletion leaves the staged copy in force, as Git does once the file goes", async (t) => {
  const src = source(t, { attrs: "*.txt text eol=crlf\n", files: LF_FILE });
  // An unstaged source edit: while the worktree copy is there, it governs.
  writeFileSync(join(src.root, ".gitattributes"), "*.txt text eol=lf\n");
  const oid = store(src.root, CONTENT.lf);
  const plain = openBatch(t, src);
  assert.deepEqual(readOut((await renderOne(plain, "file.txt", oid)).out), raw(CONTENT.lf),
    "the worktree copy in force today still answers LF");
  const batch = createLandingEolBatch({ sourceRoot: src.root, config: src.config,
    attrChanges: [{ path: ".gitattributes", oid: null }] });
  t.after(() => batch.close());
  assert.deepEqual(readOut((await renderOne(batch, "file.txt", oid)).out), raw(CONTENT.crlf),
    "with that copy removed, Git falls back to the staged rules");
});

test("an incoming path under a staged-only attribute file is checked out converted", async (t) => {
  // Neither file exists in the source at all, and the `.gitattributes` governing
  // them survives only in the index — which is exactly the state this
  // transaction leaves behind, because it deletes the worktree copy. One
  // rendering needs both lookups at once: Git's placeholder overlay to answer
  // for names it has never seen, and the staged rule copy that governs them
  // afterwards. The nested name is the sharper half: checked against Git,
  // `ls-files --eol` skips an index-only rule file for a path in a subdirectory
  // that `check-attr` and a real checkout both apply, so the view carries the
  // staged bytes rather than relying on that fallback.
  const src = source(t, { attrs: CRLF_RULE, files: { "keep.txt": CONTENT.lf } });
  rmSync(join(src.root, ".gitattributes"));
  const batch = createLandingEolBatch({ sourceRoot: src.root, config: src.config,
    attrChanges: [{ path: ".gitattributes", oid: null }] });
  t.after(() => batch.close());
  const bytes = raw(CONTENT.lf);
  const oid = blobOid(bytes);
  const [shallow, nested, inert] = await batch.checkout([
    { path: "new.txt", oid }, { path: "new/dir/new.txt", oid }, { path: "new.txt", oid, rawOnly: true },
  ]);
  const converted = checkedOutBytes(t, CRLF_RULE, { "f.txt": bytes }).get("f.txt")!;
  assert.deepEqual({ out: readOut(shallow!.out), reason: shallow!.reason }, { out: converted, reason: null },
    "the staged copy keeps governing a shallow name Git has never seen");
  assert.deepEqual({ out: readOut(nested!.out), reason: nested!.reason }, { out: converted, reason: null },
    "the staged copy governs a nested incoming name just the same");
  assert.deepEqual(readOut(inert!.out), bytes, "the raw companion stays the stored blob itself");
});

test("a configured attributes file the landing installs is read from the shadow", async (t) => {
  // `core.attributesFile` names the very `.gitattributes` this landing replaces.
  // Without re-binding that layer, the shadow reads the incoming copy as a
  // directory rule and the stale source copy as the global rule on top of it,
  // so a replaced `text eol=crlf` survives at the highest precedence and the
  // landing writes CRLF that neither installed layer asks for.
  const src = configuredAttrSource(t);
  const wave = incomingAttr(t, "*.txt text\n");
  const batch = createLandingEolBatch({ sourceRoot: src.root, config: src.config, alternates: wave.alternates,
    attrChanges: [{ path: ".gitattributes", oid: wave.oid }] });
  t.after(() => batch.close());
  const rendered = await renderOne(batch, "file.txt", store(src.root, CONTENT.lf));
  assert.deepEqual({ out: readOut(rendered.out), reason: rendered.reason },
    { out: raw(CONTENT.lf), reason: null },
    "the installed copy answers the global layer, not the rule being replaced");
});

test("a configured attributes file the landing deletes answers from nowhere", async (t) => {
  // The staged `text` copy remains a directory-layer fallback, but Git uses no
  // index fallback for `core.attributesFile`: the deleted global layer must be
  // absent, not the old worktree copy and not the staged copy promoted upward.
  const src = configuredAttrSource(t);
  const batch = createLandingEolBatch({ sourceRoot: src.root, config: src.config,
    attrChanges: [{ path: ".gitattributes", oid: null }] });
  t.after(() => batch.close());
  const rendered = await renderOne(batch, "file.txt", store(src.root, CONTENT.lf));
  assert.deepEqual({ out: readOut(rendered.out), reason: rendered.reason },
    { out: raw(CONTENT.lf), reason: null },
    "the deleted global layer leaves only the staged directory rule");
});

test("a captured untracked file renders with the installed rule too", async (t) => {
  // The captured base can carry untracked content, and a clean edit can land on
  // it. The source listing knows that name; the attributes-only shadow does not
  // hold it, so it needs the placeholder as well — otherwise the proven
  // checkout bytes silently degrade to the stored blob's raw ones.
  const src = source(t, { attrs: "*.txt text eol=lf\n", files: LF_FILE });
  writeFileSync(join(src.root, "new.txt"), CONTENT.lf); // untracked, and captured
  const wave = incomingAttr(t, CRLF_RULE);
  const batch = createLandingEolBatch({ sourceRoot: src.root, config: src.config, alternates: wave.alternates,
    attrChanges: [{ path: ".gitattributes", oid: wave.oid }] });
  t.after(() => batch.close());
  const bytes = raw(CONTENT.lf);
  const oid = store(src.root, CONTENT.lf);
  const [rendered, inert] = await batch.checkout([
    { path: "new.txt", oid }, { path: "new.txt", oid, rawOnly: true },
  ]);
  assert.deepEqual({ out: readOut(rendered!.out), reason: rendered!.reason },
    { out: raw(CONTENT.crlf), reason: null },
    "an existing untracked name gets the installed rule's checkout bytes");
  assert.deepEqual(readOut(inert!.out), bytes, "the raw companion stays the stored blob itself");
});

test("a staged-only rule above an installed nested rule still governs", async (t) => {
  // The root rule file survives only in the index while the same transaction
  // installs a nested one. Deeper files win per attribute, not per file: the
  // nested `text` sets `text`, and the root's `eol=crlf` still answers, so the
  // bytes are CRLF — not the LF that `text` beside `core.eol=lf` would give.
  // The oracle is a real `git checkout` of the same two-file arrangement.
  const oracle = source(t, { attrs: CRLF_RULE, files: { "sub/new.txt": CONTENT.lf }, config: { eol: "lf" } });
  mkdirSync(join(oracle.root, "sub"), { recursive: true });
  writeFileSync(join(oracle.root, "sub", ".gitattributes"), "*.txt text\n");
  assert.equal(git(oracle.root, ["add", "-A"]).code, 0);
  rmSync(join(oracle.root, ".gitattributes"));
  rmSync(join(oracle.root, "sub", "new.txt"));
  assert.equal(git(oracle.root, ["checkout", "--", "sub/new.txt"]).code, 0);
  const converted = readFileSync(join(oracle.root, "sub", "new.txt"));

  const src = source(t, { attrs: CRLF_RULE, files: { "keep.txt": CONTENT.lf }, config: { eol: "lf" } });
  rmSync(join(src.root, ".gitattributes")); // untouched: staged-only
  const wave = incomingAttr(t, "*.txt text\n");
  const batch = createLandingEolBatch({ sourceRoot: src.root, config: src.config, alternates: wave.alternates,
    attrChanges: [{ path: "sub/.gitattributes", oid: wave.oid }] });
  t.after(() => batch.close());
  const rendered = await renderOne(batch, "sub/new.txt", blobOid(raw(CONTENT.lf)));
  assert.deepEqual({ out: readOut(rendered.out), reason: rendered.reason }, { out: converted, reason: null },
    "the carried staged fallback outranks the nested rule alone");
  assert.deepEqual(readOut(rendered.out), raw(CONTENT.crlf), "the expected bytes are CRLF, not core.eol=lf");
});

test("an untouched empty rule file is a verified file, not an absence", async (t) => {
  // An empty `.gitattributes` is a valid governing file: it says nothing, which
  // is a different claim from a staged copy sitting behind it unread. Losing it
  // would drop that staged copy's precedence and fall a clean nested edit back
  // to raw bytes.
  const src = source(t, { attrs: "", files: { "sub/file.txt": CONTENT.lf } });
  const wave = incomingAttr(t, "*.txt text eol=crlf\n");
  const batch = createLandingEolBatch({ sourceRoot: src.root, config: src.config, alternates: wave.alternates,
    attrChanges: [{ path: "sub/.gitattributes", oid: wave.oid }] });
  t.after(() => batch.close());
  const oid = store(src.root, CONTENT.lf);
  const rendered = await renderOne(batch, "sub/file.txt", oid);
  assert.deepEqual({ out: readOut(rendered.out), reason: rendered.reason },
    { out: raw(CONTENT.crlf), reason: null }, "the empty root file does not refuse the view");
});

test("a relative Git index override keeps the viewed probes on the source index", async (t) => {
  // The batch stamps the index the source's own `--git-path index` names. Only
  // the worktree moves into the shadow, so a relative override must be re-anchored
  // there: otherwise the viewed listing answers from an empty index and a clean
  // edit under the installed rule silently keeps its raw bytes.
  const src = source(t, { attrs: "*.txt text eol=lf\n", files: LF_FILE });
  writeFileSync(join(src.root, "alt-index"), readFileSync(join(src.root, ".git", "index")));
  const previous = process.env.GIT_INDEX_FILE;
  process.env.GIT_INDEX_FILE = "alt-index";
  t.after(() => {
    if (previous === undefined) delete process.env.GIT_INDEX_FILE;
    else process.env.GIT_INDEX_FILE = previous;
  });
  const wave = incomingAttr(t, CRLF_RULE);
  const batch = createLandingEolBatch({ sourceRoot: src.root, config: src.config, alternates: wave.alternates,
    attrChanges: [{ path: ".gitattributes", oid: wave.oid }] });
  t.after(() => batch.close());
  const oid = store(src.root, CONTENT.lf);
  assert.deepEqual(readOut((await renderOne(batch, "file.txt", oid)).out), raw(CONTENT.crlf),
    "the installed rule still answers through the relative alternate index");
});

test("a relative core.attributesFile still gates the viewed probes", async (t) => {
  // A relative `core.attributesFile` resolves against the current worktree, so
  // inside the shadow it would name nothing: the non-EOL exclusions it carries
  // would vanish from the final probes even though the source still obeys them.
  // The source's own setting is carried in as an absolute override instead.
  const src = source(t, { attrs: "*.txt text eol=lf\n", files: LF_FILE });
  writeFileSync(join(src.root, "extra-attrs"), "*.txt filter=marker\n");
  assert.equal(git(src.root, ["config", "core.attributesFile", "extra-attrs"]).code, 0);
  const wave = incomingAttr(t, CRLF_RULE);
  const batch = createLandingEolBatch({ sourceRoot: src.root, config: src.config, alternates: wave.alternates,
    attrChanges: [{ path: ".gitattributes", oid: wave.oid }] });
  t.after(() => batch.close());
  const rendered = await renderOne(batch, "file.txt", store(src.root, CONTENT.lf));
  assert.deepEqual({ out: rendered.out, reason: rendered.reason },
    { out: null, reason: "conversion-managed" },
    "the filter attribute from the relative attributes file still declines conversion");
});

test("an unreadable rule file outside the installed rule's subtree stays out of it", async (t) => {
  if (!canCreateTestSymlink(t, "file")) return;
  // The only declared change is `sub/.gitattributes`. A rule file the probe
  // cannot read under `other/` governs only `other/`: it must not reach into
  // the view for a clean edit under `sub/`, which used to lose its installed
  // rule because one batch asked for one shared view.
  const src = source(t, { attrs: "*.txt text eol=lf\n",
    files: { "sub/file.txt": CONTENT.lf, "other/file.txt": CONTENT.lf, "sub/.gitattributes": "*.txt text eol=lf\n" } });
  mkdirSync(join(src.root, "other"), { recursive: true });
  symlinkSync(join(src.root, "nowhere"), join(src.root, "other", ".gitattributes"));
  const wave = incomingAttr(t, "*.txt text eol=crlf\n");
  const batch = createLandingEolBatch({ sourceRoot: src.root, config: src.config, alternates: wave.alternates,
    attrChanges: [{ path: "sub/.gitattributes", oid: wave.oid }] });
  t.after(() => batch.close());
  const oid = store(src.root, CONTENT.lf);
  const [underSub, underOther] = await batch.checkout([{ path: "sub/file.txt", oid }, { path: "other/file.txt", oid }]);
  assert.deepEqual(readOut(underSub!.out), raw(CONTENT.crlf),
    "the installed rule still renders the subtree it governs");
  assert.deepEqual({ out: underOther!.out, reason: underOther!.reason },
    { out: null, reason: "attr-evidence-incomplete" }, "the unreadable file still governs only its own subtree");
});

test("an attribute change whose blob cannot be read never lends a rule to a rendering", async (t) => {
  // An install Git cannot read is not an absent attribute file: the final rule
  // is unknown, so the path keeps its raw bytes instead of a guessed rule.
  const src = source(t, { attrs: "*.txt text eol=crlf\n", files: LF_FILE });
  const missing = blobOid(raw("nothing stores these bytes\n"));
  const batch = createLandingEolBatch({ sourceRoot: src.root, config: src.config,
    attrChanges: [{ path: ".gitattributes", oid: missing }] });
  t.after(() => batch.close());
  const oid = blobOid(raw(CONTENT.lf));
  const [rendered, inert] = await batch.checkout([{ path: "file.txt", oid }, { path: "file.txt", oid, rawOnly: true }]);
  assert.deepEqual({ out: rendered!.out, reason: rendered!.reason },
    { out: null, reason: "attr-evidence-incomplete" }, "an unreadable install is unknown, not absent");
  assert.equal(inert!.outOid, oid, "the raw companion still verifies its own bytes");
});

test("a replacement ref splits the two object views, so conversion declines", async (t) => {
  // A stage-0 id does not identify the same content in both views: the source honors
  // `git replace`, while the scratch repository — which shares only blob storage
  // through an object alternate, never refs — reads the original. Native Git's auto
  // content guard consults the replacement and preserves carriage returns; a scratch
  // conversion would report the normalized id instead.
  const build = (): Source & { lf: string; crlf: string } => {
    const src = source(t, { attrs: "*.txt text=auto\n", files: LF_FILE });
    const lf = git(src.root, ["rev-parse", ":file.txt"]).stdout.trim();
    const crlf = store(src.root, CONTENT.crlf);
    assert.equal(git(src.root, ["replace", lf, crlf]).code, 0);
    assert.notEqual(git(src.root, ["replace", "--list"]).stdout.trim(), "");
    return { ...src, lf, crlf };
  };
  const native = build();
  writeFileSync(join(native.root, "file.txt"), CONTENT.crlf);
  assert.equal(git(native.root, ["add", "--", "file.txt"]).code, 0);
  assert.equal(storedOids(native.root, ["file.txt"]).get("file.txt"), native.crlf,
    "a real git add consults the replacement and keeps the carriage returns");

  const src = build();
  const batch = openBatch(t, src);
  const clean = await cleanOne(batch, "file.txt", CONTENT.crlf);
  assert.deepEqual({ canonicalOid: clean.canonicalOid, reason: clean.reason },
    { canonicalOid: null, reason: "index-evidence-incomplete" },
    "the scratch answer would have been the normalized id, not native Git's");
  const [converted, rawOnly] = await batch.checkout([{ path: "file.txt", oid: src.lf }, { path: "file.txt", oid: src.lf, rawOnly: true }]);
  assert.ok(converted !== undefined && rawOnly !== undefined);
  assert.deepEqual({ out: converted.out, reason: converted.reason }, { out: null, reason: "index-evidence-incomplete" });
  assert.deepEqual({ out: readOut(rawOnly.out), outOid: rawOnly.outOid, reason: rawOnly.reason },
    { out: raw(CONTENT.lf), outOid: src.lf, reason: null }, "raw renderings read the object they verify");
});


function snapshot(root: string): string {
  const lines: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) lines.push(`${relative(root, path)}:${statSync(path).size}:${statSync(path).mtimeMs}`);
    }
  };
  walk(join(root, ".git"));
  return lines.sort().join("\n");
}

/** One full pass of every read, through a batch this helper disposes. */
async function exercise(src: Source, staged: string): Promise<void> {
  const batch = createLandingEolBatch({ sourceRoot: src.root, config: src.config });
  try {
    const bytes = raw(CONTENT.mixed);
    // `staged` is a blob the source really stores, so a converted, an inert, and an
    // incoming rendering all have to produce an output rather than decline unnoticed.
    await batch.canonical([{ path: "a.txt", bytes }, { path: "dir/b.txt", bytes }, { path: "untracked.txt", bytes }]);
    const [converted, rawOnly, incoming] = await batch.checkout([
      { path: "a.txt", oid: staged }, { path: "a.txt", oid: staged, rawOnly: true }, { path: "new.txt", oid: staged },
    ]);
    assert.ok(converted !== undefined && rawOnly !== undefined && incoming !== undefined);
    assert.ok([converted.out, rawOnly.out, incoming.out].every((out) => out !== null && existsSync(out)),
      "a converted, an inert, and an incoming rendering all produced output");
  } finally {
    await batch.close();
  }
}

test("the source repository is never written, even with tracing and fsmonitor", async (t) => {
  // Test both configured and environment-supplied side effects of read-only Git.
  const src = source(t, { attrs: CRLF_RULE, files: { "a.txt": CONTENT.lf, "dir/b.txt": CONTENT.lf } });
  const staged = storedOids(src.root, ["a.txt"]).get("a.txt")!;
  const marker = join(tempDir(t, "fsmon"), "fsmonitor-ran");
  const hook = join(tempDir(t, "fsmon"), "fsmonitor.sh");
  // Git for Windows runs this hook through its own sh, where a raw backslash
  // target is eaten as an escape: spell the touch target with Git slashes and
  // single-quote it, so no shell expansion reaches the path and the marker
  // lands — or provably does not — on every host.
  writeFileSync(hook, `#!/bin/sh\ntouch ${shQuote(toGitPath(marker))}\nexit 0\n`, { mode: 0o755 });
  git(src.root, ["config", "core.fsmonitor", hook]);
  git(src.root, ["config", "core.untrackedCache", "true"]);
  const globalConfig = join(tempDir(t, "fsmon"), "global-config");
  // Git for Windows parses this config itself, where the host's backslash
  // spelling of the same target does not survive: Git slash naming names the
  // identical file on every host, and nothing about Git's own output changes.
  writeFileSync(globalConfig, `[trace2]\n\teventTarget = parent\n\teventBasename = ${toGitPath(src.root)}/.git/configured-trace2`
    + `\n\tperfTarget = parent\n\tperfBasename = ${toGitPath(src.root)}/.git/configured-trace2-perf\n`);
  const traced = ["GIT_TRACE", "GIT_TRACE2", "GIT_TRACE2_EVENT", "GIT_TRACE2_PERF", "GIT_ATTR_TRACE"];
  const previous = [process.env.GIT_CONFIG_GLOBAL, process.env.GIT_CONFIG_PARAMETERS];
  for (const key of traced) process.env[key] = key === "GIT_ATTR_TRACE" ? "1" : join(src.root, ".git", `${key.toLowerCase()}.log`);
  process.env.GIT_CONFIG_GLOBAL = globalConfig;
  process.env.GIT_CONFIG_PARAMETERS = `'core.fsmonitor=${hook}' 'core.untrackedCache=true'`;
  const restore = (): void => {
    for (const key of traced) delete process.env[key];
    const [global, parameters] = previous;
    for (const [key, value] of [["GIT_CONFIG_GLOBAL", global], ["GIT_CONFIG_PARAMETERS", parameters]] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  t.after(restore);

  const before = snapshot(src.root);
  try {
    await exercise(src, staged);
  } finally {
    restore();
  }
  assert.equal(snapshot(src.root), before);
  assert.equal(existsSync(marker), false, "no fsmonitor daemon was consulted");

});

test("outputs live until close and the scratch tree is removed", async (t) => {
  const src = source(t, { attrs: CRLF_RULE, files: LF_FILE });
  const batch = createLandingEolBatch({ sourceRoot: src.root, config: src.config });
  const oid = blobOid(raw(CONTENT.lf));
  const [converted, rawOnly] = await batch.checkout([{ path: "file.txt", oid }, { path: "file.txt", oid, rawOnly: true }]);
  assert.ok(converted !== undefined && rawOnly !== undefined);
  const outputs = [converted.out, rawOnly.out];
  assert.ok(outputs.every((out) => out !== null && existsSync(out)));
  const scratchRoot = dirname(converted.out!);
  assert.ok(!relative(tmpdir(), scratchRoot).startsWith(".."), "scratch lives in the temporary directory");
  assert.ok(relative(src.root, scratchRoot).startsWith(".."), "scratch is outside the source checkout");
  await batch.close();
  assert.ok(outputs.every((out) => out !== null && !existsSync(out)));
  assert.equal(existsSync(scratchRoot), false, "the scratch repository is removed");
  await assert.rejects(() => batch.checkout([{ path: "file.txt", oid }]), /closed/);
  await batch.close();
});

test("closing cancels queued work, spawns nothing afterwards, and disposes once", async (t) => {
  const files = Object.fromEntries(Array.from({ length: 40 }, (unused, index) => [`dir/f-${index}.txt`, raw(CONTENT.lf)]));
  const paths = Object.keys(files);
  const src = source(t, { attrs: CRLF_RULE, files });
  const batch = createLandingEolBatch({ sourceRoot: src.root, config: src.config });
  // One batch renders first so the scratch tree's location is known; two more are
  // still queued when disposal begins.
  const [rendered] = await batch.checkout([{ path: paths[0]!, oid: blobOid(raw(CONTENT.lf)) }]);
  assert.ok(rendered !== undefined && rendered.out !== null);
  const scratchRoot = dirname(rendered.out);
  const first = batch.canonical(paths.map((path) => ({ path, bytes: raw(CONTENT.mixed) })));
  const second = batch.canonical(paths.map((path) => ({ path, bytes: raw(CONTENT.crlf) })));
  const closing = batch.close();
  await Promise.all([closing, batch.close()]);
  const [early, late] = await Promise.all([first, second]);
  assert.deepEqual([early.length, late.length], [paths.length, paths.length]);
  // Whatever had already started finished; nothing that had not may spawn again.
  assert.ok(late.every((result) => result.canonicalOid === null && result.reason !== null),
    JSON.stringify(late.map((result) => result.reason).filter((reason) => reason === null)));
  assert.equal(existsSync(scratchRoot), false, "disposal waited for the queued work, then removed the scratch tree");
  await assert.rejects(() => batch.canonical([{ path: paths[0]!, bytes: raw(CONTENT.lf) }]), /closed/);
});

test("an unusable source root declines instead of throwing, even with input pending", async (t) => {
  const batch = createLandingEolBatch({ sourceRoot: join(tempDir(t, "gone"), "not-a-repo"), config: NO_EOL });
  t.after(() => batch.close());
  // The probe dies at startup while its standard input is still being written; that
  // is a declined batch, never an unhandled stream error on the host.
  const names = Array.from({ length: 250 }, (unused, index) => `deep/${"p".repeat(120)}-${index}/file.txt`);
  assert.ok((await batch.canonical(names.map((path) => ({ path, bytes: raw(CONTENT.lf) }))))
    .every((result) => result.canonicalOid === null && result.reason !== null));
  assert.equal((await cleanOne(batch, "file.txt", CONTENT.lf)).canonicalOid, null);
});

/**
 * Record the helper's `git` spawns so a test can see how many processes the
 * helper spawned and how large each argument vector was. `delayOn` holds a
 * matching command open, so disposal can start while it is still in flight,
 * and `beforeEol` (POSIX shim) or `beforeEolSync` (Windows seam) changes the
 * fixture just before a matching stage probe runs.
 *
 * On POSIX the recorder is the original shell shim: a recording `git` script
 * ahead of the real one on `PATH`. Windows has no `which` or `/bin/sh` to
 * build that script from, so the same recording is taken by a scoped,
 * Git-only replacement of the `spawn` property on the shared CommonJS
 * `node:child_process` module object, which the batch reads afresh on every
 * call: non-Git spawns pass through untouched, every Git command line is
 * logged in the shim's own byte-count format, the typed callback mutates the
 * fixture synchronously in the probe's real cwd before the exact stage probe
 * is delegated unchanged, a delayed command is forwarded after its sleep by
 * a real host Node child that runs the real Git on inherited stdio and exits
 * with its status, and `stop` (also armed as a teardown) restores the
 * original property and then proves the seam did its work: every command the
 * delay matched produced a real child that spawned and closed without a
 * spawn error, and every matching stage probe ran the typed callback to
 * completion — so a lost child or a failed mutation cannot hide inside the
 * probe refusal it would cause.
 */
function instrumentGit(t: TestContext, options: {
  delayOn?: string;
  delayMs?: number;
  /** POSIX shim: a shell fragment run just before a matching probe is exec'd. */
  beforeEol?: string;
  /** Windows seam: the same mutation typed, run in the probe's real cwd; a
   *  throw fails that probe instead of running Git, like the shim's `|| exit 1`.
   *  `stop` proves it was invoked and completed for every matching probe, so a
   *  failed mutation cannot disappear into the expected refusal. */
  beforeEolSync?: (cwd: string) => void;
} = {}): { log: string; stop: () => void } {
  const dir = tempDir(t, "gitshim");
  const log = join(dir, "calls.log");
  return process.platform === "win32" ? spawnSeam(t, dir, log, options) : shellShim(dir, log, options);
}

/** The original POSIX recorder: a recording `git` script ahead of the real one. */
function shellShim(dir: string, log: string,
  options: { delayOn?: string; delayMs?: number; beforeEol?: string }): { log: string; stop: () => void } {
  const real = spawnSync("which", ["git"], { encoding: "utf8" }).stdout.trim();
  assert.ok(real !== "", "no git on PATH to wrap");
  const delay = options.delayOn === undefined ? ""
    : `case "$*" in *${options.delayOn}*) sleep ${((options.delayMs ?? 1000) / 1000).toFixed(2)} </dev/null >/dev/null 2>/dev/null;; esac\n`;
  writeFileSync(join(dir, "git"),
    `#!/bin/sh\nprintf '%s|%s\\n' "$(printf '%s ' "$@" | wc -c)" "$*" >> ${log}\n${delay}${options.beforeEol ?? ""}exec ${real} "$@"\n`,
    { mode: 0o755 });
  const previous = process.env.PATH;
  process.env.PATH = `${dir}:${previous}`;
  return { log, stop: () => { process.env.PATH = previous; } };
}

/** A `spawn` reference loose enough to forward any caller's argument shape. */
type LooseSpawn = (command: unknown, ...rest: unknown[]) => ChildProcess;

/** True when `tokens` appears in `args` as one exact, contiguous run of argv
 *  tokens. A substring match is not enough: a path may legitimately contain
 *  the words of a command line, and then the fixture mutation or the delay
 *  would fire around a probe that was never meant. */
const hasTokenRun = (args: readonly string[], tokens: readonly string[]): boolean =>
  args.some((token, index) => token === tokens[0] && tokens.every((want, offset) => args[index + offset] === want));

/** The stage probe's identifying argv run, matched token-exact. */
const STAGE_PROBE_TOKENS = ["ls-files", "-s", "-z", "--eol"];

/**
 * The Windows recorder: a scoped replacement of the `spawn` property on the
 * CommonJS `node:child_process` module object the batch reads on every call,
 * so only the batch's Git children are seen and `spawnSync` — every fixture's
 * own Git calls — is untouched.
 */
function spawnSeam(t: TestContext, dir: string, log: string,
  options: { delayOn?: string; delayMs?: number; beforeEolSync?: (cwd: string) => void }): { log: string; stop: () => void } {
  // A delayed command is forwarded by a real host Node child: it sleeps, then
  // runs the real command on this process's inherited stdio and exits with its
  // status, so the batch's own close and kill evidence stays actual.
  const delayScript = join(dir, "delayed-git.cjs");
  writeFileSync(delayScript, `
const [ms, command, ...args] = process.argv.slice(2);
const { spawn } = require("node:child_process");
setTimeout(() => {
  const child = spawn(command, args, { stdio: "inherit", windowsHide: true });
  child.once("error", () => { process.exitCode = 1; });
  child.once("exit", (code, signal) => {
    if (signal !== null) {
      try { process.kill(process.pid, signal); } catch { process.exitCode = 1; }
      return;
    }
    process.exitCode = code ?? 1;
  });
}, Number(ms));
`);
  const childProcess = require("node:child_process") as { spawn: typeof import("node:child_process").spawn };
  const original = childProcess.spawn as unknown as LooseSpawn;
  const isGit = (command: unknown): command is string =>
    typeof command === "string" && ["git", "git.exe"].includes(basename(command).toLowerCase());
  // What each control was asked to touch versus what actually happened:
  // `stop` proves the two agree once the original spawn is restored, so a
  // delayed child that never spawned or never closed, or a mutation callback
  // that was skipped or threw, fails the test instead of hiding inside the
  // probe refusal it caused.
  const stageProbe = { matched: 0, invoked: 0, completed: 0 };
  const delayedChildren: { spawned: boolean; closed: boolean; spawnFailed: boolean }[] = [];
  const seam: LooseSpawn = (command, ...rest) => {
    if (!isGit(command)) return original(command, ...rest);
    const [second, third] = rest;
    const args: readonly string[] = Array.isArray(second) ? second as readonly string[] : [];
    const childOptions = Array.isArray(second) ? third : second;
    const joined = args.join(" ");
    appendFileSync(log, `${args.reduce((bytes, arg) => bytes + Buffer.byteLength(arg, "utf8") + 1, 0)}|${joined}\n`);
    if (options.beforeEolSync !== undefined && hasTokenRun(args, STAGE_PROBE_TOKENS)) {
      stageProbe.matched += 1;
      const cwd = (childOptions as { cwd?: string } | undefined)?.cwd;
      assert.ok(typeof cwd === "string" && cwd !== "",
        "a matching stage probe reached the seam without the cwd it runs in");
      stageProbe.invoked += 1;
      options.beforeEolSync(cwd);
      stageProbe.completed += 1;
    }
    if (options.delayOn !== undefined && hasTokenRun(args, options.delayOn.split(" "))) {
      const child = original(process.execPath, [delayScript, String(options.delayMs ?? 1000), command, ...args], childOptions);
      const observed = { spawned: false, closed: false, spawnFailed: false };
      delayedChildren.push(observed);
      child.once("spawn", () => { observed.spawned = true; });
      child.once("close", () => { observed.closed = true; });
      child.once("error", () => { if (!observed.spawned) observed.spawnFailed = true; });
      return child;
    }
    return original(command, args, childOptions);
  };
  childProcess.spawn = seam as unknown as typeof childProcess.spawn;
  let stopped = false;
  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    childProcess.spawn = original as unknown as typeof childProcess.spawn;
    if (options.beforeEolSync !== undefined) {
      assert.ok(stageProbe.matched > 0, "the typed mutation never matched a stage probe");
      assert.equal(stageProbe.invoked, stageProbe.matched,
        "a matching stage probe reached the seam without running the typed mutation");
      assert.equal(stageProbe.completed, stageProbe.matched,
        "the typed mutation failed, and its probe's refusal cannot be told from the expected decline");
    }
    if (options.delayOn !== undefined) {
      assert.ok(delayedChildren.length > 0, "the requested delay never matched a probe");
      assert.ok(delayedChildren.every((child) => !child.spawnFailed),
        "a delayed command failed to spawn its host child");
      assert.ok(delayedChildren.every((child) => child.spawned),
        "a delayed command produced no actual child spawn");
      assert.ok(delayedChildren.every((child) => child.closed),
        "a delayed child never closed before the original spawn was restored");
    }
  };
  t.after(stop);
  return { log, stop };
}

const stageProbeSizes = (log: string): number[] => readFileSync(log, "utf8").split("\n")
  .filter((line) => line.includes("ls-files -s -z --eol --others --")).map((line) => Number(line.split("|")[0]));

test("an attribute change between Git probes cannot authorize conversion", async (t) => {
  for (const staged of [false, true]) {
    const src = source(t, { attrs: CRLF_RULE, files: LF_FILE });
    const rule = "*.txt text eol=crlf filter=marker";
    const oid = store(src.root, `${rule}\n`);
    if (staged) rmSync(join(src.root, ".gitattributes"));
    const change = staged ? `git update-index --cacheinfo 100644,${oid},.gitattributes`
      : `printf '%s\\n' '${rule}' > .gitattributes`;
    // The same mutation as a typed callback for the Windows seam: worktree or
    // index state is written synchronously in the probe's real cwd, and a
    // failure throws so the probe fails without ever running Git.
    const mutate = staged
      ? (cwd: string): void => {
          assert.equal(git(cwd, ["update-index", "--cacheinfo", `100644,${oid},.gitattributes`]).code, 0,
            "the fixture's index mutation ran");
        }
      : (cwd: string): void => { writeFileSync(join(cwd, ".gitattributes"), `${rule}\n`); };
    const shim = instrumentGit(t, {
      beforeEol: `case "$*" in *'ls-files -s -z --eol'*) ${change} || exit 1 ;; esac\n`,
      beforeEolSync: mutate,
    });
    try {
      const { canonicalOid, reason } = await cleanOne(openBatch(t, src), "file.txt", CONTENT.crlf);
      assert.equal(canonicalOid, null);
      assert.equal(reason, staged ? "index-evidence-incomplete" : "attr-evidence-incomplete");
    } finally {
      shim.stop();
    }
    assert.equal(git(src.root, ["check-attr", "filter", "--", "file.txt"]).stdout.trim(), "file.txt: filter: marker");
  }
});

test("a rule file swapped for one whose id rounds to the original's is not evidence", async (t) => {
  const src = source(t, { attrs: CRLF_RULE, files: LF_FILE });
  const rules = join(src.root, ".gitattributes");
  const incoming = join(src.root, ".git", "incoming");
  const size = lstatSync(rules).size;
  writeFileSync(incoming, "#".repeat(size - 1) + "\n");
  const fsp = require("node:fs/promises") as typeof import("node:fs/promises");
  const restoreIds = roundFileIds();
  const open = fsp.open;
  let swapped = false;
  // Land the swap between the path stat and the open of the same rule file.
  fsp.open = async (path, ...rest) => {
    if (!swapped && String(path).endsWith(".gitattributes")) {
      swapped = true;
      renameSync(incoming, rules);
    }
    return open(path, ...rest);
  };
  try {
    const { canonicalOid, reason } = await cleanOne(openBatch(t, src), "file.txt", CONTENT.crlf);
    assert.ok(swapped, "fixture: the swap landed before the open");
    assert.equal(canonicalOid, null);
    assert.equal(reason, "attr-evidence-incomplete");
  } finally {
    fsp.open = open;
    restoreIds();
  }
});

test("deeply nested paths are chunked by their expanded argument cost", async (t) => {
  // Parent .gitattributes names can cost more argv bytes than the paths themselves.
  // The single path is deep rather than long: 100 short levels keep it near 700
  // bytes, inside every supported host's path limit (macOS PATH_MAX is 1024),
  // while its 100 governing .gitattributes arguments together cost more than the
  // 32 KiB argument budget, so its own stage probes must still be split.
  const nested = (levels: number, width: number, leaf: string): string =>
    [...Array.from({ length: levels }, (unused, level) => `${leaf}-${level}-${"x".repeat(width)}`), "file.txt"].join("/");
  const expected = addedOids(t, CRLF_RULE, { "f.txt": raw(CONTENT.lf) }).get("f.txt")!;
  for (const [count, levels, width] of [[48, 20, 0], [1, 100, 1]] as const) {
    const files: Record<string, Buffer> = {};
    for (let leaf = 0; leaf < count; leaf++) files[nested(levels, width, `${leaf}`)] = raw(CONTENT.lf);
    const paths = Object.keys(files);
    const src = source(t, { attrs: CRLF_RULE, files });
    // Git for Windows' `git add -A` silently omits this 100-level path, so
    // there the single-path arm would otherwise probe an untracked name and
    // never exercise chunking over a genuine stage-0 entry. Put the real
    // worktree file's own bytes into the native index instead: the isolated
    // git helper stores exactly what Node reads from disk, update-index
    // --cacheinfo creates the entry without Git touching the long worktree
    // path, and the ls-files listing binds the exact stage-0 mode, oid, and
    // path. The worktree copy stays, no core.longpaths or other setting is
    // touched, POSIX never enters here (its `git add -A` already staged the
    // path), and every original conversion and chunking assertion still runs.
    if (process.platform === "win32" && count === 1) {
      const bytes = readFileSync(join(src.root, paths[0]!));
      assert.deepEqual(bytes, raw(CONTENT.lf), "the worktree copy holds the exact original bytes");
      const hashed = git(src.root, ["hash-object", "-w", "--stdin"], bytes);
      assert.equal(hashed.code, 0, "Git stored the exact worktree bytes");
      const oid = hashed.stdout.trim();
      assert.equal(oid, expected, "the stored blob is the expected canonical blob");
      assert.equal(oid, blobOid(bytes), "Git stored the id these bytes hash to on their own");
      assert.equal(git(src.root, ["update-index", "--add", "--cacheinfo", "100644", oid, paths[0]!]).code, 0,
        "the native index carries the entry update-index was given");
      const entry = git(src.root, ["ls-files", "-s", "-z", "--", paths[0]!]);
      assert.equal(entry.code, 0, "the index listing ran");
      assert.equal(entry.stdout, `100644 ${oid} 0\t${paths[0]}\0`, "a stage-0 entry names this path with these bytes");
    }
    const shim = instrumentGit(t);
    const batch = openBatch(t, src);
    const results = await batch.canonical(paths.map((path) => ({ path, bytes: raw(CONTENT.lf) })));
    const sizes = stageProbeSizes(shim.log);
    shim.stop();
    assert.deepEqual(results.map((result) => result.path), paths);
    assert.ok(results.every((result) => result.reason === null && result.canonicalOid === expected),
      `${count} path(s) declined: ${JSON.stringify(results.map((result) => result.reason))}`);
    assert.ok(Math.max(...sizes) < 65_536, `an argument vector grew to ${Math.max(...sizes)} bytes`);
    if (count > 1) assert.ok(sizes.length > 1 && sizes.length < paths.length,
      `${sizes.length} probes for ${paths.length} paths: not batched at all, or not at all`);
    else assert.ok(sizes.length >= 2, `one path's stage probes: ${sizes.join(",")} bytes`);
  }
});

test("closing during the first scratch initialization spawns nothing after", async (t) => {
  // Disposal is started while the very first source probe of the very first batch is
  // still running, before the scratch repository exists. A `git init` spawned after
  // that point would be a child `close()` never saw, so disposal would block on it —
  // and the scratch tree would be removed around a live process.
  const src = source(t, { attrs: CRLF_RULE, files: LF_FILE });
  const shim = instrumentGit(t, { delayOn: "rev-parse", delayMs: 1500 });
  const batch = createLandingEolBatch({ sourceRoot: src.root, config: src.config });
  const queued = batch.canonical([{ path: "file.txt", bytes: raw(CONTENT.mixed) }]);
  // The probe is logged as it starts. A fixed wait closed the batch before any probe on a busy host.
  for (const deadline = Date.now() + 30_000; !(existsSync(shim.log) && readFileSync(shim.log, "utf8").includes("rev-parse"));) {
    assert.ok(Date.now() < deadline, "the first source probe never started");
    await new Promise((resolve) => { setTimeout(resolve, 10); });
  }
  const started = Date.now();
  await batch.close();
  const elapsed = Date.now() - started;
  const [result] = await queued;
  const calls = readFileSync(shim.log, "utf8");
  shim.stop();
  assert.ok(result !== undefined);
  assert.equal(result.canonicalOid, null);
  assert.notEqual(result.reason, null);
  assert.equal(/(^| )init /.test(calls), false, "no git init was spawned once disposal had begun");
  assert.ok(elapsed < 1200, `disposal waited ${elapsed}ms for a process it should not have started`);
});

test("an aborted signal fails closed", async (t) => {
  const src = source(t, { attrs: CRLF_RULE, files: LF_FILE });
  const controller = new AbortController();
  controller.abort();
  const batch = createLandingEolBatch({ sourceRoot: src.root, config: src.config, signal: controller.signal });
  t.after(() => batch.close());
  assert.deepEqual([(await cleanOne(batch, "file.txt", CONTENT.lf)).canonicalOid,
    (await renderOne(batch, "file.txt", blobOid(raw(CONTENT.lf)))).out], [null, null]);
});
