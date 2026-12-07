"use strict";

// Changelog fragments: exact release fold, fold verification, and changelog
// backport validation for decoupled nightly/on-demand numbered prereleases.
//
// Contribution contract
//   - An ordinary pull request adds one or more tracked, uniquely named,
//     non-empty UTF-8 notes directly under `changes/` (`changes/<name>.md`),
//     including test-only, docs-only, and maintenance changes. It never edits or
//     removes an existing fragment and never edits CHANGELOG.md directly. The
//     check compares the tested merge tree with the event base; it does not
//     predict a build number and never requires a rebase.
//
// Release fold (foldRelease / verifyReleaseFold)
//   - From an exact main commit `base`, the fold inserts one new
//     `## [0.1.0-dev.N]` section immediately before the prior numbered history
//     (the first level-two heading, which must be a numbered build heading or
//     `## Previous builds`). The section body is the raw bytes of every
//     fragment in stable Git path order, joined by fixed separators:
//
//       "## [0.1.0-dev.N]" LF LF frag1 LF frag2 ... LF fragK LF
//
//     (each fragment ends with exactly one LF, so consecutive fragments are
//     separated by one blank line and the section ends with one blank line
//     before the prior heading). Exactly the consumed fragment files are
//     removed; every other tree entry, including modes and subtree identities,
//     is byte-identical. The prior CHANGELOG.md bytes are preserved verbatim:
//     historical sections are never re-validated against fragment rules.
//   - The fold commit is created with Git plumbing only (object writes): the
//     caller's index, worktree, HEAD, and refs are never touched. Its author,
//     committer, timestamp (the base committer time), and message are fixed
//     functions of (base, N), so the same inputs always yield the same commit.
//   - `notesSha256` is the SHA-256 of the exact section content as the
//     publisher derives it (changelog.deriveReleaseNotes `content`): the
//     fragment bytes joined by the fixed separator, without the heading and
//     without the final LF.
//   - Every tree is recomputed by Git object identity; ambiguous paths
//     (case variants, nested entries, non-regular files, unexpected names),
//     unsafe fragment markup, and anything that would be silently skipped fail
//     closed instead of being ignored.
//
// Backport (verifyLandedBackport / backport-patch / verify-backport)
//   - A published release commit R (lightweight tag bN) is an exact fold of
//     its single parent. Main receives the same effect through a backport pull
//     request: the exact section bytes inserted into main's CHANGELOG.md and
//     the original fragment blobs (same mode and content) removed. Fragments
//     added to main after R's base (a late pull request C) are untouched and go
//     to a later build.
//   - The pure local tree validators in this module never authorize a review
//     exception by themselves. The trusted operator command `verify-backport`
//     (run from trusted main or release-tag source, never from pull request
//     source) additionally requires a token and independently verifies, through
//     the GitHub API, that main is still at the given commit, that bN is a
//     lightweight tag at R with a published immutable prerelease whose
//     target_commitish is exactly R and whose provenance.json binds the exact
//     fold (shared verifyPublishedFold helper; fails closed if unavailable),
//     and that the
//     pull request at the given head is an open, same-repository pull request
//     authored by a maintainer (admin or maintain role).
//
// All Git access is argv-only (no shell) with replacement objects disabled and
// inherited GIT_* environment removed so the caller's environment cannot
// redirect the repository, index, or object lookups.

const { execFileSync } = require("node:child_process");
const { HEX40, REPOSITORY, ReleaseError, TAG_PREFIX, createApi, sha256Buffer } = require("./common.cjs");
const changelog = require("./changelog.cjs");

const FRAGMENT_DIR = "changes";
const CHANGELOG_PATH = "CHANGELOG.md";
const FRAGMENT_MODE = "100644";
const RAW_TREE_MODE = "40000";
// Lowercase ASCII names only: no case-folding or Unicode-normalization
// ambiguity across filesystems, and Git path order is plain byte order.
const FRAGMENT_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,95}\.md$/;
const MAX_FRAGMENT_BYTES = 16 * 1024;
const MAX_FRAGMENTS = 500;
const MAX_REPORTED_PROBLEMS = 20;
const FOLD_IDENTITY = "github-actions[bot] <41898282+github-actions[bot]@users.noreply.github.com>";
const MAINTAINER_ROLES = new Set(["admin", "maintain"]);
const AUTHOR_ASSOCIATIONS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);
const BACKPORT_ALREADY_LANDED = "BACKPORT_ALREADY_LANDED";

const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function bounded(value, max = 300) {
  return String(value).slice(0, max);
}

function failWithProblems(prefix, problems) {
  const shown = problems.slice(0, MAX_REPORTED_PROBLEMS);
  const more = problems.length > shown.length ? ` (+${problems.length - shown.length} more)` : "";
  throw new ReleaseError(`${prefix}: ${shown.join("; ")}${more}`);
}

// ---------------------------------------------------------------------------
// Git plumbing
// ---------------------------------------------------------------------------

function gitEnv() {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.toUpperCase().startsWith("GIT_")) env[key] = value;
  }
  env.GIT_NO_REPLACE_OBJECTS = "1";
  env.GIT_TERMINAL_PROMPT = "0";
  return env;
}

function gitRaw(ctx, args, input) {
  try {
    return execFileSync("git", ["-C", ctx.repoRoot, ...args], {
      env: gitEnv(),
      input: input === undefined ? "" : input,
      maxBuffer: 256 * 1024 * 1024,
      stdio: ["pipe", "pipe", "pipe"],
    });
  } catch (error) {
    const stderr = error && error.stderr ? Buffer.from(error.stderr).toString("utf8").trim() : "";
    let index = 0;
    while (args[index] === "-c") index += 2;
    throw new ReleaseError(`git ${args[index]} failed${stderr ? `: ${bounded(stderr, 200)}` : ""}`);
  }
}

function gitText(ctx, args, input) {
  return gitRaw(ctx, args, input).toString("utf8").trim();
}

function context(repoRoot) {
  if (typeof repoRoot !== "string" || repoRoot === "") {
    throw new ReleaseError("repoRoot must be a non-empty path");
  }
  const ctx = { repoRoot };
  const format = gitText(ctx, ["rev-parse", "--show-object-format"]);
  if (format === "sha1") ctx.oidBytes = 20;
  else if (format === "sha256") ctx.oidBytes = 32;
  else throw new ReleaseError(`unsupported object format ${JSON.stringify(bounded(format, 40))}`);
  ctx.oidRe = new RegExp(`^[0-9a-f]{${ctx.oidBytes * 2}}$`);
  return ctx;
}

function assertOid(ctx, label, oid) {
  if (typeof oid !== "string" || !ctx.oidRe.test(oid) || (ctx.oidBytes === 20 && !HEX40.test(oid))) {
    throw new ReleaseError(`${label} must be a full lowercase hex object id, got ${JSON.stringify(bounded(oid ?? null, 80))}`);
  }
}

function objectType(ctx, oid) {
  return gitText(ctx, ["cat-file", "-t", oid]);
}

