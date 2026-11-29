/**
 * #806 line-ending policy helper: agreement with Git's own conversion
 * decision, the documented precedence and content guards, and the read-only
 * nature of the probes landing relies on.
 *
 * Every expectation here is pinned against real Git behavior in a disposable
 * repository: the same bytes are handed to Git (`git add`, `git checkout-index`)
 * and to the landing helper, and the two must agree.
 */
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { existsSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { EventEmitter } from "node:events";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { promisify } from "node:util";

import {
  canonicalEolBytes,
  createLandingEolPolicyReader,
  createWorktreeEolTransform,
  deriveLandingEolPolicy,
  hashGitBlob,
  worktreeEolBytes,
  worktreeEolFromCanonicalBytes,
  RAW_EOL_POLICY,
  type LandingEolPolicy,
} from "../src/execution/landing-eol";

const execFileAsync = promisify(execFile);
const GIT_ENV = { ...process.env, GIT_OPTIONAL_LOCKS: "0" };

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd, env: GIT_ENV, timeout: 30_000 });
  return stdout.trim();
}

/** Run git with `input` on stdin and return stdout (never leaves stdin open). */
function gitWithInput(cwd: string, args: string[], input: Buffer): string {
  return execFileSync("git", args, { cwd, env: GIT_ENV, input, encoding: "utf8", timeout: 30_000, maxBuffer: 8 * 1024 * 1024 }).trim();
}

async function gitRaw(cwd: string, ...args: string[]): Promise<Buffer> {
  const { stdout } = await execFileAsync("git", args, { cwd, env: GIT_ENV, encoding: "buffer", timeout: 30_000 });
  return stdout;
}

async function mkTmp(prefix: string): Promise<string> {
  return realpath(await mkdtemp(join(tmpdir(), prefix)));
}

interface RepoOptions {
  autocrlf?: string;
  coreEol?: string;
  /** `.gitattributes` content by directory ("" is the repository root). */
  attributes?: Record<string, string>;
  /** Extra lines for `.git/info/attributes`. */
  infoAttributes?: string;
}

/** Create a disposable repository with the requested checkout configuration. */
async function mkRepo(prefix: string, options: RepoOptions): Promise<string> {
  const root = await mkTmp(prefix);
  await git(root, "init", "-q", "--initial-branch=main");
  await git(root, "config", "user.email", "test@example.com");
  await git(root, "config", "user.name", "Test");
  if (options.autocrlf !== undefined) await git(root, "config", "core.autocrlf", options.autocrlf);
  if (options.coreEol !== undefined) await git(root, "config", "core.eol", options.coreEol);
  for (const [dir, content] of Object.entries(options.attributes ?? {})) {
    const target = dir === "" ? root : join(root, dir);
    await mkdir(target, { recursive: true });
    await writeFile(join(target, ".gitattributes"), `${content}\n`, "utf8");
  }
  if (options.infoAttributes !== undefined) {
    await writeFile(join(root, ".git", "info", "attributes"), `${options.infoAttributes}\n`, "utf8");
  }
  return root;
}

/** What Git stores for `bytes` written at `path` (clean direction). */
async function gitStores(root: string, path: string, bytes: Buffer): Promise<Buffer> {
  await mkdir(dirname(join(root, path)), { recursive: true }).catch(() => undefined);
  await writeFile(join(root, path), bytes);
  await git(root, "add", "-f", "--", path);
  const blob = await gitRaw(root, "cat-file", "blob", `:${path}`);
  await git(root, "rm", "--cached", "-q", "-f", "--", path);
  return blob;
}

/** What Git writes at `path` when checking out `blob` (smudge direction). */
async function gitChecksOut(root: string, path: string, blob: Buffer): Promise<Buffer> {
  const oid = gitWithInput(root, ["hash-object", "-w", "--stdin"], blob);
  await git(root, "update-index", "--add", "--cacheinfo", `100644,${oid},${path}`);
  await rm(join(root, path), { force: true });
  await git(root, "checkout-index", "-f", "--", path);
  return readFile(join(root, path));
}

const LF = Buffer.from("first line\nsecond line\n", "utf8");
const CRLF = Buffer.from("first line\r\nsecond line\r\n", "utf8");

interface ModeCase {
  name: string;
  options: RepoOptions;
  expected: LandingEolPolicy;
  /**
   * `full` — byte agreement with real Git is asserted in both directions.
   * `refuses` — Git itself rejects the configuration, so only the policy is
   * asserted. `refuses-eol` — Git converts line endings for the path, but the
   * path also carries a conversion that is not a line ending (ident, filter,
   * working-tree-encoding), so landing deliberately keeps the bytes exact.
   */
  agreement?: "full" | "refuses" | "refuses-eol";
}

const MODE_CASES: ModeCase[] = [
  { name: "plain checkout", options: {}, expected: RAW_EOL_POLICY },
  { name: "autocrlf=false", options: { autocrlf: "false" }, expected: RAW_EOL_POLICY },
  { name: "core.eol=crlf alone", options: { coreEol: "crlf" }, expected: RAW_EOL_POLICY },
  {
    name: "autocrlf=true",
    options: { autocrlf: "true" },
    expected: { kind: "eol", worktreeEol: "crlf", autoText: true },
  },
  {
    name: "autocrlf boolean synonym (yes)",
    options: { autocrlf: "yes" },
    expected: { kind: "eol", worktreeEol: "crlf", autoText: true },
  },
  {
    name: "autocrlf=input",
    options: { autocrlf: "input" },
    expected: { kind: "eol", worktreeEol: "lf", autoText: true },
  },
  {
    name: "unparseable autocrlf fails closed",
    options: { autocrlf: "bogus" },
    expected: RAW_EOL_POLICY,
    agreement: "refuses",
  },
  {
    name: "text (explicit) with native line endings",
    options: { attributes: { "": "* text" } },
    expected: { kind: "eol", worktreeEol: "lf", autoText: false },
  },
  {
    name: "text with core.eol=crlf",
    options: { autocrlf: "false", coreEol: "crlf", attributes: { "": "* text" } },
    expected: { kind: "eol", worktreeEol: "crlf", autoText: false },
  },
  {
    name: "text=auto under autocrlf=true keeps the content guard",
    options: { autocrlf: "true", attributes: { "": "* text=auto" } },
    expected: { kind: "eol", worktreeEol: "crlf", autoText: true },
  },
  {
    name: "eol=crlf converts regardless of core.autocrlf",
    options: { autocrlf: "false", attributes: { "": "* eol=crlf" } },
    expected: { kind: "eol", worktreeEol: "crlf", autoText: false },
  },
  {
    name: "eol=lf overrides autocrlf=true",
    options: { autocrlf: "true", attributes: { "": "* eol=lf" } },
    expected: { kind: "eol", worktreeEol: "lf", autoText: false },
  },
  {
    name: "text=false falls back to core.autocrlf",
    options: { autocrlf: "true", attributes: { "": "* text=false" } },
    expected: { kind: "eol", worktreeEol: "crlf", autoText: true },
  },
  {
    name: "-text overrides autocrlf=true",
    options: { autocrlf: "true", attributes: { "": "* -text" } },
    expected: RAW_EOL_POLICY,
  },
  {
    name: "-crlf overrides autocrlf=true",
    options: { autocrlf: "true", attributes: { "": "* -crlf" } },
    expected: RAW_EOL_POLICY,
  },
  {
    name: "crlf=input normalizes to LF in the worktree",
    options: { autocrlf: "true", attributes: { "": "* crlf=input" } },
    expected: { kind: "eol", worktreeEol: "lf", autoText: false },
  },
  {
    name: "eol=native follows core.autocrlf",
    options: { autocrlf: "true", attributes: { "": "* eol=native" } },
    expected: { kind: "eol", worktreeEol: "crlf", autoText: true },
  },
  {
    name: "unrecognised text value is ignored like Git ignores it",
    options: { attributes: { "": "* text=always" } },
    expected: RAW_EOL_POLICY,
  },
  {
    name: "ident is never treated as line-ending content",
    options: { autocrlf: "true", attributes: { "": "* ident" } },
    expected: RAW_EOL_POLICY,
    agreement: "refuses-eol",
  },
  {
    name: "a custom filter is never treated as line-ending content",
    options: { autocrlf: "true", attributes: { "": "*.txt filter=lfs" } },
    expected: RAW_EOL_POLICY,
    agreement: "refuses-eol",
  },
  {
    name: "working-tree-encoding is never treated as line-ending content",
    options: { autocrlf: "true", attributes: { "": "* working-tree-encoding=UTF-16" } },
    expected: RAW_EOL_POLICY,
    agreement: "refuses-eol",
  },
  {
    name: "a custom filter on an eol rule is still refused",
    options: { autocrlf: "false", attributes: { "": "*.txt eol=crlf filter=lfs" } },
    expected: RAW_EOL_POLICY,
    agreement: "refuses-eol",
  },
  {
    // `text` decides on its own; `-crlf` only speaks when `text` leaves the
    // question open. Verified against `git add` and `git checkout-index`.
    name: "text=auto wins over -crlf",
    options: { autocrlf: "false", attributes: { "": "* text=auto -crlf" } },
    expected: { kind: "eol", worktreeEol: "lf", autoText: true },
  },
  {
    name: "text=auto wins over -crlf with autocrlf=true",
    options: { autocrlf: "true", attributes: { "": "* text=auto -crlf" } },
    expected: { kind: "eol", worktreeEol: "crlf", autoText: true },
  },
  {
    // Here `text=false` leaves the decision open, so `-crlf` does speak and
    // overrides core.autocrlf=true.
    name: "-crlf decides when text=false leaves it open",
    options: { autocrlf: "true", attributes: { "": "* text=false -crlf" } },
    expected: RAW_EOL_POLICY,
  },
  {
    name: "crlf alone forces normalization",
    options: { autocrlf: "false", attributes: { "": "* crlf" } },
    expected: { kind: "eol", worktreeEol: "lf", autoText: false },
  },
  {
    // `git check-attr` prints `set` both for a set attribute and for the
    // literal value `set`. Git only treats the first as a text rule, so landing
    // must not invent a conversion for the second.
    name: "text assigned the literal value set converts nothing",
    options: { autocrlf: "false", attributes: { "": "* text=set" } },
    expected: RAW_EOL_POLICY,
  },
  {
    name: "an explicit eol still decides over a literal text value",
    options: { autocrlf: "false", attributes: { "": "* text=set eol=crlf" } },
    expected: { kind: "eol", worktreeEol: "crlf", autoText: false },
  },
  {
    // `filter=false` names a driver; a repository may define `filter.false.clean`,
    // so the path is conversion-managed and stays byte-exact here.
    name: "filter=false names a driver and is refused",
    options: { autocrlf: "true", attributes: { "": "* filter=false" } },
    expected: RAW_EOL_POLICY,
    agreement: "refuses-eol",
  },
  {
    name: "working-tree-encoding=false is refused",
    options: { autocrlf: "true", attributes: { "": "* working-tree-encoding=false" } },
    expected: RAW_EOL_POLICY,
    // Git refuses to add such a path at all.
    agreement: "refuses",
  },
  {
    // An explicitly empty value is false to Git's boolean parser, not true.
    name: "empty core.autocrlf is false",
    options: { autocrlf: "" },
    expected: RAW_EOL_POLICY,
  },
];

