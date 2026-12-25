"use strict";

// Changelog fragments: exact release fold, fold verification, and changelog
// backport validation for decoupled nightly/on-demand numbered prereleases.
//
// Contribution contract
//   - An ordinary pull request adds one or more tracked, uniquely named,
//     non-empty UTF-8 notes directly under `changes/` (`changes/<name>.md`),
//     including test-only, docs-only, and maintenance changes. It never edits or
//     removes an existing fragment and never edits CHANGELOG.md directly. The
//     check compares the tested merge tree with its verified base (the merge's
//     first parent, proven on the fetched base branch); it does not predict a
//     build number and never requires a rebase.
//   - The one permanent exception is `changes/README.md`: the direct `changes/`
//     entry named exactly `README.md` with regular mode 100644 is repository
//     documentation, never a fragment. It is never validated as fragment bytes,
//     never counted as pending, never added to a pull request's fragment
//     evidence, never satisfies or exempts the required-fragment rule, and its
//     bytes never enter notes or CHANGELOG.md. Adding, editing, or deleting it
//     never makes a pull request a backport candidate. Any other spelling,
//     mode, or type under that path keeps failing the existing entry rules.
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
//     is byte-identical. A `changes/` tree holding only the permanent README
//     means no pending fragments (the fold yields null, exactly like a base
//     with no `changes/` directory); when fragments are folded and the README
//     is present, `changes/` survives as a subtree containing only the
//     byte-identical README, and the entry is removed only when nothing
//     remains. The prior CHANGELOG.md bytes are preserved verbatim:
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
// Backport (verifyLandedBackport / expectedBackportTree / validateBackportTree)
//   - A published release commit R (lightweight tag bN) is an exact fold of
//     its single parent. Main receives the same effect through a backport pull
//     request: the exact section bytes inserted into main's CHANGELOG.md and
//     the original fragment blobs (same mode and content) removed. Fragments
//     added to main after R's base (a late pull request C) are untouched and go
//     to a later build, and the permanent README is preserved unchanged along
//     with them.
//   - These are pure local whole-tree validators. They grant no review
//     exception: a backport pull request goes through the normal pull request
//     checks and review. The shared published-fold verifier checks the
//     immutable prerelease identity and provenance separately.
//
// All Git access is argv-only (no shell) with replacement objects disabled and
// inherited GIT_* environment removed so the caller's environment cannot
// redirect the repository, index, or object lookups.

const { execFileSync } = require("node:child_process");
const { HEX40, ReleaseError, TAG_PREFIX, sha256Buffer } = require("./common.cjs");
const changelog = require("./changelog.cjs");

const FRAGMENT_DIR = "changes";
const CHANGELOG_PATH = "CHANGELOG.md";
const FRAGMENT_MODE = "100644";
const RAW_TREE_MODE = "40000";
// Lowercase ASCII names only: no case-folding or Unicode-normalization
// ambiguity across filesystems, and Git path order is plain byte order.
const FRAGMENT_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,95}\.md$/;
// Permanent documentation directly under `changes/` (issue #1190): Git does
// not track empty directories, so this README keeps `changes/` present in a
// fresh checkout after the last pending fragment is folded and backported.
// Only the direct entry named exactly this, as a regular 100644 blob, is the
// permanent file; it is never a fragment. Anything else under `changes/` —
// another spelling, mode, or type — keeps the existing fragment rules.
const PERMANENT_README_NAME = "README.md";
const PERMANENT_README_PATH = `${FRAGMENT_DIR}/${PERMANENT_README_NAME}`;
const MAX_FRAGMENT_BYTES = 16 * 1024;
const MAX_FRAGMENTS = 500;
const MAX_REPORTED_PROBLEMS = 20;
const FOLD_IDENTITY = "github-actions[bot] <41898282+github-actions[bot]@users.noreply.github.com>";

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

// Reads any number of objects in one Git launch, in request order, as
// { type, bytes }; a missing object is null. Type, size, and content come from
// the same read, and output that does not match the request exactly is refused.
function readObjects(ctx, oids) {
  if (oids.length === 0) return [];
  for (const oid of oids) assertOid(ctx, "object", oid);
  const output = gitRaw(ctx, ["cat-file", "--batch"], `${oids.join("\n")}\n`);
  let offset = 0;
  const objects = oids.map((oid) => {
    const lineEnd = output.indexOf(0x0a, offset);
    const line = lineEnd === -1 ? "" : output.toString("latin1", offset, lineEnd);
    if (line === `${oid} missing`) {
      offset = lineEnd + 1;
      return null;
    }
    const match = line.match(/^([0-9a-f]+) (commit|tree|blob|tag) ([0-9]+)$/);
    const start = lineEnd + 1;
    const end = match ? start + Number(match[3]) : -1;
    if (!match || match[1] !== oid || end >= output.length || output[end] !== 0x0a) {
      throw new ReleaseError(`git cat-file returned malformed output for ${oid}`);
    }
    offset = end + 1;
    return { type: match[2], bytes: output.subarray(start, end) };
  });
  if (offset !== output.length) throw new ReleaseError("git cat-file returned more output than requested");
  return objects;
}