function readCommit(ctx, label, sha) {
  assertOid(ctx, label, sha);
  let type;
  try {
    type = objectType(ctx, sha);
  } catch {
    throw new ReleaseError(`${label} ${sha} is missing from the repository; fetch it before validating`);
  }
  if (type !== "commit") throw new ReleaseError(`${label} ${sha} is a ${bounded(type, 20)}, not a commit`);
  const raw = gitRaw(ctx, ["cat-file", "commit", sha]).toString("utf8");
  const headerEnd = raw.indexOf("\n\n");
  const header = (headerEnd === -1 ? raw : raw.slice(0, headerEnd)).split("\n");
  const trees = [];
  const parents = [];
  let committerTime = null;
  for (const line of header) {
    if (line.startsWith("tree ")) trees.push(line.slice(5));
    else if (line.startsWith("parent ")) parents.push(line.slice(7));
    else if (line.startsWith("committer ")) {
      const match = line.match(/ ([0-9]+) [+-][0-9]{4}$/);
      if (match) committerTime = match[1];
    }
  }
  if (trees.length !== 1 || !ctx.oidRe.test(trees[0]) || parents.some((p) => !ctx.oidRe.test(p)) || committerTime === null) {
    throw new ReleaseError(`${label} ${sha} has a malformed commit header`);
  }
  return { sha, tree: trees[0], parents, committerTime };
}

// Raw tree parsing keeps the exact bytes of every entry so rewritten trees
// preserve untouched entries (mode spelling, order, names) byte-for-byte.
function readTree(ctx, oid) {
  const type = objectType(ctx, oid);
  if (type !== "tree") throw new ReleaseError(`object ${oid} is a ${bounded(type, 20)}, not a tree`);
  const raw = gitRaw(ctx, ["cat-file", "tree", oid]);
  const entries = [];
  const seen = new Set();
  let offset = 0;
  while (offset < raw.length) {
    const space = raw.indexOf(0x20, offset);
    const nul = space === -1 ? -1 : raw.indexOf(0x00, space + 1);
    if (space === -1 || nul === -1 || nul + 1 + ctx.oidBytes > raw.length) {
      throw new ReleaseError(`tree ${oid} is malformed`);
    }
    const end = nul + 1 + ctx.oidBytes;
    const nameBytes = raw.subarray(space + 1, nul);
    const nameKey = nameBytes.toString("latin1");
    // A well-formed tree never repeats a name; a raw tree that does is
    // ambiguous (lookups would silently keep one entry while a walk sees both).
    if (seen.has(nameKey)) {
      throw new ReleaseError(`tree ${oid} has a duplicate entry name ${JSON.stringify(bounded(nameKey, 100))}; refusing an ambiguous tree`);
    }
    seen.add(nameKey);
    entries.push({
      mode: raw.toString("latin1", offset, space),
      nameBytes,
      name: nameBytes.toString("latin1"),
      oid: raw.subarray(nul + 1, end).toString("hex"),
      start: offset,
      end,
      oidStart: nul + 1,
    });
    offset = end;
  }
  return { oid, raw, entries };
}

function writeTree(ctx, tree, edits) {
  const parts = [];
  for (const entry of tree.entries) {
    const edit = edits.get(entry);
    if (edit === undefined) {
      parts.push(tree.raw.subarray(entry.start, entry.end));
    } else if (edit.remove) {
      continue;
    } else {
      parts.push(tree.raw.subarray(entry.start, entry.oidStart), Buffer.from(edit.oid, "hex"));
    }
  }
  const raw = Buffer.concat(parts);
  return gitText(ctx, ["hash-object", "-t", "tree", "-w", "--stdin"], raw);
}

function readBlob(ctx, oid) {
  return gitRaw(ctx, ["cat-file", "blob", oid]);
}

function writeBlob(ctx, bytes) {
  return gitText(ctx, ["hash-object", "-t", "blob", "-w", "--no-filters", "--stdin"], bytes);
}

function isAncestor(ctx, ancestor, descendant) {
  try {
    execFileSync("git", ["-C", ctx.repoRoot, "merge-base", "--is-ancestor", ancestor, descendant], {
      env: gitEnv(),
      stdio: ["ignore", "ignore", "pipe"],
    });
    return true;
  } catch (error) {
    if (error && error.status === 1) return false;
    throw new ReleaseError(`unable to determine ancestry of ${ancestor} and ${descendant}`);
  }
}

// ---------------------------------------------------------------------------
// Fragment content rules
// ---------------------------------------------------------------------------

// Same delimiter-aware fence semantics as changelog.cjs, so a fragment's
// structure is exactly what the changelog parser will see.
function fenceOpen(line) {
  const match = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
  if (!match) return null;
  const char = match[1][0];
  if (char === "`" && match[2].includes("`")) return null;
  return { char, length: match[1].length };
}