test("the landing policy reproduces Git's conversion decision for every checkout mode", async (t) => {
  for (const testCase of MODE_CASES) {
    await t.test(testCase.name, async () => {
      const repo = await mkRepo("pi-eol-mode-", testCase.options);
      try {
        // Landing only ever asks for a path it has inspected, so the path
        // exists before the policy is resolved.
        await writeFile(join(repo, "f.txt"), LF);
        const reader = createLandingEolPolicyReader({ sourceRoot: repo, enabled: true });
        assert.deepEqual(await reader.policyFor("f.txt"), testCase.expected);

        if (testCase.agreement === "refuses") {
          // Git rejects the configuration outright; landing must simply not
          // invent a conversion for it.
          assert.equal(canonicalEolBytes(testCase.expected, CRLF), null);
          assert.deepEqual(worktreeEolBytes(testCase.expected, LF), LF);
          return;
        }
        if (testCase.agreement === "refuses-eol") {
          // Landing keeps such a path byte-exact even though Git would still
          // normalize its line endings: content a non-EOL conversion applies
          // (or undoes) is never accepted as equivalent, and no filter driver
          // is ever executed here.
          assert.equal(canonicalEolBytes(testCase.expected, CRLF), null);
          assert.deepEqual(worktreeEolBytes(testCase.expected, LF), LF);
          return;
        }

        // Clean direction: the repository form the helper compares against must
        // be exactly what `git add` stores for the same working-tree bytes.
        for (const worktreeBytes of [LF, CRLF]) {
          const stored = await gitStores(repo, "f.txt", worktreeBytes);
          const predicted = canonicalEolBytes(testCase.expected, worktreeBytes) ?? worktreeBytes;
          assert.deepEqual(predicted, stored,
            `clean form must match git for ${testCase.name} (${worktreeBytes.includes(0x0d) ? "CRLF" : "LF"} input)`);
          assert.equal(hashGitBlob(predicted, "sha1"), hashGitBlob(stored, "sha1"));
        }

        // Smudge direction: what landing installs must be exactly what Git
        // checks out, for both a normalized blob and a blob that already
        // carries carriage returns.
        for (const blob of [LF, CRLF]) {
          const checkedOut = await gitChecksOut(repo, "f.txt", blob);
          assert.deepEqual(worktreeEolBytes(testCase.expected, blob), checkedOut,
            `worktree form must match git checkout for ${testCase.name}`);
        }
      } finally {
        await rm(repo, { recursive: true, force: true });
      }
    });
  }
});

