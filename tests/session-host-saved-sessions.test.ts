import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, lstatSync, mkdirSync, renameSync, symlinkSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, rmdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import nodeTest, { type TestContext } from "node:test";
import {
  MAX_CATALOG_ISSUES,
  MAX_SESSION_HEADER_BYTES,
  MAX_SESSION_HEADER_FIELD_LENGTH,
  MAX_SAVED_SESSION_CAPTION_CODEPOINTS,
  NO_MESSAGES_CAPTION,
  admitSavedSession,
  canonicalSavedSessionCaption,
  createSavedCatalogFreshnessScope,
  isSavedSessionAdmission,
  isSavedSessionCatalog,
  listSavedSessions,
  readSavedSessionHeader,
  type SavedCatalogFreshnessScope,
  SavedSessionCatalog,
  SavedSessionRow,
  searchSavedSessions,
  validateSavedSessionDeletion,
} from "../src/session-host/saved-sessions";
import { deleteSavedSessionFile, type SavedSessionDeletionOptions } from "../src/session-host/saved-deletion";
import { MAX_SDK_ANCESTOR_STEPS, PI_PACKAGE_NAME, type NativeSessionSdkInfo } from "../src/session-host/native-session-sdk";
import { findInstalledAgentDirs } from "./menu-tui-fakes";
import { skipOrFail } from "./bridge-fakes";
import { canCreateTestSymlink } from "./helpers/test-symlink-capability";
import { assertWindowsPrivateChild, createWindowsProtectedParent } from "./helpers/session-host-windows-private-state";

/**
 * Owned private fixture subtree: all synthetic fixture trees live inside the
 * ignored node_modules directory (never directly under the worktree root), so
 * test artifacts can never surface as untracked worktree files.
 */
const PRIVATE_FIXTURE_ROOT = join(process.cwd(), "node_modules", ".worker-private-saved", "fixtures");

/** Per-test completion state: only a successfully completed body may clean up. */
interface FixtureRun {
  succeeded: boolean;
}

type TestBody = (t: TestContext) => unknown;
type TestSkip = { skip: string | false };

const fixtureRunStorage = new AsyncLocalStorage<FixtureRun>();
const fixtureOwners = new Map<string, { run: FixtureRun; dev: bigint; ino: bigint }>();

/**
 * Test wrapper that tracks successful completion of the test body. Teardown
 * hooks (t.after) run after failed tests too, so cleanup consults this state:
 * a failed body preserves its fixtures as witnesses instead of deleting them.
 */
function test(name: string, body: TestBody): Promise<void>;
function test(name: string, options: TestSkip, body: TestBody): Promise<void>;
function test(name: string, optionsOrBody: TestSkip | TestBody, maybeBody?: TestBody): Promise<void> {
  const options = typeof optionsOrBody === "function" ? {} : optionsOrBody;
  const body = typeof optionsOrBody === "function" ? optionsOrBody : maybeBody;
  if (!body) throw new Error("test body is required");
  return nodeTest(name, options, async (t) => {
    const run: FixtureRun = { succeeded: false };
    await fixtureRunStorage.run(run, () => body(t));
    run.succeeded = true;
  });
}

async function makePrivateRoot(prefix: string, under?: string): Promise<string> {
  const run = fixtureRunStorage.getStore();
  if (run === undefined) throw new Error("fixture creation requires an owned test context");
  await mkdir(PRIVATE_FIXTURE_ROOT, { recursive: true });
  // `under` optionally nests the fresh root beneath another owned fixture
  // directory (the win32 witness case's created-protected parent); without it
  // every caller keeps the shared fixture-root location exactly as before.
  const root = await realpath(await mkdtemp(join(under ?? PRIVATE_FIXTURE_ROOT, `.${prefix}-`)));
  await chmod(root, 0o700);
  // Owned-root identity: cleanup later verifies it is still the SAME directory.
  const stats = lstatSync(root, { bigint: true });
  fixtureOwners.set(root, { run, dev: stats.dev, ino: stats.ino });
  return root;
}

/**
 * Preserve failed-test witnesses at 0700. Only successfully completed tests
 * may remove their positively identified roots (dev/ino verified against the
 * creation-time observation). On a cleanup failure the tree is retained with
 * 0700 permissions.
 */
async function removeFixtureTree(root: string): Promise<void> {
  const owner = fixtureOwners.get(root);
  if (owner === undefined) throw new Error("refusing cleanup of an unknown fixture root");
  let stats;
  try {
    stats = lstatSync(root, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return; // already gone
    throw error;
  }
  // Identity guard: a replaced root is never touched.
  if (stats.isSymbolicLink() || !stats.isDirectory()
    || stats.dev !== owner.dev || stats.ino !== owner.ino) return;
  if (!owner.run.succeeded) {
    await chmod(root, 0o700); // failed witness: preserved, never deleted
    return;
  }
  try {
    await pruneAndRemove(root);
  } catch {
    try {
      await chmod(root, 0o700);
    } catch {
      // Already gone: nothing to retain.
    }
  }
}

async function pruneAndRemove(dir: string): Promise<void> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory() && !entry.isSymbolicLink()) {
      await pruneAndRemove(full);
    } else {
      await rm(full);
    }
  }
  await rmdir(dir);
}

interface CatalogFixture {
  /** Real (symlink-resolved) root of the synthetic fixture tree. */
  root: string;
  agentDir: string;
  sessionsRoot: string;
  workspace: string;
}

async function makeCatalogFixture(prefix = "pi-saved-sessions"): Promise<CatalogFixture> {
  const root = await makePrivateRoot(prefix);
  const agentDir = join(root, "agent");
  const workspace = join(root, "workspace");
  await mkdir(join(agentDir, "sessions"), { recursive: true });
  await mkdir(workspace, { recursive: true });
  return { root, agentDir, sessionsRoot: join(agentDir, "sessions"), workspace };
}

/** Fixed timestamp for synthetic public session headers (the actual declared shape). */
const SESSION_HEADER_TIMESTAMP = "2025-01-01T00:00:00.000Z";

/** One synthetic PUBLIC SessionHeader line (the actual declared shape). */
function sessionHeaderLine(id: string, cwd: string): string {
  return JSON.stringify({ type: "session", version: 3, id, timestamp: SESSION_HEADER_TIMESTAMP, cwd });
}

/** Write one synthetic saved-conversation JSONL (header line plus optional meta line). */
async function writeSessionFile(
  dir: string,
  name: string,
  id: string,
  cwd: string,
  meta?: { name?: string; firstMessage?: string },
): Promise<string> {
  const file = join(dir, name);
  const lines = [sessionHeaderLine(id, cwd)];
  if (meta) lines.push(JSON.stringify({ type: "meta", ...meta }));
  await writeFile(file, `${lines.join("\n")}\n`, "utf8");
  return file;
}

/**
 * Plant a real directory link at `link` pointing at the absolute `target`:
 * a symlink on POSIX hosts, and on win32 a real junction with the same
 * absolute target — the unprivileged reparse-point form there, where the
 * default symlink creation used by the leaf fixtures in this file
 * reproducibly fails EPERM. A junction carries the exact lstat and readdir
 * symlink identity the catalog's skip and refusal paths observe, and
 * unlinking the link entry never follows it into the target tree. The
 * planted link is verified through lstat, so a swallowed setup failure can
 * never masquerade as a passing skip or refusal.
 */
async function plantDirectoryLink(target: string, link: string): Promise<void> {
  await symlink(target, link, process.platform === "win32" ? "junction" : "dir");
  assert.ok(lstatSync(link).isSymbolicLink(), "the planted directory link is installed");
}

/** Sync twin of plantDirectoryLink for swaps planted inside listAll callbacks. */
function plantDirectoryLinkSync(target: string, link: string): void {
  symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
  assert.ok(lstatSync(link).isSymbolicLink(), "the planted directory link is installed");
}

interface InjectedListAllOptions {
  /** Records every explicit directory the catalog lists. */
  calls?: string[];
  /** Per-directory behavior override (rows or thrown error); receives the signal like the real SDK. */
  behavior?: (sessionDir: string, signal?: AbortSignal) => NativeSessionSdkInfoLike[] | Promise<NativeSessionSdkInfoLike[]>;
}

interface NativeSessionSdkInfoLike {
  path: string;
  id: string;
  cwd: string;
  name?: string;
  allMessagesText?: string;
  firstMessage?: string;
  created?: Date;
  modified?: Date;
}

/**
 * Synthetic public-API injection mimicking the SDK's explicit flat-directory
 * listAll: only `.jsonl` files in the given directory, no recursion. This is
 * a component-test seam, never a production stub of the real SDK.
 */
function makeInjectedListAll(options: InjectedListAllOptions = {}) {
  const calls = options.calls ?? [];
  return async (
    sessionDir: string,
    _onProgress?: (progress: Readonly<Record<string, unknown>>) => void,
    signal?: AbortSignal,
  ): Promise<NativeSessionSdkInfoLike[]> => {
    calls.push(sessionDir);
    if (signal?.aborted) {
      const error = new Error("aborted");
      error.name = "AbortError";
      throw error;
    }
    if (options.behavior) return options.behavior(sessionDir, signal);
    const entries = await readdir(sessionDir, { withFileTypes: true });
    const rows: NativeSessionSdkInfoLike[] = [];
    for (const entry of entries) {
      if (!entry.name.endsWith(".jsonl")) continue; // flat list filters .jsonl only
      const file = join(sessionDir, entry.name);
      let text: string;
      try {
        text = await readFile(file, "utf8");
      } catch {
        continue;
      }
      const lines = text.split("\n").filter((line) => line.trim() !== "");
      let header: Record<string, unknown> | undefined;
      let meta: Record<string, unknown> | undefined;
      for (const line of lines) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          continue;
        }
        if (parsed === null || typeof parsed !== "object") continue;
        const record = parsed as Record<string, unknown>;
        if (!header && typeof record.id === "string") header = record;
        if (record.type === "meta") meta = record;
      }
      if (!header) continue;
      rows.push({
        path: file,
        id: header.id as string,
        cwd: typeof header.cwd === "string" ? header.cwd : "",
        ...(typeof meta?.name === "string" ? { name: meta.name } : {}),
        ...(typeof meta?.firstMessage === "string" ? { firstMessage: meta.firstMessage } : {}),
      });
    }
    return rows;
  };
}

/** Snapshot the fixture's sessions tree (names + bytes) for read-only assertions. */
async function snapshotSessionsTree(sessionsRoot: string): Promise<Map<string, string>> {
  const snapshot = new Map<string, string>();
  const walk = async (dir: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory() && !entry.isSymbolicLink()) await walk(full);
      else snapshot.set(full, entry.isSymbolicLink() ? "symlink" : (await readFile(full)).toString("utf8"));
    }
  };
  await walk(sessionsRoot);
  return snapshot;
}

test("listSavedSessions uses the public explicit flat-directory listAll only and skips directory symlinks", async (t) => {
  const fixture = await makeCatalogFixture();
  t.after(() => removeFixtureTree(fixture.root));
  const projA = join(fixture.sessionsRoot, "proj-a");
  const projB = join(fixture.sessionsRoot, "proj-b");
  const outside = join(fixture.root, "outside-proj");
  await Promise.all([mkdir(projA, { recursive: true }), mkdir(projB, { recursive: true }), mkdir(outside, { recursive: true })]);
  await writeSessionFile(projA, "s1.jsonl", "id-a1", fixture.workspace);
  await writeSessionFile(projB, "s2.jsonl", "id-b1", fixture.workspace);
  const outsideFile = await writeSessionFile(outside, "o1.jsonl", "id-out", fixture.workspace);
  await plantDirectoryLink(outside, join(fixture.sessionsRoot, "link-proj"));

  const calls: string[] = [];
  const catalog = await listSavedSessions({ agentDir: fixture.agentDir, listAll: makeInjectedListAll({ calls }) });

  assert.deepEqual(
    [...calls].sort(),
    [projA, projB].sort(),
    "only the approved real project directories are listed, each with its EXPLICIT path (no no-arg scan)",
  );
  assert.ok(!calls.some((dir) => dir === join(fixture.sessionsRoot, "link-proj")), "directory symlinks are never followed");
  assert.deepEqual(
    catalog.rows.map((row) => row.id).sort(),
    ["id-a1", "id-b1"],
    "rows come only from the approved project directories",
  );
  const rowA = catalog.rows.find((row) => row.id === "id-a1");
  assert.ok(rowA);
  assert.equal(rowA.file, join(projA, "s1.jsonl"));
  assert.equal(rowA.cwd, fixture.workspace);
  assert.equal(rowA.projectDir, projA);
  assert.equal(catalog.agentDir, fixture.agentDir);
  assert.equal(catalog.sessionsRoot, fixture.sessionsRoot);
  assert.equal(catalog.issueCount, 0);

  // Read-only: the skipped external tree keeps its exact bytes.
  assert.match(await readFile(outsideFile, "utf8"), /id-out/, "the symlinked external tree is untouched");
});

test("listSavedSessions returns an honest empty catalog for a missing sessions root and refuses a symlinked root", async (t) => {
  const fixture = await makeCatalogFixture();
  t.after(() => removeFixtureTree(fixture.root));
  // Missing sessions root: honest empty, no error.
  const bareAgent = join(fixture.root, "bare-agent");
  await mkdir(bareAgent, { recursive: true });
  const empty = await listSavedSessions({ agentDir: bareAgent, listAll: makeInjectedListAll() });
  assert.deepEqual(empty.rows, []);
  assert.equal(empty.issueCount, 0);
  assert.ok(isSavedSessionCatalog(empty));

  // Symlinked sessions root: never followed; honest empty with a bounded issue.
  const realRoot = join(fixture.root, "real-sessions");
  await mkdir(realRoot, { recursive: true });
  await writeSessionFile(realRoot, "s1.jsonl", "id-x", fixture.workspace);
  const linkedAgent = join(fixture.root, "linked-agent");
  await mkdir(linkedAgent, { recursive: true });
  await plantDirectoryLink(realRoot, join(linkedAgent, "sessions"));
  const refused = await listSavedSessions({ agentDir: linkedAgent, listAll: makeInjectedListAll() });
  assert.deepEqual(refused.rows, []);
  assert.equal(refused.issueCount, 1);
  assert.match(refused.issues[0].reason, /not a real directory/);

  // Both early-return catalogs are frozen minted data exactly like normal
  // results: the brand authenticates immutable contents on every path.
  assert.ok(Object.isFrozen(empty) && Object.isFrozen(empty.rows), "the missing-root catalog is frozen");
  assert.ok(
    Object.isFrozen(refused) && Object.isFrozen(refused.rows) && Object.isFrozen(refused.issues[0]),
    "the unsafe-root catalog, its rows, and its issues are frozen",
  );

  // A stale row from a real catalog cannot be inserted into an early-return
  // catalog, and root/revision cannot be rewritten to look current.
  const staleAgent = join(fixture.root, "stale-agent");
  await mkdir(join(staleAgent, "sessions", "proj"), { recursive: true });
  await writeSessionFile(join(staleAgent, "sessions", "proj"), "s1.jsonl", "id-stale", fixture.workspace);
  const staleCatalog = await listSavedSessions({ agentDir: staleAgent, listAll: makeInjectedListAll() });
  const staleRow = staleCatalog.rows[0];
  assert.throws(() => {
    empty.rows.push(staleRow);
  }, TypeError, "a stale row cannot be inserted into a branded empty catalog");
  assert.throws(() => {
    empty.agentDir = staleAgent;
  }, TypeError, "the agent root cannot be rewritten");
  assert.throws(() => {
    empty.revision = staleCatalog.revision;
  }, TypeError, "the revision cannot be rewritten");
  // And the stale row is refused against the early-return catalog anyway.
  assert.deepEqual(admitSavedSession(empty, staleRow), { status: "refused", reason: "unknown-row" });
});