function fenceClose(line, open) {
  const match = line.match(/^ {0,3}(`{3,}|~{3,})\s*$/);
  if (!match) return false;
  return match[1][0] === open.char && match[1].length >= open.length;
}

// New fragments close a fence only with ASCII spaces or tabs after the
// delimiter: GitHub does not treat a delimiter followed by, for example, a
// non-breaking space as a closing fence, while the lenient legacy parser
// (\s*) would. Legacy changelog parsing is unchanged.
function strictFenceClose(line, open) {
  const match = line.match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/);
  if (!match) return false;
  return match[1][0] === open.char && match[1].length >= open.length;
}

// Removes same-line code spans. Reports whether any backtick run was left
// unmatched on the line: such a run may close a span opened on an earlier
// line, so it can never be trusted as an opener that exempts raw HTML.
function stripCodeSpans(line) {
  let out = "";
  let i = 0;
  let unmatched = false;
  while (i < line.length) {
    // Escaped punctuation cannot start a code span. Keep the original
    // characters so the raw-HTML check still sees the backslash parity.
    if (line[i] === "\\" && (line[i + 1] === "\\" || line[i + 1] === "`")) {
      out += line.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (line[i] !== "`") {
      out += line[i];
      i += 1;
      continue;
    }
    let j = i;
    while (j < line.length && line[j] === "`") j += 1;
    const run = j - i;
    let k = j;
    let closeEnd = -1;
    while (k < line.length) {
      if (line[k] === "`") {
        let m = k;
        while (m < line.length && line[m] === "`") m += 1;
        if (m - k === run) {
          closeEnd = m;
          break;
        }
        k = m;
      } else {
        k += 1;
      }
    }
    if (closeEnd !== -1) {
      out += " ";
      i = closeEnd;
    } else {
      unmatched = true;
      out += line.slice(i, j);
      i = j;
    }
  }
  return { text: out, unmatched };
}

// eslint-disable-next-line no-control-regex
const FORBIDDEN_CHARS_RE = /[\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069\ufeff]/;
const LOW_HEADING_RE = /^ {0,3}#{1,2}(?:[ \t]|$)/;
const ANY_HEADING_RE = /^ {0,3}#{1,6}(?:[ \t]|$)/;
// The legacy changelog parser recognizes these special headings after
// trimming the line, so their spellings are reserved in new fragments.
const RESERVED_HISTORY_HEADING_RE = /^(?:##\s*\[Unreleased\]|## Previous builds)$/;
const SETEXT_OR_RULE_RE = /^ {0,3}(?:=+|-+)[ \t]*$/;
const LINK_DEFINITION_RE = /^ {0,3}\[[^\]]*\]:/;
const LOOSE_FENCE_RE = /^[ \t]*(?:`{3,}|~{3,})/;
// `<` starts raw HTML unless an odd run of backslashes escapes it.
const RAW_HTML_RE = /(?:^|[^\\])(?:\\\\)*<[A-Za-z!?/]/;
// Valid CommonMark autolinks only: URI (2-32 character scheme) and email.
// These are the only spans removed before the raw-HTML check; an email local
// part may legitimately contain a backtick, which must not be paired with a
// later backtick into a code span that hides HTML. Spans starting with an
// HTML opener (`<!` comment/declaration, `<?` processing instruction, `</`
// closing tag) are never removed, even when they also parse as an email
// address: at the start of a block `<!--` opens an HTML comment.
const AUTOLINK_RE = /<(?![!?/])(?:[A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>]*|[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*)>/g;

/**
 * Validate one fragment's raw bytes. Returns a list of problems (empty when
 * the fragment is safe to fold). Rules keep each fragment a self-contained,
 * structure-neutral body: strict UTF-8 without BOM, CR, or control/bidi
 * characters; a non-indented first line and a non-blank last line ending in
 * exactly one LF; no level-one/two or setext headings (use `###` and deeper);
 * balanced code fences; no raw HTML outside code; no link reference
 * definitions (they are document-global); and at least one line of real
 * content beyond headings.
 */
function validateFragmentBytes(bytes) {
  const problems = [];
  if (!Buffer.isBuffer(bytes)) return ["fragment content must be a Buffer"];
  if (bytes.length === 0) return ["fragment is empty"];
  if (bytes.length > MAX_FRAGMENT_BYTES) return [`fragment exceeds ${MAX_FRAGMENT_BYTES} bytes`];
  let text;
  try {
    text = UTF8.decode(bytes);
  } catch {
    return ["fragment is not valid UTF-8"];
  }
  if (text.includes("\r")) problems.push("fragment contains carriage returns; use LF line endings");
  if (FORBIDDEN_CHARS_RE.test(text)) problems.push("fragment contains a BOM, control, or bidirectional-override character");
  if (!text.endsWith("\n")) problems.push("fragment must end with a single line feed");
  const lines = text.endsWith("\n") ? text.slice(0, -1).split("\n") : text.split("\n");
  if (lines[0].trim() === "" || /^[ \t]/.test(lines[0])) {
    problems.push("fragment must start with a non-indented, non-blank line");
  }
  if (lines[lines.length - 1].trim() === "") problems.push("fragment must not end with blank lines");
  let fence = null;
  let fenceLine = 0;
  let content = false;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const at = `line ${index + 1}`;
    if (fence) {
      if (strictFenceClose(line, fence)) {
        fence = null;
      } else {
        // The legacy changelog parser would close here even though GitHub
        // does not: the fold and the rendered changelog would disagree.
        if (fenceClose(line, fence)) {
          problems.push(`${at}: ambiguous code fence close; only ASCII space or tab may follow the delimiter`);
        }
        if (line.trim() !== "") content = true;
      }
      continue;
    }
    // Only column-one opening fences: an indented opener may belong to a list
    // item, whose fence a dedented line ends in GitHub Markdown.
    const open = fenceOpen(line);
    if (open && line[0] !== " ") {
      fence = open;
      fenceLine = index + 1;
      continue;
    }
    if (LOOSE_FENCE_RE.test(line)) {
      problems.push(`${at}: indented or malformed code fence delimiter is ambiguous; opening fences must start at column one`);
      continue;
    }
    if (LOW_HEADING_RE.test(line)) {
      problems.push(`${at}: level-one and level-two headings are reserved for changelog structure; use ### or deeper`);
      continue;
    }
    if (RESERVED_HISTORY_HEADING_RE.test(line.trim())) {
      problems.push(`${at}: reserved changelog heading recognized by the legacy parser`);
      continue;
    }
    if (SETEXT_OR_RULE_RE.test(line)) {
      problems.push(`${at}: setext underline or dash/equals rule is ambiguous across fragments`);
      continue;
    }
    if (LINK_DEFINITION_RE.test(line)) {
      problems.push(`${at}: link reference definitions are document-global; use inline links`);
      continue;
    }
    // Raw HTML is checked on the original (non-fenced) line with only valid
    // autolinks removed: inline code never exempts it, because backticks can
    // be consumed by autolinks, link destinations, or spans from other lines.
    // Autolinks become a space so removal cannot create a new escape.
    const prose = line.replace(AUTOLINK_RE, " ");
    if (RAW_HTML_RE.test(prose)) {
      problems.push(`${at}: raw HTML is not allowed outside fenced blocks, including in inline code; escape < as \\< or &lt;, or use a fenced block`);
      continue;
    }
    if (stripCodeSpans(prose).unmatched) {
      problems.push(`${at}: inline backticks must balance on one line; escape literal backticks or use a fenced block`);
      continue;
    }
    if (line.trim() !== "" && !ANY_HEADING_RE.test(line)) content = true;
  }
  if (fence) problems.push(`unclosed code fence opened at line ${fenceLine}`);
  if (!content) problems.push("fragment has no note content beyond headings");
  return problems;
}

function isValidFragmentName(name) {
  return typeof name === "string" && FRAGMENT_NAME_RE.test(name);
}

// ---------------------------------------------------------------------------
// Root tree inspection
// ---------------------------------------------------------------------------

function inspectRoot(ctx, treeOid) {
  const root = readTree(ctx, treeOid);
  let changelogEntry = null;
  let changesEntry = null;
  const problems = [];
  for (const entry of root.entries) {
    if (entry.name === CHANGELOG_PATH) changelogEntry = entry;
    else if (entry.name === FRAGMENT_DIR) changesEntry = entry;
    else if (entry.name.toLowerCase() === CHANGELOG_PATH.toLowerCase() || entry.name.toLowerCase() === FRAGMENT_DIR) {
      problems.push(`ambiguous case-variant path ${JSON.stringify(bounded(entry.name, 80))}`);
    }
  }
  if (!changelogEntry) problems.push(`${CHANGELOG_PATH} is missing`);
  else if (changelogEntry.mode !== FRAGMENT_MODE) problems.push(`${CHANGELOG_PATH} must be a regular 100644 file (mode ${changelogEntry.mode})`);
  if (changesEntry && changesEntry.mode !== RAW_TREE_MODE) {
    problems.push(`${FRAGMENT_DIR} must be a directory (mode ${changesEntry.mode})`);
  }
  return { root, changelogEntry, changesEntry, problems };
}

function listFragmentEntries(ctx, changesEntry) {
  if (!changesEntry || changesEntry.mode !== RAW_TREE_MODE) return { tree: null, entries: [] };
  const tree = readTree(ctx, changesEntry.oid);
  return { tree, entries: tree.entries };
}

function fragmentEntryProblems(entry) {
  const label = `${FRAGMENT_DIR}/${bounded(entry.name, 100)}`;
  if (entry.mode === RAW_TREE_MODE) return [`${label}: nested directories under ${FRAGMENT_DIR}/ are not fragments`];
  if (entry.mode !== FRAGMENT_MODE) return [`${label}: fragments must be regular 100644 files (mode ${entry.mode})`];
  if (!isValidFragmentName(entry.name)) {
    return [`${label}: fragment names must match ${FRAGMENT_NAME_RE.source} (lowercase, directly under ${FRAGMENT_DIR}/, .md)`];
  }
  return [];
}

function decodeChangelog(bytes) {
  try {
    return UTF8.decode(bytes);
  } catch {
    throw new ReleaseError(`${CHANGELOG_PATH} is not valid UTF-8`);
  }
}

// ---------------------------------------------------------------------------
// Section insertion (shared by the fold and the backport)
// ---------------------------------------------------------------------------

const BUILD_HEADING_RE = /^## \[0\.1\.0-dev\.([1-9][0-9]*)\]\s*$/;

function findInsertionLine(lines) {
  let fence = null;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (fence) {
      if (fenceClose(line, fence)) fence = null;
      continue;
    }
    const open = fenceOpen(line);
    if (open) {
      fence = open;
      continue;
    }
    if (/^## \S/.test(line)) return i;
  }
  return -1;
}

function insertSection({ bytes, insertion, n, notesContent }) {
  const text = decodeChangelog(bytes);
  let before;
  try {
    before = changelog.parseChangelog(text);
  } catch (error) {
    throw new ReleaseError(`${CHANGELOG_PATH} cannot be parsed: ${bounded(error.message)}`);
  }
  if (before.malformedHeadings.length > 0) {
    throw new ReleaseError(`${CHANGELOG_PATH} has a malformed build heading at line ${before.malformedHeadings[0].line}; refusing an ambiguous fold`);
  }
  const claimed = before.numbered.find((section) => section.n >= n);
  if (claimed) {
    throw new ReleaseError(`${CHANGELOG_PATH} already has ${changelog.buildHeadingFor(claimed.n)} at line ${claimed.headingLine}; build ${changelog.devVersionFor(n)} must be newer than all numbered history`);
  }
  const lines = text.split("\n");
  const index = findInsertionLine(lines);
  if (index === -1) {
    throw new ReleaseError(`${CHANGELOG_PATH} has no numbered history or Previous builds heading to insert before`);
  }
  const heading = lines[index];
  if (!BUILD_HEADING_RE.test(heading) && heading.trim() !== "## Previous builds") {
    throw new ReleaseError(`${CHANGELOG_PATH} first level-two heading (line ${index + 1}) is not a numbered build or Previous builds heading; refusing an ambiguous fold`);
  }
  if (index > 0 && lines[index - 1].trim() !== "") {
    throw new ReleaseError(`${CHANGELOG_PATH} line ${index} before the numbered history must be blank`);
  }
  const offset = Buffer.byteLength(lines.slice(0, index).map((l) => `${l}\n`).join(""), "utf8");
  const next = Buffer.concat([bytes.subarray(0, offset), insertion, bytes.subarray(offset)]);
  const nextText = decodeChangelog(next);
  let derived;
  let after;
  try {
    derived = changelog.deriveReleaseNotes({ text: nextText, n, tag: `${TAG_PREFIX}${n}` });
    after = changelog.parseChangelog(nextText);
  } catch (error) {
    throw new ReleaseError(`folded ${CHANGELOG_PATH} is not a valid per-build changelog: ${bounded(error.message)}`);
  }
  if (derived.content !== notesContent) {
    throw new ReleaseError("folded section content does not match the exact fragment bytes; fragment markup changes the changelog structure");
  }
  const prior = after.numbered.slice(1);
  if (prior.length !== before.numbered.length || prior.some((s, i) => s.n !== before.numbered[i].n || s.content !== before.numbered[i].content)) {
    throw new ReleaseError("folding would alter prior numbered history; refusing");
  }
  return next;
}

// ---------------------------------------------------------------------------
// Fold computation
// ---------------------------------------------------------------------------

function assertBuildNumber(n) {
  if (!Number.isInteger(n) || n <= 0) {
    throw new ReleaseError(`build number must be a positive integer, got ${JSON.stringify(n ?? null)}`);
  }
}

function computeFold(ctx, base, n) {
  assertBuildNumber(n);
  const commit = readCommit(ctx, "base", base);
  const inspected = inspectRoot(ctx, commit.tree);
  if (inspected.problems.length > 0) failWithProblems(`base ${base} cannot be folded`, inspected.problems);
  if (!inspected.changesEntry) return null;
  const { entries } = listFragmentEntries(ctx, inspected.changesEntry);
  if (entries.length === 0) throw new ReleaseError(`${FRAGMENT_DIR}/ is an empty tree; refusing an ambiguous fold`);
  if (entries.length > MAX_FRAGMENTS) throw new ReleaseError(`${FRAGMENT_DIR}/ has ${entries.length} entries, more than ${MAX_FRAGMENTS}`);
  const problems = [];
  const fragments = [];
  for (const entry of entries) {
    const entryProblems = fragmentEntryProblems(entry);
    if (entryProblems.length > 0) {
      problems.push(...entryProblems);
      continue;
    }
    const bytes = readBlob(ctx, entry.oid);
    for (const problem of validateFragmentBytes(bytes)) problems.push(`${FRAGMENT_DIR}/${entry.name}: ${problem}`);
    fragments.push({ name: entry.name, path: `${FRAGMENT_DIR}/${entry.name}`, mode: entry.mode, oid: entry.oid, bytes });
  }
  if (problems.length > 0) failWithProblems(`base ${base} has fragments that cannot be folded`, problems);
  fragments.sort((a, b) => Buffer.compare(Buffer.from(a.name, "latin1"), Buffer.from(b.name, "latin1")));
  const separator = Buffer.from("\n");
  const bodyParts = [];
  fragments.forEach((fragment, index) => {
    if (index > 0) bodyParts.push(separator);
    bodyParts.push(fragment.bytes);
  });
  const body = Buffer.concat(bodyParts);
  const notesBytes = body.subarray(0, body.length - 1);
  const notesContent = notesBytes.toString("utf8");
  const insertion = Buffer.concat([Buffer.from(`${changelog.buildHeadingFor(n)}\n\n`, "utf8"), body, separator]);
  const changelogBytes = readBlob(ctx, inspected.changelogEntry.oid);
  const folded = insertSection({ bytes: changelogBytes, insertion, n, notesContent });
  const changelogOid = writeBlob(ctx, folded);
  const edits = new Map([
    [inspected.changelogEntry, { oid: changelogOid }],
    [inspected.changesEntry, { remove: true }],
  ]);
  const tree = writeTree(ctx, inspected.root, edits);
  return {
    base,
    baseCommit: commit,
    n,
    fragments: fragments.map(({ name, path, mode, oid }) => ({ name, path, mode, oid })),
    insertion,
    notesContent,
    notesSha256: sha256Buffer(notesBytes),
    tree,
  };
}

function foldMessage(n, count) {
  return `Release ${changelog.devVersionFor(n)} (${TAG_PREFIX}${n})\n\nFold ${count} changelog fragment(s) from ${FRAGMENT_DIR}/ into ${CHANGELOG_PATH}.\n`;
}

/**
 * Create the deterministic folded release commit for build n on top of the
 * exact main commit `base`. Returns { target, notesSha256 }, or null when the
 * base carries no fragments. Writes objects only; never touches the caller's
 * index, worktree, HEAD, or refs.
 */
function foldRelease({ repoRoot, base, n }) {
  const ctx = context(repoRoot);
  const fold = computeFold(ctx, base, n);
  if (fold === null) return null;
  const stamp = `${fold.baseCommit.committerTime} +0000`;
  const raw = [
    `tree ${fold.tree}`,
    `parent ${base}`,
    `author ${FOLD_IDENTITY} ${stamp}`,
    `committer ${FOLD_IDENTITY} ${stamp}`,
    "",
    foldMessage(n, fold.fragments.length),
  ].join("\n");
  const target = gitText(ctx, ["hash-object", "-t", "commit", "-w", "--stdin"], Buffer.from(raw, "utf8"));
  return { target, notesSha256: fold.notesSha256 };
}

function verifyFoldAgainst(ctx, { base, target, n }) {
  const commit = readCommit(ctx, "target", target);
  if (commit.parents.length !== 1 || commit.parents[0] !== base) {
    throw new ReleaseError(`target ${target} must have exactly one parent ${base} (found ${commit.parents.length === 0 ? "none" : commit.parents.join(", ")})`);
  }
  const fold = computeFold(ctx, base, n);
  if (fold === null) throw new ReleaseError(`base ${base} has no fragments; ${target} cannot be a release fold`);
  if (fold.tree !== commit.tree) {
    throw new ReleaseError(`target ${target} tree ${commit.tree} does not equal the exact fold of ${base} for build ${changelog.devVersionFor(n)} (expected ${fold.tree})`);
  }
  return fold;
}

/**
 * Verify that `target` is exactly the fold of `base` for build n: one parent
 * equal to base and the whole tree equal to the recomputed fold. Returns
 * { notesSha256 }; throws on any difference.
 */
function verifyReleaseFold({ repoRoot, base, target, n }) {
  const ctx = context(repoRoot);
  assertOid(ctx, "base", base);
  const fold = verifyFoldAgainst(ctx, { base, target, n });
  return { notesSha256: fold.notesSha256 };
}

function foldOfReleaseCommit(ctx, target, n) {
  const commit = readCommit(ctx, "release", target);
  if (commit.parents.length !== 1) {
    throw new ReleaseError(`release ${target} must have exactly one parent (found ${commit.parents.length})`);
  }
  return verifyFoldAgainst(ctx, { base: commit.parents[0], target, n });
}

// ---------------------------------------------------------------------------
// Backport
// ---------------------------------------------------------------------------

function backportState(ctx, fold, main) {
  const commit = readCommit(ctx, "main", main);
  if (!isAncestor(ctx, fold.base, main)) {
    throw new ReleaseError(`release base ${fold.base} is not an ancestor of main ${main}; refusing an ambiguous backport`);
  }
  const inspected = inspectRoot(ctx, commit.tree);
  if (inspected.problems.length > 0) failWithProblems(`main ${main} cannot receive a backport`, inspected.problems);
  const { tree: changesTree, entries } = listFragmentEntries(ctx, inspected.changesEntry);
  const byName = new Map(entries.map((entry) => [entry.name, entry]));
  const statuses = fold.fragments.map((fragment) => {
    const entry = byName.get(fragment.name);
    if (!entry) return { fragment, state: "absent" };
    if (entry.mode === fragment.mode && entry.oid === fragment.oid) return { fragment, state: "original", entry };
    return { fragment, state: "changed", entry };
  });
  const changelogBytes = readBlob(ctx, inspected.changelogEntry.oid);
  let section;
  try {
    section = changelog.extractBuildSection(decodeChangelog(changelogBytes), fold.n);
  } catch (error) {
    throw new ReleaseError(`main ${CHANGELOG_PATH} is ambiguous: ${bounded(error.message)}`);
  }
  return { commit, inspected, changesTree, statuses, changelogBytes, section };
}

// Raw bytes of the build-n section: from its heading line (outside fences)
// up to the next level-two heading outside fences, or EOF. Null when absent.
function rawSectionSpan(bytes, n) {
  const lines = decodeChangelog(bytes).split("\n");
  const offsetOf = (index) => Buffer.byteLength(lines.slice(0, index).map((l) => `${l}\n`).join(""), "utf8");
  let fence = null;
  let start = -1;
  let end = lines.length;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (fence) {
      if (fenceClose(line, fence)) fence = null;
      continue;
    }
    const open = fenceOpen(line);
    if (open) {
      fence = open;
      continue;
    }
    if (start === -1) {
      const match = line.match(BUILD_HEADING_RE);
      if (match && Number(match[1]) === n) start = i;
    } else if (/^## \S/.test(line)) {
      end = i;
      break;
    }
  }
  if (start === -1) return null;
  return bytes.subarray(offsetOf(start), end === lines.length ? bytes.length : offsetOf(end));
}