test("attribute precedence is resolved per path, including inheritance and info/attributes", async () => {
  const repo = await mkRepo("pi-eol-attrs-", {
    autocrlf: "false",
    attributes: {
      "": "* text eol=crlf",
      sub: "*.txt eol=lf",
      "sub/keep": "cmd.txt -text",
    },
    infoAttributes: "root.cmd text=false",
  });
  try {
    const reader = createLandingEolPolicyReader({ sourceRoot: repo, enabled: true });
    // Root rule: CRLF text.
    assert.deepEqual(await reader.policyFor("root.txt"), { kind: "eol", worktreeEol: "crlf", autoText: false });
    // .git/info/attributes overrides the root rule's `text`, but the explicit
    // `eol=crlf` rule still makes the path line-ending content — verified
    // against `git add`/`git checkout-index` for the same attribute set.
    assert.deepEqual(await reader.policyFor("root.cmd"), { kind: "eol", worktreeEol: "crlf", autoText: false });
    // Inherited parent rule plus the nearer rule wins for eol.
    assert.deepEqual(await reader.policyFor("sub/nested.txt"), { kind: "eol", worktreeEol: "lf", autoText: false });
    // A nearer -text rule wins for its own path only.
    assert.equal(await reader.policyFor("sub/keep/cmd.txt"), RAW_EOL_POLICY);
    // Its sibling still inherits the parent directory's LF rule.
    assert.deepEqual(await reader.policyFor("sub/keep/other.txt"), { kind: "eol", worktreeEol: "lf", autoText: false });
    assert.deepEqual(await gitStores(repo, "sub/keep/other.txt", CRLF), LF);
    assert.deepEqual(await gitChecksOut(repo, "sub/keep/other.txt", LF), LF);
    // A path that does not exist yet resolves the same way (landing plans paths
    // before they exist).
    assert.deepEqual(await reader.policyFor("sub/new/deep.txt"), { kind: "eol", worktreeEol: "lf", autoText: false });

    // `-text` combined with an `eol` rule keeps byte-exact handling: the repo
    // owner asserted the path is not text, and landing never converts on the
    // strength of a rule that contradicts it.
    const negated = await mkRepo("pi-eol-negated-", { attributes: { "": "cmd.txt -text eol=crlf" } });
    try {
      const negatedReader = createLandingEolPolicyReader({ sourceRoot: negated, enabled: true });
      assert.equal(await negatedReader.policyFor("cmd.txt"), RAW_EOL_POLICY);
      // The negated rule is scoped to its own path; a path with no rule keeps
      // the repository default (byte-exact under core.autocrlf=false).
      assert.deepEqual(await gitStores(negated, "other.txt", CRLF), CRLF);
    } finally {
      await rm(negated, { recursive: true, force: true });
    }

    // Index and worktree stability for the probes alone is asserted in the
    // dedicated read-only test below, where no behavioural `git add` runs.
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("the policy probes change nothing in the source checkout", async () => {
  const repo = await mkRepo("pi-eol-readonly-", {
    autocrlf: "true",
    attributes: { "": "*.txt text eol=crlf", sub: "*.bin -text" },
  });
  try {
    await writeFile(join(repo, "f.txt"), "hello\n");
    await writeFile(join(repo, "sub", "x.bin"), Buffer.from([0, 1, 2]));
    await git(repo, "add", "-f", "--", "f.txt", "sub/x.bin");

    const reader = createLandingEolPolicyReader({ sourceRoot: repo, enabled: true });
    const statusBefore = await git(repo, "status", "--porcelain");
    const indexBefore = await readFile(join(repo, ".git", "index"));
    const fileBefore = await readFile(join(repo, "f.txt"));

    for (const path of ["f.txt", "sub/x.bin", "sub/new/deep.txt", "missing.txt"]) {
      await reader.policyFor(path);
      await reader.policyFor(path);
    }

    // No index entry, no index lock, no worktree rewrite: a probe never
    // refreshes the index or re-checks-out a file.
    assert.equal(await git(repo, "status", "--porcelain"), statusBefore);
    assert.deepEqual(await readFile(join(repo, ".git", "index")), indexBefore);
    assert.deepEqual(await readFile(join(repo, "f.txt")), fileBefore);
    assert.equal(existsSync(join(repo, ".git", "index.lock")), false);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("content Git would not normalize keeps its exact bytes", () => {
  const auto: LandingEolPolicy = { kind: "eol", worktreeEol: "crlf", autoText: true };
  const forced: LandingEolPolicy = { kind: "eol", worktreeEol: "crlf", autoText: false };

  const nul = Buffer.concat([
    Buffer.from("first line\r\n", "utf8"),
    Buffer.from([0]),
    Buffer.from("binary\r\n", "utf8"),
  ]);
  const loneCr = Buffer.from("first line\r\rsecond\r\n", "utf8");
  const control = Buffer.from("first line\r\nsecond \x01 line\r\n", "utf8");
  const printable = Buffer.from("first line\r\ncaf\u00e9 \x80 \t?\r\n", "latin1");
  const del = Buffer.from("first line\r\nsecond \x7f line\r\n", "utf8");

  // NUL content is never converted, whichever rule asked for conversion.
  for (const policy of [auto, forced]) {
    assert.equal(canonicalEolBytes(policy, nul), null);
    assert.deepEqual(worktreeEolBytes(policy, nul), nul);
  }

  // Under the content-guarded auto modes Git leaves lone carriage returns and
  // binary-looking content exactly as they are, so landing must too.
  assert.equal(canonicalEolBytes(auto, loneCr), null);
  assert.equal(canonicalEolBytes(auto, control), null);
  assert.equal(canonicalEolBytes(auto, del), null);
  assert.deepEqual(worktreeEolBytes(auto, loneCr), loneCr);
  assert.deepEqual(worktreeEolBytes(auto, control), control);
  assert.deepEqual(worktreeEolBytes(auto, del), del);

  // Printable high-bit content is text for Git and stays convertible.
  assert.deepEqual(canonicalEolBytes(auto, printable), Buffer.from("first line\ncaf\u00e9 \x80 \t?\n", "latin1"));

  // An explicit text/eol rule converts regardless of printability, but the NUL
  // guard above still holds: binary bytes are never rewritten by landing.
  assert.deepEqual(canonicalEolBytes(forced, control), Buffer.from("first line\nsecond \x01 line\n", "utf8"));
  assert.deepEqual(canonicalEolBytes(forced, loneCr), Buffer.from("first line\r\rsecond\n", "utf8"));
});

test("conversion changes line endings and nothing else", () => {
  const crlfPolicy: LandingEolPolicy = { kind: "eol", worktreeEol: "crlf", autoText: false };
  const lfPolicy: LandingEolPolicy = { kind: "eol", worktreeEol: "lf", autoText: false };

  const noTrailingNewline = Buffer.from("a\nb", "utf8");
  assert.deepEqual(worktreeEolBytes(crlfPolicy, noTrailingNewline), Buffer.from("a\r\nb", "utf8"));
  assert.deepEqual(canonicalEolBytes(crlfPolicy, Buffer.from("a\r\nb", "utf8")), Buffer.from("a\nb", "utf8"));

  const highBytes = Buffer.from([0x61, 0x0a, 0xc3, 0xe9, 0x0a, 0xff, 0xfe, 0x0a]);
  assert.deepEqual(worktreeEolBytes(crlfPolicy, highBytes), Buffer.from([0x61, 0x0d, 0x0a, 0xc3, 0xe9, 0x0d, 0x0a, 0xff, 0xfe, 0x0d, 0x0a]));
  assert.deepEqual(canonicalEolBytes(lfPolicy, Buffer.from([0x61, 0x0d, 0x0a, 0xff, 0xfe, 0x0d, 0x0a])), Buffer.from([0x61, 0x0a, 0xff, 0xfe, 0x0a]));
  assert.deepEqual(canonicalEolBytes(lfPolicy, highBytes), highBytes);

  // Under an explicit rule a blob that already carries carriage returns still
  // has its bare line feeds converted, without doubling the pairs it has.
  assert.deepEqual(worktreeEolBytes(crlfPolicy, Buffer.from("a\r\nb\nc\n", "utf8")), Buffer.from("a\r\nb\r\nc\r\n", "utf8"));
  // Under the auto modes that same blob is Git's historical content and is
  // checked out verbatim.
  assert.deepEqual(worktreeEolBytes({ ...crlfPolicy, autoText: true }, Buffer.from("a\r\nb\nc\n", "utf8")), Buffer.from("a\r\nb\nc\n", "utf8"));
  // Landing's own canonical merge result is normalized either way, so an
  // installed file never mixes two line endings.
  assert.deepEqual(worktreeEolFromCanonicalBytes(crlfPolicy, Buffer.from("a\r\nb\nc\n", "utf8")), Buffer.from("a\r\nb\r\nc\r\n", "utf8"));
  assert.deepEqual(worktreeEolFromCanonicalBytes(lfPolicy, CRLF), CRLF);

  // Empty content is unchanged in both directions.
  assert.deepEqual(worktreeEolBytes(crlfPolicy, Buffer.alloc(0)), Buffer.alloc(0));
  assert.deepEqual(canonicalEolBytes(crlfPolicy, Buffer.alloc(0)), Buffer.alloc(0));
});

test("the streaming conversion equals the buffered one for every chunk split", () => {
  const crlfPolicy: LandingEolPolicy = { kind: "eol", worktreeEol: "crlf", autoText: false };
  // Canonical (line-feed only) content: the streaming and buffered forms must
  // agree byte for byte, whatever the chunk boundaries.
  const source = Buffer.from("a\nb\nc\n\n\u00e9\n", "utf8");
  const buffered = worktreeEolBytes(crlfPolicy, source);
  assert.deepEqual(buffered, Buffer.from("a\r\nb\r\nc\r\n\r\n\u00e9\r\n", "utf8"));
  for (let size = 1; size <= source.length; size++) {
    const transform = createWorktreeEolTransform(crlfPolicy);
    const parts: Buffer[] = [];
    for (let offset = 0; offset < source.length; offset += size) {
      parts.push(transform.push(source.subarray(offset, offset + size)));
    }
    assert.deepEqual(Buffer.concat(parts), buffered, `chunk size ${size}`);
    // Uniform LF content never asks for the raw re-stream.
    assert.equal(transform.needsRawRestream(), false);
  }

  // A uniformly CRLF blob converts to itself, so it never re-streams either.
  const alreadyCrlf = createWorktreeEolTransform(crlfPolicy);
  assert.deepEqual(alreadyCrlf.push(CRLF), CRLF);
  assert.equal(alreadyCrlf.needsRawRestream(), false);

  // Under an explicit rule, mixed content converts in place: the streaming form
  // equals the buffered form, so no re-stream is asked for.
  const mixedForced = createWorktreeEolTransform(crlfPolicy);
  const mixedBlob = Buffer.from("a\r\nb\nc\n", "utf8");
  assert.deepEqual(Buffer.concat([mixedForced.push(mixedBlob.subarray(0, 4)), mixedForced.push(mixedBlob.subarray(4))]),
    worktreeEolBytes(crlfPolicy, mixedBlob));
  assert.equal(mixedForced.needsRawRestream(), false);
  assert.deepEqual(worktreeEolBytes(crlfPolicy, mixedBlob), Buffer.from("a\r\nb\r\nc\r\n", "utf8"));

  // Under the auto modes Git checks such a blob out verbatim, so the converted
  // copy is not faithful and the caller is told to re-stream the raw bytes.
  const autoPolicy: LandingEolPolicy = { kind: "eol", worktreeEol: "crlf", autoText: true };
  const mixedAuto = createWorktreeEolTransform(autoPolicy);
  mixedAuto.push(Buffer.from("a\r\nb", "utf8"));
  mixedAuto.push(Buffer.from("\nc\n", "utf8"));
  assert.equal(mixedAuto.needsRawRestream(), true);
  assert.deepEqual(worktreeEolBytes(autoPolicy, mixedBlob), mixedBlob);

  // A CRLF-target policy is the only one that converts.
  assert.equal(createWorktreeEolTransform(RAW_EOL_POLICY).converts, false);
  assert.equal(createWorktreeEolTransform({ kind: "eol", worktreeEol: "lf", autoText: false }).converts, false);
});

test("derivation follows the documented precedence without a repository", () => {
  const none = { text: "unspecified", crlf: "unspecified", eol: "unspecified", ident: "unspecified", filter: "unspecified", workingTreeEncoding: "unspecified" };
  const config = { autocrlf: "false" as const, coreEol: "native" as const };
  const withAttrs = (over: Partial<typeof none>) => deriveLandingEolPolicy({ ...none, ...over }, config, "lf");

  assert.equal(withAttrs({}), RAW_EOL_POLICY);
  // `text` reported as `set` is ambiguous — Git prints the same token for a set
  // attribute and for the literal value `set` — so it decides nothing until a
  // read-only resolution confirms it.
  assert.equal(withAttrs({ text: "set" }), RAW_EOL_POLICY, "an unresolved text state decides nothing");
  assert.deepEqual(deriveLandingEolPolicy({ ...none, text: "set" }, config, "lf", { resolvedAction: "text" }),
    { kind: "eol", worktreeEol: "lf", autoText: false });
  // Unresolved, it decides nothing at all: an explicit `eol` still rules, and
  // `core.autocrlf` still falls back the way an unrecognised value does.
  assert.deepEqual(deriveLandingEolPolicy({ ...none, text: "set", eol: "crlf" }, config, "lf"),
    { kind: "eol", worktreeEol: "crlf", autoText: false });
  assert.deepEqual(deriveLandingEolPolicy({ ...none, text: "set" }, { autocrlf: "true", coreEol: "native" }, "lf"),
    { kind: "eol", worktreeEol: "crlf", autoText: true });
  assert.deepEqual(withAttrs({ text: "auto" }), { kind: "eol", worktreeEol: "lf", autoText: true });
  assert.deepEqual(withAttrs({ eol: "crlf" }), { kind: "eol", worktreeEol: "crlf", autoText: false });
  assert.equal(withAttrs({ eol: "native" }), RAW_EOL_POLICY);
  assert.equal(withAttrs({ eol: "CRLF" }), RAW_EOL_POLICY, "Git ignores an unrecognised attribute value");
  assert.equal(withAttrs({ text: "unset" }), RAW_EOL_POLICY);
  assert.deepEqual(withAttrs({ crlf: "input" }), { kind: "eol", worktreeEol: "lf", autoText: false });
  // A `crlf` reported as `set` is ambiguous — Git prints the same token for a
  // bare `crlf` rule and for the literal value `set` — so unresolved it keeps
  // the bytes exact; only a resolution grants the legacy rule.
  assert.equal(withAttrs({ crlf: "set" }), RAW_EOL_POLICY, "an unresolved crlf state decides nothing");
  assert.deepEqual(deriveLandingEolPolicy({ ...none, crlf: "set" }, config, "lf", { resolvedAction: "text" }),
    { kind: "eol", worktreeEol: "lf", autoText: false }, "a resolved bare crlf rule still forces");
  // `text` decides on its own; `-crlf` only speaks when `text` leaves it open.
  assert.deepEqual(deriveLandingEolPolicy({ ...none, text: "auto", crlf: "unset" }, config, "lf"),
    { kind: "eol", worktreeEol: "lf", autoText: true });
  assert.deepEqual(deriveLandingEolPolicy({ ...none, text: "set", crlf: "unset" }, config, "lf", { resolvedAction: "text" }),
    { kind: "eol", worktreeEol: "lf", autoText: false }, "a resolved text rule outranks -crlf");
  assert.equal(deriveLandingEolPolicy({ ...none, text: "false", crlf: "unset" }, config, "lf"), RAW_EOL_POLICY);
  assert.equal(deriveLandingEolPolicy({ ...none, crlf: "unset" }, { autocrlf: "true", coreEol: "native" }, "lf"),
    RAW_EOL_POLICY, "-crlf overrides core.autocrlf");

  // core.autocrlf only decides when the attributes do not, and its target wins
  // over core.eol.
  assert.equal(deriveLandingEolPolicy(none, { autocrlf: "false", coreEol: "crlf" }, "lf"), RAW_EOL_POLICY);
  assert.deepEqual(deriveLandingEolPolicy(none, { autocrlf: "true", coreEol: "lf" }, "lf"), { kind: "eol", worktreeEol: "crlf", autoText: true });
  assert.deepEqual(deriveLandingEolPolicy(none, { autocrlf: "unknown", coreEol: "crlf" }, "lf"), RAW_EOL_POLICY);
  assert.deepEqual(deriveLandingEolPolicy({ ...none, text: "set" }, { autocrlf: "input", coreEol: "crlf" }, "lf", { resolvedAction: "text" }), { kind: "eol", worktreeEol: "lf", autoText: false });
  assert.deepEqual(deriveLandingEolPolicy({ ...none, text: "set" }, { autocrlf: "false", coreEol: "crlf" }, "lf", { resolvedAction: "text" }), { kind: "eol", worktreeEol: "crlf", autoText: false });
  // The platform default only applies when nothing else names an ending.
  assert.deepEqual(deriveLandingEolPolicy({ ...none, text: "set" }, config, "crlf", { resolvedAction: "text" }), { kind: "eol", worktreeEol: "crlf", autoText: false });
  // Git's own resolution is authoritative wherever it exists: it settles the
  // precedence of `-text` against `eol`, and an unrecognised resolution fails
  // closed instead of being guessed at.
  assert.equal(deriveLandingEolPolicy({ ...none, eol: "crlf" }, config, "lf", { resolvedAction: "-text" }),
    RAW_EOL_POLICY, "a resolved -text outranks an eol attribute");
  assert.equal(deriveLandingEolPolicy({ ...none, eol: "crlf" }, config, "lf", { resolvedAction: "crlf=set" }),
    RAW_EOL_POLICY, "an unrecognised resolution decides nothing");
  assert.deepEqual(deriveLandingEolPolicy({ ...none, text: "set" }, config, "lf", { resolvedAction: "text=auto eol=crlf" }),
    { kind: "eol", worktreeEol: "crlf", autoText: true });
  assert.deepEqual(deriveLandingEolPolicy({ ...none, text: "set" }, config, "lf", { resolvedAction: "text eol=lf" }),
    { kind: "eol", worktreeEol: "lf", autoText: false });
  assert.deepEqual(deriveLandingEolPolicy(none, { autocrlf: "true", coreEol: "native" }, "lf", { resolvedAction: "" }),
    { kind: "eol", worktreeEol: "crlf", autoText: true }, "no rule: core.autocrlf still converts");
  assert.equal(deriveLandingEolPolicy(none, config, "lf", { resolvedAction: "" }), RAW_EOL_POLICY);
  // A named driver such as `filter=false` carries a value and is refused.
  assert.equal(deriveLandingEolPolicy({ ...none, eol: "crlf", filter: "false" }, config, "lf"), RAW_EOL_POLICY);
  assert.equal(deriveLandingEolPolicy({ ...none, eol: "crlf", workingTreeEncoding: "false" }, config, "lf"), RAW_EOL_POLICY);
  // Only a boolean-set `ident` selects a conversion. Every other spelling is a
  // value Git does not read as true — including `-ident` and `ident=unset`,
  // which both display as `unset` — so none of them may hold up line endings.
  for (const ident of ["false", "unset", "true", "unspecified"]) {
    assert.deepEqual(deriveLandingEolPolicy({ ...none, eol: "crlf", ident }, config, "lf"),
      { kind: "eol", worktreeEol: "crlf", autoText: false }, `ident=${ident}`);
  }
  // Non-EOL conversions always win as a refusal.
  assert.equal(deriveLandingEolPolicy({ ...none, eol: "crlf", ident: "set" }, config, "lf"), RAW_EOL_POLICY);
  assert.equal(deriveLandingEolPolicy({ ...none, eol: "crlf", filter: "lfs" }, config, "lf"), RAW_EOL_POLICY);
  assert.equal(deriveLandingEolPolicy({ ...none, eol: "crlf", workingTreeEncoding: "UTF-8" }, config, "lf"), RAW_EOL_POLICY);
  assert.deepEqual(deriveLandingEolPolicy({ ...none, eol: "crlf", filter: "unset" }, config, "lf"), { kind: "eol", worktreeEol: "crlf", autoText: false });
});

test("an unresolvable policy stays byte-exact", async () => {
  const notARepo = await mkTmp("pi-eol-nogit-");
  try {
    // A non-Git source capture never asks, and asking is still safe.
    const disabled = createLandingEolPolicyReader({ sourceRoot: notARepo, enabled: false });
    assert.equal(await disabled.policyFor("f.txt"), RAW_EOL_POLICY);
    const outside = createLandingEolPolicyReader({ sourceRoot: notARepo, enabled: true });
    assert.equal(await outside.policyFor("f.txt"), RAW_EOL_POLICY);
  } finally {
    await rm(notARepo, { recursive: true, force: true });
  }
});

// ── content statistics: Git's printable/non-printable decision (#806) ────────

/** One line of `count` printable bytes, with the requested line ending. */
function line(count: number, eol: "\n" | "\r\n" = "\n"): Buffer {
  return Buffer.concat([Buffer.alloc(count, 0x61), Buffer.from(eol, "utf8")]);
}

const FORCED_CRLF: LandingEolPolicy = { kind: "eol", worktreeEol: "crlf", autoText: false };
const AUTO_CRLF: LandingEolPolicy = { kind: "eol", worktreeEol: "crlf", autoText: true };

interface ContentCase {
  name: string;
  /** Bytes as they sit in the working tree (CRLF) / as a stored blob (LF). */
  worktree: Buffer;
  blob: Buffer;
  /** Whether Git treats this content as text under the auto modes. */
  autoText: boolean;
  /**
   * Set when landing deliberately keeps the bytes exact even though Git would
   * convert them under an explicit rule, so the test asserts the refusal
   * instead of byte agreement with Git.
   */
  forcedRefusal?: string;
}

const CONTENT_CASES: ContentCase[] = [
  {
    name: "ordinary short text",
    worktree: Buffer.from("first line\r\nsecond line\r\n", "utf8"),
    blob: Buffer.from("first line\nsecond line\n", "utf8"),
    autoText: true,
  },
  {
    // Git counts printable and non-printable bytes and calls content binary
    // when printable < nonPrintable * 128. Short content with one control byte
    // is therefore binary to Git, and it leaves the line endings alone.
    name: "short text with one 0x01 is binary to Git",
    worktree: Buffer.concat([line(35, "\r\n"), Buffer.from("\x01\r\n", "latin1")]),
    blob: Buffer.concat([line(35), Buffer.from("\x01\n", "latin1")]),
    autoText: false,
  },
  {
    name: "long printable text with one 0x01 is text to Git",
    worktree: Buffer.concat([line(200, "\r\n"), Buffer.from("\x01\r\n", "latin1")]),
    blob: Buffer.concat([line(200), Buffer.from("\x01\n", "latin1")]),
    autoText: true,
  },
  {
    // 0x0b counts as non-printable, 0x0c does not: the same length decides
    // differently, which only a real ratio can model. 35 printable bytes are
    // below the 128-per-non-printable threshold, so only the classification of
    // the byte itself can change the outcome.
    name: "0x0b is non-printable to Git",
    worktree: Buffer.concat([line(35, "\r\n"), Buffer.from("\x0b\r\n", "latin1")]),
    blob: Buffer.concat([line(35), Buffer.from("\x0b\n", "latin1")]),
    autoText: false,
  },
  {
    name: "0x0c is printable to Git",
    worktree: Buffer.concat([line(35, "\r\n"), Buffer.from("\x0c\r\n", "latin1")]),
    blob: Buffer.concat([line(35), Buffer.from("\x0c\n", "latin1")]),
    autoText: true,
  },
  {
    // A carriage return with nothing after it is a lone carriage return, so Git
    // keeps these bytes distinct.
    name: "a terminal carriage return is lone",
    worktree: Buffer.from("a\r\nb\r", "latin1"),
    blob: Buffer.from("a\nb\r", "latin1"),
    autoText: false,
  },
  {
    // A final DOS EOF byte is excluded from the non-printable count, so this
    // short content is still text to Git and its line endings do normalize.
    name: "a terminal DOS EOF byte is not non-printable",
    worktree: Buffer.from("a\r\n\x1a", "latin1"),
    blob: Buffer.from("a\n\x1a", "latin1"),
    autoText: true,
  },
  {
    name: "a lone carriage return is left alone",
    worktree: Buffer.from("first line\rsecond line\r\n", "utf8"),
    blob: Buffer.from("first line\rsecond line\n", "utf8"),
    autoText: false,
  },
  {
    name: "a carriage return before a carriage return is lone",
    worktree: Buffer.concat([line(200, "\r\n"), Buffer.from("\r\r\n", "latin1")]),
    blob: Buffer.concat([line(200), Buffer.from("\r\n", "latin1")]),
    autoText: false,
  },
  {
    name: "a NUL byte is never converted",
    worktree: Buffer.concat([line(200, "\r\n"), Buffer.from("a\x00b\r\n", "latin1")]),
    blob: Buffer.concat([line(200), Buffer.from("a\x00b\n", "latin1")]),
    autoText: false,
    // Git converts such a blob under an explicit rule; landing keeps NUL content
    // byte-exact in both directions so binary content is never rewritten.
    forcedRefusal: "NUL content stays byte-exact even under an explicit rule",
  },
];

test("the content guard reproduces Git's binary decision for both directions", async (t) => {
  for (const auto of [true, false]) {
    for (const kase of CONTENT_CASES) {
      await t.test(`${kase.name} (${auto ? "auto" : "forced"} rule)`, async () => {
        const repo = await mkRepo("pi-eol-content-", auto
          ? { autocrlf: "true" }
          : { autocrlf: "false", attributes: { "": "* text eol=crlf" } });
        try {
          const policy = auto ? AUTO_CRLF : FORCED_CRLF;
          if (!auto && kase.forcedRefusal) {
            // Deliberate divergence: landing never rewrites content carrying
            // NUL, whichever rule asked, so binary bytes survive a landing.
            assert.equal(canonicalEolBytes(policy, kase.worktree), null, kase.forcedRefusal);
            assert.deepEqual(worktreeEolBytes(policy, kase.blob), kase.blob, kase.forcedRefusal);
            return;
          }
          const stored = await gitStores(repo, "f.txt", kase.worktree);
          const predictedClean = canonicalEolBytes(policy, kase.worktree) ?? kase.worktree;
          assert.deepEqual(predictedClean, stored, `clean form must match git for ${kase.name}`);

          const checkedOut = await gitChecksOut(repo, "f.txt", kase.blob);
          assert.deepEqual(worktreeEolBytes(policy, kase.blob), checkedOut,
            `installed form must match git checkout for ${kase.name}`);
        } finally {
          await rm(repo, { recursive: true, force: true });
        }
      });
    }
  }
});

test("the auto-mode ratio guard is the measured 128 printable per non-printable byte", () => {
  // One non-printable byte needs 128 printable bytes before Git calls the
  // content text; three need 384.
  for (const [nonPrintable, printable] of [[1, 127], [1, 128], [3, 383], [3, 384]] as const) {
    const bytes = Buffer.concat([line(printable), Buffer.from("\x01".repeat(nonPrintable), "latin1"), Buffer.from("\n", "latin1")]);
    const expected = printable >= nonPrintable * 128;
    assert.equal(canonicalEolBytes(AUTO_CRLF, bytes) !== null, expected,
      `printable ${printable}, non-printable ${nonPrintable}`);
  }
});

// ── checkout form: auto historical content vs an explicit rule (#806) ────────

const BLOB_CASES: Array<{ name: string; blob: Buffer }> = [
  { name: "line feeds only", blob: Buffer.from("a\nb\n", "utf8") },
  { name: "carriage returns already present", blob: Buffer.from("a\r\nb\r\n", "utf8") },
  { name: "mixed endings", blob: Buffer.from("a\r\nb\nc\r\n", "utf8") },
  { name: "lone carriage return", blob: Buffer.from("a\rb\n", "utf8") },
  { name: "NUL with a bare line feed", blob: Buffer.from("a\x00b\nc\n", "latin1") },
];

test("the installed form matches git checkout-index for every blob shape", async (t) => {
  for (const auto of [true, false]) {
    for (const kase of BLOB_CASES) {
      await t.test(`${kase.name} (${auto ? "auto" : "forced"})`, async () => {
        const repo = await mkRepo("pi-eol-blob-", auto
          ? { autocrlf: "true" }
          : { autocrlf: "false", attributes: { "": "* text eol=crlf" } });
        try {
          if (!auto && kase.name.startsWith("NUL")) {
            // Landing keeps NUL content byte-exact under an explicit rule too,
            // so binary content is never rewritten by a landing.
            assert.deepEqual(worktreeEolBytes(FORCED_CRLF, kase.blob), kase.blob);
            return;
          }
          const checkedOut = await gitChecksOut(repo, "f.txt", kase.blob);
          assert.deepEqual(worktreeEolBytes(auto ? AUTO_CRLF : FORCED_CRLF, kase.blob), checkedOut);
        } finally {
          await rm(repo, { recursive: true, force: true });
        }
      });
    }
  }
});

test("an explicit CRLF rule converts bare line feeds in a mixed blob without doubling pairs", () => {
  const mixed = Buffer.from("a\r\nb\nc\r\n", "utf8");
  assert.deepEqual(worktreeEolBytes(FORCED_CRLF, mixed), Buffer.from("a\r\nb\r\nc\r\n", "utf8"));
  // Already-CRLF content is unchanged: no doubled carriage returns.
  assert.deepEqual(worktreeEolBytes(FORCED_CRLF, Buffer.from("a\r\nb\r\n", "utf8")), Buffer.from("a\r\nb\r\n", "utf8"));
  // Auto mode keeps Git's historical-content guard: such a blob is checked out
  // exactly as stored.
  assert.deepEqual(worktreeEolBytes(AUTO_CRLF, mixed), mixed);
});

// ── streaming and buffered writes must take the same decision (#806) ─────────

function streamBytes(policy: LandingEolPolicy, blob: Buffer, chunkSize: number): Buffer {
  const transform = createWorktreeEolTransform(policy);
  const parts: Buffer[] = [];
  for (let offset = 0; offset < blob.length; offset += chunkSize) {
    parts.push(transform.push(blob.subarray(offset, offset + chunkSize)));
  }
  // The caller re-streams the blob verbatim when the conversion was not
  // faithful, exactly as the buffered path installs the blob unchanged.
  return transform.needsRawRestream() ? blob : Buffer.concat(parts);
}

test("the streaming write installs exactly what the buffered write installs", () => {
  for (const policy of [AUTO_CRLF, FORCED_CRLF, RAW_EOL_POLICY]) {
    for (const kase of BLOB_CASES) {
      for (const content of CONTENT_CASES) {
        for (const size of [1, 2, 7, 64, 1 << 20]) {
          const blob = Buffer.concat([kase.blob, content.blob]);
          assert.deepEqual(streamBytes(policy, blob, size), worktreeEolBytes(policy, blob),
            `policy ${policy.kind}/${policy.kind === "eol" ? `${policy.worktreeEol}${policy.autoText ? "/auto" : "/forced"}` : ""} blob ${kase.name}+${content.name} chunk ${size}`);
        }
      }
    }
  }
});

test("a clean blob with a NUL byte and a bare line feed is never rewritten while streaming", () => {
  // No carriage return at all: a transform that only watched for mixed endings
  // would happily convert this, while the buffered path preserves it.
  const blob = Buffer.from("header\x00body\nmore\n", "latin1");
  for (const policy of [AUTO_CRLF, FORCED_CRLF]) {
    const transform = createWorktreeEolTransform(policy);
    transform.push(blob);
    assert.equal(transform.needsRawRestream(), true, `${policy.kind} policy must ask for the raw bytes`);
    assert.deepEqual(streamBytes(policy, blob, 3), blob);
  }
});

// ── Git's stage-0 safeguard (#806) ───────────────────────────────────────────

test("a stage-0 blob that already carries carriage returns blocks auto-mode equivalence", async () => {
  for (const forced of [false, true]) {
    const repo = await mkRepo("pi-eol-stage0-", forced
      ? { autocrlf: "false", attributes: { "": "* text eol=crlf" } }
      : { autocrlf: "true" });
    try {
      // The historical state: the index entry itself stores CRLF content.
      const crlfOid = gitWithInput(repo, ["hash-object", "-w", "--stdin"], CRLF);
      await git(repo, "update-index", "--add", "--cacheinfo", `100644,${crlfOid},f.txt`);

      const reader = createLandingEolPolicyReader({ sourceRoot: repo, enabled: true });
      const policy = await reader.policyFor("f.txt");
      const canonicalId = await reader.canonicalEquivalenceBlobId("f.txt", CRLF, "sha1");

      if (forced) {
        // An explicit rule normalizes whatever the index holds.
        assert.deepEqual(canonicalId, hashGitBlob(LF, "sha1"));
      } else {
        // Git would store these working-tree bytes unchanged, so the LF form is
        // not what the repository holds and no difference may be ignored.
        assert.equal(canonicalId, null);
        assert.equal(canonicalEolBytes(policy, CRLF) !== null, true,
          "the content itself is convertible; only the safeguard refuses the comparison");
      }

      // Nothing is ignored when the bytes are already in the compared form, so
      // the safeguard does not interfere with an ordinary raw comparison.
      assert.equal(await reader.canonicalEquivalenceBlobId("f.txt", LF, "sha1"), hashGitBlob(LF, "sha1"));
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  }
});

test("a path whose index entry has line-feed content keeps its canonical equivalence", async () => {
  const repo = await mkRepo("pi-eol-stage0-lf-", { autocrlf: "true" });
  try {
    const lfOid = gitWithInput(repo, ["hash-object", "-w", "--stdin"], LF);
    await git(repo, "update-index", "--add", "--cacheinfo", `100644,${lfOid},f.txt`);
    const reader = createLandingEolPolicyReader({ sourceRoot: repo, enabled: true });
    assert.equal(await reader.canonicalEquivalenceBlobId("f.txt", CRLF, "sha1"), hashGitBlob(LF, "sha1"));
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("an untracked path has no stage-0 content to safeguard", async () => {
  const repo = await mkRepo("pi-eol-stage0-none-", { autocrlf: "true" });
  try {
    // An existing but untracked path: Git has no stage-0 blob to safeguard, so
    // adding these bytes would normalize them.
    await writeFile(join(repo, "brand-new.txt"), CRLF);
    const reader = createLandingEolPolicyReader({ sourceRoot: repo, enabled: true });
    assert.equal(await reader.canonicalEquivalenceBlobId("brand-new.txt", CRLF, "sha1"), hashGitBlob(LF, "sha1"));
    // A path that is not on disk at all resolves conservatively instead.
    assert.equal(await reader.canonicalEquivalenceBlobId("nowhere/deep.txt", CRLF, "sha1"), null);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

// ── the probe names the path it asked about (#806) ──────────────────────────

test("a filename containing glob metacharacters is probed by name, never as a pathspec", async () => {
  const repo = await mkRepo("pi-eol-glob-", { autocrlf: "true" });
  try {
    // `a[0-9].txt` is a legal filename that Git's pathspec engine would also
    // read as a character class matching `a1.txt`. The two paths deliberately
    // get different stage-0 classes: the neighbor carries carriage returns, the
    // literal file does not.
    const crlfOid = gitWithInput(repo, ["hash-object", "-w", "--stdin"], CRLF);
    const lfOid = gitWithInput(repo, ["hash-object", "-w", "--stdin"], LF);
    await git(repo, "update-index", "--add", "--cacheinfo", `100644,${crlfOid},a1.txt`);
    await git(repo, "update-index", "--add", "--cacheinfo", `100644,${lfOid},a[0-9].txt`);

    // Git itself decides per path: the neighbor's bytes are stored as they are,
    // the literal file's are normalized.
    async function stageFresh(path: string, worktree: Buffer): Promise<Buffer> {
      await writeFile(join(repo, path), worktree);
      await git(repo, "add", "-f", "--", path);
      return gitRaw(repo, "cat-file", "blob", `:${path}`);
    }
    assert.deepEqual(await stageFresh("a1.txt", CRLF), CRLF, "git keeps the neighbor's carriage returns");
    assert.deepEqual(await stageFresh("a[0-9].txt", CRLF), LF, "git normalizes the literal file");

    const reader = createLandingEolPolicyReader({ sourceRoot: repo, enabled: true });
    // Each path's own index class controls its own comparison. Without literal
    // pathspecs Git reports both paths for the glob-shaped name and the probe
    // can only fail closed, so the first assertion pins the fix.
    assert.equal(await reader.canonicalEquivalenceBlobId("a[0-9].txt", CRLF, "sha1"), hashGitBlob(LF, "sha1"));
    assert.equal(await reader.canonicalEquivalenceBlobId("a1.txt", CRLF, "sha1"), null);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

// ── Git's resolved action, not an inferred display string (#806) ─────────────

test("the resolved attribute action decides the cases check-attr cannot", async (t) => {
  const cases = [
    {
      // `-crlf` asserts the path is not text, and `eol` does not override that.
      name: "-crlf eol=crlf", attributes: "* -crlf eol=crlf", expected: RAW_EOL_POLICY, stored: CRLF, checkedOut: LF,
    },
    {
      // A literal `crlf=set` value is not the legacy `crlf` rule at all.
      name: "crlf=set", attributes: "* crlf=set", expected: RAW_EOL_POLICY, stored: CRLF, checkedOut: LF,
    },
    {
      name: "crlf=set eol=crlf", attributes: "* crlf=set eol=crlf",
      expected: FORCED_CRLF, stored: LF, checkedOut: CRLF,
    },
    {
      // A bare `text` rule with no `eol` takes the working-tree ending from
      // core.eol, which check-attr never reports.
      name: "text with core.eol=crlf", attributes: "* text",
      expected: FORCED_CRLF, stored: LF, checkedOut: CRLF,
    },
    {
      name: "text=auto with core.eol=crlf", attributes: "* text=auto",
      expected: { kind: "eol", worktreeEol: "crlf", autoText: true }, stored: LF, checkedOut: CRLF,
    },
  ] as const;
  for (const kase of cases) {
    await t.test(kase.name, async () => {
      const repo = await mkRepo("pi-eol-resolved-", {
        autocrlf: "false", coreEol: "crlf", attributes: { "": kase.attributes },
      });
      try {
        assert.deepEqual(await gitStores(repo, "f.txt", CRLF), kase.stored, "git's clean form");
        assert.deepEqual(await gitChecksOut(repo, "f.txt", LF), kase.checkedOut, "git's checkout form");
        const reader = createLandingEolPolicyReader({ sourceRoot: repo, enabled: true });
        assert.deepEqual(await reader.policyFor("f.txt"), kase.expected);
      } finally {
        await rm(repo, { recursive: true, force: true });
      }
    });
  }
});

test("core.eol is honoured in both directions, whichever line ending is native", () => {
  const text = { text: "set", crlf: "unspecified", eol: "unspecified", ident: "unspecified", filter: "unspecified", workingTreeEncoding: "unspecified" };
  const noRule = { ...text, text: "unspecified" };
  const forced = { resolvedAction: "text" } as const;
  const auto = { resolvedAction: "text=auto" } as const;
  for (const native of ["lf", "crlf"] as const) {
    // An explicit core.eol wins over the platform default.
    assert.deepEqual(deriveLandingEolPolicy(text, { autocrlf: "false", coreEol: "lf" }, native, forced),
      { kind: "eol", worktreeEol: "lf", autoText: false });
    assert.deepEqual(deriveLandingEolPolicy(text, { autocrlf: "false", coreEol: "crlf" }, native, forced),
      { kind: "eol", worktreeEol: "crlf", autoText: false });
    assert.deepEqual(deriveLandingEolPolicy(text, { autocrlf: "false", coreEol: "native" }, native, forced),
      { kind: "eol", worktreeEol: native, autoText: false });
    assert.deepEqual(deriveLandingEolPolicy(text, { autocrlf: "false", coreEol: "crlf" }, native, auto),
      { kind: "eol", worktreeEol: "crlf", autoText: true });
    // core.autocrlf overrides core.eol, as Git's smudge path does.
    assert.deepEqual(deriveLandingEolPolicy(text, { autocrlf: "true", coreEol: "lf" }, native, forced),
      { kind: "eol", worktreeEol: "crlf", autoText: false });
    assert.deepEqual(deriveLandingEolPolicy(text, { autocrlf: "input", coreEol: "crlf" }, native, forced),
      { kind: "eol", worktreeEol: "lf", autoText: false });
    // The same holds through the attribute fallback, where `text=auto` forces
    // conversion without naming an ending.
    assert.deepEqual(deriveLandingEolPolicy({ ...text, text: "auto" }, { autocrlf: "false", coreEol: "lf" }, native),
      { kind: "eol", worktreeEol: "lf", autoText: true });
    // Without any text rule, core.eol converts nothing.
    assert.equal(deriveLandingEolPolicy(noRule, { autocrlf: "false", coreEol: "crlf" }, native), RAW_EOL_POLICY);
    assert.equal(deriveLandingEolPolicy(noRule, { autocrlf: "false", coreEol: "crlf" }, native, { resolvedAction: "" }),
      RAW_EOL_POLICY);
  }
});

test("an incoming path with no index entry still gets Git's resolved attributes", async (t) => {
  // The wave artifact directory is a plain Linux directory whose name may
  // legally contain a colon — the very separator of Git's alternate-object path
  // list, which the probe therefore has to quote.
  const spellings = [
    { name: "plain object directory", prefix: "pi-eol-overlay-wave-" },
    ...(process.platform === "win32"
      ? []
      : [{ name: "object directory containing a colon", prefix: "pi-eol-overlay-wa:ve-" }]),
  ];
  for (const spelling of spellings) {
  await t.test(spelling.name, async () => {
  // The integrated tree lives in a separate object store, reached read-only.
  // Both views carry the same attribute file, which is what lets the overlay
  // supply the resolved action at all.
  const attributes = "* text\n*.auto text=auto\n";
  const wave = await mkTmp(spelling.prefix);
  const work = await mkTmp("pi-eol-overlay-work-");
  const source = await mkRepo("pi-eol-overlay-src-", {
    autocrlf: "false", coreEol: "crlf", attributes: { "": attributes.trim() },
  });
  try {
    await git(wave, "init", "-q", "--bare", ".");
    await git(work, "init", "-q", "--initial-branch=main");
    await git(work, "config", "user.email", "test@example.com");
    await git(work, "config", "user.name", "Test");
    await writeFile(join(work, ".gitattributes"), attributes, "utf8");
    await writeFile(join(work, "new.txt"), LF);
    await writeFile(join(work, "new.auto"), LF);
    await git(work, "add", ".");
    await git(work, "commit", "-q", "-m", "integrated");
    await git(work, "push", "-q", wave, "HEAD:refs/heads/integrated");
    const treeish = await git(wave, "rev-parse", "refs/heads/integrated");

    // The source checkout has never heard of new.txt: no index entry, no file.
    await writeFile(join(source, "tracked.txt"), "tracked\n");
    await git(source, "add", ".");
    await git(source, "commit", "-q", "-m", "base");

    const without = createLandingEolPolicyReader({ sourceRoot: source, enabled: true });
    assert.deepEqual(await without.policyFor("new.txt"), RAW_EOL_POLICY,
      "without the bound tree the attributes cannot be resolved at all");

    const reader = createLandingEolPolicyReader({
      sourceRoot: source, enabled: true, incomingTree: { repositoryPath: wave, treeish },
    });
    assert.deepEqual(await reader.policyFor("new.txt"), FORCED_CRLF,
      "the integrated tree supplies Git's own resolution for the incoming path");
    assert.deepEqual(await reader.policyFor("tracked.txt"), FORCED_CRLF);

    // A CRLF worktree copy of the same attribute lines establishes the same
    // evidence: it is what a CRLF checkout of the integrated tree would hold.
    await writeFile(join(source, ".gitattributes"), attributes.replace(/\n/g, "\r\n"), "utf8");
    const crlfWorktree = createLandingEolPolicyReader({
      sourceRoot: source, enabled: true, incomingTree: { repositoryPath: wave, treeish },
    });
    assert.deepEqual(await crlfWorktree.policyFor("new.txt"), FORCED_CRLF,
      "a CRLF worktree attribute copy still establishes the incoming file");

    // With identical attribute evidence in both views, an auto-governed incoming
    // path still has no source stage-0 record, so no canonical form is granted:
    // the overlay's index class is never treated as evidence about the index.
    const autoSource = await mkRepo("pi-eol-overlay-auto-", {
      autocrlf: "false", attributes: { "": attributes.trim() },
    });
    try {
      const auto = createLandingEolPolicyReader({
        sourceRoot: autoSource, enabled: true, incomingTree: { repositoryPath: wave, treeish },
      });
      const policy = await auto.policyFor("new.auto");
      assert.equal(policy.kind, "eol");
      assert.equal(policy.kind === "eol" && policy.autoText, true, "the incoming rule is the guarded auto mode");
      assert.equal(await auto.canonicalComparisonBytes("new.auto", CRLF), null,
        "no source stage-0 record means no granted equivalence");
    } finally {
      await rm(autoSource, { recursive: true, force: true });
    }
  } finally {
    await rm(wave, { recursive: true, force: true });
    await rm(work, { recursive: true, force: true });
    await rm(source, { recursive: true, force: true });
  }
  });
  }
});

// ── a present non-EOL attribute is conversion-managed whatever it displays ───

test("a present non-EOL attribute stays byte-exact whatever value it displays", async (t) => {
  const spellings = [
    { name: "filter=unset", rule: "filter=unset", driver: "unset" },
    { name: "filter=unspecified", rule: "filter=unspecified", driver: "unspecified" },
    { name: "filter=false", rule: "filter=false", driver: "false" },
    { name: "bare filter", rule: "filter", driver: "filter" },
    { name: "working-tree-encoding=unset", rule: "working-tree-encoding=unset", driver: "" },
  ];
  for (const kase of spellings) {
    await t.test(kase.name, async () => {
      const repo = await mkRepo("pi-eol-non-eol-attr-", {
        autocrlf: "false", attributes: { "": `* text eol=crlf ${kase.rule}` },
      });
      try {
        // A driver that would report its own execution. Landing never runs a
        // driver, and the sentinel proves the probe did not either.
        const sentinel = join(repo, "driver-ran");
        if (kase.driver) {
          await git(repo, "config", `filter.${kase.driver}.clean`, `echo x > ${sentinel}`);
          await git(repo, "config", `filter.${kase.driver}.smudge`, `echo x >> ${sentinel}`);
        }
        const reader = createLandingEolPolicyReader({ sourceRoot: repo, enabled: true });
        // The EOL rule alone would convert; the other attribute decides that the
        // bytes can only be produced by a driver landing never invokes.
        assert.deepEqual(await reader.policyFor("f.txt"), RAW_EOL_POLICY);
        assert.equal(await reader.canonicalComparisonBytes("f.txt", CRLF), null);
        assert.deepEqual(worktreeEolBytes(await reader.policyFor("f.txt"), LF), LF);
        assert.equal(existsSync(sentinel), false, "no filter driver was executed");
      } finally {
        await rm(repo, { recursive: true, force: true });
      }
    });
  }
  // The control: the same checkout without the attribute does convert, so the
  // refusals above come from the attribute being present, not from the probe.
  const repo = await mkRepo("pi-eol-non-eol-attr-control-", {
    autocrlf: "false", attributes: { "": "* text eol=crlf" },
  });
  try {
    const reader = createLandingEolPolicyReader({ sourceRoot: repo, enabled: true });
    assert.deepEqual(await reader.policyFor("f.txt"), FORCED_CRLF);
    assert.deepEqual(await reader.canonicalComparisonBytes("f.txt", CRLF), LF);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

// ── statistics are finalized once, at end of input (#806) ───────────────────

test("statistics finalize at end of input for both the buffered and the streaming decision", () => {
  // A carriage return with nothing after it is a lone carriage return.
  assert.equal(canonicalEolBytes(AUTO_CRLF, Buffer.from("a\r\nb\r", "latin1")), null);
  // A final DOS EOF byte is excluded from the non-printable count.
  assert.deepEqual(canonicalEolBytes(AUTO_CRLF, Buffer.from("a\r\n\x1a", "latin1")),
    Buffer.from("a\n\x1a", "latin1"));
  // The same byte, no longer final, is counted and makes the content binary.
  assert.equal(canonicalEolBytes(AUTO_CRLF, Buffer.concat([line(35), Buffer.from("\x1a\n", "latin1")])), null);

  // The install direction finalizes identically, for every chunk split.
  const terminalDosEof = Buffer.concat([line(35), Buffer.from("\x1a", "latin1")]);
  const converted = Buffer.concat([line(35, "\r\n"), Buffer.from("\x1a", "latin1")]);
  assert.deepEqual(worktreeEolBytes(AUTO_CRLF, terminalDosEof), converted);
  const midDosEof = Buffer.concat([line(35), Buffer.from("\x1a\n", "latin1")]);
  assert.deepEqual(worktreeEolBytes(AUTO_CRLF, midDosEof), midDosEof);
  for (const chunkSize of [1, 3, 7, 64]) {
    assert.deepEqual(streamBytes(AUTO_CRLF, terminalDosEof, chunkSize), converted, `chunk ${chunkSize}`);
    assert.deepEqual(streamBytes(AUTO_CRLF, midDosEof, chunkSize), midDosEof, `chunk ${chunkSize}`);
  }
});

// ── the binary index content class is not the -text attribute (#806) ─────────

test("binary stage-0 content requires proof of absent CRLF before ignoring line endings", async () => {
  const repo = await mkRepo("pi-eol-stage0-binary-", { autocrlf: "true" });
  try {
    // A stage-0 blob Git classifies as binary content (`i/-text`) because of its
    // NUL byte, while its line endings are line feeds. Such content has no
    // carriage-return line ending for Git to protect.
    for (const ending of ["\n", "\r\n"]) {
      const binary = Buffer.from(`first line\x00second line${ending}`, "latin1");
      const binaryOid = gitWithInput(repo, ["hash-object", "-w", "--stdin"], binary);
      await git(repo, "update-index", "--add", "--cacheinfo", `100644,${binaryOid},f.txt`);
      await writeFile(join(repo, "f.txt"), CRLF);
      assert.match(await git(repo, "ls-files", "--eol", "--", "f.txt"), /^i\/-text/);

      const reader = createLandingEolPolicyReader({ sourceRoot: repo, enabled: true });
      assert.deepEqual(await reader.canonicalComparisonBytes("f.txt", CRLF), ending === "\n" ? LF : null);
      await git(repo, "add", "-f", "--", "f.txt");
      const stored = await gitRaw(repo, "cat-file", "blob", ":f.txt");
      if (ending === "\n") assert.deepEqual(stored, LF, "Git converts text when the prior binary blob has no CRLF");
      else assert.ok(stored.equals(LF) || stored.equals(CRLF),
        "regardless of Git version's binary-index safeguard, landing declines unproven equivalence");
    }
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("an ignored existing path still gets its own conversion rules", async () => {
  const repo = await mkRepo("pi-eol-ignored-", { autocrlf: "false", attributes: { "": "* text eol=crlf" } });
  try {
    await writeFile(join(repo, ".gitignore"), "hidden.txt\n", "utf8");
    await writeFile(join(repo, "hidden.txt"), LF);
    assert.match(await git(repo, "check-ignore", "-v", "--", "hidden.txt"), /hidden\.txt/);
    // Ignore rules say nothing about line endings, so the path is still resolved
    // through Git's own attributes rather than falling back to raw bytes.
    const reader = createLandingEolPolicyReader({ sourceRoot: repo, enabled: true });
    assert.deepEqual(await reader.policyFor("hidden.txt"), FORCED_CRLF);
    assert.deepEqual(await reader.canonicalComparisonBytes("hidden.txt", CRLF), LF);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

// ── an ambiguous legacy attribute never grants conversion (#806) ────────────

test("an unresolved literal crlf value never grants line-ending equivalence", async () => {
  const nativeEol = process.platform === "win32" ? "crlf" : "lf";
  for (const rule of ["* crlf=set", "* crlf"] as const) {
    const repo = await mkRepo("pi-eol-crlf-ambiguous-", { autocrlf: "false", attributes: { "": rule } });
    try {
      // `git check-attr` prints `set` for both spellings, and Git's own answer
      // differs: only the bare rule is a conversion rule.
      await writeFile(join(repo, "f.txt"), LF);
      await git(repo, "add", ".");
      await git(repo, "commit", "-q", "-m", "base");
      assert.deepEqual(await gitStores(repo, "other.txt", CRLF), rule === "* crlf" ? LF : CRLF,
        `git itself: ${rule}`);

      const reader = createLandingEolPolicyReader({ sourceRoot: repo, enabled: true });
      // A resolvable path gets Git's resolution, so the bare rule still forces.
      assert.deepEqual(await reader.policyFor("f.txt"), rule === "* crlf"
        ? { kind: "eol", worktreeEol: nativeEol, autoText: false }
        : RAW_EOL_POLICY, `resolved: ${rule}`);

      // An unresolvable path falls back to the attributes alone. There the
      // ambiguity must stay byte-exact rather than authorize ignoring carriage
      // returns that Git would store verbatim.
      assert.deepEqual(await reader.policyFor("sub/brand-new.txt"), RAW_EOL_POLICY, `unresolved: ${rule}`);
      assert.equal(await reader.canonicalComparisonBytes("sub/brand-new.txt", CRLF), null, `unresolved: ${rule}`);
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  }
});

// ── the probes never fetch, and an unreadable record never grants (#806) ─────

test("the probes neither fetch a missing promisor object nor trust its unreadable index record", async () => {
  const origin = await mkRepo("pi-eol-promisor-origin-", { autocrlf: "false" });
  const clone = join(await mkTmp("pi-eol-promisor-clone-"), "checkout");
  try {
    await writeFile(join(origin, "f.txt"), LF);
    await git(origin, "add", ".");
    await git(origin, "commit", "-q", "-m", "base");
    // A server that can serve partial clones, so the clone really lacks blobs.
    await git(origin, "config", "uploadpack.allowFilter", "true");
    await git(origin, "config", "uploadpack.allowAnySHA1InWant", "true");
    await git(dirname(clone), "clone", "-q", "--filter=blob:none", "--no-checkout", `file://${origin}`, clone);
    await git(clone, "config", "core.autocrlf", "true");
    // A partial clone with --no-checkout leaves the index empty; populate it from
    // the tree (trees are local) so the path is genuinely tracked while its blob
    // is genuinely absent.
    await git(clone, "read-tree", "HEAD");
    // The checkout is a working checkout of a text path in an auto mode.
    await writeFile(join(clone, "f.txt"), CRLF);

    // The promisor is reachable, so a later unchanged object store is evidence
    // that nothing was fetched, not evidence that a fetch would have failed.
    assert.notEqual((await git(clone, "ls-remote", "--heads", "origin")).trim(), "", "promisor is reachable");
    const objects = async (): Promise<number> =>
      Number((await git(clone, "cat-file", "--batch-all-objects", "--batch-check")).split("\n").filter((l) => l !== "").length);
    const before = await objects();
    assert.ok(before > 0);

    const reader = createLandingEolPolicyReader({ sourceRoot: clone, enabled: true });
    // The attribute probe reads the indexed `.gitattributes` and the EOL probe
    // reads the indexed blob: in a partial clone either one could ask Git to
    // fetch the object into the source object store.
    assert.equal(await reader.canonicalEquivalenceBlobId("f.txt", CRLF, "sha1"), null,
      "an unreadable cached record must not authorize auto-mode equivalence");
    assert.equal(await reader.canonicalComparisonBytes("f.txt", CRLF), null);
    assert.equal(await objects(), before, "no object was fetched into the source object store");

    // The distinction is only about the cached pass: a path Git reports as
    // untracked genuinely has no stage-0 content to safeguard, and that record
    // still grants equivalence even though its `i/` class is empty too.
    await writeFile(join(clone, "fresh.txt"), CRLF);
    assert.deepEqual(await reader.canonicalComparisonBytes("fresh.txt", CRLF), LF,
      "an untracked record is still recognized as having no stage-0 content");
    assert.equal(await objects(), before, "still nothing fetched");

    // Finally, prove the fixture really is partial and that the guard is what
    // stopped the fetch: the same lookup with the guard removed does fetch.
    await git(clone, "ls-files", "--eol", "--", "f.txt");
    assert.equal(await objects(), before + 1,
      "without the guard Git fetches the promisor blob");
  } finally {
    await rm(origin, { recursive: true, force: true });
    await rm(dirname(clone), { recursive: true, force: true });
  }
});

test("an index entry with no readable blob class is never read as having no stage-0 content", async () => {
  const repo = await mkRepo("pi-eol-gitlink-", { autocrlf: "true" });
  try {
    // A submodule entry is a cached index record whose `i/` class is empty
    // because there is no blob to classify — the shape that must not be
    // confused with "this path has no stage-0 content".
    const child = join(repo, "sub");
    await mkdir(child, { recursive: true });
    await git(child, "init", "-q", ".");
    await git(child, "config", "user.email", "test@example.com");
    await git(child, "config", "user.name", "Test");
    await writeFile(join(child, "x.txt"), "x\n");
    await git(child, "add", ".");
    await git(child, "commit", "-q", "-m", "child");
    await git(repo, "-c", "protocol.file.allow=always", "submodule", "add", "-q", "./sub", "sub");

    assert.match(await git(repo, "ls-files", "--eol", "--", "sub"), /^i\/\s/);
    const reader = createLandingEolPolicyReader({ sourceRoot: repo, enabled: true });
    assert.deepEqual(await reader.policyFor("sub"), AUTO_CRLF);
    assert.equal(await reader.canonicalComparisonBytes("sub", CRLF), null,
      "the empty cached class fails closed instead of granting equivalence");
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

// ── ident selects a conversion only when it is boolean-set (#806) ───────────

test("ident blocks line endings only when it is boolean-set", async (t) => {
  const spellings = [
    { name: "bare ident", rule: "ident", blocks: true },
    { name: "-ident", rule: "-ident", blocks: false },
    { name: "ident=unset", rule: "ident=unset", blocks: false },
    { name: "ident=false", rule: "ident=false", blocks: false },
    { name: "ident=true", rule: "ident=true", blocks: false },
  ] as const;
  for (const kase of spellings) {
    await t.test(kase.name, async () => {
      const repo = await mkRepo("pi-eol-ident-", {
        autocrlf: "false", attributes: { "": `* text eol=crlf ${kase.rule}` },
      });
      try {
        // Git converts line endings whichever spelling is used: only the
        // boolean-set form enables `$Id$` expansion at all.
        assert.deepEqual(await gitStores(repo, "f.txt", CRLF), LF, "git still normalizes on check-in");
        assert.deepEqual(await gitChecksOut(repo, "f.txt", LF), CRLF, "git still converts on checkout");

        const reader = createLandingEolPolicyReader({ sourceRoot: repo, enabled: true });
        if (kase.blocks) {
          assert.deepEqual(await reader.policyFor("f.txt"), RAW_EOL_POLICY);
          assert.equal(await reader.canonicalComparisonBytes("f.txt", CRLF), null);
        } else {
          assert.deepEqual(await reader.policyFor("f.txt"), FORCED_CRLF);
          assert.deepEqual(await reader.canonicalComparisonBytes("f.txt", CRLF), LF);
        }
      } finally {
        await rm(repo, { recursive: true, force: true });
      }
    });
  }
});

// ── an unreadable indexed .gitattributes never authorizes normalization ──────

test("an unreadable indexed .gitattributes never authorizes normalization", async () => {
  const origin = await mkRepo("pi-eol-attr-promisor-origin-", { autocrlf: "false" });
  const clone = join(await mkTmp("pi-eol-attr-promisor-"), "checkout");
  try {
    await writeFile(join(origin, ".gitattributes"), "* text eol=crlf\n", "utf8");
    await mkdir(join(origin, "sub"), { recursive: true });
    await writeFile(join(origin, "sub", ".gitattributes"), "* -text\n", "utf8");
    await writeFile(join(origin, "sub", "f.txt"), LF);
    await writeFile(join(origin, "root.txt"), LF);
    await git(origin, "add", ".");
    await git(origin, "commit", "-q", "-m", "base");
    // The truth in a complete repository: the deeper rule wins, so Git keeps
    // these bytes verbatim while the root-level path converts.
    assert.match(await git(origin, "ls-files", "--eol", "--", "sub/f.txt"), /attr\/-text/);
    assert.match(await git(origin, "ls-files", "--eol", "--", "root.txt"), /attr\/text eol=crlf/);

    await git(origin, "config", "uploadpack.allowFilter", "true");
    await git(origin, "config", "uploadpack.allowAnySHA1InWant", "true");
    await git(dirname(clone), "clone", "-q", "--filter=blob:none", "--no-checkout", `file://${origin}`, clone);
    await git(clone, "config", "core.autocrlf", "false");
    await git(clone, "read-tree", "HEAD");
    const objects = async (): Promise<number> =>
      Number((await git(clone, "cat-file", "--batch-all-objects", "--batch-check")).split("\n").filter((l) => l !== "").length);

    // Hydrate the target blob and the root attribute file, and leave the deeper
    // `sub/.gitattributes` absent: the attribute probe then answers from what it
    // could read, and reports the root rule for `sub/f.txt`.
    for (const path of ["sub/f.txt", ".gitattributes", "root.txt"]) {
      const oid = (await git(clone, "ls-files", "-s", "--", path)).split(/\s+/)[1]!;
      await git(clone, "cat-file", "blob", oid);
    }
    const hydrated = await objects();

    const reader = createLandingEolPolicyReader({ sourceRoot: clone, enabled: true });
    assert.deepEqual(await reader.policyFor("sub/f.txt"), RAW_EOL_POLICY,
      "the missing rule that says -text is never assumed to be absent");
    assert.equal(await reader.canonicalComparisonBytes("sub/f.txt", CRLF), null);
    assert.equal(await reader.canonicalComparisonBytes("sub/f.txt", LF), null);
    // Only the governed directory fails: the readable root rule still applies.
    assert.deepEqual(await reader.policyFor("root.txt"), FORCED_CRLF);
    assert.deepEqual(await reader.canonicalComparisonBytes("root.txt", CRLF), LF);
    assert.equal(await objects(), hydrated, "no attribute blob was hydrated by the probes");
  } finally {
    await rm(origin, { recursive: true, force: true });
    await rm(dirname(clone), { recursive: true, force: true });
  }
});

// ── probe failures settle instead of hanging or granting (#806) ─────────────

test("a probe that is aborted or overflows settles and keeps the path byte-exact", async () => {
  const repo = await mkRepo("pi-eol-probe-settle-", { autocrlf: "true" });
  try {
    await writeFile(join(repo, "f.txt"), CRLF);

    // An already-aborted signal: every probe fails at spawn instead of hanging.
    const controller = new AbortController();
    controller.abort();
    const aborted = createLandingEolPolicyReader({
      sourceRoot: repo, enabled: true, signal: controller.signal,
    });
    assert.deepEqual(await aborted.policyFor("f.txt"), RAW_EOL_POLICY);
    assert.equal(await aborted.canonicalComparisonBytes("f.txt", CRLF), null);

    // The same checkout resolves normally afterwards: nothing lingered or wedged.
    const reader = createLandingEolPolicyReader({ sourceRoot: repo, enabled: true });
    assert.deepEqual(await reader.policyFor("f.txt"), AUTO_CRLF);
    assert.deepEqual(await reader.canonicalComparisonBytes("f.txt", CRLF), LF);

    // An attribute set large enough to exceed the probe's output cap: the probe
    // rejects on overflow, the path stays byte-exact, and the outcome is cached
    // rather than retried on every call.
    const rules = Array.from({ length: 100_000 }, (_, i) => `* other${i}=x`).join("\n");
    await writeFile(join(repo, ".gitattributes"), `${rules}\n* text eol=crlf\n`, "utf8");
    const oversized = createLandingEolPolicyReader({ sourceRoot: repo, enabled: true });
    assert.deepEqual(await oversized.policyFor("f.txt"), RAW_EOL_POLICY,
      "an unreadable probe response fails closed");
    assert.deepEqual(await oversized.policyFor("f.txt"), RAW_EOL_POLICY, "the refusal is cached");
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

// ── an unmerged attribute entry is never read as "no attribute file" ─────────

test("an unmerged .gitattributes with a missing stage-2 blob fails closed without hydrating", async () => {
  const origin = await mkRepo("pi-eol-attr-unmerged-origin-", { autocrlf: "false" });
  const clone = join(await mkTmp("pi-eol-attr-unmerged-"), "checkout");
  try {
    await writeFile(join(origin, ".gitattributes"), "* text eol=crlf\n", "utf8");
    await mkdir(join(origin, "sub"), { recursive: true });
    await writeFile(join(origin, "sub", ".gitattributes"), "* -text\n", "utf8");
    await writeFile(join(origin, "sub", "f.txt"), LF);
    await git(origin, "add", ".");
    await git(origin, "commit", "-q", "-m", "base");
    // A second, unrelated attribute blob: it exists in the promisor and is never
    // fetched, so it can stand in for the missing stage-2 content.
    const stageTwoOid = gitWithInput(origin, ["hash-object", "-w", "--stdin"], Buffer.from("* -text\n")).trim();
    await git(origin, "config", "uploadpack.allowFilter", "true");
    await git(origin, "config", "uploadpack.allowAnySHA1InWant", "true");

    await git(dirname(clone), "clone", "-q", "--filter=blob:none", "--no-checkout", `file://${origin}`, clone);
    await git(clone, "config", "core.autocrlf", "false");
    await git(clone, "read-tree", "HEAD");
    // Only the root attribute file and the target blob are present.
    for (const path of [".gitattributes", "sub/f.txt"]) {
      const oid = (await git(clone, "ls-files", "-s", "--", path)).split(/\s+/)[1]!;
      await git(clone, "cat-file", "blob", oid);
    }
    // Make the attribute entry unmerged with no stage 0: Git can resolve the
    // rules from stage 2, whose blob is not here.
    const stageOneOid = (await git(origin, "rev-parse", "HEAD:sub/.gitattributes")).trim();
    const indexInfo = `100644 ${stageOneOid} 1\tsub/.gitattributes\n100644 ${stageTwoOid} 2\tsub/.gitattributes\n`;
    execFileSync("git", ["update-index", "--index-info"], {
      cwd: clone, env: GIT_ENV, input: indexInfo, timeout: 30_000,
    });
    assert.match(await git(clone, "ls-files", "-u", "--", "sub/.gitattributes"), /100644/);

    const objects = async (): Promise<number> =>
      Number((await git(clone, "cat-file", "--batch-all-objects", "--batch-check")).split("\n").filter((l) => l !== "").length);
    const hydrated = await objects();

    const reader = createLandingEolPolicyReader({ sourceRoot: clone, enabled: true });
    assert.deepEqual(await reader.policyFor("sub/f.txt"), RAW_EOL_POLICY,
      "several index stages are not proof that no attribute file governs the path");
    assert.equal(await reader.canonicalComparisonBytes("sub/f.txt", CRLF), null);
    assert.equal(await objects(), hydrated, "no stage blob was hydrated by the probes");

    // The stage-2 blob was reachable: silence means the probe never asked, not
    // that Git could not have fetched it.
    await git(clone, "cat-file", "blob", stageTwoOid);
    assert.equal(await objects(), hydrated + 1, "the promisor could have served it");
  } finally {
    await rm(origin, { recursive: true, force: true });
    await rm(dirname(clone), { recursive: true, force: true });
  }
});

// ── the overlay cannot mix an incoming EOL rule with missing incoming guards ─

test("an attribute rule that exists only in the incoming tree keeps the path raw", async (t) => {
  const cases: Array<{
    name: string;
    sourceAttributes?: string;
    incomingAttributes: string;
    infoAttributes?: string;
    unreadableOverlay?: boolean;
    symlinkWorktreeAttr?: boolean;
  }> = [
    {
      name: "the source checkout has no attribute file at all",
      incomingAttributes: "* text eol=crlf filter=opaque\n",
    },
    {
      name: "the incoming attribute file differs from the source one",
      sourceAttributes: "* text eol=crlf\n",
      incomingAttributes: "* text eol=crlf filter=opaque\n",
    },
    {
      name: "the overlay cannot be read and only the source carries an eol rule",
      sourceAttributes: "* text eol=crlf\n",
      incomingAttributes: "* text eol=crlf filter=opaque\n",
      unreadableOverlay: true,
    },
    {
      name: "the worktree .gitattributes is a symlink Git's attribute lookup ignores",
      incomingAttributes: "* text eol=crlf filter=opaque\n",
      infoAttributes: "* text eol=crlf",
      symlinkWorktreeAttr: true,
    },
  ];
  for (const kase of cases) {
    await t.test(kase.name, {
      skip: kase.symlinkWorktreeAttr && process.platform === "win32"
        ? "POSIX symlinks are required" : false,
    }, async () => {
      const wave = await mkTmp("pi-eol-overlay-attr-wave-");
      const work = await mkTmp("pi-eol-overlay-attr-work-");
      const source = await mkRepo("pi-eol-overlay-attr-src-", {
        autocrlf: "false", coreEol: "crlf",
        attributes: kase.sourceAttributes ? { "": kase.sourceAttributes.trim() } : {},
        infoAttributes: kase.infoAttributes,
      });
      try {
        await git(wave, "init", "-q", "--bare", ".");
        await git(work, "init", "-q", "--initial-branch=main");
        await git(work, "config", "user.email", "test@example.com");
        await git(work, "config", "user.name", "Test");
        await writeFile(join(work, ".gitattributes"), kase.incomingAttributes, "utf8");
        await writeFile(join(work, "notes.txt"), LF);
        await git(work, "add", ".");
        await git(work, "commit", "-q", "-m", "integrated");
        await git(work, "push", "-q", wave, "HEAD:refs/heads/integrated");
        // An unreadable overlay cannot establish anything about the incoming tree.
        const treeish = kase.unreadableOverlay
          ? "0123456789abcdef0123456789abcdef01234567"
          : await git(wave, "rev-parse", "refs/heads/integrated");

        await writeFile(join(source, "tracked.txt"), "tracked\n");
        await git(source, "add", ".");
        await git(source, "commit", "-q", "-m", "base");

        if (kase.symlinkWorktreeAttr) {
          // The worktree copy is a symlink to content identical to the incoming
          // file, while the rules Git actually applies come from .git/info.
          await writeFile(join(source, "incoming-attrs.txt"), kase.incomingAttributes, "utf8");
          await symlink("incoming-attrs.txt", join(source, ".gitattributes"));
        }

        const reader = createLandingEolPolicyReader({
          sourceRoot: source, enabled: true, incomingTree: { repositoryPath: wave, treeish },
        });
        // The incoming rule says convert AND run a filter. The tree overlay can
        // report the conversion, but nothing short of running the filter can
        // establish the guard, so the path stays byte-exact.
        assert.deepEqual(await reader.policyFor("notes.txt"), RAW_EOL_POLICY);
        if (kase.unreadableOverlay) {
          const withoutOverlay = createLandingEolPolicyReader({ sourceRoot: source, enabled: true });
          assert.deepEqual(await withoutOverlay.policyFor("notes.txt"), FORCED_CRLF,
            "the source rule alone would convert: the refusal comes from the unreadable overlay");
        }
        if (kase.symlinkWorktreeAttr) {
          // The EOL rule really is in effect for this checkout, so the refusal
          // can only come from not treating a symlink as the attribute file.
          assert.deepEqual(await gitChecksOut(source, "probe.txt", LF), CRLF,
            "git applies the .git/info rule while ignoring the attribute symlink");
        }
        assert.equal(await reader.canonicalComparisonBytes("notes.txt", CRLF), null);
        assert.deepEqual(worktreeEolBytes(await reader.policyFor("notes.txt"), LF), LF);
      } finally {
        await rm(wave, { recursive: true, force: true });
        await rm(work, { recursive: true, force: true });
        await rm(source, { recursive: true, force: true });
      }
    });
  }
});

// ── core.eol is matched case-insensitively, as Git's parser does ─────────────

test("core.eol is honoured whatever case the configuration uses", async (t) => {
  for (const value of ["crlf", "CRLF", "CrLf", "LF"]) {
    await t.test(`core.eol=${value}`, async () => {
      const repo = await mkRepo("pi-eol-coreeol-case-", {
        autocrlf: "false", coreEol: value, attributes: { "": "* text" },
      });
      try {
        const want = value.toLowerCase() === "crlf" ? CRLF : LF;
        const other = value.toLowerCase() === "crlf" ? LF : CRLF;
        assert.deepEqual(await gitChecksOut(repo, "f.txt", LF), want, "git's checkout form");
        assert.deepEqual(await gitStores(repo, "g.txt", other), LF, "git still normalizes on check-in");
        const reader = createLandingEolPolicyReader({ sourceRoot: repo, enabled: true });
        const policy = await reader.policyFor("f.txt");
        assert.deepEqual(policy, { kind: "eol", worktreeEol: want === CRLF ? "crlf" : "lf", autoText: false });
        assert.deepEqual(worktreeEolBytes(policy, LF), want);
        assert.deepEqual(await reader.canonicalComparisonBytes("f.txt", other), LF);
      } finally {
        await rm(repo, { recursive: true, force: true });
      }
    });
  }
});

// ── the reader settles only after every probe child has closed ──────────────

test("a spawn error does not release the reader before its child closes", async (t) => {
  // The event order is what is under test: Node emits `close` after a spawn
  // `error`, once the stdio streams have finished, and a failed probe must not
  // settle its lookup in between.
  const childProcess = require("node:child_process") as typeof import("node:child_process");
  const children: EventEmitter[] = [];
  t.mock.method(childProcess, "spawn", (() => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true,
    });
    children.push(child);
    return child as unknown as ReturnType<typeof childProcess.spawn>;
  }) as unknown as typeof childProcess.spawn);

  const repo = await mkRepo("pi-eol-spawn-error-", { autocrlf: "true" });
  try {
    await writeFile(join(repo, "f.txt"), CRLF);
    const reader = createLandingEolPolicyReader({ sourceRoot: repo, enabled: true });
    let settled = false;
    const lookup = reader.policyFor("f.txt").then((policy) => { settled = true; return policy; });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.ok(children.length > 1, "one lookup starts several probes");
    for (const child of children) child.emit("error", new Error("fixture spawn failure"));
    await new Promise<void>((resolve) => setImmediate(resolve));
    const settledBeforeClose = settled;
    for (const child of children) child.emit("close", -1, null);
    assert.deepEqual(await lookup, RAW_EOL_POLICY, "a failed probe yields the byte-exact policy");
    assert.equal(settledBeforeClose, false, "the lookup waited for close, not for the error");
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

/** The git children whose working directory is `dir`, or [] where /proc is absent. */
function probeChildrenOf(dir: string): string[] {
  if (!existsSync("/proc")) return [];
  const found: string[] = [];
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      if (readlinkSync(join("/proc", entry, "cwd")) !== dir) continue;
      const cmdline = readFileSync(join("/proc", entry, "cmdline"), "utf8").replace(/\0+/g, " ").trim();
      if (/^git\b/.test(cmdline)) found.push(cmdline);
    } catch {
      // The process exited or its directory is already gone.
    }
  }
  return found;
}

test("a policy lookup never settles before the probes it started have closed", {
  skip: existsSync("/proc") ? false : "censusing probe children requires /proc",
}, async (t) => {
  const repo = await mkRepo("pi-eol-probe-close-", { autocrlf: "true" });
  try {
    await writeFile(join(repo, "f.txt"), CRLF);
    // An attribute set large enough that the attribute probe takes a while,
    // without exceeding the probe's own output cap.
    const rules = Array.from({ length: 30_000 }, (_, i) => `* other${i}=x`).join("\n");
    await writeFile(join(repo, ".gitattributes"), `${rules}\n* text eol=crlf\n`, "utf8");

    await t.test("a completed lookup leaves no probe child behind", async () => {
      const reader = createLandingEolPolicyReader({ sourceRoot: repo, enabled: true });
      const policy = await reader.policyFor("f.txt");
      assert.deepEqual(policy, FORCED_CRLF, "the lookup still resolves normally");
      assert.deepEqual(probeChildrenOf(repo), [], "every probe child closed before the lookup settled");
    });

    // A probe killed by its own output cap runs long enough to observe, which
    // makes "closed before the lookup settled" a checkable claim.
    const huge = Array.from({ length: 120_000 }, (_, i) => `* other${i}=x`).join("\n");
    await writeFile(join(repo, ".gitattributes"), `${huge}\n* text eol=crlf\n`, "utf8");

    await t.test("a killed probe is closed before the lookup settles", async () => {
      const reader = createLandingEolPolicyReader({ sourceRoot: repo, enabled: true });
      const inflight = reader.policyFor("f.txt");
      let observedDuring = 0;
      let done = false;
      void inflight.then(() => { done = true; }, () => { done = true; });
      for (let i = 0; i < 500 && !done; i++) {
        observedDuring = Math.max(observedDuring, probeChildrenOf(repo).length);
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
      assert.deepEqual(await inflight, RAW_EOL_POLICY, "an unreadable probe response fails closed");
      assert.ok(observedDuring > 0, "the killed probe was observable while it ran");
      assert.deepEqual(probeChildrenOf(repo), [], "the killed probe closed before the lookup settled");
    });

    await t.test("an aborted lookup fails closed and leaves no probe child behind", async () => {
      let observedDuring = 0;
      let outcome: LandingEolPolicy = RAW_EOL_POLICY;
      for (let attempt = 0; attempt < 5 && observedDuring === 0; attempt++) {
        const controller = new AbortController();
        const reader = createLandingEolPolicyReader({
          sourceRoot: repo, enabled: true, signal: controller.signal,
        });
        const inflight = reader.policyFor("f.txt");
        for (let i = 0; i < 200 && observedDuring === 0; i++) {
          observedDuring = Math.max(observedDuring, probeChildrenOf(repo).length);
          if (observedDuring === 0) await new Promise((resolve) => setTimeout(resolve, 1));
        }
        controller.abort();
        outcome = await inflight;
      }
      assert.deepEqual(outcome, RAW_EOL_POLICY, "an aborted lookup fails closed instead of hanging");
      assert.ok(observedDuring > 0, "the probe was observed in flight before the abort");
      assert.deepEqual(probeChildrenOf(repo), [], "no probe child outlived the aborted lookup");
    });
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});