test("listSavedSessions never mutates process.env and does not consult HOME or PI_CODING_AGENT_DIR", async (t) => {
  const fixture = await makeCatalogFixture();
  t.after(() => removeFixtureTree(fixture.root));
  const projA = join(fixture.sessionsRoot, "proj-a");
  await mkdir(projA, { recursive: true });
  await writeSessionFile(projA, "s1.jsonl", "id-a1", fixture.workspace);

  const sentinel = "pi-saved-sessions-sentinel";
  process.env[sentinel] = "keep-me";
  const previousAgentDirEnv = process.env.PI_CODING_AGENT_DIR;
  const previousHome = process.env.HOME;
  try {
    // Point the env at a DIFFERENT location: the explicit agentDir must win.
    process.env.PI_CODING_AGENT_DIR = join(fixture.root, "elsewhere-agent");
    process.env.HOME = join(fixture.root, "elsewhere-home");
    const catalog = await listSavedSessions({ agentDir: fixture.agentDir, listAll: makeInjectedListAll() });
    assert.equal(catalog.agentDir, fixture.agentDir, "the explicit agent directory is used, never the env-resolved one");
    assert.deepEqual(catalog.rows.map((row) => row.id), ["id-a1"]);
  } finally {
    delete process.env[sentinel];
    if (previousAgentDirEnv === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDirEnv;
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
  }
  assert.equal(process.env[sentinel], undefined);
});

test("listSavedSessions preserves unknown files and reports malformed entries with bounded issues", async (t) => {
  const fixture = await makeCatalogFixture();
  t.after(() => removeFixtureTree(fixture.root));
  const projA = join(fixture.sessionsRoot, "proj-a");
  const projB = join(fixture.sessionsRoot, "proj-b");
  await Promise.all([mkdir(projA, { recursive: true }), mkdir(projB, { recursive: true })]);
  const junk = join(projA, "junk.txt");
  await writeFile(junk, "unknown preserved content\n", "utf8");
  await writeSessionFile(projA, "s1.jsonl", "id-a1", fixture.workspace);

  const calls: string[] = [];
  const catalog = await listSavedSessions({
    agentDir: fixture.agentDir,
    listAll: makeInjectedListAll({
      calls,
      behavior: (dir) => {
        if (dir === projB) throw new Error("synthetic per-directory failure");
        const rows: NativeSessionSdkInfoLike[] = [];
        if (dir === projA) {
          rows.push({ path: join(projA, "s1.jsonl"), id: "id-a1", cwd: fixture.workspace });
          rows.push({ path: join(projA, "bad.jsonl"), id: "", cwd: fixture.workspace } as NativeSessionSdkInfoLike);
        }
        return rows;
      },
    }),
  });

  assert.deepEqual(catalog.rows.map((row) => row.id), ["id-a1"], "valid rows are preserved");
  const reasons = catalog.issues.map((issue) => issue.reason).sort();
  assert.deepEqual(reasons, ["malformed session entry", "session listing failed"].sort());
  assert.equal(catalog.issueCount, 2, "the total issue count is truthful");
  assert.equal(await readFile(junk, "utf8"), "unknown preserved content\n", "unknown files are preserved untouched");
});

test("canonicalSavedSessionCaption enforces the 256-codepoint display limit with name/first-message fallback", () => {
  // Persisted name wins; spaces and Unicode are preserved.
  assert.equal(canonicalSavedSessionCaption("my project", "ignored message"), "my project");
  // Control characters become spaces for single-line display.
  assert.equal(canonicalSavedSessionCaption("a\u0001b\nc", undefined), "a b c");
  assert.equal(canonicalSavedSessionCaption("del\u007fchar", undefined), "del char");
  // First-message fallback when the name is absent or blank.
  assert.equal(canonicalSavedSessionCaption(undefined, "first user message"), "first user message");
  assert.equal(canonicalSavedSessionCaption("   ", "fallback msg"), "fallback msg");
  assert.equal(canonicalSavedSessionCaption("", ""), NO_MESSAGES_CAPTION);
  assert.equal(canonicalSavedSessionCaption(undefined, undefined), NO_MESSAGES_CAPTION);

  // Codepoint (not UTF-16 unit) limit: astral-plane characters count once.
  const emoji = "\u{1F600}";
  const exactly256 = emoji.repeat(256);
  assert.equal(canonicalSavedSessionCaption(exactly256, undefined), exactly256, "exactly 256 codepoints is not truncated");
  const over = emoji.repeat(300);
  const truncated = canonicalSavedSessionCaption(over, undefined);
  assert.equal(Array.from(truncated).length, MAX_SAVED_SESSION_CAPTION_CODEPOINTS, "the caption is limited to 256 codepoints");
  assert.ok(truncated.endsWith("\u2026"), "truncation is marked with an ellipsis");
  assert.equal(truncated.slice(0, -1), emoji.repeat(255));
});

test("admitSavedSession mints a branded receipt with exact file identity and header verification", async (t) => {
  const fixture = await makeCatalogFixture();
  t.after(() => removeFixtureTree(fixture.root));
  const projA = join(fixture.sessionsRoot, "proj-a");
  await mkdir(projA, { recursive: true });
  const file = await writeSessionFile(projA, "s1.jsonl", "id-a1", fixture.workspace);

  const catalog = await listSavedSessions({ agentDir: fixture.agentDir, listAll: makeInjectedListAll() });
  const row = catalog.rows[0];
  const result = admitSavedSession(catalog, row);
  assert.equal(result.status, "admitted");
  if (result.status !== "admitted") throw new Error("unreachable");
  assert.ok(isSavedSessionAdmission(result.admission));
  assert.equal(result.admission.agentDir, fixture.agentDir);
  assert.equal(result.admission.file, file);
  assert.equal(result.admission.sessionId, "id-a1");
  assert.equal(result.admission.cwd, fixture.workspace);
  assert.equal(result.admission.workspace, fixture.workspace, "the canonical workspace is bound to the receipt");
  const stats = lstatSync(file, { bigint: true });
  assert.equal(result.admission.dev, stats.dev, "dev identity is a safe bigint");
  assert.equal(result.admission.ino, stats.ino, "ino identity is a safe bigint");

  // A second admission from the same current catalog mints a fresh receipt.
  const again = admitSavedSession(catalog, row);
  assert.equal(again.status, "admitted");
});

test("admitSavedSession refuses replaced, malformed-header, missing, symlinked, and outside-root rows", async (t) => {
  const fixture = await makeCatalogFixture();
  t.after(() => removeFixtureTree(fixture.root));
  const projA = join(fixture.sessionsRoot, "proj-a");
  await mkdir(projA, { recursive: true });
  const file = await writeSessionFile(projA, "s1.jsonl", "id-a1", fixture.workspace);

  // Replaced first line (different id): refused as replaced.
  let catalog = await listSavedSessions({ agentDir: fixture.agentDir, listAll: makeInjectedListAll() });
  let row = catalog.rows[0];
  await writeFile(file, `${sessionHeaderLine("id-other", fixture.workspace)}\n`, "utf8");
  assert.deepEqual(admitSavedSession(catalog, row), { status: "refused", reason: "replaced-file" });

  // Unparseable header: refused as malformed.
  await writeFile(file, "not json at all\n", "utf8");
  assert.deepEqual(admitSavedSession(catalog, row), { status: "refused", reason: "malformed-header" });

  // Missing file: refused honestly.
  await rm(file);
  assert.deepEqual(admitSavedSession(catalog, row), { status: "refused", reason: "missing-file" });

  // Symlinked file: refused; the target is never touched.
  const outsideTarget = join(fixture.root, "outside-target.jsonl");
  await writeFile(outsideTarget, `${sessionHeaderLine("id-a1", fixture.workspace)}\n`, "utf8");
  const canLinkFile = canCreateTestSymlink(t, "file");
  if (canLinkFile) {
    await symlink(outsideTarget, file);
    assert.deepEqual(admitSavedSession(catalog, row), { status: "refused", reason: "symlink-file" });
    assert.match(await readFile(outsideTarget, "utf8"), /id-a1/);
    await rm(file);
  }

  // A copied (non-member) row pointing outside the sessions root: refused.
  await writeSessionFile(projA, "s1.jsonl", "id-a1", fixture.workspace);
  catalog = await listSavedSessions({ agentDir: fixture.agentDir, listAll: makeInjectedListAll() });
  row = catalog.rows[0];
  const tampered: SavedSessionRow = { ...row, file: outsideTarget };
  assert.deepEqual(admitSavedSession(catalog, tampered), { status: "refused", reason: "unknown-row" }, "a copied row is not a member of the catalog");

  // Project directory moved outside the sessions root and replaced with a
  // symlink: the file's inode and header identity are preserved, but the
  // canonical location now escapes the root; the structural check refuses.
  if (canLinkFile) {
    const moved = join(fixture.root, "moved-proj");
    await rename(projA, moved);
    await symlink(moved, projA);
    assert.deepEqual(admitSavedSession(catalog, row), { status: "refused", reason: "outside-sessions-root" });
  }
});

test("admitSavedSession refuses a file replaced with identical header bytes (new inode after cataloging)", async (t) => {
  const fixture = await makeCatalogFixture();
  t.after(() => removeFixtureTree(fixture.root));
  const projA = join(fixture.sessionsRoot, "proj-a");
  await mkdir(projA, { recursive: true });
  const file = await writeSessionFile(projA, "s1.jsonl", "id-a1", fixture.workspace);

  const catalog = await listSavedSessions({ agentDir: fixture.agentDir, listAll: makeInjectedListAll() });
  const row = catalog.rows[0];

  // Replace the file with byte-identical content under a NEW inode (the
  // original is retained so the filesystem cannot reuse its identity):
  // header content alone must never re-admit a replaced file.
  const originalBytes = await readFile(file);
  await rename(file, `${file}.orig`);
  await writeFile(file, originalBytes);
  assert.deepEqual(admitSavedSession(catalog, row), { status: "refused", reason: "replaced-file" });
});

test("catalog and admission identity data are immutable: fabricated membership and retargeting cannot pass", async (t) => {
  const fixture = await makeCatalogFixture();
  t.after(() => removeFixtureTree(fixture.root));
  const projA = join(fixture.sessionsRoot, "proj-a");
  await mkdir(projA, { recursive: true });
  await writeSessionFile(projA, "s1.jsonl", "id-a1", fixture.workspace);

  const catalog = await listSavedSessions({ agentDir: fixture.agentDir, listAll: makeInjectedListAll() });
  const row = catalog.rows[0];
  const result = admitSavedSession(catalog, row);
  assert.equal(result.status, "admitted");
  if (result.status !== "admitted") throw new Error("unreachable");
  const admission = result.admission;

  // The minted identity data is deeply frozen: the brand authenticates
  // immutable contents, not just object identity.
  assert.ok(Object.isFrozen(catalog), "the catalog is frozen");
  assert.ok(Object.isFrozen(catalog.rows), "the rows array is frozen");
  assert.ok(Object.isFrozen(row), "each row is frozen");
  assert.ok(Object.isFrozen(admission), "the admission receipt is frozen");

  // Mutation attempts fail closed instead of silently retargeting data.
  assert.throws(() => {
    catalog.rows.push({ ...row, id: "fabricated" });
  }, TypeError, "fabricated membership cannot be pushed into a published catalog");
  assert.throws(() => {
    catalog.revision = 999;
  }, TypeError, "the revision cannot be rewritten to look current");
  assert.throws(() => {
    row.file = join(fixture.root, "elsewhere.jsonl");
  }, TypeError, "a member row cannot be retargeted");
  assert.throws(() => {
    admission.file = join(fixture.root, "elsewhere.jsonl");
  }, TypeError, "an admitted receipt cannot be retargeted");

  // The data is intact after the failed mutations.
  assert.equal(admission.file, row.file);
  assert.ok(catalog.rows.includes(row));
});

test("admitSavedSession refuses stale catalogs, foreign rows, and fabricated receipts", async (t) => {
  const fixture = await makeCatalogFixture();
  t.after(() => removeFixtureTree(fixture.root));
  const projA = join(fixture.sessionsRoot, "proj-a");
  await mkdir(projA, { recursive: true });
  await writeSessionFile(projA, "s1.jsonl", "id-a1", fixture.workspace);

  const first = await listSavedSessions({ agentDir: fixture.agentDir, listAll: makeInjectedListAll() });
  const second = await listSavedSessions({ agentDir: fixture.agentDir, listAll: makeInjectedListAll() });
  assert.notEqual(first.revision, second.revision, "each list is a new query revision");
  assert.deepEqual(admitSavedSession(first, first.rows[0]), { status: "refused", reason: "stale-catalog" }, "a superseded catalog cannot mint an admission");
  assert.equal(admitSavedSession(second, second.rows[0]).status, "admitted", "the current catalog admits");
  assert.deepEqual(admitSavedSession(second, first.rows[0]), { status: "refused", reason: "unknown-row" }, "rows are bound to their own catalog");

  // Fabricated catalog and receipt objects never pass the brand checks.
  const fabricatedCatalog = {
    agentDir: fixture.agentDir,
    sessionsRoot: fixture.sessionsRoot,
    revision: second.revision,
    rows: [second.rows[0]],
    issues: [],
    issueCount: 0,
  };
  assert.equal(isSavedSessionCatalog(fabricatedCatalog), false);
  assert.deepEqual(admitSavedSession(fabricatedCatalog as unknown as SavedSessionCatalog, second.rows[0]), { status: "refused", reason: "unknown-row" });
  const fabricatedAdmission = {
    agentDir: fixture.agentDir,
    file: join(projA, "s1.jsonl"),
    sessionId: "id-a1",
    cwd: fixture.workspace,
    workspace: fixture.workspace,
    dev: 0n,
    ino: 0n,
  };
  assert.equal(isSavedSessionAdmission(fabricatedAdmission), false);
});

test("admitSavedSession disables unavailable workspaces and refuses caller-reported known-owned duplicates", async (t) => {
  const fixture = await makeCatalogFixture();
  t.after(() => removeFixtureTree(fixture.root));
  const projA = join(fixture.sessionsRoot, "proj-a");
  await mkdir(projA, { recursive: true });
  const missingWorkspace = join(fixture.root, "no-such-workspace");
  const file = await writeSessionFile(projA, "s1.jsonl", "id-a1", missingWorkspace);

  const catalog = await listSavedSessions({ agentDir: fixture.agentDir, listAll: makeInjectedListAll() });
  const row = catalog.rows[0];
  assert.equal(row.cwd, missingWorkspace, "the unavailable workspace is honest row metadata");
  assert.deepEqual(admitSavedSession(catalog, row), { status: "refused", reason: "workspace-unavailable" }, "no cwd is invented for an unavailable workspace");

  // Relative header cwd: never canonicalized into an invented workspace.
  const relFile = await writeSessionFile(projA, "s-rel.jsonl", "id-rel", "relative/path");
  const relCatalog = await listSavedSessions({ agentDir: fixture.agentDir, listAll: makeInjectedListAll() });
  const relRow = relCatalog.rows.find((candidate) => candidate.id === "id-rel");
  assert.ok(relRow);
  assert.deepEqual(admitSavedSession(relCatalog, relRow), { status: "refused", reason: "workspace-unavailable" }, "a relative header cwd is refused, never resolved against an assumed root");

  // Known-owned duplicate guard: caller-supplied data only.
  const liveWorkspace = join(fixture.root, "live-workspace");
  await mkdir(liveWorkspace, { recursive: true });
  const file2 = await writeSessionFile(projA, "s2.jsonl", "id-a2", liveWorkspace);
  const catalog2 = await listSavedSessions({ agentDir: fixture.agentDir, listAll: makeInjectedListAll() });
  const row2 = catalog2.rows.find((candidate) => candidate.id === "id-a2");
  assert.ok(row2);
  assert.deepEqual(admitSavedSession(catalog2, row2, { ownedLiveSessions: [{ id: "id-a2" }] }), { status: "refused", reason: "known-owned-duplicate" });
  assert.deepEqual(admitSavedSession(catalog2, row2, { ownedLiveSessions: [{ file: file2 }] }), { status: "refused", reason: "known-owned-duplicate" }, "the canonical file identity matches");
  assert.equal(admitSavedSession(catalog2, row2, { ownedLiveSessions: [{ id: "id-other" }, { file: join(fixture.root, "other.jsonl") }] }).status, "admitted", "unrelated owned entries do not refuse");
});

test("listSavedSessions honors abort: pre-aborted rejects, mid-flight abort settles once, and late completions cannot mint admissions", async (t) => {
  const fixture = await makeCatalogFixture();
  t.after(() => removeFixtureTree(fixture.root));
  const projA = join(fixture.sessionsRoot, "proj-a");
  const projB = join(fixture.sessionsRoot, "proj-b");
  await Promise.all([mkdir(projA, { recursive: true }), mkdir(projB, { recursive: true })]);
  await writeSessionFile(projA, "s1.jsonl", "id-a1", fixture.workspace);
  await writeSessionFile(projB, "s2.jsonl", "id-b1", fixture.workspace);

  // Pre-aborted: rejects immediately.
  const preAborted = new AbortController();
  preAborted.abort();
  await assert.rejects(
    listSavedSessions({ agentDir: fixture.agentDir, listAll: makeInjectedListAll(), signal: preAborted.signal }),
    (error: unknown) => error instanceof Error && error.name === "AbortError",
  );

  // Mid-flight abort: the query rejects (the injected listAll honors the
  // signal like the real SDK); the late completion is ignored.
  let resolveSlow: () => void = () => {};
  const slow = new Promise<void>((resolvePromise) => { resolveSlow = resolvePromise; });
  const controller = new AbortController();
  const pending = listSavedSessions({
    agentDir: fixture.agentDir,
    signal: controller.signal,
    listAll: makeInjectedListAll({
      behavior: (dir, signal) => {
        if (dir !== projB) return Promise.resolve([{ path: join(projA, "s1.jsonl"), id: "id-a1", cwd: fixture.workspace }]);
        return new Promise<NativeSessionSdkInfoLike[]>((resolveList, rejectList) => {
          const onAbort = () => {
            const error = new Error("aborted");
            error.name = "AbortError";
            rejectList(error);
          };
          if (signal?.aborted) { onAbort(); return; }
          signal?.addEventListener("abort", onAbort, { once: true });
          slow.then(() => {
            signal?.removeEventListener("abort", onAbort);
            resolveList([{ path: join(projB, "s2.jsonl"), id: "id-b1", cwd: fixture.workspace }]);
          });
        });
      },
    }),
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  controller.abort();
  await assert.rejects(pending, (error: unknown) => error instanceof Error && error.name === "AbortError");
  resolveSlow(); // late completion after the abort: ignored, no crash
  await new Promise((resolve) => setTimeout(resolve, 20));

  // A query that completes AFTER a newer query started is stale on admission.
  let resolveLate: () => void = () => {};
  const late = new Promise<void>((resolvePromise) => { resolveLate = resolvePromise; });
  const slowQuery = listSavedSessions({
    agentDir: fixture.agentDir,
    listAll: makeInjectedListAll({
      behavior: (dir) => (dir === projA ? late.then(() => [{ path: join(projA, "s1.jsonl"), id: "id-a1", cwd: fixture.workspace }]) : Promise.resolve([{ path: join(projB, "s2.jsonl"), id: "id-b1", cwd: fixture.workspace }])),
    }),
  });
  const current = await listSavedSessions({ agentDir: fixture.agentDir, listAll: makeInjectedListAll() });
  resolveLate();
  const lateCatalog = await slowQuery;
  assert.notEqual(lateCatalog.revision, current.revision);
  const lateRow = lateCatalog.rows.find((row) => row.id === "id-a1");
  assert.ok(lateRow);
  assert.deepEqual(admitSavedSession(lateCatalog, lateRow), { status: "refused", reason: "stale-catalog" }, "an old completion cannot mint a current selection");
});

test("listSavedSessions rejects when listings resolve valid rows AFTER abort: no catalog is published", async (t) => {
  const fixture = await makeCatalogFixture();
  t.after(() => removeFixtureTree(fixture.root));
  const projA = join(fixture.sessionsRoot, "proj-a");
  await mkdir(projA, { recursive: true });
  await writeSessionFile(projA, "s1.jsonl", "id-a1", fixture.workspace);

  // A listing implementation that RESOLVES valid rows after cancellation
  // (instead of rejecting) must not publish a branded catalog.
  const controller = new AbortController();
  const pending = listSavedSessions({
    agentDir: fixture.agentDir,
    signal: controller.signal,
    listAll: makeInjectedListAll({
      behavior: (_dir, signal) => new Promise<NativeSessionSdkInfoLike[]>((resolveList) => {
        const rows = [{ path: join(projA, "s1.jsonl"), id: "id-a1", cwd: fixture.workspace }];
        if (signal?.aborted) { resolveList(rows); return; }
        signal?.addEventListener("abort", () => resolveList(rows), { once: true });
      }),
    }),
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  controller.abort();
  await assert.rejects(pending, (error: unknown) => error instanceof Error && error.name === "AbortError", "a canceled query rejects even when the listing resolves late with valid rows");
});

test("listSavedSessions refuses a project directory with an unsafe .jsonl entry before any SDK call and preserves its bytes", async (t) => {
  if (!canCreateTestSymlink(t, "file")) return;
  const fixture = await makeCatalogFixture();
  t.after(() => removeFixtureTree(fixture.root));
  const projA = join(fixture.sessionsRoot, "proj-a");
  await mkdir(projA, { recursive: true });
  const goodFile = await writeSessionFile(projA, "s1.jsonl", "id-a1", fixture.workspace);
  const outsideTarget = join(fixture.root, "outside-target.jsonl");
  await writeFile(outsideTarget, `${sessionHeaderLine("id-link", fixture.workspace)}\n`, "utf8");
  await symlink(outsideTarget, join(projA, "link.jsonl"));

  const calls: string[] = [];
  const catalog = await listSavedSessions({ agentDir: fixture.agentDir, listAll: makeInjectedListAll({ calls }) });
  assert.deepEqual(calls, [], "the unsafe project directory is never passed to the SDK");
  assert.deepEqual(catalog.rows, [], "no rows are claimed for a refused project listing");
  assert.equal(catalog.issueCount, 1);
  assert.match(catalog.issues[0].reason, /session entry is a symlink/);
  assert.match(await readFile(goodFile, "utf8"), /id-a1/, "the clean file is preserved untouched");
  assert.match(await readFile(outsideTarget, "utf8"), /id-link/, "the symlink target is preserved untouched");
});

test("listSavedSessions refuses FIFO and special .jsonl entries before any SDK call", {
  skip: process.platform === "win32" ? "requires a POSIX filesystem FIFO created by mkfifo" : false,
}, async (t) => {
  const fixture = await makeCatalogFixture();
  t.after(() => removeFixtureTree(fixture.root));
  const projFifo = join(fixture.sessionsRoot, "proj-fifo");
  const projSpecial = join(fixture.sessionsRoot, "proj-special");
  await Promise.all([mkdir(projFifo, { recursive: true }), mkdir(projSpecial, { recursive: true })]);
  const fifoPath = join(projFifo, "s.jsonl");
  const mkfifo = spawnSync("mkfifo", [fifoPath], { encoding: "utf8" });
  assert.equal(mkfifo.status, 0, `the synthetic FIFO fixture must be created: ${mkfifo.stderr ?? ""}`);
  await mkdir(join(projSpecial, "s.jsonl"), { recursive: true }); // a directory named .jsonl

  const calls: string[] = [];
  const catalog = await listSavedSessions({ agentDir: fixture.agentDir, listAll: makeInjectedListAll({ calls }) });
  assert.deepEqual(calls, [], "no project with an unsafe .jsonl entry is passed to the SDK");
  assert.equal(catalog.issueCount, 2);
  for (const issue of catalog.issues) {
    assert.match(issue.reason, /session entry is not a regular file/);
  }
  // The FIFO was never opened (lstat only) and both entries are preserved.
  assert.ok(lstatSync(join(projFifo, "s.jsonl")).isFIFO(), "the FIFO entry is preserved");
  assert.ok(lstatSync(join(projSpecial, "s.jsonl")).isDirectory(), "the special entry is preserved");
});

test("listSavedSessions refuses a directory named s.jsonl before any SDK call", async (t) => {
  const fixture = await makeCatalogFixture();
  t.after(() => removeFixtureTree(fixture.root));
  const entryPath = join(fixture.sessionsRoot, "proj-special", "s.jsonl");
  await mkdir(entryPath, { recursive: true });

  const calls: string[] = [];
  const catalog = await listSavedSessions({ agentDir: fixture.agentDir, listAll: makeInjectedListAll({ calls }) });
  assert.deepEqual(calls, [], "the project with the directory entry is never passed to the SDK");
  assert.equal(catalog.issueCount, 1);
  assert.equal(catalog.issues.length, 1, "the one issue is retained");
  assert.match(catalog.issues[0].reason, /session entry is not a regular file/);
  assert.ok(lstatSync(entryPath).isDirectory(), "the directory entry is preserved");
});

test("listSavedSessions refuses a project directory swapped for a symlink before the SDK call", async (t) => {
  const fixture = await makeCatalogFixture();
  t.after(() => removeFixtureTree(fixture.root));
  const projA = join(fixture.sessionsRoot, "proj-a");
  const projB = join(fixture.sessionsRoot, "proj-b");
  const moved = join(fixture.root, "moved-proj");
  await Promise.all([mkdir(projA, { recursive: true }), mkdir(projB, { recursive: true })]);
  await writeSessionFile(projA, "s1.jsonl", "id-a1", fixture.workspace);
  await writeSessionFile(projB, "s2.jsonl", "id-b1", fixture.workspace);

  const calls: string[] = [];
  const catalog = await listSavedSessions({
    agentDir: fixture.agentDir,
    listAll: makeInjectedListAll({
      calls,
      behavior: (dir) => {
        // The first directory listed swaps the OTHER one for a symlink before
        // its preflight runs (deterministic single-threaded ordering).
        const other = dir === projA ? projB : projA;
        if (existsSync(other) && !lstatSync(other).isSymbolicLink()) {
          renameSync(other, moved);
          plantDirectoryLinkSync(moved, other);
        }
        return [];
      },
    }),
  });

  assert.equal(calls.length, 1, "only the first directory is listed");
  assert.deepEqual(catalog.rows, []);
  assert.equal(catalog.issueCount, 1);
  const issue = catalog.issues[0];
  assert.ok(issue.projectDir === projA || issue.projectDir === projB, "the swapped directory is the refused one");
  assert.match(issue.reason, /not a real directory/);
  // The swapped tree keeps its exact bytes at the moved location.
  const movedFile = join(moved, calls[0] === projA ? "s2.jsonl" : "s1.jsonl");
  assert.match(await readFile(movedFile, "utf8"), /id-/);
});

test("listSavedSessions refuses a sessions root swapped for a symlink between listings", async (t) => {
  const fixture = await makeCatalogFixture();
  t.after(() => removeFixtureTree(fixture.root));
  const projA = join(fixture.sessionsRoot, "proj-a");
  const projB = join(fixture.sessionsRoot, "proj-b");
  await Promise.all([mkdir(projA, { recursive: true }), mkdir(projB, { recursive: true })]);
  await writeSessionFile(projA, "s1.jsonl", "id-a1", fixture.workspace);
  await writeSessionFile(projB, "s2.jsonl", "id-b1", fixture.workspace);

  // An external tree the swapped root would point at (with a tempting row).
  const external = join(fixture.root, "external");
  await mkdir(join(external, "proj-x"), { recursive: true });
  await writeSessionFile(join(external, "proj-x"), "x.jsonl", "id-x1", fixture.workspace);

  let swapped = false;
  const calls: string[] = [];
  const catalog = await listSavedSessions({
    agentDir: fixture.agentDir,
    listAll: makeInjectedListAll({
      calls,
      behavior: (dir) => {
        if (!swapped) {
          swapped = true;
          // Between the first and second listing: replace the sessions root
          // with a symlink to another tree (deterministic ordering: the swap
          // lands inside the first listAll call, before the second preflight).
          renameSync(fixture.sessionsRoot, join(fixture.root, "sessions-moved"));
          plantDirectoryLinkSync(external, fixture.sessionsRoot);
        }
        return [];
      },
    }),
  });

  assert.equal(calls.length, 1, "only the first directory is listed; the SDK never reads the foreign tree");
  assert.deepEqual(catalog.rows, []);
  const issue = catalog.issues.find((entry) => entry.projectDir === projB);
  assert.ok(issue, `the second project must be refused after the root swap: ${JSON.stringify(catalog.issues)}`);
  assert.match(issue.reason, /sessions root was replaced after discovery/);
  // Setup outcome checked OUTSIDE the catalog's listAll catch: a failed
  // in-callback plant would otherwise surface only as a 'session listing
  // failed' issue on the first project while the root's dev/ino mismatch
  // still gives projB the expected reason, so a swallowed setup error must
  // stay distinguishable from a genuine planted link.
  assert.ok(swapped, "the root swap ran inside the first listing");
  assert.ok(lstatSync(fixture.sessionsRoot).isSymbolicLink(), "the planted root link is still installed");
  assert.ok(
    !catalog.issues.some((entry) => entry.reason === "session listing failed"),
    `the in-callback swap setup must not fail: ${JSON.stringify(catalog.issues)}`,
  );
});

test("listSavedSessions refuses a project directory replaced with another real directory", async (t) => {
  const fixture = await makeCatalogFixture();
  t.after(() => removeFixtureTree(fixture.root));
  const projA = join(fixture.sessionsRoot, "proj-a");
  const projB = join(fixture.sessionsRoot, "proj-b");
  await Promise.all([mkdir(projA, { recursive: true }), mkdir(projB, { recursive: true })]);
  await writeSessionFile(projA, "s1.jsonl", "id-a1", fixture.workspace);
  await writeSessionFile(projB, "s2.jsonl", "id-b1", fixture.workspace);

  let swapped = false;
  const calls: string[] = [];
  const catalog = await listSavedSessions({
    agentDir: fixture.agentDir,
    listAll: makeInjectedListAll({
      calls,
      behavior: (dir) => {
        if (!swapped) {
          swapped = true;
          // Replace the OTHER project with a different real directory at the
          // same path: the discovery dev/ino identity must detect the swap.
          renameSync(dir === projA ? projB : projA, join(fixture.root, "proj-moved"));
          mkdirSync(dir === projA ? projB : projA);
        }
        return [];
      },
    }),
  });

  assert.equal(calls.length, 1, "only the first directory is listed");
  assert.deepEqual(catalog.rows, []);
  const issue = catalog.issues.find((entry) => entry.projectDir === (calls[0] === projA ? projB : projA));
  assert.ok(issue, `the replaced project must be refused: ${JSON.stringify(catalog.issues)}`);
  assert.match(issue.reason, /project directory was replaced after discovery/);
});

test("listSavedSessions never descends into nested project subdirectories (flat listing only)", async (t) => {
  const fixture = await makeCatalogFixture();
  t.after(() => removeFixtureTree(fixture.root));
  const projA = join(fixture.sessionsRoot, "proj-a");
  const nestedModule = join(projA, "nested", "module");
  await mkdir(nestedModule, { recursive: true });
  await writeSessionFile(projA, "s1.jsonl", "id-a1", fixture.workspace);
  const nestedFile = await writeSessionFile(nestedModule, "nested.jsonl", "id-nested", fixture.workspace);

  const calls: string[] = [];
  const catalog = await listSavedSessions({ agentDir: fixture.agentDir, listAll: makeInjectedListAll({ calls }) });
  assert.deepEqual(calls, [projA], "the project directory is listed with its explicit path");
  assert.ok(!calls.some((dir) => dir !== projA), "nested directories are never listing targets");
  assert.deepEqual(catalog.rows.map((row) => row.id), ["id-a1"], "nested content is never listed");
  assert.equal(catalog.issueCount, 0);
  assert.match(await readFile(nestedFile, "utf8"), /id-nested/, "nested bytes are untouched");
});

test("listSavedSessions retains at most MAX_CATALOG_ISSUES issues with an exact total for large faults", async (t) => {
  if (!canCreateTestSymlink(t, "file")) return;
  const fixture = await makeCatalogFixture();
  t.after(() => removeFixtureTree(fixture.root));
  const outsideTarget = join(fixture.root, "outside-target.jsonl");
  await writeFile(outsideTarget, `${sessionHeaderLine("id-out", fixture.workspace)}\n`, "utf8");
  const projectDirs: string[] = [];
  for (let i = 0; i < MAX_CATALOG_ISSUES + 5; i += 1) {
    const dir = join(fixture.sessionsRoot, `proj-${String(i).padStart(2, "0")}`);
    await mkdir(dir, { recursive: true });
    await symlink(outsideTarget, join(dir, "s.jsonl"));
    projectDirs.push(dir);
  }

  const calls: string[] = [];
  const catalog = await listSavedSessions({ agentDir: fixture.agentDir, listAll: makeInjectedListAll({ calls }) });
  assert.deepEqual(calls, [], "no unsafe project directory is ever passed to the SDK");
  assert.equal(catalog.issueCount, MAX_CATALOG_ISSUES + 5, "the total issue count is exact");
  assert.equal(catalog.issues.length, MAX_CATALOG_ISSUES, "retained issues are bounded at creation");
  for (const issue of catalog.issues) {
    assert.equal(issue.reason, "session entry is a symlink");
    assert.ok(projectDirs.includes(issue.projectDir), "retained issues name real project directories");
  }
  assert.ok(Object.isFrozen(catalog.issues) && Object.isFrozen(catalog.issues[0]), "retained issues are frozen");
});

test("listSavedSessions and admitSavedSession are strictly read-only on user storage", async (t) => {
  const fixture = await makeCatalogFixture();
  t.after(() => removeFixtureTree(fixture.root));
  const projA = join(fixture.sessionsRoot, "proj-a");
  const projB = join(fixture.sessionsRoot, "proj-b");
  await Promise.all([mkdir(projA, { recursive: true }), mkdir(projB, { recursive: true })]);
  await writeSessionFile(projA, "s1.jsonl", "id-a1", fixture.workspace, { name: "kept name" });
  await writeSessionFile(projB, "s2.jsonl", "id-b1", fixture.workspace);
  const before = await snapshotSessionsTree(fixture.sessionsRoot);

  const catalog = await listSavedSessions({ agentDir: fixture.agentDir, listAll: makeInjectedListAll() });
  const result = admitSavedSession(catalog, catalog.rows[0]);
  assert.equal(result.status, "admitted");
  const after = await snapshotSessionsTree(fixture.sessionsRoot);
  assert.deepEqual(after, before, "listing and admission never write, rename, or create user storage files");
});

test("readSavedSessionHeader is bounded to the first line and never reads the transcript", async (t) => {
  const fixture = await makeCatalogFixture();
  t.after(() => removeFixtureTree(fixture.root));
  const projA = join(fixture.sessionsRoot, "proj-a");
  await mkdir(projA, { recursive: true });
  const headerLine = sessionHeaderLine("id-bounded", fixture.workspace);
  const transcript = "transcript-secret".repeat(Math.ceil((MAX_SESSION_HEADER_BYTES * 2) / "transcript-secret".length));
  const file = join(projA, "s1.jsonl");
  await writeFile(file, `${headerLine}\n${JSON.stringify({ type: "message", text: transcript })}\n`, "utf8");

  // The public header reader is exercised through admission: it must verify
  // id/cwd from the first line only.
  const catalog = await listSavedSessions({ agentDir: fixture.agentDir, listAll: makeInjectedListAll() });
  const result = admitSavedSession(catalog, catalog.rows[0]);
  assert.equal(result.status, "admitted");
  if (result.status === "admitted") {
    assert.equal(result.admission.sessionId, "id-bounded");
    assert.equal(result.admission.cwd, fixture.workspace);
  }
  // The transcript bytes are preserved (never copied or rewritten).
  assert.match(await readFile(file, "utf8"), /transcript-secret/);
});

test("readSavedSessionHeader validates the bounded public SessionHeader and fails closed", async (t) => {
  const fixture = await makeCatalogFixture();
  t.after(() => removeFixtureTree(fixture.root));
  const projA = join(fixture.sessionsRoot, "proj-a");
  await mkdir(projA, { recursive: true });

  // A correct public header: type "session" with bounded control-free id/cwd.
  const good = join(projA, "good.jsonl");
  await writeFile(good, `${sessionHeaderLine("id-good", fixture.workspace)}\n`, "utf8");
  assert.deepEqual(readSavedSessionHeader(good), { id: "id-good", cwd: fixture.workspace });

  // A different entry kind is never a session header.
  const wrongType = join(projA, "wrong-type.jsonl");
  await writeFile(wrongType, `${JSON.stringify({ type: "message", id: "id-x", cwd: fixture.workspace })}\n`, "utf8");
  assert.equal(readSavedSessionHeader(wrongType), undefined);

  // Control characters in id or cwd refuse.
  const controlId = join(projA, "control-id.jsonl");
  await writeFile(controlId, `${JSON.stringify({ type: "session", id: "bad\u0001id", cwd: fixture.workspace })}\n`, "utf8");
  assert.equal(readSavedSessionHeader(controlId), undefined);
  const controlCwd = join(projA, "control-cwd.jsonl");
  await writeFile(controlCwd, `${JSON.stringify({ type: "session", id: "id-x", cwd: `${fixture.workspace}\u007f` })}\n`, "utf8");
  assert.equal(readSavedSessionHeader(controlCwd), undefined);

  // Oversized fields refuse.
  const longId = join(projA, "long-id.jsonl");
  await writeFile(longId, `${JSON.stringify({ type: "session", id: "x".repeat(MAX_SESSION_HEADER_FIELD_LENGTH + 1), cwd: fixture.workspace })}\n`, "utf8");
  assert.equal(readSavedSessionHeader(longId), undefined);

  // First-line overflow: a valid JSON prefix followed by unread garbage on the
  // same unterminated line is never accepted.
  const overflow = join(projA, "overflow.jsonl");
  await writeFile(overflow, `${sessionHeaderLine("id-ovf", fixture.workspace)}${" ".repeat(MAX_SESSION_HEADER_BYTES)}`, "utf8");
  assert.equal(readSavedSessionHeader(overflow), undefined);

  // A complete short header without a trailing newline (EOF before the bound)
  // is still a bounded, fully-read line.
  const noNewline = join(projA, "no-newline.jsonl");
  await writeFile(noNewline, sessionHeaderLine("id-eof", fixture.workspace), "utf8");
  assert.deepEqual(readSavedSessionHeader(noNewline), { id: "id-eof", cwd: fixture.workspace });

  // Symlinked files are never probed.
  if (canCreateTestSymlink(t, "file")) {
    const target = join(fixture.root, "header-target.jsonl");
    await writeFile(target, `${sessionHeaderLine("id-t", fixture.workspace)}\n`, "utf8");
    const link = join(projA, "link.jsonl");
    await symlink(target, link);
    assert.equal(readSavedSessionHeader(link), undefined);
  }
});

test("readSavedSessionHeader refuses a file replaced between lstat and open", async (t) => {
  const fixture = await makeCatalogFixture();
  t.after(() => removeFixtureTree(fixture.root));
  const projA = join(fixture.sessionsRoot, "proj-a");
  await mkdir(projA, { recursive: true });
  const file = join(projA, "swapped.jsonl");
  await writeFile(file, `${sessionHeaderLine("id-swap", fixture.workspace)}\n`, "utf8");
  // A decoy with a DIFFERENT dev/ino identity but a valid-looking header.
  const decoy = join(fixture.root, "decoy.jsonl");
  await writeFile(decoy, `${sessionHeaderLine("id-decoy", fixture.workspace)}\n`, "utf8");

  // Simulate the lstat->open race deterministically: the inspection sees the
  // decoy's identity while open reads the real file. The descriptor identity
  // check must refuse instead of trusting the mismatched header.
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const fsModule = require("node:fs") as {
    lstatSync: (path: string, options?: { bigint?: boolean }) => import("node:fs").Stats | import("node:fs").BigIntStats;
  };
  const originalLstat = fsModule.lstatSync;
  try {
    fsModule.lstatSync = (path: string, options?: { bigint?: boolean }) =>
      path === file ? originalLstat(decoy, options) : originalLstat(path, options);
    assert.equal(readSavedSessionHeader(file), undefined, "a replaced descriptor is never trusted");
  } finally {
    fsModule.lstatSync = originalLstat;
  }
  // Sanity: without the race the same file reads fine.
  assert.deepEqual(readSavedSessionHeader(file), { id: "id-swap", cwd: fixture.workspace });
});

// ---------------------------------------------------------------------------
// Public SDK loader (native-session-sdk.ts)
// ---------------------------------------------------------------------------

interface SdkFixture {
  root: string;
  packageDir: string;
  piFile: string;
}

/** Deep SDK fixture: the CLI sits `depth` empty directories below the package root. */
async function makeDeepSdkFixture(
  prefix: string,
  depth: number,
  manifest: Record<string, unknown>,
): Promise<SdkFixture> {
  const root = await makePrivateRoot(prefix);
  const packageDir = join(root, "node_modules", "@earendil-works", "pi-coding-agent");
  let dir = packageDir;
  for (let i = 0; i < depth; i += 1) dir = join(dir, `d${i}`);
  await mkdir(join(dir, "bin"), { recursive: true });
  // The declared official CLI bin points at the actual (nested) CLI location.
  const binRel = `./${Array.from({ length: depth }, (_, i) => `d${i}`).join("/")}/bin/pi.js`;
  await writeFile(join(packageDir, "package.json"), JSON.stringify({ ...manifest, bin: { pi: binRel } }), "utf8");
  const piFile = join(dir, "bin", "pi.js");
  await writeFile(piFile, `#!${process.execPath}\nprocess.stdout.write('pi 1.0.4\\n');\n`, "utf8");
  return { root, packageDir, piFile };
}

async function makeSdkFixture(
  prefix: string,
  manifest: Record<string, unknown>,
  entryFiles: Record<string, string>,
): Promise<SdkFixture> {
  const root = await makePrivateRoot(prefix);
  const packageDir = join(root, "node_modules", "@earendil-works", "pi-coding-agent");
  await mkdir(join(packageDir, "dist"), { recursive: true });
  await mkdir(join(packageDir, "bin"), { recursive: true });
  await writeFile(join(packageDir, "package.json"), JSON.stringify(manifest), "utf8");
  for (const [relativePath, source] of Object.entries(entryFiles)) {
    const file = join(packageDir, relativePath);
    await mkdir(join(file, ".."), { recursive: true });
    await writeFile(file, source, "utf8");
  }
  const piFile = join(packageDir, "bin", "pi.js");
  await writeFile(piFile, `#!${process.execPath}\nprocess.stdout.write('pi 1.0.4\\n');\n`, "utf8");
  return { root, packageDir, piFile };
}

/**
 * Probe the compiled SDK loader in a CHILD process with a fully controlled
 * environment. The test process may itself carry executor role or settlement
 * markers (a delegated worker context), which the loader must refuse — so
 * every case runs in an explicitly built child env, never by stripping the
 * test process's own environment.
 */
interface SdkProbeResult {
  ok: boolean;
  entry?: string;
  packageDir?: string;
  version?: string;
  error?: string;
  secondError?: string;
  rewriteError?: string;
}

function probeSdkLoader(
  fixture: SdkFixture,
  extraEnv: NodeJS.ProcessEnv = {},
  expectedPiVersion?: string,
  cacheMismatchExpected?: string,
  rewriteVersion?: string,
  inject?: string,
): SdkProbeResult {
  const compiledSdk = join(process.cwd(), "dist-test", "src", "session-host", "native-session-sdk.js");
  assert.ok(existsSync(compiledSdk), "the compiled SDK loader module must exist");
  const script = [
    "const loader = require(process.argv[1]);",
    // Deterministic error injection for bounded-failure coverage: the loader
    // calls fs through the shared module object, so patching it here affects
    // exactly the compiled loader under test.
    "if (process.argv[6]) {",
    "  const fs = require(\"fs\");",
    "  const sepIdx = process.argv[6].indexOf(\"|\");",
    "  const kind = process.argv[6].slice(0, sepIdx);",
    "  const target = process.argv[6].slice(sepIdx + 1);",
    "  if (kind === \"lstat-eacces\") {",
    "    const origLstat = fs.lstatSync;",
    "    fs.lstatSync = (p, ...rest) => {",
    "      if (p === target) { const e = new Error(\"EACCES: permission denied, lstat '\" + p + \"'\"); e.code = \"EACCES\"; throw e; }",
    "      return origLstat(p, ...rest);",
    "    };",
    "  } else if (kind === \"read-eio\") {",
    "    const origOpen = fs.openSync;",
    "    const origRead = fs.readSync;",
    "    let targetFd = -1;",
    "    fs.openSync = (p, ...rest) => { const fd = origOpen(p, ...rest); if (p === target) targetFd = fd; return fd; };",
    "    fs.readSync = (fd, ...rest) => { if (fd === targetFd) { const e = new Error(\"EIO: i/o error\"); e.code = \"EIO\"; throw e; } return origRead(fd, ...rest); };",
    "  } else { throw new Error(\"unknown injection kind: \" + kind); }",
    "}",
    "try {",
    "  const view = loader.resolveNativeSessionSdk(process.argv[2], process.argv[3] ? { expectedPiVersion: process.argv[3] } : {});",
    "  let secondError;",
    "  if (process.argv[4]) {",
    "    try { loader.resolveNativeSessionSdk(process.argv[2], { expectedPiVersion: process.argv[4] }); } catch (error) { secondError = error instanceof Error ? error.message : String(error); }",
    "  }",
    "  let rewriteError;",
    "  if (process.argv[5]) {",
    "    const fs = require(\"fs\");",
    "    const path = require(\"path\");",
    "    const manifestPath = path.join(view.packageDir, \"package.json\");",
    "    const manifest = JSON.parse(fs.readFileSync(manifestPath, \"utf8\"));",
    "    manifest.version = process.argv[5];",
    "    fs.writeFileSync(manifestPath, JSON.stringify(manifest));",
    "    try { loader.resolveNativeSessionSdk(process.argv[2], { expectedPiVersion: process.argv[5] }); } catch (error) { rewriteError = error instanceof Error ? error.message : String(error); }",
    "  }",
    "  process.stdout.write(JSON.stringify({ ok: true, entry: view.entry, packageDir: view.packageDir, version: view.version, secondError, rewriteError }));",
    "} catch (error) {",
    "  process.stdout.write(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }));",
    "}",
  ].join("\n");
  // Strictly positional: empty strings are the "absent" sentinel so the
  // child script's argv indexes never shift.
  const args = [
    "-e", script, compiledSdk, fixture.piFile,
    expectedPiVersion ?? "",
    cacheMismatchExpected ?? "",
    rewriteVersion ?? "",
    inject ?? "",
  ];
  const result = spawnSync(process.execPath, args, {
    env: { PATH: process.env.PATH ?? "", ...extraEnv },
    encoding: "utf8",
    timeout: 30_000,
    killSignal: "SIGKILL",
  });
  if (result.status !== 0) throw new Error(`the sdk loader probe did not run: ${result.stderr ?? ""}`);
  return JSON.parse(result.stdout) as SdkProbeResult;
}

test("resolveNativeSessionSdk resolves the public SDK entry of the own official package by bounded ancestor metadata", async (t) => {
  const fixture = await makeSdkFixture("pi-saved-sdk-main", {
    name: PI_PACKAGE_NAME,
    version: "1.0.4",
    bin: { pi: "./bin/pi.js" },
    main: "./dist/sdk.js",
  }, {
    "dist/sdk.js": "module.exports = { SessionManager: { listAll: async () => [] } };\n",
  });
  t.after(() => removeFixtureTree(fixture.root));
  const probe = probeSdkLoader(fixture);
  assert.equal(probe.ok, true, `the loader must resolve in a clean context: ${probe.error ?? ""}`);
  assert.equal(probe.entry, join(fixture.packageDir, "dist", "sdk.js"));
  assert.equal(probe.packageDir, fixture.packageDir);
  assert.equal(probe.version, "1.0.4");
});

test("resolveNativeSessionSdk accepts a class-based SessionManager with a static listAll", async (t) => {
  const fixture = await makeSdkFixture("pi-saved-sdk-class", {
    name: PI_PACKAGE_NAME,
    version: "1.0.4",
    bin: { pi: "./bin/pi.js" },
    main: "./dist/sdk.js",
  }, {
    // A class is a function at runtime; the production SDK shape must load.
    "dist/sdk.js": "class SessionManager { static async listAll() { return []; } }\nmodule.exports = { SessionManager };\n",
  });
  t.after(() => removeFixtureTree(fixture.root));
  const probe = probeSdkLoader(fixture);
  assert.equal(probe.ok, true, `a class-based SessionManager must load: ${probe.error ?? ""}`);
  assert.equal(probe.entry, join(fixture.packageDir, "dist", "sdk.js"));
});

test("resolveNativeSessionSdk refuses a public entry that escapes through an intermediate directory symlink", async (t) => {
  const fixture = await makeSdkFixture("pi-saved-sdk-dirlink", {
    name: PI_PACKAGE_NAME,
    version: "1.0.4",
    bin: { pi: "./bin/pi.js" },
    main: "./dist/sdk.js",
  }, {});
  t.after(() => removeFixtureTree(fixture.root));

  // dist/ is a symlink to an external directory whose module writes a marker
  // on load: the loader must refuse BEFORE evaluating anything external.
  const external = join(fixture.root, "external");
  await mkdir(external, { recursive: true });
  const marker = join(fixture.root, "external-module-loaded");
  await writeFile(
    join(external, "sdk.js"),
    `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "loaded");\nmodule.exports = { SessionManager: { listAll: async () => [] } };\n`,
    "utf8",
  );
  await rm(join(fixture.packageDir, "dist"), { recursive: true });
  await plantDirectoryLink(external, join(fixture.packageDir, "dist"));
  assert.equal(
    await realpath(join(fixture.packageDir, "dist")),
    await realpath(external),
    "dist/ resolves exactly to the external directory",
  );

  const probe = probeSdkLoader(fixture);
  assert.equal(probe.ok, false, `an entry escaping through a directory symlink must be refused: ${probe.error ?? ""}`);
  assert.match(probe.error ?? "", /escapes the package directory/);
  assert.equal(existsSync(marker), false, "the external module is never evaluated");
});

test("resolveNativeSessionSdk prefers the exports[\".\"] require condition", async (t) => {
  const fixture = await makeSdkFixture("pi-saved-sdk-exports", {
    name: PI_PACKAGE_NAME,
    version: "1.0.4",
    bin: { pi: "./bin/pi.js" },
    exports: { ".": { require: "./dist/cjs.js", import: "./dist/mjs.js" } },
  }, {
    "dist/cjs.js": "module.exports = { SessionManager: { listAll: async () => [] } };\n",
    "dist/mjs.js": "export {};\n",
  });
  t.after(() => removeFixtureTree(fixture.root));
  const probe = probeSdkLoader(fixture);
  assert.equal(probe.ok, true, `the loader must resolve in a clean context: ${probe.error ?? ""}`);
  assert.equal(probe.entry, join(fixture.packageDir, "dist", "cjs.js"));
});

test("resolveNativeSessionSdk fails closed on unrelated packages, escaping entries, and missing runtimes", async (t) => {
  const unrelated = await makeSdkFixture("pi-saved-sdk-unrelated", {
    name: "@other/pi-coding-agent",
    version: "1.0.4",
    main: "./dist/sdk.js",
  }, { "dist/sdk.js": "module.exports = { SessionManager: { listAll: async () => [] } };\n" });
  t.after(() => removeFixtureTree(unrelated.root));
  const unrelatedProbe = probeSdkLoader(unrelated);
  assert.equal(unrelatedProbe.ok, false);
  assert.ok(unrelatedProbe.error?.includes(PI_PACKAGE_NAME) && /unavailable/.test(unrelatedProbe.error ?? ""), `unexpected diagnostic: ${unrelatedProbe.error}`);

  const escaping = await makeSdkFixture("pi-saved-sdk-escape", {
    name: PI_PACKAGE_NAME,
    version: "1.0.4",
    bin: { pi: "./bin/pi.js" },
    main: "../outside-sdk.js",
  }, { "dist/sdk.js": "module.exports = {};\n" });
  t.after(() => removeFixtureTree(escaping.root));
  const escapingProbe = probeSdkLoader(escaping);
  assert.equal(escapingProbe.ok, false);
  assert.match(escapingProbe.error ?? "", /no usable public SDK entry|escapes the package directory/);

  const noRuntime = await makeSdkFixture("pi-saved-sdk-noruntime", {
    name: PI_PACKAGE_NAME,
    version: "1.0.4",
    bin: { pi: "./bin/pi.js" },
    main: "./dist/sdk.js",
  }, { "dist/sdk.js": "module.exports = { notTheManager: {} };\n" });
  t.after(() => removeFixtureTree(noRuntime.root));
  const noRuntimeProbe = probeSdkLoader(noRuntime);
  assert.equal(noRuntimeProbe.ok, false);
  assert.match(noRuntimeProbe.error ?? "", /does not export a SessionManager runtime/);

  const missingEntry = await makeSdkFixture("pi-saved-sdk-missing", {
    name: PI_PACKAGE_NAME,
    version: "1.0.4",
    bin: { pi: "./bin/pi.js" },
    main: "./dist/absent.js",
  }, {});
  t.after(() => removeFixtureTree(missingEntry.root));
  const missingProbe = probeSdkLoader(missingEntry);
  assert.equal(missingProbe.ok, false);
  assert.match(missingProbe.error ?? "", /public SDK entry is missing/);
});

test("resolveNativeSessionSdk refuses runtime-role and settlement contexts without stripping env", async (t) => {
  const fixture = await makeSdkFixture("pi-saved-sdk-guard", {
    name: PI_PACKAGE_NAME,
    version: "1.0.4",
    bin: { pi: "./bin/pi.js" },
    main: "./dist/sdk.js",
  }, { "dist/sdk.js": "module.exports = { SessionManager: { listAll: async () => [] } };\n" });
  t.after(() => removeFixtureTree(fixture.root));

  const roleProbe = probeSdkLoader(fixture, { PI_REVIEW_GATE_RUNTIME_ROLE: "executor" });
  assert.equal(roleProbe.ok, false);
  assert.ok(roleProbe.error?.includes("PI_REVIEW_GATE_RUNTIME_ROLE"), `the executor role context refuses SDK loading: ${roleProbe.error}`);

  const settlementProbe = probeSdkLoader(fixture, { PI_REVIEW_GATE_SETTLEMENT_SECRET: "synthetic" });
  assert.equal(settlementProbe.ok, false);
  assert.match(settlementProbe.error ?? "", /settlement context/);

  // The env is never stripped to prove the SDK loads: a clean child context resolves.
  const cleanProbe = probeSdkLoader(fixture);
  assert.equal(cleanProbe.ok, true, `the loader must resolve in a clean context: ${cleanProbe.error ?? ""}`);
  assert.equal(cleanProbe.entry, join(fixture.packageDir, "dist", "sdk.js"));
});

test("resolveNativeSessionSdk fails closed on malformed or unsupported exports metadata", async (t) => {
  const nullExports = await makeSdkFixture("pi-saved-sdk-exports-null", {
    name: PI_PACKAGE_NAME,
    version: "1.0.4",
    bin: { pi: "./bin/pi.js" },
    exports: null,
  }, {});
  t.after(() => removeFixtureTree(nullExports.root));
  const nullProbe = probeSdkLoader(nullExports);
  assert.equal(nullProbe.ok, false, `null exports must be an honest unavailability, not a crash: ${nullProbe.error ?? ""}`);
  assert.match(nullProbe.error ?? "", /no usable public SDK entry/);

  const noRootExport = await makeSdkFixture("pi-saved-sdk-exports-noroot", {
    name: PI_PACKAGE_NAME,
    version: "1.0.4",
    bin: { pi: "./bin/pi.js" },
    exports: { "./sub": "./dist/sub.js" },
  }, {});
  t.after(() => removeFixtureTree(noRootExport.root));
  const noRootProbe = probeSdkLoader(noRootExport);
  assert.equal(noRootProbe.ok, false);
  assert.match(noRootProbe.error ?? "", /no usable public SDK entry/);

  const typesOnly = await makeSdkFixture("pi-saved-sdk-exports-types", {
    name: PI_PACKAGE_NAME,
    version: "1.0.4",
    bin: { pi: "./bin/pi.js" },
    exports: { ".": { types: "./dist/index.d.ts" } },
  }, {});
  t.after(() => removeFixtureTree(typesOnly.root));
  const typesProbe = probeSdkLoader(typesOnly);
  assert.equal(typesProbe.ok, false);
  assert.match(typesProbe.error ?? "", /no usable public SDK entry/);
});

test("resolveNativeSessionSdk bounds the ancestor walk and stops at package boundaries", async (t) => {
  // A CLI deeper than MAX_SDK_ANCESTOR_STEPS below any package boundary is an
  // honest unavailability (the walk never guesses beyond the bound).
  const deep = await makeDeepSdkFixture("pi-saved-sdk-deep", MAX_SDK_ANCESTOR_STEPS + 8, {
    name: PI_PACKAGE_NAME,
    version: "1.0.4",
    bin: { pi: "./bin/pi.js" },
    main: "./dist/sdk.js",
  });
  t.after(() => removeFixtureTree(deep.root));
  const deepProbe = probeSdkLoader(deep);
  assert.equal(deepProbe.ok, false);
  assert.match(deepProbe.error ?? "", /no package boundary was found within \d+ ancestors/);

  // A CLI within the bound resolves through its own official boundary.
  const shallow = await makeDeepSdkFixture("pi-saved-sdk-shallow", 10, {
    name: PI_PACKAGE_NAME,
    version: "1.0.4",
    bin: { pi: "./bin/pi.js" },
    main: "./dist/sdk.js",
  });
  t.after(() => removeFixtureTree(shallow.root));
  await mkdir(join(shallow.packageDir, "dist"), { recursive: true });
  await writeFile(join(shallow.packageDir, "dist", "sdk.js"), "module.exports = { SessionManager: { listAll: async () => [] } };\n", "utf8");
  const shallowProbe = probeSdkLoader(shallow);
  assert.equal(shallowProbe.ok, true, `a within-bound official package must resolve: ${shallowProbe.error ?? ""}`);
  assert.equal(shallowProbe.version, "1.0.4");
});

test("resolveNativeSessionSdk validates a supported stable Pi version and caller-admitted agreement", async (t) => {
  const sdkSource = "module.exports = { SessionManager: { listAll: async () => [] } };\n";

  const below = await makeSdkFixture("pi-saved-sdk-ver-below", {
    name: PI_PACKAGE_NAME,
    version: "1.0.3",
    bin: { pi: "./bin/pi.js" },
    main: "./dist/sdk.js",
  }, { "dist/sdk.js": sdkSource });
  t.after(() => removeFixtureTree(below.root));
  const belowProbe = probeSdkLoader(below);
  assert.equal(belowProbe.ok, false);
  assert.match(belowProbe.error ?? "", /supported stable version/);

  const prerelease = await makeSdkFixture("pi-saved-sdk-ver-pre", {
    name: PI_PACKAGE_NAME,
    version: "1.0.4-beta.1",
    bin: { pi: "./bin/pi.js" },
    main: "./dist/sdk.js",
  }, { "dist/sdk.js": sdkSource });
  t.after(() => removeFixtureTree(prerelease.root));
  const preProbe = probeSdkLoader(prerelease);
  assert.equal(preProbe.ok, false, "a prerelease version is not a supported stable version");
  assert.match(preProbe.error ?? "", /supported stable version/);

  const missingVersion = await makeSdkFixture("pi-saved-sdk-ver-missing", {
    name: PI_PACKAGE_NAME,
    bin: { pi: "./bin/pi.js" },
    main: "./dist/sdk.js",
  }, { "dist/sdk.js": sdkSource });
  t.after(() => removeFixtureTree(missingVersion.root));
  const missingProbe = probeSdkLoader(missingVersion);
  assert.equal(missingProbe.ok, false, "a missing version is never accepted as supported");
  assert.match(missingProbe.error ?? "", /supported stable version/);

  const newer = await makeSdkFixture("pi-saved-sdk-ver-newer", {
    name: PI_PACKAGE_NAME,
    version: "1.1.0",
    bin: { pi: "./bin/pi.js" },
    main: "./dist/sdk.js",
  }, { "dist/sdk.js": sdkSource });
  t.after(() => removeFixtureTree(newer.root));
  const newerProbe = probeSdkLoader(newer);
  assert.equal(newerProbe.ok, true, `a newer stable version must resolve: ${newerProbe.error ?? ""}`);
  assert.equal(newerProbe.version, "1.1.0");

  // Caller-admitted version agreement (exact), including the cache path: a
  // cached entry is only returned when the gating still agrees.
  const mismatch = await makeSdkFixture("pi-saved-sdk-ver-mismatch", {
    name: PI_PACKAGE_NAME,
    version: "1.0.4",
    bin: { pi: "./bin/pi.js" },
    main: "./dist/sdk.js",
  }, { "dist/sdk.js": sdkSource });
  t.after(() => removeFixtureTree(mismatch.root));
  const mismatchProbe = probeSdkLoader(mismatch, {}, "1.0.5");
  assert.equal(mismatchProbe.ok, false);
  assert.match(mismatchProbe.error ?? "", /does not agree with the caller-admitted Pi version/);

  const cacheProbe = probeSdkLoader(mismatch, {}, "1.0.4", "9.9.9");
  assert.equal(cacheProbe.ok, true, `the matching admission must resolve: ${cacheProbe.error ?? ""}`);
  assert.match(
    cacheProbe.secondError ?? "",
    /does not agree with the caller-admitted Pi version/,
    "a cached entry is gated by version agreement before return",
  );
});

test("resolveNativeSessionSdk requires the official CLI bin metadata and a Node script CLI", async (t) => {
  const sdkSource = "module.exports = { SessionManager: { listAll: async () => [] } };\n";

  const noBin = await makeSdkFixture("pi-saved-sdk-nobin", {
    name: PI_PACKAGE_NAME,
    version: "1.0.4",
    main: "./dist/sdk.js",
  }, { "dist/sdk.js": sdkSource });
  t.after(() => removeFixtureTree(noBin.root));
  const noBinProbe = probeSdkLoader(noBin);
  assert.equal(noBinProbe.ok, false);
  assert.match(noBinProbe.error ?? "", /declares no official pi CLI bin/);

  // A non-Node wrapper at the CLI path is never an accepted SDK provider.
  const wrapper = await makeSdkFixture("pi-saved-sdk-wrapper", {
    name: PI_PACKAGE_NAME,
    version: "1.0.4",
    bin: { pi: "./bin/pi.js" },
    main: "./dist/sdk.js",
  }, { "dist/sdk.js": sdkSource });
  t.after(() => removeFixtureTree(wrapper.root));
  const wrapperFile = join(wrapper.packageDir, "bin", "wrapper.sh");
  await writeFile(wrapperFile, "#!/bin/sh\nexec pi \"$@\"\n", "utf8");
  const wrapperProbe = probeSdkLoader({ ...wrapper, piFile: wrapperFile });
  assert.equal(wrapperProbe.ok, false);
  assert.match(wrapperProbe.error ?? "", /not the official CLI/);
});

test("resolveNativeSessionSdk binds the CLI to the declared bin or the official unbundled entry", async (t) => {
  const sdkSource = "module.exports = { SessionManager: { listAll: async () => [] } };\n";

  // An additional contained JavaScript wrapper is never an accepted provider,
  // even though it sits inside the official package.
  const wrapperJs = await makeSdkFixture("pi-saved-sdk-wrapper-js", {
    name: PI_PACKAGE_NAME,
    version: "1.0.4",
    bin: { pi: "./bin/pi.js" },
    main: "./dist/sdk.js",
  }, { "dist/sdk.js": sdkSource });
  t.after(() => removeFixtureTree(wrapperJs.root));
  const wrapperFile = join(wrapperJs.packageDir, "wrapper.js");
  await writeFile(wrapperFile, "#!/usr/bin/env node\nrequire('./bin/pi.js');\n", "utf8");
  const wrapperProbe = probeSdkLoader({ ...wrapperJs, piFile: wrapperFile });
  assert.equal(wrapperProbe.ok, false);
  assert.match(wrapperProbe.error ?? "", /not the official CLI/);

  // The specific official unbundled entry (dist/cli.js) is accepted.
  const unbundled = await makeSdkFixture("pi-saved-sdk-unbundled", {
    name: PI_PACKAGE_NAME,
    version: "1.0.4",
    bin: { pi: "./bin/pi.js" },
    main: "./dist/sdk.js",
  }, { "dist/sdk.js": sdkSource, "dist/cli.js": "#!/usr/bin/env node\n" });
  t.after(() => removeFixtureTree(unbundled.root));
  const unbundledProbe = probeSdkLoader({ ...unbundled, piFile: join(unbundled.packageDir, "dist", "cli.js") });
  assert.equal(unbundledProbe.ok, true, `the official unbundled entry must resolve: ${unbundledProbe.error ?? ""}`);
});

test("resolveNativeSessionSdk stops at an invalid package boundary instead of crossing it", async (t) => {
  const sdkSource = "module.exports = { SessionManager: { listAll: async () => [] } };\n";

  // A malformed nested manifest beneath an otherwise valid official package:
  // the walk must stop at the invalid boundary, never attribute the CLI to
  // the outer official package.
  const malformed = await makeSdkFixture("pi-saved-sdk-invalid-boundary", {
    name: PI_PACKAGE_NAME,
    version: "1.0.4",
    bin: { pi: "./inner/bin/pi.js" },
    main: "./dist/sdk.js",
  }, { "dist/sdk.js": sdkSource });
  t.after(() => removeFixtureTree(malformed.root));
  await mkdir(join(malformed.packageDir, "inner", "bin"), { recursive: true });
  await writeFile(join(malformed.packageDir, "inner", "package.json"), "{ not valid json", "utf8");
  const innerCli = join(malformed.packageDir, "inner", "bin", "pi.js");
  await writeFile(innerCli, `#!${process.execPath}\n`, "utf8");
  const malformedProbe = probeSdkLoader({ ...malformed, piFile: innerCli });
  assert.equal(malformedProbe.ok, false);
  assert.match(malformedProbe.error ?? "", /invalid package boundary/);

  // A symlinked nested manifest is an existing invalid boundary as well.
  if (canCreateTestSymlink(t, "file")) {
    const linked = await makeSdkFixture("pi-saved-sdk-link-boundary", {
      name: PI_PACKAGE_NAME,
      version: "1.0.4",
      bin: { pi: "./inner/bin/pi.js" },
      main: "./dist/sdk.js",
    }, { "dist/sdk.js": sdkSource });
    t.after(() => removeFixtureTree(linked.root));
    const foreignManifest = join(linked.root, "foreign-package.json");
    await writeFile(foreignManifest, JSON.stringify({ name: "other", version: "1.0.4" }), "utf8");
    await mkdir(join(linked.packageDir, "inner", "bin"), { recursive: true });
    await symlink(foreignManifest, join(linked.packageDir, "inner", "package.json"));
    const linkedCli = join(linked.packageDir, "inner", "bin", "pi.js");
    await writeFile(linkedCli, `#!${process.execPath}\n`, "utf8");
    const linkedProbe = probeSdkLoader({ ...linked, piFile: linkedCli });
    assert.equal(linkedProbe.ok, false);
    assert.match(linkedProbe.error ?? "", /invalid package boundary/);
  }
});

test("resolveNativeSessionSdk treats manifest inspection and read failures as invalid boundaries", async (t) => {
  // An entry that writes a marker on load: refusal must happen BEFORE any
  // SDK module evaluation.
  const makeCase = async (prefix: string): Promise<{ fixture: SdkFixture; innerManifest: string; innerCli: string; marker: string }> => {
    const fixture = await makeSdkFixture(prefix, {
      name: PI_PACKAGE_NAME,
      version: "1.0.4",
      bin: { pi: "./inner/bin/pi.js" },
      main: "./dist/sdk.js",
    }, {});
    t.after(() => removeFixtureTree(fixture.root));
    const marker = join(fixture.root, "sdk-module-loaded");
    await writeFile(
      join(fixture.packageDir, "dist", "sdk.js"),
      `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "loaded");\nmodule.exports = { SessionManager: { listAll: async () => [] } };\n`,
      "utf8",
    );
    await mkdir(join(fixture.packageDir, "inner", "bin"), { recursive: true });
    const innerCli = join(fixture.packageDir, "inner", "bin", "pi.js");
    await writeFile(innerCli, `#!${process.execPath}\n`, "utf8");
    return { fixture, innerManifest: join(fixture.packageDir, "inner", "package.json"), innerCli, marker };
  };

  // EACCES while inspecting an EXISTING nested manifest: the walk stops at
  // the uninspectable boundary instead of crossing to the outer package.
  const eacces = await makeCase("pi-saved-sdk-eacces");
  await writeFile(eacces.innerManifest, JSON.stringify({ name: "other", version: "1.0.4" }), "utf8");
  const eaccesProbe = probeSdkLoader({ ...eacces.fixture, piFile: eacces.innerCli }, {}, undefined, undefined, undefined, `lstat-eacces|${eacces.innerManifest}`);
  assert.equal(eaccesProbe.ok, false);
  assert.match(eaccesProbe.error ?? "", /invalid package boundary/);
  assert.equal(existsSync(eacces.marker), false, "no SDK module is evaluated across an uninspectable boundary");

  // EIO while reading the descriptor of an existing nested manifest: bounded
  // invalid-boundary result, no unbounded escape.
  const eio = await makeCase("pi-saved-sdk-eio");
  await writeFile(eio.innerManifest, JSON.stringify({ name: "other", version: "1.0.4" }), "utf8");
  const eioProbe = probeSdkLoader({ ...eio.fixture, piFile: eio.innerCli }, {}, undefined, undefined, undefined, `read-eio|${eio.innerManifest}`);
  assert.equal(eioProbe.ok, false);
  assert.match(eioProbe.error ?? "", /invalid package boundary/);
  assert.equal(existsSync(eio.marker), false, "no SDK module is evaluated across an unreadable boundary");

  // ENOENT still establishes an ABSENT manifest: the walk continues to the
  // outer official package and resolves.
  const enoent = await makeCase("pi-saved-sdk-enoent");
  await writeFile(join(enoent.fixture.packageDir, "dist", "sdk.js"), "module.exports = { SessionManager: { listAll: async () => [] } };\n", "utf8");
  const enoentProbe = probeSdkLoader({ ...enoent.fixture, piFile: enoent.innerCli });
  assert.equal(enoentProbe.ok, true, `an absent nested manifest must not stop the walk: ${enoentProbe.error ?? ""}`);
  assert.equal(enoentProbe.packageDir, enoent.fixture.packageDir);
});

test("resolveNativeSessionSdk fails closed when the package version changes after the first load", async (t) => {
  const fixture = await makeSdkFixture("pi-saved-sdk-cache-version", {
    name: PI_PACKAGE_NAME,
    version: "1.0.4",
    bin: { pi: "./bin/pi.js" },
    main: "./dist/sdk.js",
  }, { "dist/sdk.js": "module.exports = { SessionManager: { listAll: async () => [] } };\n" });
  t.after(() => removeFixtureTree(fixture.root));
  const probe = probeSdkLoader(fixture, {}, "1.0.4", undefined, "1.0.5");
  assert.equal(probe.ok, true, `the first load must resolve: ${probe.error ?? ""}`);
  assert.equal(probe.version, "1.0.4");
  assert.match(
    probe.rewriteError ?? "",
    /no longer matches the current/,
    "a version change after the first load must not return the cached SDK view",
  );
});

test("resolveNativeSessionSdk rejects malformed numeric version components", async (t) => {
  const sdkSource = "module.exports = { SessionManager: { listAll: async () => [] } };\n";

  const leadingZero = await makeSdkFixture("pi-saved-sdk-ver-leadzero", {
    name: PI_PACKAGE_NAME,
    version: "01.0.4",
    bin: { pi: "./bin/pi.js" },
    main: "./dist/sdk.js",
  }, { "dist/sdk.js": sdkSource });
  t.after(() => removeFixtureTree(leadingZero.root));
  const leadProbe = probeSdkLoader(leadingZero);
  assert.equal(leadProbe.ok, false, "a leading-zero component is malformed semver");
  assert.match(leadProbe.error ?? "", /supported stable version/);

  const huge = await makeSdkFixture("pi-saved-sdk-ver-huge", {
    name: PI_PACKAGE_NAME,
    version: "1.0.99999999999999999999",
    bin: { pi: "./bin/pi.js" },
    main: "./dist/sdk.js",
  }, { "dist/sdk.js": sdkSource });
  t.after(() => removeFixtureTree(huge.root));
  const hugeProbe = probeSdkLoader(huge);
  assert.equal(hugeProbe.ok, false, "an oversized numeric component is not a safe integer");
  assert.match(hugeProbe.error ?? "", /supported stable version/);
});

test("resolveNativeSessionSdk rejects versions with trailing line terminators", async (t) => {
  const sdkSource = "module.exports = { SessionManager: { listAll: async () => [] } };\n";

  for (const [suffix, label] of [["\n", "LF"], ["\r", "CR"], ["\u2028", "Unicode line separator"]] as const) {
    const fixture = await makeSdkFixture(`pi-saved-sdk-ver-term-${label.toLowerCase().replace(/ /g, "-")}`, {
      name: PI_PACKAGE_NAME,
      version: `1.0.4${suffix}`,
      bin: { pi: "./bin/pi.js" },
      main: "./dist/sdk.js",
    }, { "dist/sdk.js": sdkSource });
    t.after(() => removeFixtureTree(fixture.root));
    const probe = probeSdkLoader(fixture);
    assert.equal(probe.ok, false, `a trailing ${label} must not pass the stable-version gate`);
    assert.match(probe.error ?? "", /supported stable version/);
  }
});

test("fixture cleanup preserves failed-run witnesses and cleans successful ones", async () => {
  const windows = process.platform === "win32";
  // Failed run: fixture bytes and 0700 permissions are preserved.
  const failedRun: FixtureRun = { succeeded: false };
  let failedRoot = "";
  // #833: on win32 the failed-witness subtree hangs beneath this case's own
  // fresh fixture area, in one disposable parent created private at creation
  // by the production exclusive creator (created-protected with an
  // OICI-protected descriptor). The retained witness directory and witness
  // file are then proven private from their own real security descriptors —
  // actual owner, granting SIDs, and kind, never inferred from the parent
  // alone — and the 0700 retention chmod is proven as the actual request
  // through a scoped call-through observation, because a Windows chmod
  // changes no ACL. Nothing here pre-creates a witness object, repairs an
  // ACL, deletes failed evidence, or touches an existing file; POSIX runs the
  // original flow unchanged, with its real 0700 stat assertions intact.
  let witnessArea: string | undefined;
  if (windows) {
    await mkdir(PRIVATE_FIXTURE_ROOT, { recursive: true });
    witnessArea = await realpath(await mkdtemp(join(PRIVATE_FIXTURE_ROOT, ".pi-saved-fixture-witness-")));
    createWindowsProtectedParent(witnessArea, "witness parent");
  }
  const witnessParent = witnessArea === undefined ? undefined : join(witnessArea, "witness parent");
  await fixtureRunStorage.run(failedRun, async () => {
    failedRoot = await makePrivateRoot("pi-saved-fixture-failed", witnessParent);
    await mkdir(join(failedRoot, "agent", "sessions", "proj"), { recursive: true });
    await writeFile(join(failedRoot, "agent", "sessions", "proj", "s.jsonl"), "witness-bytes\n", "utf8");
  });
  const witnessFile = join(failedRoot, "agent", "sessions", "proj", "s.jsonl");
  const rootBefore = lstatSync(failedRoot, { bigint: true });
  const fileBefore = lstatSync(witnessFile, { bigint: true });
  if (windows) {
    assertWindowsPrivateChild(failedRoot, "dir", "the failed witness root before cleanup");
    assertWindowsPrivateChild(witnessFile, "file", "the failed witness file before cleanup");
  }

  // The retention cleanup's chmod requests are recorded without replacing
  // the real fs, for exactly this one cleanup call.
  const fsPromises = require("node:fs/promises") as typeof import("node:fs/promises");
  const originalChmod = fsPromises.chmod;
  const retentionRequests: Array<{ path: string; mode: number }> = [];
  if (windows) {
    fsPromises.chmod = (path: import("node:fs").PathLike, mode: import("node:fs").Mode): Promise<void> => {
      retentionRequests.push({ path: String(path), mode: Number(mode) });
      return originalChmod(path, mode);
    };
  }
  try {
    await removeFixtureTree(failedRoot);
  } finally {
    if (windows) fsPromises.chmod = originalChmod;
  }
  const failedStats = lstatSync(failedRoot);
  assert.equal(failedStats.isDirectory(), true, "the failed witness is preserved");
  if (windows) {
    assert.deepEqual(
      retentionRequests,
      [{ path: failedRoot, mode: 0o700 }],
      "retaining the failed witness requested exactly the one 0700 retention chmod",
    );
    assert.equal(failedStats.mode & 0o777, 0o666, "the host reports the retained witness directory with its real writable mode bits");
  } else {
    assert.equal(failedStats.mode & 0o777, 0o700, "the failed witness is retained at 0700");
  }
  assert.match(
    await readFile(witnessFile, "utf8"),
    /witness-bytes/,
    "the failed witness keeps its exact bytes",
  );
  const rootAfter = lstatSync(failedRoot, { bigint: true });
  const fileAfter = lstatSync(witnessFile, { bigint: true });
  assert.deepEqual(
    [rootAfter.dev, rootAfter.ino, fileAfter.dev, fileAfter.ino],
    [rootBefore.dev, rootBefore.ino, fileBefore.dev, fileBefore.ino],
    "the retained witness directory and file keep their object identities after cleanup",
  );
  if (windows) {
    assertWindowsPrivateChild(failedRoot, "dir", "the failed witness root after cleanup");
    assertWindowsPrivateChild(witnessFile, "file", "the failed witness file after cleanup");
  }

  // Successful run: the fixture is removed.
  const okRun: FixtureRun = { succeeded: true };
  let okRoot = "";
  await fixtureRunStorage.run(okRun, async () => {
    okRoot = await makePrivateRoot("pi-saved-fixture-ok");
    await mkdir(join(okRoot, "data"), { recursive: true });
    await writeFile(join(okRoot, "data", "f.txt"), "x\n", "utf8");
  });
  await removeFixtureTree(okRoot);
  assert.equal(existsSync(okRoot), false, "a successful fixture is removed");

  // Replaced root: cleanup refuses to touch a different directory at the path.
  const replacedRun: FixtureRun = { succeeded: true };
  let replacedRoot = "";
  await fixtureRunStorage.run(replacedRun, async () => {
    replacedRoot = await makePrivateRoot("pi-saved-fixture-replaced");
    await writeFile(join(replacedRoot, "f.txt"), "original\n", "utf8");
  });
  const moved = join(PRIVATE_FIXTURE_ROOT, ".pi-saved-fixture-moved");
  renameSync(replacedRoot, moved);
  mkdirSync(replacedRoot);
  await writeFile(join(replacedRoot, "f.txt"), "impostor\n", "utf8");
  await removeFixtureTree(replacedRoot);
  assert.match(
    await readFile(join(replacedRoot, "f.txt"), "utf8"),
    /impostor/,
    "a replaced root is left untouched",
  );

  // This test succeeded: clean up its own helper trees directly (the failed
  // witness, the moved original, and this case's own witness area are
  // positively identified by this test).
  await pruneAndRemove(failedRoot);
  await pruneAndRemove(replacedRoot);
  await pruneAndRemove(moved);
  if (witnessArea !== undefined) await pruneAndRemove(witnessArea);
});

interface SyntheticSearchSession extends NativeSessionSdkInfo {
  allMessagesText: string;
  modified: Date;
}

interface NativeSessionSelectorSearch {
  filterAndSortSessions(
    sessions: Array<{
      id: string;
      name?: string;
      allMessagesText: string;
      cwd: string;
      modified: Date;
    }>,
    query: string,
    sortMode: "relevance",
  ): Array<{ id: string }>;
}

test("saved catalog search keeps full names/transcripts private and returns admitted minted rows", async (t) => {
  const fixture = await makeCatalogFixture("pi-saved-search-privacy");
  t.after(() => removeFixtureTree(fixture.root));
  const projectDir = join(fixture.sessionsRoot, "search-project");
  await mkdir(projectDir, { recursive: true });
  const hiddenNameTail = "NameTailPrivateMarker";
  const privateTranscript = "PRIVATE_TRANSCRIPT_ONLY_TOKEN";
  const fullName = `${"N".repeat(320)}${hiddenNameTail}`;
  const path = await writeSessionFile(projectDir, "private.jsonl", "private-search-row", fixture.workspace, { name: fullName });
  const info: NativeSessionSdkInfo = {
    path,
    id: "private-search-row",
    cwd: fixture.workspace,
    name: fullName,
    allMessagesText: `An internal transcript mentions ${privateTranscript} only for search.`,
    modified: new Date("2025-01-10T00:00:00.000Z"),
  };
  const catalog = await listSavedSessions({
    agentDir: fixture.agentDir,
    listAll: async () => [info],
  });
  const row = catalog.rows[0]!;

  assert.equal(searchSavedSessions(catalog, "   \n\t"), catalog.rows,
    "empty search preserves the existing recent row array and order");
  const byFullName = searchSavedSessions(catalog, hiddenNameTail);
  const byTranscript = searchSavedSessions(catalog, privateTranscript);
  assert.equal(byFullName.length, 1);
  assert.equal(byTranscript.length, 1);
  assert.strictEqual(byFullName[0], row, "name search returns the exact row minted by the catalog");
  assert.strictEqual(byTranscript[0], row, "transcript search returns the exact row minted by the catalog");
  assert.equal("name" in row, false);
  assert.equal("allMessagesText" in row, false);
  assert.equal("firstMessage" in row, false);
  assert.doesNotMatch(JSON.stringify(row), new RegExp(hiddenNameTail));
  assert.doesNotMatch(JSON.stringify(catalog), new RegExp(hiddenNameTail));
  assert.doesNotMatch(JSON.stringify(row), new RegExp(privateTranscript));
  assert.doesNotMatch(JSON.stringify(catalog), new RegExp(privateTranscript));
  assert.deepEqual(searchSavedSessions({ ...catalog } as SavedSessionCatalog, hiddenNameTail), [],
    "a structurally copied but unbranded catalog cannot search or fabricate rows");
  assert.deepEqual(searchSavedSessions(catalog, "re:"), [], "empty regex is a non-match, not an exception");
  assert.deepEqual(searchSavedSessions(catalog, "re:["), [], "invalid regex is a non-match, not an exception");

  const admitted = admitSavedSession(catalog, byTranscript[0]!);
  assert.equal(admitted.status, "admitted", "search preserves the identity proof used by catalog admission");
});

test("saved deletion validation requires current file identity but not workspace availability", async (t) => {
  const fixture = await makeCatalogFixture("pi-saved-delete-validation");
  t.after(() => removeFixtureTree(fixture.root));
  const projectDir = join(fixture.sessionsRoot, "delete-project");
  await mkdir(projectDir, { recursive: true });
  const missingWorkspace = join(fixture.root, "workspace-no-longer-present");
  const file = await writeSessionFile(projectDir, "selected.jsonl", "delete-row", missingWorkspace);
  const catalog = await listSavedSessions({
    agentDir: fixture.agentDir,
    listAll: async () => [{ path: file, id: "delete-row", cwd: missingWorkspace }],
  });
  const row = catalog.rows[0]!;

  assert.equal(validateSavedSessionDeletion(catalog, row), undefined,
    "deletion remains available even though launch admission needs the workspace");
  assert.deepEqual(admitSavedSession(catalog, row), { status: "refused", reason: "workspace-unavailable" });
  assert.equal(validateSavedSessionDeletion(catalog, { ...row } as SavedSessionRow), "unknown-row");
  assert.equal(validateSavedSessionDeletion(catalog, row, { ownedLiveSessions: [{ id: row.id }] }), "unknown-live-binding",
    "an ID-only live binding cannot establish that the loaded file differs");
  assert.equal(validateSavedSessionDeletion(catalog, row, { ownedLiveSessions: [{ file: row.file }] }), "known-owned-duplicate");
  assert.equal(validateSavedSessionDeletion(catalog, row, { ownedLiveSessions: [{}] }), "unknown-live-binding");

  const alias = join(projectDir, "selected-alias.jsonl");
  const canLinkFile = canCreateTestSymlink(t, "file");
  if (canLinkFile) {
    await symlink(file, alias);
    assert.equal(validateSavedSessionDeletion(catalog, row, {
      ownedLiveSessions: [{ kind: "current", id: "still-old-live-id", file: alias }],
    }), "known-owned-duplicate", "the current realpath protects the cataloged file even when its header ID changed");
    await rm(alias);
  }
  assert.equal(validateSavedSessionDeletion(catalog, row, {
    ownedLiveSessions: [{ kind: "current", id: "still-old-live-id", file: join(fixture.root, "planned-new.jsonl") }],
  }), undefined, "a fresh /new file path is not paired with the old session ID or reservation");
  assert.equal(validateSavedSessionDeletion(catalog, row, {
    ownedLiveSessions: [
      { kind: "known-id", id: row.id },
      { kind: "current", id: "new-live-id", file: join(fixture.root, "planned-new.jsonl") },
    ],
  }), undefined, "historical duplicate IDs do not stand in for current-file identity");
  assert.equal(validateSavedSessionDeletion(catalog, row, {
    ownedLiveSessions: [{ kind: "reservation", id: row.id, file: join(fixture.root, "reservation.jsonl") }],
  }), "known-owned-duplicate", "pending reservations independently preserve their exact ID/file pair");

  const heldOriginal = join(projectDir, "held-original.txt");
  await rename(file, heldOriginal);
  await writeFile(file, `${sessionHeaderLine(row.id, missingWorkspace)}\n`, "utf8");
  assert.equal(validateSavedSessionDeletion(catalog, row), "replaced-file",
    "an atomic same-header replacement is not the cataloged file");
  await rm(file);
  if (canLinkFile) {
    await symlink(heldOriginal, file);
    assert.equal(validateSavedSessionDeletion(catalog, row), "symlink-file");
  }

  await listSavedSessions({ agentDir: fixture.agentDir, listAll: async () => [] });
  assert.equal(validateSavedSessionDeletion(catalog, row), "stale-catalog",
    "a newer listing invalidates deletion authority from the old catalog");
});

test("saved-file deletion matches trash-first status/gone semantics and revalidates unlink fallback", () => {
  const file = "/synthetic/saved-session.jsonl";
  const calls: Array<{ command: string; args: readonly string[] }> = [];
  const makeTrash = (status: number | null, stderr = ""): NonNullable<SavedSessionDeletionOptions["spawnSync"]> =>
    ((command: string, args: readonly string[]) => {
      calls.push({ command, args: [...args] });
      return {
        pid: 7,
        output: [null, "", stderr],
        stdout: "",
        stderr,
        status,
        signal: null,
      };
    }) as NonNullable<SavedSessionDeletionOptions["spawnSync"]>;

  let unlinks = 0;
  let validations = 0;
  const statusSuccess = deleteSavedSessionFile(file, {
    validate: () => undefined,
    spawnSync: makeTrash(0),
    exists: () => true,
    unlink: () => { unlinks += 1; },
  });
  assert.deepEqual(statusSuccess, { ok: true, method: "trash" },
    "status zero is native success even when the fake trash command leaves the path present");

  const goneAfterFailure = deleteSavedSessionFile(file, {
    validate: () => undefined,
    spawnSync: makeTrash(1, "trash reported failure"),
    exists: () => false,
    unlink: () => { unlinks += 1; },
  });
  assert.deepEqual(goneAfterFailure, { ok: true, method: "trash" },
    "native success also includes a path already gone after a nonzero trash result");

  const fallback = deleteSavedSessionFile(file, {
    validate: () => { validations += 1; return undefined; },
    spawnSync: makeTrash(1, "trash unavailable"),
    exists: () => true,
    unlink: (path) => { assert.equal(path, file); unlinks += 1; },
  });
  assert.deepEqual(fallback, { ok: true, method: "unlink" });
  assert.equal(validations, 2, "fallback unlink has a fresh validation immediately before mutation");
  assert.equal(unlinks, 1);

  let replacementValidations = 0;
  const replacement = deleteSavedSessionFile(file, {
    validate: () => ++replacementValidations === 1 ? undefined : "replaced-file",
    spawnSync: makeTrash(1, "trash failed"),
    exists: () => true,
    unlink: () => { unlinks += 1; },
  });
  assert.equal(replacement.ok, false);
  assert.equal(replacement.refusal, "replaced-file");
  assert.equal(unlinks, 1, "a path replaced during trash is never passed to unlink");

  let spawnedAfterRefusal = false;
  const refused = deleteSavedSessionFile(file, {
    validate: () => "known-owned-duplicate",
    spawnSync: ((..._args: unknown[]) => { spawnedAfterRefusal = true; }) as NonNullable<SavedSessionDeletionOptions["spawnSync"]>,
  });
  assert.equal(refused.ok, false);
  assert.equal(spawnedAfterRefusal, false, "preflight refusal starts no trash process");
  assert.deepEqual(calls, [
    { command: "trash", args: [file] },
    { command: "trash", args: [file] },
    { command: "trash", args: [file] },
    { command: "trash", args: [file] },
  ], "every trash call is a shell-free single-path argv invocation");
});

async function loadNativeSessionSelectorSearch(
  t: TestContext,
): Promise<NativeSessionSelectorSearch | undefined> {
  let reason = "no installed Pi 1.12.0 native session-selector search module is available";
  for (const agentDir of findInstalledAgentDirs()) {
    try {
      const manifest = JSON.parse(await readFile(join(agentDir, "package.json"), "utf8")) as {
        name?: unknown;
        version?: unknown;
      };
      if (manifest.name !== PI_PACKAGE_NAME || manifest.version !== "1.12.0") continue;
      const searchModulePath = join(agentDir, "dist", "modes", "interactive", "components", "session-selector-search.js");
      if (!existsSync(searchModulePath)) continue;
      const loaded = createRequire(join(agentDir, "package.json"))(searchModulePath) as Partial<NativeSessionSelectorSearch>;
      if (typeof loaded.filterAndSortSessions === "function") return loaded as NativeSessionSelectorSearch;
    } catch {
      reason = "the installed Pi 1.12.0 native session-selector search module could not be loaded";
    }
  }
  skipOrFail(t, reason);
  return undefined;
}

/**
 * The branded catalog's search equals the pinned Pi 1.12.0 native relevance
 * search: each field (name, id, complete message text, cwd) is matched
 * separately, ids and message text match only as exact substrings, names and
 * the working directory still match fuzzily, and the tier of the best field
 * dominates the fuzzy score. The explicit per-field semantic cases live in
 * tests/session-host-native-search-parity.test.ts, where the fields are
 * controlled instead of living under a long fixture path.
 */
test("branded saved catalog search matches the actual pinned Pi 1.12.0 native matcher", async (t) => {
  const nativeSearch = await loadNativeSessionSelectorSearch(t);
  if (!nativeSearch) return;

  const workspace = await makeCatalogFixture("pi-saved-search-native");
  t.after(() => removeFixtureTree(workspace.root));
  const projectDir = join(workspace.sessionsRoot, "search-project");
  await mkdir(projectDir, { recursive: true });
  const sourceEntries: Array<Omit<SyntheticSearchSession, "path">> = [
    {
      id: "z-recent",
      cwd: workspace.workspace,
      name: "Kubernetes rollout",
      allMessagesText: "Fix retry logic for the background queue\nand deployment errors",
      modified: new Date("2025-01-10T00:00:00.000Z"),
    },
    {
      id: "a-older",
      cwd: workspace.workspace,
      name: "SearchIndex migration",
      allMessagesText: "Implement session catalog   search using matcher",
      modified: new Date("2025-01-08T00:00:00.000Z"),
    },
    {
      id: "m-oldest",
      cwd: workspace.workspace,
      name: "Build pipeline",
      allMessagesText: "Update docs; debug matcher\nwith whitespace",
      modified: new Date("2025-01-07T00:00:00.000Z"),
    },
    {
      id: "n-middle",
      cwd: workspace.workspace,
      allMessagesText: "Search tool on migration for the user",
      modified: new Date("2025-01-09T00:00:00.000Z"),
    },
    {
      id: "named-matcher",
      cwd: workspace.workspace,
      name: "Matcher triage",
      allMessagesText: "unrelated notes about the ranking",
      modified: new Date("2025-01-06T00:00:00.000Z"),
    },
    {
      id: "a1b2c3d4",
      cwd: workspace.workspace,
      name: "Weekly sync",
      allMessagesText: "planning the sprint review for the team",
      modified: new Date("2025-01-05T00:00:00.000Z"),
    },
    {
      id: "boundary-row",
      cwd: workspace.workspace,
      name: "ZetaFieldTail",
      allMessagesText: "HeadFieldStart notes for the boundary demo",
      modified: new Date("2025-01-04T00:00:00.000Z"),
    },
  ];
  const sdkEntries: SyntheticSearchSession[] = [];
  for (const [index, entry] of sourceEntries.entries()) {
    const path = await writeSessionFile(
      projectDir,
      `native-${index}.jsonl`,
      entry.id,
      entry.cwd,
      { ...(entry.name !== undefined ? { name: entry.name } : {}) },
    );
    sdkEntries.push({ ...entry, path });
  }
  const catalog = await listSavedSessions({
    agentDir: workspace.agentDir,
    listAll: async (sessionDir) => sessionDir === projectDir ? sdkEntries : [],
  });
  const byId = new Map(sdkEntries.map((entry) => [entry.id, entry]));
  const nativeInput = catalog.rows.map((row) => {
    const source = byId.get(row.id)!;
    return {
      id: source.id,
      ...(source.name !== undefined ? { name: source.name } : {}),
      allMessagesText: source.allMessagesText,
      cwd: source.cwd,
      modified: source.modified,
    };
  });
  const queries = [
    "",
    "   ",
    "matcher",
    'search "catalog   search"',
    '"DEBUG matcher"',
    '"background queue and deployment"',
    "re:DEPLOYMENT",
    "re:^z-recent",
    "re:workspace$",
    "re:.*",
    "re:",
    "re:[",
    'search "catalog search',
    "RE:deployment",
    // Pi 1.5 semantics: exact-only ids and message text, fuzzy names and cwd,
    // and no match across a field boundary.
    "dpl", "deploy", "abc", "b2c3", "c3d4", "sprint", "planning review",
    "ZetaFieldTail", "HeadFieldStart", '"ZetaFieldTail HeadFieldStart"',
    "re:ZetaFieldTail\\s+HeadFieldStart", "re:ZetaFieldTail|HeadFieldStart",
    "ZetaFieldTail HeadFieldStart", "boundary ranking",
  ];

  for (const query of queries) {
    const expected = nativeSearch.filterAndSortSessions(nativeInput, query, "relevance");
    const actual = searchSavedSessions(catalog, query);
    assert.deepEqual(actual.map((row) => row.id), expected.map((session) => session.id), `query ${JSON.stringify(query)}`);
    for (const row of actual) {
      assert.strictEqual(row, catalog.rows.find((candidate) => candidate.id === row.id),
        `query ${JSON.stringify(query)} preserves the exact branded row reference`);
    }
  }

  // The tier of the best-matching field dominates recency and fuzzy scores:
  // the named row leads even though it is the oldest "matcher" hit, and a
  // phrase or regex that would only match by joining two fields matches
  // nothing, while each field alone still matches.
  assert.deepEqual(
    searchSavedSessions(catalog, "matcher").map((row) => row.id).slice(0, 1),
    ["named-matcher"],
    "an exact name hit outranks every exact id/message hit regardless of modification time",
  );
  assert.deepEqual(searchSavedSessions(catalog, '"ZetaFieldTail HeadFieldStart"'), [],
    "a quoted phrase never matches across the name/message field boundary");
  assert.deepEqual(searchSavedSessions(catalog, "re:ZetaFieldTail\\s+HeadFieldStart"), [],
    "a regular expression never matches across the name/message field boundary");
  assert.deepEqual(searchSavedSessions(catalog, "ZetaFieldTail").map((row) => row.id), ["boundary-row"],
    "the name field alone still matches");
  assert.deepEqual(searchSavedSessions(catalog, "HeadFieldStart").map((row) => row.id), ["boundary-row"],
    "the message field alone still matches");
  assert.ok(searchSavedSessions(catalog, "b2c3").map((row) => row.id).includes("a1b2c3d4"),
    "an id matches as an exact substring");
});

// ---------------------------------------------------------------------------
// Saved catalog freshness scopes (optional, branded, ephemeral)
// ---------------------------------------------------------------------------

interface ScopedCatalogFixture extends CatalogFixture {
  projectDir: string;
  file: string;
}

async function makeScopedCatalogFixture(prefix: string): Promise<ScopedCatalogFixture> {
  const fixture = await makeCatalogFixture(prefix);
  const projectDir = join(fixture.sessionsRoot, "scoped-project");
  await mkdir(projectDir, { recursive: true });
  const file = await writeSessionFile(projectDir, "scoped.jsonl", "scoped-row", fixture.workspace);
  return { ...fixture, projectDir, file };
}

/** The catalog is current in its own freshness domain: both admission and deletion validation pass. */
function assertCatalogCurrent(catalog: SavedSessionCatalog, label: string): void {
  const row = catalog.rows.find((candidate) => candidate.id === "scoped-row");
  assert.ok(row, `${label} lists the scoped row`);
  assert.equal(admitSavedSession(catalog, row).status, "admitted", `${label} is current for admission`);
  assert.equal(validateSavedSessionDeletion(catalog, row), undefined, `${label} is current for deletion validation`);
}

/** The catalog was superseded in its own freshness domain: both admission and deletion refuse as stale. */
function assertCatalogStale(catalog: SavedSessionCatalog, label: string): void {
  const row = catalog.rows.find((candidate) => candidate.id === "scoped-row");
  assert.ok(row, `${label} lists the scoped row`);
  assert.deepEqual(admitSavedSession(catalog, row), { status: "refused", reason: "stale-catalog" }, `${label} is stale for admission`);
  assert.equal(validateSavedSessionDeletion(catalog, row), "stale-catalog", `${label} is stale for deletion validation`);
}

test("saved catalog freshness scopes keep local, scope A, and scope B catalogs independently current", async (t) => {
  const fixture = await makeScopedCatalogFixture("pi-saved-scope-independent");
  t.after(() => removeFixtureTree(fixture.root));

  const scopeA = createSavedCatalogFreshnessScope();
  const scopeB = createSavedCatalogFreshnessScope();
  assert.notStrictEqual(scopeA, scopeB, "each factory call mints a distinct scope");
  assert.ok(Object.isFrozen(scopeA) && Object.isFrozen(scopeB), "scopes are frozen");
  assert.deepEqual(Object.keys(scopeA), ["kind"], "a scope carries no data beyond its kind");
  assert.equal(scopeA.kind, "saved-catalog-freshness-scope");
  assert.throws(() => {
    (scopeA as { kind: string }).kind = "other";
  }, TypeError, "a scope cannot be rewritten");

  const listAll = makeInjectedListAll();
  const local1 = await listSavedSessions({ agentDir: fixture.agentDir, listAll });
  const a1 = await listSavedSessions({ agentDir: fixture.agentDir, listAll, freshnessScope: scopeA });
  const b1 = await listSavedSessions({ agentDir: fixture.agentDir, listAll, freshnessScope: scopeB });
  for (const catalog of [local1, a1, b1]) {
    assert.ok(isSavedSessionCatalog(catalog), "scoped and default catalogs are branded alike");
    assert.ok(Object.isFrozen(catalog) && Object.isFrozen(catalog.rows));
    assert.equal(catalog.agentDir, fixture.agentDir);
    assert.deepEqual(
      Object.keys(catalog).sort(),
      ["agentDir", "issueCount", "issues", "revision", "rows", "sessionsRoot"],
      "the freshness scope is remembered privately, never published on the catalog",
    );
  }
  assert.equal(a1.revision, 1, "a fresh scope counts its own revisions");
  assert.equal(b1.revision, 1, "another fresh scope counts independently");

  assertCatalogCurrent(local1, "L1 beside A1/B1");
  assertCatalogCurrent(a1, "A1 beside L1/B1");
  assertCatalogCurrent(b1, "B1 beside L1/A1");

  // Listing again within scope A supersedes A1 only.
  const a2 = await listSavedSessions({ agentDir: fixture.agentDir, listAll, freshnessScope: scopeA });
  assert.ok(a2.revision > a1.revision, "the same scope keeps the existing ordering semantics");
  assertCatalogStale(a1, "A1 after A2");
  assertCatalogCurrent(a2, "A2");
  assertCatalogCurrent(b1, "B1 after A2");
  assertCatalogCurrent(local1, "L1 after A2");

  // A default listing supersedes L1 exactly as before, without touching A2/B1.
  const local2 = await listSavedSessions({ agentDir: fixture.agentDir, listAll });
  assert.ok(local2.revision > local1.revision);
  assertCatalogStale(local1, "L1 after L2");
  assertCatalogCurrent(local2, "L2");
  assertCatalogCurrent(a2, "A2 after L2");
  assertCatalogCurrent(b1, "B1 after L2");

  // An explicit undefined scope is a legitimate omission: the default domain.
  const local3 = await listSavedSessions({ agentDir: fixture.agentDir, listAll, freshnessScope: undefined });
  assertCatalogStale(local2, "L2 after an explicit-undefined listing");
  assertCatalogCurrent(local3, "L3");
  assertCatalogCurrent(a2, "A2 after L3");
  assertCatalogCurrent(b1, "B1 after L3");

  // A scope grants no row authority: rows stay bound to their own catalog.
  assert.deepEqual(admitSavedSession(a2, local3.rows[0]!), { status: "refused", reason: "unknown-row" });
  assert.deepEqual(admitSavedSession(local3, b1.rows[0]!), { status: "refused", reason: "unknown-row" });
  assert.deepEqual(admitSavedSession(b1, a2.rows[0]!), { status: "refused", reason: "unknown-row" });
  assert.equal(validateSavedSessionDeletion(b1, a2.rows[0]!), "unknown-row");
  assert.equal(validateSavedSessionDeletion(a2, { ...a2.rows[0]! } as SavedSessionRow), "unknown-row");
  assert.deepEqual(admitSavedSession({ ...a2 } as SavedSessionCatalog, a2.rows[0]!), { status: "refused", reason: "unknown-row" },
    "a structural clone of a scoped catalog is not branded");
});

test("a saved catalog freshness scope reused across agent directories keeps per-directory counters and identities", async (t) => {
  const fixture = await makeScopedCatalogFixture("pi-saved-scope-dirs");
  t.after(() => removeFixtureTree(fixture.root));
  const otherAgentDir = join(fixture.root, "agent-other");
  const otherProject = join(otherAgentDir, "sessions", "other-project");
  await mkdir(otherProject, { recursive: true });
  await writeSessionFile(otherProject, "other.jsonl", "scoped-row", fixture.workspace);

  const scope = createSavedCatalogFreshnessScope();
  const listAll = makeInjectedListAll();
  const x1 = await listSavedSessions({ agentDir: fixture.agentDir, listAll, freshnessScope: scope });
  const y1 = await listSavedSessions({ agentDir: otherAgentDir, listAll, freshnessScope: scope });
  assert.equal(x1.revision, 1);
  assert.equal(y1.revision, 1, "each canonical agent directory has its own counter within one scope");
  assertCatalogCurrent(x1, "X1");
  assertCatalogCurrent(y1, "Y1");

  const x2 = await listSavedSessions({ agentDir: fixture.agentDir, listAll, freshnessScope: scope });
  assert.equal(x2.revision, 2);
  assertCatalogStale(x1, "X1 after X2");
  assertCatalogCurrent(x2, "X2");
  assertCatalogCurrent(y1, "Y1 after a same-scope listing of another directory");

  // A default listing of the other directory never supersedes its scoped catalog.
  await listSavedSessions({ agentDir: otherAgentDir, listAll });
  assertCatalogCurrent(y1, "Y1 after a default listing of its directory");

  const y2 = await listSavedSessions({ agentDir: otherAgentDir, listAll, freshnessScope: scope });
  assertCatalogStale(y1, "Y1 after Y2");
  assertCatalogCurrent(y2, "Y2");
  assertCatalogCurrent(x2, "X2 after Y2");

  // Identities stay bound to their own directory even under one scope.
  const xAdmission = admitSavedSession(x2, x2.rows[0]!);
  const yAdmission = admitSavedSession(y2, y2.rows[0]!);
  assert.equal(xAdmission.status, "admitted");
  assert.equal(yAdmission.status, "admitted");
  if (xAdmission.status !== "admitted" || yAdmission.status !== "admitted") throw new Error("unreachable");
  assert.equal(xAdmission.admission.agentDir, fixture.agentDir);
  assert.equal(xAdmission.admission.file, fixture.file);
  assert.equal(yAdmission.admission.agentDir, otherAgentDir);
  assert.equal(yAdmission.admission.file, join(otherProject, "other.jsonl"));
  assert.deepEqual(admitSavedSession(y2, x2.rows[0]!), { status: "refused", reason: "unknown-row" });
  assert.equal(validateSavedSessionDeletion(x2, y2.rows[0]!), "unknown-row");
});

test("forged, cloned, null, and malformed freshness scopes are rejected before any SDK or filesystem work", async (t) => {
  const fixture = await makeScopedCatalogFixture("pi-saved-scope-forged");
  t.after(() => removeFixtureTree(fixture.root));
  const scope = createSavedCatalogFreshnessScope();
  const calls: string[] = [];
  const listAll = makeInjectedListAll({ calls });
  const local1 = await listSavedSessions({ agentDir: fixture.agentDir, listAll });
  const scoped1 = await listSavedSessions({ agentDir: fixture.agentDir, listAll, freshnessScope: scope });
  calls.length = 0;

  const forgedScopes: Array<[string, unknown]> = [
    ["structural forgery", { kind: "saved-catalog-freshness-scope" }],
    ["frozen structural forgery", Object.freeze({ kind: "saved-catalog-freshness-scope" })],
    ["spread clone", { ...scope }],
    ["frozen spread clone", Object.freeze({ ...scope })],
    ["prototype-derived object", Object.create(scope)],
    ["another branded object", local1],
    ["null", null],
    ["string", "saved-catalog-freshness-scope"],
    ["number", 0],
    ["boolean", false],
    ["function", () => scope],
  ];
  // A missing or relative agent directory would fail with its own diagnostic
  // if any filesystem validation ran first; the scope refusal must win.
  const agentDirs = [fixture.agentDir, join(fixture.root, "no-such-agent"), "relative/agent"];
  for (const [label, forged] of forgedScopes) {
    for (const agentDir of agentDirs) {
      await assert.rejects(
        listSavedSessions({ agentDir, listAll, freshnessScope: forged as SavedCatalogFreshnessScope }),
        (error: unknown) => error instanceof Error
          && /freshness scope must be created by createSavedCatalogFreshnessScope/.test(error.message),
        `${label} is refused before any agent-directory work (${agentDir})`,
      );
    }
  }
  assert.deepEqual(calls, [], "no refused listing reaches the SDK");

  // Refused listings never enter or advance any freshness domain.
  assertCatalogCurrent(local1, "L1 after refused forged scopes");
  assertCatalogCurrent(scoped1, "S1 after refused forged scopes");
});

test("scoped early-return catalogs remember their scope and never supersede the default domain", async (t) => {
  const fixture = await makeScopedCatalogFixture("pi-saved-scope-early-return");
  t.after(() => removeFixtureTree(fixture.root));
  const scope = createSavedCatalogFreshnessScope();
  const listAll = makeInjectedListAll();
  const heldSessions = join(fixture.root, "sessions-held");

  const local1 = await listSavedSessions({ agentDir: fixture.agentDir, listAll });
  const scoped1 = await listSavedSessions({ agentDir: fixture.agentDir, listAll, freshnessScope: scope });

  // Missing sessions root within the scope: honest empty, scoped revision.
  await rename(fixture.sessionsRoot, heldSessions);
  const scopedEmpty = await listSavedSessions({ agentDir: fixture.agentDir, listAll, freshnessScope: scope });
  assert.ok(isSavedSessionCatalog(scopedEmpty) && Object.isFrozen(scopedEmpty));
  assert.deepEqual(scopedEmpty.rows, []);
  assert.equal(scopedEmpty.issueCount, 0);
  assert.equal(scopedEmpty.revision, scoped1.revision + 1, "the empty path advances only its scope's counter");

  // Unsafe (symlinked) sessions root within the scope: bounded issue, scoped revision.
  await plantDirectoryLink(heldSessions, fixture.sessionsRoot);
  assert.equal(
    await realpath(fixture.sessionsRoot),
    await realpath(heldSessions),
    "the sessions root link resolves exactly to the held directory",
  );
  const scopedUnsafe = await listSavedSessions({ agentDir: fixture.agentDir, listAll, freshnessScope: scope });
  assert.ok(isSavedSessionCatalog(scopedUnsafe) && Object.isFrozen(scopedUnsafe));
  assert.equal(scopedUnsafe.issueCount, 1);
  assert.match(scopedUnsafe.issues[0]!.reason, /not a real directory/);
  assert.equal(scopedUnsafe.revision, scopedEmpty.revision + 1);
  await rm(fixture.sessionsRoot);
  await rename(heldSessions, fixture.sessionsRoot);

  assertCatalogStale(scoped1, "S1 after scoped early-return listings");
  assertCatalogCurrent(local1, "L1 after scoped early-return listings");

  // And the reverse: a default early-return listing never supersedes a scoped catalog.
  const scoped2 = await listSavedSessions({ agentDir: fixture.agentDir, listAll, freshnessScope: scope });
  await rename(fixture.sessionsRoot, heldSessions);
  const localEmpty = await listSavedSessions({ agentDir: fixture.agentDir, listAll });
  assert.deepEqual(localEmpty.rows, []);
  assert.equal(localEmpty.revision, local1.revision + 1, "the default empty path advances the default counter as before");
  await rename(heldSessions, fixture.sessionsRoot);
  assertCatalogStale(local1, "L1 after a default early-return listing");
  assertCatalogCurrent(scoped2, "S2 after a default early-return listing");
});

test("fresh scoped catalogs keep every existing resume and deletion refusal", async (t) => {
  const fixture = await makeScopedCatalogFixture("pi-saved-scope-refusals");
  t.after(() => removeFixtureTree(fixture.root));
  const scope = createSavedCatalogFreshnessScope();
  const listAll = makeInjectedListAll();
  const missingWorkspace = join(fixture.root, "no-such-workspace");
  await writeSessionFile(fixture.projectDir, "missing-workspace.jsonl", "missing-workspace-row", missingWorkspace);

  const scoped = await listSavedSessions({ agentDir: fixture.agentDir, listAll, freshnessScope: scope });
  const row = scoped.rows.find((candidate) => candidate.id === "scoped-row");
  const missingRow = scoped.rows.find((candidate) => candidate.id === "missing-workspace-row");
  assert.ok(row && missingRow);

  // Live-binding and duplicate guards are unchanged.
  assert.deepEqual(admitSavedSession(scoped, row, { ownedLiveSessions: [{ id: row.id }] }),
    { status: "refused", reason: "known-owned-duplicate" });
  assert.deepEqual(admitSavedSession(scoped, row, { ownedLiveSessions: [{ file: row.file }] }),
    { status: "refused", reason: "known-owned-duplicate" });
  assert.equal(validateSavedSessionDeletion(scoped, row, { ownedLiveSessions: [{ id: row.id }] }), "unknown-live-binding");
  assert.equal(validateSavedSessionDeletion(scoped, row, { ownedLiveSessions: [{}] }), "unknown-live-binding");
  assert.equal(validateSavedSessionDeletion(scoped, row, { ownedLiveSessions: [{ kind: "known-id", id: row.id }] }),
    "unknown-live-binding");
  assert.equal(validateSavedSessionDeletion(scoped, row, {
    ownedLiveSessions: [{ kind: "current", id: "other-live-id", file: row.file }],
  }), "known-owned-duplicate");
  assert.equal(validateSavedSessionDeletion(scoped, row, {
    ownedLiveSessions: [{ kind: "reservation", id: row.id, file: join(fixture.root, "reservation.jsonl") }],
  }), "known-owned-duplicate");

  // Workspace availability still gates launch admission only.
  assert.deepEqual(admitSavedSession(scoped, missingRow), { status: "refused", reason: "workspace-unavailable" });
  assert.equal(validateSavedSessionDeletion(scoped, missingRow), undefined);

  // File identity: replaced and symlinked files refuse; the original restores admission.
  const held = join(fixture.root, "held-original.jsonl");
  await rename(fixture.file, held);
  await writeFile(fixture.file, `${sessionHeaderLine(row.id, fixture.workspace)}\n`, "utf8");
  assert.deepEqual(admitSavedSession(scoped, row), { status: "refused", reason: "replaced-file" });
  assert.equal(validateSavedSessionDeletion(scoped, row), "replaced-file");
  await rm(fixture.file);
  const canLinkFile = canCreateTestSymlink(t, "file");
  if (canLinkFile) {
    await symlink(held, fixture.file);
    assert.deepEqual(admitSavedSession(scoped, row), { status: "refused", reason: "symlink-file" });
    assert.equal(validateSavedSessionDeletion(scoped, row), "symlink-file");
    await rm(fixture.file);
  }
  await rename(held, fixture.file);
  assertCatalogCurrent(scoped, "the scoped catalog after restoring the original file");

  // Structural location: a project directory moved out and replaced by a symlink.
  if (canLinkFile) {
    const moved = join(fixture.root, "moved-project");
    await rename(fixture.projectDir, moved);
    await symlink(moved, fixture.projectDir);
    assert.deepEqual(admitSavedSession(scoped, row), { status: "refused", reason: "outside-sessions-root" });
    assert.equal(validateSavedSessionDeletion(scoped, row), "outside-sessions-root");
  }
});