function classifyBackport(fold, state) {
  const describe = (s) => `${s.fragment.path} is ${s.state}`;
  if (state.section) {
    const span = rawSectionSpan(state.changelogBytes, fold.n);
    if (state.section.content !== fold.notesContent || span === null || !span.equals(fold.insertion)) {
      throw new ReleaseError(`main carries a ${changelog.buildHeadingFor(fold.n)} section that is not the exact released section`);
    }
    const remaining = state.statuses.filter((s) => s.state !== "absent");
    if (remaining.length > 0) {
      throw new ReleaseError(`main carries the released section but consumed fragments remain: ${remaining.slice(0, 10).map(describe).join(", ")}`);
    }
    return "landed";
  }
  const touched = state.statuses.filter((s) => s.state !== "original");
  if (touched.length > 0) {
    throw new ReleaseError(`main lacks the released section but consumed fragments were removed or changed: ${touched.slice(0, 10).map(describe).join(", ")}`);
  }
  return "missing";
}

/**
 * Recompute the release fold from the target's parent and report whether its
 * backport has landed on the exact main commit: true when main carries the
 * exact released section and none of the consumed paths; false when the
 * section is absent and every consumed fragment is still present with its
 * original mode and blob. Any other combination throws.
 */
function verifyLandedBackport({ repoRoot, target, n, main }) {
  const ctx = context(repoRoot);
  const fold = foldOfReleaseCommit(ctx, target, n);
  return classifyBackport(fold, backportState(ctx, fold, main)) === "landed";
}