function readCommit(ctx, label, sha) {
  assertOid(ctx, label, sha);
  const [object] = readObjects(ctx, [sha]);
  if (object === null) throw new ReleaseError(`${label} ${sha} is missing from the repository; fetch it before validating`);
  if (object.type !== "commit") throw new ReleaseError(`${label} ${sha} is a ${object.type}, not a commit`);
  const raw = object.bytes.toString("utf8");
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
  const [object] = readObjects(ctx, [oid]);
  if (object === null) throw new ReleaseError(`tree ${oid} is missing from the repository`);
  if (object.type !== "tree") throw new ReleaseError(`object ${oid} is a ${object.type}, not a tree`);
  const raw = object.bytes;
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

function readBlobs(ctx, oids) {
  return readObjects(ctx, oids).map((object, index) => {
    if (object === null) throw new ReleaseError(`blob ${oids[index]} is missing from the repository`);
    if (object.type !== "blob") throw new ReleaseError(`object ${oids[index]} is a ${object.type}, not a blob`);
    return object.bytes;
  });
}

function readBlob(ctx, oid) {
  return readBlobs(ctx, [oid])[0];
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

// True for exactly the permanent documentation entry: the direct `changes/`
// child named `README.md` with regular mode 100644. This is the single
// shared distinction every path (pending detection, fold, backport, pull
// request validation) uses to keep the README out of fragment handling.
function isPermanentReadme(entry) {
  return entry !== undefined && entry !== null
    && entry.name === PERMANENT_README_NAME && entry.mode === FRAGMENT_MODE;
}

// ---------------------------------------------------------------------------
// Maintainer decision point (issue #1190), isolated for easy removal:
// lowercase `readme.md` and any other case variant of the permanent README
// name match FRAGMENT_NAME_RE, so without this rule they would be accepted
// as ordinary fragments whose blobs collide with `README.md` on
// case-insensitive filesystems. Such variants are rejected as ambiguous,
// mirroring inspectRoot's existing case-variant rule for CHANGELOG.md and
// `changes/`. To revert this decision, delete this function and its call
// site in fragmentEntryProblems; every other rule is unaffected.
// ---------------------------------------------------------------------------
function permanentReadmeCaseVariantProblem(entry, label) {
  if (entry.name !== PERMANENT_README_NAME && entry.name.toLowerCase() === PERMANENT_README_NAME.toLowerCase()) {
    return `${label}: ambiguous case-variant of the permanent ${PERMANENT_README_PATH}; use an exact spelling of the name or a fragment name`;
  }
  return null;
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
  // Maintainer decision point (#1190): see permanentReadmeCaseVariantProblem.
  const caseVariant = permanentReadmeCaseVariantProblem(entry, label);
  if (caseVariant !== null) return [caseVariant];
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

// Validate the root and every pending fragment of `base` exactly as a fold
// does, without writing any object. Returns null when the root is valid and
// has no changes/ entry at all, or when its changes/ tree holds only the
// permanent README (no pending fragments); an empty, malformed, or ambiguous
// fragment tree fails closed instead of reading as "nothing pending".
function collectFragments(ctx, base) {
  const commit = readCommit(ctx, "base", base);
  const inspected = inspectRoot(ctx, commit.tree);
  if (inspected.problems.length > 0) failWithProblems(`base ${base} cannot be folded`, inspected.problems);
  if (!inspected.changesEntry) return null;
  const { tree: changesTree, entries } = listFragmentEntries(ctx, inspected.changesEntry);
  if (entries.length === 0) throw new ReleaseError(`${FRAGMENT_DIR}/ is an empty tree; refusing an ambiguous fold`);
  // The permanent README is documentation, not a pending fragment: a tree
  // holding only it reads exactly like a base with no changes/ entry. The
  // fragment limit counts actual fragments, never the README.
  const fragmentEntries = entries.filter((entry) => !isPermanentReadme(entry));
  if (fragmentEntries.length === 0) return null;
  if (fragmentEntries.length > MAX_FRAGMENTS) {
    throw new ReleaseError(`${FRAGMENT_DIR}/ has ${fragmentEntries.length} fragments, more than ${MAX_FRAGMENTS}`);
  }
  const problems = [];
  const fragments = [];
  const readable = [];
  for (const entry of fragmentEntries) {
    const entryProblems = fragmentEntryProblems(entry);
    if (entryProblems.length > 0) problems.push(...entryProblems);
    else readable.push(entry);
  }
  const contents = readBlobs(ctx, readable.map((entry) => entry.oid));
  for (const [index, entry] of readable.entries()) {
    const bytes = contents[index];
    for (const problem of validateFragmentBytes(bytes)) problems.push(`${FRAGMENT_DIR}/${entry.name}: ${problem}`);
    fragments.push({ name: entry.name, path: `${FRAGMENT_DIR}/${entry.name}`, mode: entry.mode, oid: entry.oid, bytes });
  }
  if (problems.length > 0) failWithProblems(`base ${base} has fragments that cannot be folded`, problems);
  fragments.sort((a, b) => Buffer.compare(Buffer.from(a.name, "latin1"), Buffer.from(b.name, "latin1")));
  return { commit, inspected, changesTree, entries, fragments };
}

function computeFold(ctx, base, n) {
  assertBuildNumber(n);
  const collected = collectFragments(ctx, base);
  if (collected === null) return null;
  const { commit, inspected, fragments } = collected;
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
  // Remove exactly the consumed fragments. When the permanent README remains,
  // changes/ survives as a subtree whose only entry is the README, kept
  // byte-identical (writeTree preserves the raw mode, name, and oid bytes of
  // untouched entries); the changes entry is removed only when nothing
  // remains at all.
  const edits = new Map([[inspected.changelogEntry, { oid: changelogOid }]]);
  if (collected.entries.some((entry) => isPermanentReadme(entry))) {
    const subEdits = new Map(
      collected.entries.filter((entry) => !isPermanentReadme(entry)).map((entry) => [entry, { remove: true }]),
    );
    edits.set(inspected.changesEntry, { oid: writeTree(ctx, collected.changesTree, subEdits) });
  } else {
    edits.set(inspected.changesEntry, { remove: true });
  }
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

/**
 * Read-only release eligibility for the exact main commit `base`: the number of
 * pending fragments, after the same root, entry, and byte validation as the
 * fold. Returns 0 when `base` has no changes/ directory, or when its changes/
 * tree holds only the permanent README; any invalid pending tree throws.
 * Never writes objects, refs, the index, or the worktree.
 */
function pendingFragmentCount({ repoRoot, base }) {
  const collected = collectFragments(context(repoRoot), base);
  return collected === null ? 0 : collected.fragments.length;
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
  return { inspected, changesTree, statuses, changelogBytes, section };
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
    throw new ReleaseError(`the ${TAG_PREFIX}${n} backport has already landed on main ${main}`);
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
  return { tree, notesSha256: fold.notesSha256, fold };
}

/** Expected whole tree of main after the bN backport. */
function expectedBackportTree({ repoRoot, target, n, main }) {
  const ctx = context(repoRoot);
  const { tree, notesSha256 } = expectedBackport(ctx, { target, n, main });
  return { tree, notesSha256 };
}

/**
 * Pure local check for pull request CI: the tested tree must equal the
 * expected backport of the verified base. Returns { notesSha256 }.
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
 * Compare the tested tree with the verified base. Returns
 * { kind: "ordinary" | "backport-candidate", problems, added }.
 * A change that edits CHANGELOG.md or removes/changes an existing fragment is
 * a backport candidate and is never accepted by ordinary validation. The
 * permanent changes/README.md is never a fragment here: it is not validated
 * as fragment bytes, never counted in `added`, and adding, editing, or
 * deleting it never makes the pull request a backport candidate.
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
    // The permanent README is documentation, not a fragment: adding, editing,
    // or deleting it never signals a backport.
    if (isPermanentReadme(entry)) continue;
    const next = testedByName.get(entry.name);
    if (!next || next.mode !== entry.mode || next.oid !== entry.oid) backportCandidate = true;
  }
  const added = [];
  let fragmentCount = 0;
  for (const entry of testedEntries) {
    // Skip the permanent README before any fragment rule: it is never
    // validated as fragment bytes and never counts toward the fragment
    // requirement or the fragment limit.
    if (isPermanentReadme(entry)) continue;
    fragmentCount += 1;
    const entryProblems = fragmentEntryProblems(entry);
    problems.push(...entryProblems);
    if (baseByName.has(entry.name)) continue;
    if (entryProblems.length > 0) continue;
    const path = `${FRAGMENT_DIR}/${entry.name}`;
    for (const problem of validateFragmentBytes(readBlob(ctx, entry.oid))) {
      problems.push(`${path}: ${problem}`);
    }
    added.push(path);
  }
  if (fragmentCount > MAX_FRAGMENTS) problems.push(`${FRAGMENT_DIR}/ has more than ${MAX_FRAGMENTS} fragments`);
  if (backportCandidate) {
    return { kind: "backport-candidate", problems, added };
  }
  if (added.length === 0) {
    problems.push(`add a changelog fragment ${FRAGMENT_DIR}/<name>.md describing this change (code, test-only, CI and fixture, docs-only, or maintenance); do not edit ${CHANGELOG_PATH} directly`);
  }
  return { kind: "ordinary", problems, added };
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

module.exports = {
  CHANGELOG_PATH,
  FRAGMENT_DIR,
  FRAGMENT_NAME_RE,
  MAX_FRAGMENT_BYTES,
  detectBackportBuild,
  expectedBackportTree,
  foldRelease,
  isValidFragmentName,
  pendingFragmentCount,
  validateBackportTree,
  validateFragmentBytes,
  validatePullRequestTrees,
  verifyLandedBackport,
  verifyReleaseFold,
};