function expectedBackport(ctx, { target, n, main }) {
  const fold = foldOfReleaseCommit(ctx, target, n);
  const state = backportState(ctx, fold, main);
  if (classifyBackport(fold, state) === "landed") {
    const error = new ReleaseError(`the ${TAG_PREFIX}${n} backport has already landed on main ${main}`);
    error.code = BACKPORT_ALREADY_LANDED;
    throw error;
  }
  const folded = insertSection({ bytes: state.changelogBytes, insertion: fold.insertion, n, notesContent: fold.notesContent });
  const changelogOid = writeBlob(ctx, folded);
  const consumed = new Set(state.statuses.map((s) => s.entry));
  const remaining = state.changesTree.entries.filter((entry) => !consumed.has(entry));
  const edits = new Map([[state.inspected.changelogEntry, { oid: changelogOid }]]);
  if (remaining.length === 0) {
    edits.set(state.inspected.changesEntry, { remove: true });
  } else {
    const subEdits = new Map(state.statuses.map((s) => [s.entry, { remove: true }]));
    edits.set(state.inspected.changesEntry, { oid: writeTree(ctx, state.changesTree, subEdits) });
  }
  const tree = writeTree(ctx, state.inspected.root, edits);
  return { tree, mainTree: state.commit.tree, notesSha256: fold.notesSha256, fold };
}

/** Expected whole tree of main after the bN backport. */
function expectedBackportTree({ repoRoot, target, n, main }) {
  const ctx = context(repoRoot);
  const { tree, notesSha256 } = expectedBackport(ctx, { target, n, main });
  return { tree, notesSha256 };
}

/** Exact binary patch from main's tree to the expected backport tree. */
function backportPatch({ repoRoot, target, n, main }) {
  const ctx = context(repoRoot);
  const { tree, mainTree } = expectedBackport(ctx, { target, n, main });
  return gitRaw(ctx, [
    "-c", "core.quotePath=true",
    "-c", "diff.noprefix=false",
    "-c", "diff.mnemonicPrefix=false",
    "-c", "diff.suppressBlankEmpty=false",
    "diff-tree", "-p", "--binary", "--full-index", "--no-renames", "--no-ext-diff", "--no-textconv",
    "--no-color", "--diff-algorithm=myers", "-U3", "--src-prefix=a/", "--dst-prefix=b/",
    mainTree, tree,
  ]);
}

/**
 * Pure local check of a backport pull request head: exactly one parent equal
 * to main, and the whole tree equal to the expected backport of main. This
 * alone never authorizes a review exception (see verify-backport).
 */
function verifyBackportHead({ repoRoot, target, n, main, head }) {
  const ctx = context(repoRoot);
  const commit = readCommit(ctx, "pull request head", head);
  if (commit.parents.length !== 1 || commit.parents[0] !== main) {
    throw new ReleaseError(`backport head ${head} must have exactly one parent equal to main ${main} (found ${commit.parents.length === 0 ? "none" : commit.parents.join(", ")}); update the backport against current main`);
  }
  const expected = expectedBackport(ctx, { target, n, main });
  if (commit.tree !== expected.tree) {
    throw new ReleaseError(`backport head ${head} tree ${commit.tree} does not equal the expected backport tree ${expected.tree}`);
  }
  return { notesSha256: expected.notesSha256, tree: expected.tree };
}

/**
 * Pure local check for pull request CI: the tested tree must equal the
 * expected backport of the event base. Returns { notesSha256 }.
 */
function validateBackportTree({ repoRoot, target, n, base, tree }) {
  const ctx = context(repoRoot);
  assertOid(ctx, "tested tree", tree);
  const expected = expectedBackport(ctx, { target, n, main: base });
  if (expected.tree !== tree) {
    throw new ReleaseError(`tested tree ${tree} does not equal the expected ${TAG_PREFIX}${n} backport of base ${base} (${expected.tree})`);
  }
  return { notesSha256: expected.notesSha256 };
}

// ---------------------------------------------------------------------------
// Ordinary pull request validation
// ---------------------------------------------------------------------------

/**
 * Compare the tested tree with the event base. Returns
 * { kind: "ordinary" | "backport-candidate", problems, added }.
 * A change that edits CHANGELOG.md or removes/changes an existing fragment is
 * a backport candidate and is never accepted by ordinary validation.
 */
function validatePullRequestTrees({ repoRoot, base, tested }) {
  const ctx = context(repoRoot);
  const baseCommit = readCommit(ctx, "base", base);
  const testedCommit = readCommit(ctx, "tested", tested);
  const before = inspectRoot(ctx, baseCommit.tree);
  const after = inspectRoot(ctx, testedCommit.tree);
  const problems = [...after.problems];
  let backportCandidate = false;
  if (before.changelogEntry && after.changelogEntry
    && (before.changelogEntry.mode !== after.changelogEntry.mode || before.changelogEntry.oid !== after.changelogEntry.oid)) {
    backportCandidate = true;
  }
  if (Boolean(before.changelogEntry) !== Boolean(after.changelogEntry)) backportCandidate = true;
  const baseEntries = listFragmentEntries(ctx, before.changesEntry).entries;
  const testedEntries = listFragmentEntries(ctx, after.changesEntry).entries;
  const testedByName = new Map(testedEntries.map((entry) => [entry.name, entry]));
  const baseByName = new Map(baseEntries.map((entry) => [entry.name, entry]));
  for (const entry of baseEntries) {
    const next = testedByName.get(entry.name);
    if (!next || next.mode !== entry.mode || next.oid !== entry.oid) backportCandidate = true;
  }
  const added = [];
  let historyChecked = false;
  for (const entry of testedEntries) {
    const entryProblems = fragmentEntryProblems(entry);
    problems.push(...entryProblems);
    if (baseByName.has(entry.name)) continue;
    if (entryProblems.length > 0) continue;
    const path = `${FRAGMENT_DIR}/${entry.name}`;
    for (const problem of validateFragmentBytes(readBlob(ctx, entry.oid))) {
      problems.push(`${path}: ${problem}`);
    }
    if (!historyChecked) {
      assertFullHistory(ctx);
      historyChecked = true;
    }
    if (pathUsedInHistory(ctx, base, path)) {
      problems.push(`${path}: this fragment name already exists in main history (a consumed or removed fragment); choose a fresh name so the release backport stays unambiguous`);
    }
    added.push(path);
  }
  if (testedEntries.length > MAX_FRAGMENTS) problems.push(`${FRAGMENT_DIR}/ has more than ${MAX_FRAGMENTS} entries`);
  if (backportCandidate) {
    return { kind: "backport-candidate", problems, added };
  }
  if (added.length === 0) {
    problems.push(`add a changelog fragment ${FRAGMENT_DIR}/<name>.md describing this change (code, test-only, CI and fixture, docs-only, or maintenance); do not edit ${CHANGELOG_PATH} directly`);
  }
  return { kind: "ordinary", problems, added };
}

function assertFullHistory(ctx) {
  const shallow = gitText(ctx, ["rev-parse", "--is-shallow-repository"]);
  if (shallow !== "false") {
    throw new ReleaseError("full history is required to check fragment names against main history (check out with fetch-depth: 0); failing closed");
  }
}

// True when any commit reachable from `base` ever touched the literal path.
// A new fragment can only be absent from base yet present in its history if
// a release backport consumed it (or it was removed), so reuse is rejected
// without predicting a build number or requiring a rebase.
function pathUsedInHistory(ctx, base, path) {
  return gitText(ctx, ["--literal-pathspecs", "rev-list", "--full-history", "-n", "1", base, "--", path]) !== "";
}

/**
 * For a backport candidate, the build number it claims: the single numbered
 * section present in the tested CHANGELOG.md but not in the base, which must
 * be the tested topmost section.
 */
function detectBackportBuild({ repoRoot, base, tested }) {
  const ctx = context(repoRoot);
  const read = (label, sha) => {
    const commit = readCommit(ctx, label, sha);
    const inspected = inspectRoot(ctx, commit.tree);
    if (!inspected.changelogEntry) throw new ReleaseError(`${label} ${CHANGELOG_PATH} is missing`);
    try {
      return changelog.parseChangelog(decodeChangelog(readBlob(ctx, inspected.changelogEntry.oid)));
    } catch (error) {
      throw new ReleaseError(`${label} ${CHANGELOG_PATH} cannot be parsed: ${bounded(error.message)}`);
    }
  };
  const before = read("base", base);
  const after = read("tested", tested);
  const known = new Set(before.numbered.map((section) => section.n));
  const added = after.numbered.filter((section) => !known.has(section.n));
  if (added.length !== 1 || after.numbered[0] !== added[0]) {
    throw new ReleaseError(`direct ${CHANGELOG_PATH} edits are not allowed; a backport must add exactly one new topmost numbered section (found ${added.length})`);
  }
  return added[0].n;
}

// ---------------------------------------------------------------------------
// Independent GitHub metadata checks
// ---------------------------------------------------------------------------

function tagFor(n) {
  assertBuildNumber(n);
  return `${TAG_PREFIX}${n}`;
}

async function verifyPublishedReleaseIdentity({ api, n, releaseSha }) {
  const tag = tagFor(n);
  const ref = await api.getTag(`refs/tags/${tag}`);
  if (!ref || typeof ref !== "object" || Array.isArray(ref) || ref.ref !== `refs/tags/${tag}`) {
    throw new ReleaseError(`tag ${tag} is missing or unreadable; only a published release backports`);
  }
  if (!ref.object || ref.object.type !== "commit") {
    throw new ReleaseError(`tag ${tag} is not a lightweight tag of a commit`);
  }
  if (ref.object.sha !== releaseSha) {
    throw new ReleaseError(`tag ${tag} points at ${bounded(ref.object.sha, 64)}, not ${releaseSha}`);
  }
  const release = await api.getReleaseByTag(tag);
  if (!release || typeof release !== "object") {
    throw new ReleaseError(`no published release exists for ${tag} (drafts never backport)`);
  }
  if (release.tag_name !== tag || release.draft !== false) {
    throw new ReleaseError(`release for ${tag} is not a published release of that tag`);
  }
  if (release.immutable !== true) {
    throw new ReleaseError(`release for ${tag} is not immutable`);
  }
  if (release.prerelease !== true) {
    throw new ReleaseError(`release for ${tag} is not a numbered prerelease`);
  }
  if (release.target_commitish !== releaseSha) {
    throw new ReleaseError(`release for ${tag} target_commitish is not exactly ${releaseSha}`);
  }
  return { tag, releaseId: release.id, release };
}

async function verifyMainRef({ api, main }) {
  const ref = await api.getTag("refs/heads/main");
  if (!ref || typeof ref !== "object" || ref.ref !== "refs/heads/main" || !ref.object || ref.object.type !== "commit") {
    throw new ReleaseError("main ref is unreadable; failing closed");
  }
  if (ref.object.sha !== main) {
    throw new ReleaseError(`main is at ${bounded(ref.object.sha, 64)}, not ${main}; re-run against current main`);
  }
}

async function getCollaboratorRole({ fetchImpl, token, login }) {
  if (!token || !/^[^\r\n]+$/.test(token)) throw new ReleaseError("GITHUB_TOKEN is required for maintainer verification");
  const url = `https://api.github.com/repos/${REPOSITORY}/collaborators/${encodeURIComponent(login)}/permission`;
  const response = await fetchImpl(url, {
    method: "GET",
    headers: {
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      Authorization: `Bearer ${token}`,
      "User-Agent": "pi-review-gate-release",
    },
  });
  const text = await response.text();
  if (response.status !== 200) throw new ReleaseError(`GitHub API collaborator permission lookup failed: status ${response.status}`);
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new ReleaseError("GitHub API collaborator permission response is malformed");
  }
  return typeof json?.role_name === "string" ? json.role_name : null;
}

/**
 * Independently verify that a pull request record is an open, same-repository
 * pull request into main at the exact head, authored by a maintainer
 * (repository role admin or maintain). External pull requests never qualify.
 */
async function verifyMaintainerPullRequest({ pr, head, fetchImpl, token }) {
  if (!pr || typeof pr !== "object") throw new ReleaseError("pull request record is unreadable");
  const problems = [];
  if (pr.state !== "open") problems.push("not open");
  if (!pr.head || pr.head.sha !== head) problems.push("head does not match");
  if (!pr.head || !pr.head.repo || pr.head.repo.full_name !== REPOSITORY) problems.push("not a same-repository branch (external pull requests are never review-exempt)");
  if (!pr.base || !pr.base.repo || pr.base.repo.full_name !== REPOSITORY || pr.base.ref !== "main") problems.push("base is not main of this repository");
  const login = pr.user && typeof pr.user.login === "string" ? pr.user.login : "";
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(login)) problems.push("author is not a user account");
  if (!AUTHOR_ASSOCIATIONS.has(pr.author_association)) problems.push("author is not associated with the repository");
  if (problems.length > 0) throw new ReleaseError(`pull request is not an eligible backport: ${problems.join("; ")}`);
  const role = await getCollaboratorRole({ fetchImpl, token, login });
  if (!MAINTAINER_ROLES.has(role)) throw new ReleaseError("pull request author is not a maintainer (admin or maintain role required)");
  return { number: pr.number, login };
}

async function findPullRequestForHead({ api, head }) {
  const items = await api.getCommitPullRequests(head);
  const numbers = [...new Set(items.map((item) => item && item.number).filter((n) => Number.isInteger(n) && n > 0))];
  const matches = [];
  for (const number of numbers) {
    const pr = await api.getPullRequest(number);
    if (pr && pr.state === "open" && pr.head && pr.head.sha === head && pr.base && pr.base.ref === "main"
      && pr.base.repo && pr.base.repo.full_name === REPOSITORY) {
      matches.push(pr);
    }
  }
  if (matches.length !== 1) {
    throw new ReleaseError(`expected exactly one open pull request into main at head ${head}, found ${matches.length}`);
  }
  return matches[0];
}

function assertLocalTag(ctx, n, releaseSha, { required }) {
  const tag = tagFor(n);
  let resolved;
  try {
    resolved = gitText(ctx, ["rev-parse", "--verify", "-q", `refs/tags/${tag}`]);
  } catch {
    resolved = "";
  }
  if (!resolved) {
    if (required) throw new ReleaseError(`local tag ${tag} is missing; fetch tags before generating a backport`);
    return;
  }
  if (objectType(ctx, resolved) !== "commit") throw new ReleaseError(`local tag ${tag} is not a lightweight tag`);
  if (resolved !== releaseSha) throw new ReleaseError(`local tag ${tag} points at ${resolved}, not ${releaseSha}`);
}

// ---------------------------------------------------------------------------
// Trusted operator CLI
// ---------------------------------------------------------------------------

const USAGE = [
  "usage:",
  "  node scripts/release/fragments.cjs backport-patch N RELEASE_SHA MAIN_SHA",
  "  node scripts/release/fragments.cjs verify-backport N RELEASE_SHA MAIN_SHA PR_HEAD   (requires GITHUB_TOKEN)",
].join("\n");

function parseArgs(args, count) {
  if (args.length !== count) throw new ReleaseError(USAGE);
  if (!/^[1-9][0-9]{0,8}$/.test(args[0])) throw new ReleaseError(`N must be a positive integer\n${USAGE}`);
  for (const sha of args.slice(1)) {
    if (!HEX40.test(sha)) throw new ReleaseError(`commit arguments must be 40-hex SHAs\n${USAGE}`);
  }
  return [Number(args[0]), ...args.slice(1)];
}

/**
 * Trusted review-exception check for a backport pull request. Run it from
 * trusted main or release-tag source, never from pull request source. Every
 * input is verified independently: main ref, published immutable lightweight
 * tag identity (published, immutable, prerelease, exact target_commitish),
 * the published provenance.json bound to the exact fold through the shared
 * verifyPublishedFold helper (fails closed when unavailable), maintainer-owned
 * same-repository open pull request at the exact head, exact parent, and
 * whole tree.
 */
// The shared published-provenance verifier (scripts/release/published-fold.cjs,
// `verifyPublishedFold`) binds the immutable release's provenance.json asset to
// the exact fold. Returns null only when that module is not present; any other
// load failure propagates. A null verifier makes verify-backport fail closed.
function loadPublishedFoldVerifier() {
  let mod;
  try {
    mod = require("./published-fold.cjs");
  } catch (error) {
    if (error && error.code === "MODULE_NOT_FOUND" && String(error.message).includes("published-fold.cjs")) return null;
    throw error;
  }
  return mod && typeof mod.verifyPublishedFold === "function" ? mod.verifyPublishedFold : null;
}

async function runVerifyBackport({ repoRoot, args, env, fetchImpl, publishedFoldVerifier = loadPublishedFoldVerifier() }) {
  const [n, releaseSha, main, head] = parseArgs(args, 4);
  const token = env.GITHUB_TOKEN;
  if (!token) throw new ReleaseError("GITHUB_TOKEN is required: the review exception needs independent GitHub verification; failing closed");
  const ctx = context(repoRoot);
  assertLocalTag(ctx, n, releaseSha, { required: false });
  const api = createApi({ fetchImpl, token, repository: REPOSITORY });
  await verifyMainRef({ api, main });
  if (typeof publishedFoldVerifier !== "function") {
    throw new ReleaseError("published provenance verification (published-fold.cjs verifyPublishedFold) is unavailable; the review exception cannot be verified; failing closed");
  }
  const { release } = await verifyPublishedReleaseIdentity({ api, n, releaseSha });
  const pr = await findPullRequestForHead({ api, head });
  const { number } = await verifyMaintainerPullRequest({ pr, head, fetchImpl, token });
  if (verifyLandedBackport({ repoRoot, target: releaseSha, n, main })) {
    throw new ReleaseError(`the ${TAG_PREFIX}${n} backport has already landed on main ${main}; nothing to exempt`);
  }
  const { notesSha256 } = verifyBackportHead({ repoRoot, target: releaseSha, n, main, head });
  let verdict;
  try {
    verdict = await publishedFoldVerifier({ api, repoRoot, release, target: releaseSha, n, fragments: { verifyReleaseFold } });
  } catch (error) {
    throw new ReleaseError(`published provenance does not match the exact ${TAG_PREFIX}${n} fold: ${bounded(error && error.message ? error.message : error)}`);
  }
  if (verdict === false) {
    throw new ReleaseError(`published provenance does not match the exact ${TAG_PREFIX}${n} fold`);
  }
  return { number, notesSha256 };
}

async function main(argv, { repoRoot = process.cwd(), env = process.env, fetchImpl = globalThis.fetch, stdout = process.stdout, stderr = process.stderr } = {}) {
  const [command, ...args] = argv;
  try {
    if (command === "backport-patch") {
      const [n, releaseSha, mainSha] = parseArgs(args, 3);
      assertLocalTag(context(repoRoot), n, releaseSha, { required: true });
      stdout.write(backportPatch({ repoRoot, target: releaseSha, n, main: mainSha }));
      return 0;
    }
    if (command === "verify-backport") {
      const { number, notesSha256 } = await runVerifyBackport({ repoRoot, args, env, fetchImpl });
      stdout.write(`fragments: verified ${TAG_PREFIX}${args[0]} backport pull request #${number} at ${args[3]} against main ${args[2]} (notes sha256 ${notesSha256})\n`);
      return 0;
    }
    stderr.write(`${USAGE}\n`);
    return 2;
  } catch (error) {
    stderr.write(`fragments: ${bounded(error instanceof Error ? error.message : String(error), 2000)}\n`);
    return error && error.code === BACKPORT_ALREADY_LANDED ? 3 : 1;
  }
}

module.exports = {
  BACKPORT_ALREADY_LANDED,
  CHANGELOG_PATH,
  FOLD_IDENTITY,
  FRAGMENT_DIR,
  FRAGMENT_NAME_RE,
  MAX_FRAGMENT_BYTES,
  backportPatch,
  detectBackportBuild,
  expectedBackportTree,
  foldRelease,
  isValidFragmentName,
  loadPublishedFoldVerifier,
  main,
  runVerifyBackport,
  validateBackportTree,
  validateFragmentBytes,
  validatePullRequestTrees,
  verifyBackportHead,
  verifyLandedBackport,
  verifyMaintainerPullRequest,
  verifyPublishedReleaseIdentity,
  verifyReleaseFold,
};

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  }, (error) => {
    process.stderr.write(`fragments: ${bounded(error instanceof Error ? error.message : String(error))}\n`);
    process.exitCode = 1;
  });
}
