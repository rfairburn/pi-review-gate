import assert from "node:assert/strict";
import fs, { chmodSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, lstatSync, realpathSync, renameSync, rmSync, rmdirSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, join, relative, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import {
  DEFAULT_REVIEW_GATE_CONFIG_JSON,
  MAX_PROFILE_CONFIG_BYTES,
  PROFILE_MUTABLE_CONFIG_FILENAMES,
  NativeAgentRegistry,
  ProfileRegistry,
  defaultProfileStateRoot,
  initializeProfileDirectory,
  nativePiAgentDir,
  resolveExistingDirectory,
  resolveWorkspaceDirectory,
} from "../src/session-host/profiles";
import { PI_AGENT_DIR_ENV, piAgentDir } from "../src/config-path";
import { canCreateTestSymlink } from "./helpers/test-symlink-capability";
import { applyFileReadDeny, currentNumericSid, removeFileReadDeny } from "./helpers/windows-fixture-deny";
import { assertWindowsPrivateChild, createWindowsProtectedParent } from "./helpers/session-host-windows-private-state";

/**
 * Link type for the directory aliases these fixtures create on purpose. On
 * win32 a real directory symlink needs a creation privilege the host account
 * may lack, while a real NTFS junction needs none and is what the canonical
 * resolution and containment checks below must see natively; POSIX keeps the
 * real directory symlink (the type is ignored there). Only the absolute real
 * directory targets below opt in — file links keep the platform default.
 */
const directoryLinkType: "junction" | "dir" = process.platform === "win32" ? "junction" : "dir";

/** Unique synthetic test root inside this worker tree, with Unicode and spaces. */
function makeTestRoot(label: string): string {
  // Realpath so expectations match canonical prepared paths on macOS (/var -> /private/var).
  return realpathSync(mkdtempSync(join(process.cwd(), `.prg-session-host-${label}- ünïcode-`)));
}

function writeConfig(dir: string, content: string, filename = "review-gate.json"): string {
  const path = join(dir, filename);
  writeFileSync(path, content, { encoding: "utf8", mode: 0o600 });
  return path;
}

function enabledConfig(): string {
  return JSON.stringify({ enabled: true });
}

function tryReadFileSync(path: string): Buffer | undefined {
  try {
    return readFileSync(path);
  } catch {
    return undefined; // unreadable owned entries are compared by mode only
  }
}

function snapshotTree(dir: string): Map<string, { mode: number; bytes?: Buffer }> {
  const snapshot = new Map<string, { mode: number; bytes?: Buffer }>();
  const visit = (current: string, prefix: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      const key = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) {
        snapshot.set(`${key}/`, { mode: lstatSync(path).mode & 0o777 });
        visit(path, key);
      } else if (entry.isSymbolicLink()) {
        // Records the link target text (no following on dangling links).
        snapshot.set(key, { mode: lstatSync(path).mode & 0o777, bytes: Buffer.from(readlinkSync(path), "utf8") });
      } else {
        snapshot.set(key, {
          mode: lstatSync(path).mode & 0o777,
          // Unreadable (e.g. chmod 000) owned entries are recorded by mode
          // only; contents equality still holds when both snapshots agree.
          bytes: tryReadFileSync(path),
        });
      }
    }
  };
  visit(dir, "");
  return snapshot;
}

function assertTreesEqual(before: Map<string, { mode: number; bytes?: Buffer }>, dir: string): void {
  assert.deepEqual(snapshotTree(dir), before);
}

function expectError(fn: () => unknown, ...substrings: string[]): Error {
  let threw: unknown;
  try {
    fn();
  } catch (error) {
    threw = error;
  }
  assert.ok(threw instanceof Error, "expected the operation to reject");
  const error = threw as Error;
  for (const substring of substrings) {
    assert.ok(
      error.message.includes(substring),
      `expected diagnostic to contain ${JSON.stringify(substring)}, got: ${error.message}`,
    );
  }
  return error;
}

interface OwnedFixtureFile {
  path: string;
  dev: bigint;
  ino: bigint;
}

function ownedFixtureFileFromPath(path: string): OwnedFixtureFile {
  const stats = lstatSync(path, { bigint: true });
  assert.ok(stats.isFile(), `expected owned fixture file ${path} to be regular`);
  return { path, dev: stats.dev, ino: stats.ino };
}

function ownedFixtureFileFromDescriptor(path: string, fd: number): OwnedFixtureFile {
  const stats = fs.fstatSync(fd, { bigint: true });
  assert.ok(stats.isFile(), `expected owned fixture descriptor for ${path} to be regular`);
  return { path, dev: stats.dev, ino: stats.ino };
}

function removeOwnedFixtureFile(file: OwnedFixtureFile | undefined): void {
  if (file === undefined) return;
  try {
    const current = lstatSync(file.path, { bigint: true });
    if (current.isFile() && current.dev === file.dev && current.ino === file.ino) {
      unlinkSync(file.path);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function removeEmptyFixtureDirectory(path: string): void {
  try {
    rmdirSync(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTEMPTY" && code !== "EEXIST") throw error;
  }
}

/** Remove only positively identified fixture files, then known empty directories; unexpected entries survive. */
function cleanupNativeTempTestRoot(root: string, ownedFiles: Array<OwnedFixtureFile | undefined>): void {
  for (const file of ownedFiles) removeOwnedFixtureFile(file);
  for (const directory of [
    join(root, "home", ".pi", "agent"),
    join(root, "home", ".pi"),
    join(root, "home"),
    join(root, "workspace"),
    root,
  ]) {
    removeEmptyFixtureDirectory(directory);
  }
}

/**
 * #833: Windows stat mode bits derive only from the host read-only attribute,
 * so a writable regular file always reads back 0o666 and can never show the
 * 0o600 a create requested. Where a native run must prove such a create, this
 * scoped call-through spy records — without replacing — the real operations:
 * every openSync whose string pathname and flags match the target predicate is
 * performed on the real fs and bound here to its live descriptor's regular
 * file by nonzero bigint device and inode; every other call passes through
 * untouched; and each fchmodSync made on a recorded descriptor is logged with
 * its requested mode. Callers assert the recorded requests, and the test's
 * mock teardown restores the real fs. Nothing is mocked into success, and a
 * mode request proves no Windows ACL privacy.
 */
function observeModeRequests(
  t: TestContext,
  target: (path: string, flags: string | number | undefined) => boolean,
): {
  opens: Array<{ fd: number; flags?: string | number; mode?: fs.Mode; dev: bigint; ino: bigint }>;
  fchmods: Array<{ fd: number; mode?: fs.Mode }>;
} {
  const opens: Array<{ fd: number; flags?: string | number; mode?: fs.Mode; dev: bigint; ino: bigint }> = [];
  const fchmods: Array<{ fd: number; mode?: fs.Mode }> = [];
  const originalOpenSync = fs.openSync.bind(fs) as (
    path: fs.PathOrFileDescriptor,
    flags?: string | number,
    mode?: fs.Mode,
  ) => number;
  const originalFchmodSync = fs.fchmodSync.bind(fs);
  t.mock.method(
    fs,
    "openSync",
    ((path: fs.PathOrFileDescriptor, flags?: string | number, mode?: fs.Mode): number => {
      const fd = originalOpenSync(path, flags, mode);
      if (typeof path === "string" && target(path, flags)) {
        const created = fs.fstatSync(fd, { bigint: true });
        assert.ok(created.isFile(), `expected the observed open of ${path} to yield a regular file`);
        assert.ok(created.dev !== 0n && created.ino !== 0n, "the created descriptor must carry a nonzero bigint device and inode");
        opens.push({ fd, flags, mode, dev: created.dev, ino: created.ino });
      }
      return fd;
    }) as unknown as typeof fs.openSync,
  );
  t.mock.method(
    fs,
    "fchmodSync",
    ((fd: number, mode: fs.Mode): void => {
      if (opens.some((open) => open.fd === fd)) fchmods.push({ fd, mode });
      originalFchmodSync(fd, mode);
    }) as unknown as typeof fs.fchmodSync,
  );
  return { opens, fchmods };
}

/**
 * #833: Windows records none of the modes a create requested, so where the
 * native run must prove such requests for this case's private profile, this
 * scoped call-through spy records — without replacing — the real operations,
 * every one bounded to paths inside this case's own state root: the single
 * `mkdirSync` whose string pathname is the generated profiles directory (its
 * options object is copied at call time), every `mkdtempSync` whose prefix is
 * the profile-directory prefix beneath that root, and every exclusive `wx`
 * `openSync` of a `review-gate.json` beneath that root (production's later
 * read-only validation reopen stays unrecorded), bound to its live
 * descriptor's regular file by nonzero bigint device and inode. Every other
 * call passes through untouched, mock teardown restores the real fs, nothing
 * is mocked into success, and a recorded mode request proves no Windows ACL
 * privacy — the separate real-descriptor proof carries that.
 */
function observePrivateCreateRequests(
  t: TestContext,
  stateRoot: string,
): {
  mkdirs: Array<{ path: string; options: { recursive?: boolean; mode?: number } }>;
  mkdtemps: Array<{ prefix: string }>;
  configOpens: Array<{ path: string; flags?: string | number; mode?: fs.Mode; dev: bigint; ino: bigint }>;
} {
  const profilesRoot = join(stateRoot, "profiles");
  const mkdirs: Array<{ path: string; options: { recursive?: boolean; mode?: number } }> = [];
  const mkdtemps: Array<{ prefix: string }> = [];
  const configOpens: Array<{ path: string; flags?: string | number; mode?: fs.Mode; dev: bigint; ino: bigint }> = [];
  const originalMkdirSync = fs.mkdirSync.bind(fs) as (path: fs.PathOrFileDescriptor, options?: unknown) => string | undefined;
  const originalMkdtempSync = fs.mkdtempSync.bind(fs) as (prefix: string, options?: unknown) => string;
  const originalOpenSync = fs.openSync.bind(fs) as (
    path: fs.PathOrFileDescriptor,
    flags?: string | number,
    mode?: fs.Mode,
  ) => number;
  t.mock.method(
    fs,
    "mkdirSync",
    ((path: fs.PathOrFileDescriptor, options?: unknown): string | undefined => {
      const created = originalMkdirSync(path, options);
      if (typeof path === "string" && path === profilesRoot) {
        const passed = (typeof options === "object" && options !== null ? options : {}) as { recursive?: boolean; mode?: number };
        mkdirs.push({ path, options: { recursive: passed.recursive, mode: passed.mode } });
      }
      return created;
    }) as unknown as typeof fs.mkdirSync,
  );
  t.mock.method(
    fs,
    "mkdtempSync",
    ((prefix: string, options?: unknown): string => {
      const created = originalMkdtempSync(prefix, options);
      if (typeof prefix === "string" && prefix.startsWith(join(profilesRoot, "session-host-"))) mkdtemps.push({ prefix });
      return created;
    }) as unknown as typeof fs.mkdtempSync,
  );
  t.mock.method(
    fs,
    "openSync",
    ((path: fs.PathOrFileDescriptor, flags?: string | number, mode?: fs.Mode): number => {
      const fd = originalOpenSync(path, flags, mode);
      if (typeof path === "string" && flags === "wx"
        && path.startsWith(profilesRoot) && path.endsWith("review-gate.json")) {
        const opened = fs.fstatSync(fd, { bigint: true });
        assert.ok(opened.isFile(), `expected the observed open of ${path} to yield a regular file`);
        assert.ok(opened.dev !== 0n && opened.ino !== 0n, "the created descriptor must carry a nonzero bigint device and inode");
        configOpens.push({ path, flags, mode, dev: opened.dev, ino: opened.ino });
      }
      return fd;
    }) as unknown as typeof fs.openSync,
  );
  return { mkdirs, mkdtemps, configOpens };
}

test("default profile state root follows the native Pi agent directory", () => {
  const env = { HOME: "/synthetic-home", [PI_AGENT_DIR_ENV]: "/custom agent dir" };
  assert.equal(defaultProfileStateRoot(env), join(piAgentDir(env), "session-host"));
  assert.equal(defaultProfileStateRoot({ HOME: "/synthetic-home" }), join("/synthetic-home", ".pi", "agent", "session-host"));
});

test("NativeAgentRegistry admits simultaneous children against one untouched native root", () => {
  const root = makeTestRoot("native-shared");
  const home = join(root, "home");
  const agentDir = join(home, ".pi", "agent");
  const workspaceA = join(root, "workspace-a");
  const workspaceB = join(root, "workspace-b");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(workspaceA);
  mkdirSync(workspaceB);
  try {
    writeConfig(agentDir, JSON.stringify({ enabled: true, marker: "preserve-native-config" }));
    for (const [filename, content] of [
      ["settings.json", "{\"theme\":\"native\"}\n"],
      ["keybindings.json", "{\"bindings\":[]}\n"],
      ["models.json", "{\"models\":[\"native-model\"]}\n"],
      ["mcp.json", "{\"servers\":{}}\n"],
      ["auth.json", "synthetic-fixture-credential\n"],
    ]) {
      writeConfig(agentDir, content, filename);
    }
    const extension = join(agentDir, "extensions", "native-extension.js");
    const skill = join(agentDir, "skills", "native-skill", "SKILL.md");
    const session = join(agentDir, "sessions", "native-session.jsonl");
    mkdirSync(dirname(extension), { recursive: true });
    mkdirSync(dirname(skill), { recursive: true });
    mkdirSync(dirname(session), { recursive: true });
    writeFileSync(extension, "synthetic extension\n", "utf8");
    writeFileSync(skill, "synthetic skill\n", "utf8");
    writeFileSync(session, "synthetic saved conversation\n", "utf8");

    const before = snapshotTree(agentDir);
    const env = { HOME: home, [PI_AGENT_DIR_ENV]: agentDir };
    assert.equal(nativePiAgentDir({ HOME: home, [PI_AGENT_DIR_ENV]: "~/.pi/agent" }), realpathSync(agentDir));
    const registry = new NativeAgentRegistry({ env });
    // Admissions must keep using Main's captured environment even if the
    // source object later changes (or process.env contains another override).
    env[PI_AGENT_DIR_ENV] = join(root, "unrelated-agent-dir");

    const first = registry.prepare({ workspace: workspaceA });
    const second = registry.prepare({ workspace: workspaceB });
    assert.equal(first.agentDir, realpathSync(agentDir));
    assert.equal(second.agentDir, first.agentDir, "simultaneous children intentionally share native setup");
    assert.equal(first.created, false);
    assert.equal(second.created, false);
    assert.notEqual(first.workspace, second.workspace, "workspace ownership remains independent");
    assertTreesEqual(before, agentDir);

    first.release();
    first.release();
    assertTreesEqual(before, agentDir);
    second.release();
    assertTreesEqual(before, agentDir);
    expectError(() => registry.prepare({ workspace: workspaceA, profile: join(root, "legacy-profile") }), "per-instance profiles are not supported");
    // #461: the canonical native root and its `.pi` parent are ordinary
    // workspaces that keep sharing the same untouched native setup.
    const agentWorkspace = registry.prepare({ workspace: agentDir });
    assert.equal(agentWorkspace.workspace, realpathSync(agentDir));
    assert.equal(agentWorkspace.agentDir, realpathSync(agentDir));
    assert.equal(registry.prepare({ workspace: dirname(agentDir) }).workspace, realpathSync(dirname(agentDir)));
    expectError(() => registry.prepare({ workspace: join(agentDir, "missing") }), "does not exist");
    assertTreesEqual(before, agentDir);
    // A nondefault root, spelled through a symlink, is admitted canonically.
    const nondefault = join(root, "nondefault-agent");
    mkdirSync(nondefault);
    writeConfig(nondefault, enabledConfig());
    symlinkSync(nondefault, join(root, "nondefault-link"), directoryLinkType);
    const custom = new NativeAgentRegistry({ env: { HOME: home, [PI_AGENT_DIR_ENV]: join(root, "nondefault-link") } });
    const customWorkspace = custom.prepare({ workspace: join(root, "nondefault-link") });
    assert.equal(customWorkspace.workspace, realpathSync(nondefault));
    assert.equal(customWorkspace.agentDir, realpathSync(nondefault));
    assert.deepEqual(readdirSync(nondefault), ["review-gate.json"], "existing native config is never rewritten");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("NativeAgentRegistry preserves native config fallback and initializes only an absent default", (t) => {
  const root = makeTestRoot("native-defaults");
  const home = join(root, "home");
  const agentDir = join(home, ".pi", "agent");
  const workspace = join(root, "workspace");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(workspace);
  try {
    const fallback = join(home, ".config", "pi-review-gate", "config.json");
    mkdirSync(dirname(fallback), { recursive: true });
    const fallbackBytes = Buffer.from(JSON.stringify({ enabled: false, marker: "fallback" }));
    writeFileSync(fallback, fallbackBytes);
    const withFallback = new NativeAgentRegistry({ env: { HOME: home, [PI_AGENT_DIR_ENV]: agentDir } });
    const adopted = withFallback.prepare({ workspace });
    assert.equal(readFileSync(fallback).equals(fallbackBytes), true);
    assert.equal(fs.existsSync(join(agentDir, "review-gate.json")), false, "a native default does not shadow the existing fallback");
    adopted.release();

    rmSync(fallback);
    // #833: this publication is the case's only native config creation, so a
    // win32 run observes the exclusive-create request behind the 0600 mode
    // assertion below, scoped to exactly this agent directory's temporary
    // name and the exclusive open operation.
    const modeRequests = observeModeRequests(
      t,
      (path, flags) => path.startsWith(join(agentDir, ".review-gate.json.")) && path.endsWith(".tmp") && flags === "wx",
    );
    const withoutConfig = new NativeAgentRegistry({ env: { HOME: home } });
    assert.equal(withoutConfig.agentDir, realpathSync(agentDir), "the default is the snapshotted home/.pi/agent root");
    const initialized = withoutConfig.prepare({ workspace });
    const primary = join(agentDir, "review-gate.json");
    assert.equal(readFileSync(primary, "utf8"), DEFAULT_REVIEW_GATE_CONFIG_JSON);
    if (process.platform === "win32") {
      // stat reports only the host read-only bit, so the native run proves
      // the actual request instead: one scoped exclusive wx create of the
      // temporary pathname with the 0600 mode request, the fchmod 0600 of
      // that open descriptor, and the published primary being that very
      // regular file by bigint device and inode. A mode request proves no
      // Windows ACL privacy; the host keeps the writable file at 0666.
      assert.equal(modeRequests.opens.length, 1, "exactly one scoped exclusive create was observed");
      const [created] = modeRequests.opens;
      assert.equal(created.flags, "wx");
      assert.equal(created.mode, 0o600, "the exclusive create requested mode 0600");
      assert.deepEqual(
        modeRequests.fchmods.map((request) => [request.fd, request.mode]),
        [[created.fd, 0o600]],
        "native publishing fchmods the open descriptor to 0600",
      );
      const published = lstatSync(primary, { bigint: true });
      assert.ok(published.isFile() && published.dev !== 0n && published.ino !== 0n);
      assert.deepEqual(
        [published.dev, published.ino],
        [created.dev, created.ino],
        "the published primary is the created descriptor's regular file",
      );
      assert.equal(statSync(primary).mode & 0o777, 0o666, "the host reports the writable published file as 0666");
    } else {
      assert.equal(statSync(primary).mode & 0o777, 0o600);
    }
    assert.deepEqual(readdirSync(agentDir), ["review-gate.json"], "successful publication removes its owned temporary file");
    initialized.release();
  } finally {
    t.mock.restoreAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("native default temp collision preserves the unknown file and its permissions", (t) => {
  const root = makeTestRoot("native-temp-collision");
  const agentDir = join(root, "home", ".pi", "agent");
  const workspace = join(root, "workspace");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(workspace);
  const primary = join(agentDir, "review-gate.json");
  const unknownBytes = Buffer.from("unknown collided temporary file\n", "utf8");
  let collisionPath: string | undefined;
  let collisionMode: number | undefined;
  let collisionFile: OwnedFixtureFile | undefined;
  const originalOpenSync = fs.openSync.bind(fs) as (
    path: fs.PathOrFileDescriptor,
    flags?: string | number,
    mode?: fs.Mode,
  ) => number;
  const originalWriteSync = fs.writeSync.bind(fs);
  const originalCloseSync = fs.closeSync.bind(fs);
  try {
    t.mock.method(
      fs,
      "openSync",
      ((path: fs.PathOrFileDescriptor, flags?: string | number, mode?: fs.Mode): number => {
        if (
          typeof path === "string" &&
          path.startsWith(join(agentDir, ".review-gate.json.")) &&
          path.endsWith(".tmp") &&
          flags === "wx" &&
          collisionPath === undefined
        ) {
          collisionPath = path;
          const fd = originalOpenSync(path, "wx", 0o640);
          originalWriteSync(fd, unknownBytes, 0, unknownBytes.length, 0);
          originalCloseSync(fd);
          chmodSync(path, 0o640);
          collisionMode = statSync(path).mode & 0o777;
          collisionFile = ownedFixtureFileFromPath(path);
        }
        return originalOpenSync(path, flags as string | number | undefined, mode as fs.Mode | undefined);
      }) as unknown as typeof fs.openSync,
    );

    const registry = new NativeAgentRegistry({ env: { HOME: join(root, "home") } });
    expectError(() => registry.prepare({ workspace }), "could not initialize absent native review-gate config", "(EEXIST)");
    assert.ok(collisionPath !== undefined, "the exclusive-open collision was exercised");
    assert.equal(readFileSync(collisionPath).equals(unknownBytes), true, "unknown bytes survive the collision");
    assert.equal(statSync(collisionPath).mode & 0o777, collisionMode, "unknown permissions survive the collision");
    assert.equal(fs.existsSync(primary), false, "a collided temporary file is never published");
  } finally {
    t.mock.restoreAll();
    cleanupNativeTempTestRoot(root, [collisionFile]);
  }
});

test("native default replacement is neither published nor removed", (t) => {
  const root = makeTestRoot("native-temp-replaced");
  const agentDir = join(root, "home", ".pi", "agent");
  const workspace = join(root, "workspace");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(workspace);
  const primary = join(agentDir, "review-gate.json");
  const replacementBytes = Buffer.from("replacement file supplied during initialization\n", "utf8");
  const displacedOwnedFile = join(root, "displaced-owned-temporary.tmp");
  let temporaryPath: string | undefined;
  let ownedTemporaryFile: OwnedFixtureFile | undefined;
  let replacementFile: OwnedFixtureFile | undefined;
  let replacementMode: number | undefined;
  let replaced = false;
  const originalOpenSync = fs.openSync.bind(fs) as (
    path: fs.PathOrFileDescriptor,
    flags?: string | number,
    mode?: fs.Mode,
  ) => number;
  const originalWriteSync = fs.writeSync.bind(fs);
  const originalCloseSync = fs.closeSync.bind(fs);
  try {
    t.mock.method(
      fs,
      "openSync",
      ((path: fs.PathOrFileDescriptor, flags?: string | number, mode?: fs.Mode): number => {
        if (
          typeof path === "string" &&
          path.startsWith(join(agentDir, ".review-gate.json.")) &&
          path.endsWith(".tmp") &&
          flags === "wx"
        ) {
          temporaryPath = path;
          const fd = originalOpenSync(path, flags, mode);
          ownedTemporaryFile = ownedFixtureFileFromDescriptor(path, fd);
          return fd;
        }
        return originalOpenSync(path, flags as string | number | undefined, mode as fs.Mode | undefined);
      }) as unknown as typeof fs.openSync,
    );
    t.mock.method(
      fs,
      "writeSync",
      ((fd: number, buffer: Buffer, offset: number, length: number, position: number): number => {
        const count = originalWriteSync(fd, buffer, offset, length, position);
        if (!replaced) {
          assert.ok(temporaryPath !== undefined, "the owned temporary path was captured before writing");
          assert.ok(ownedTemporaryFile !== undefined, "the created temporary file identity was captured");
          renameSync(temporaryPath, displacedOwnedFile);
          ownedTemporaryFile = { ...ownedTemporaryFile, path: displacedOwnedFile };
          const replacementFd = originalOpenSync(temporaryPath, "wx", 0o644);
          originalWriteSync(replacementFd, replacementBytes, 0, replacementBytes.length, 0);
          originalCloseSync(replacementFd);
          chmodSync(temporaryPath, 0o644);
          replacementMode = statSync(temporaryPath).mode & 0o777;
          replacementFile = ownedFixtureFileFromPath(temporaryPath);
          replaced = true;
        }
        return count;
      }) as unknown as typeof fs.writeSync,
    );

    const registry = new NativeAgentRegistry({ env: { HOME: join(root, "home") } });
    expectError(() => registry.prepare({ workspace }), "could not initialize absent native review-gate config", "(ESTALE)");
    assert.equal(replaced, true, "the pathname was replaced after exclusive creation");
    assert.ok(temporaryPath !== undefined);
    assert.equal(readFileSync(temporaryPath).equals(replacementBytes), true, "replacement bytes survive failed publication and cleanup");
    assert.equal(statSync(temporaryPath).mode & 0o777, replacementMode, "replacement permissions are unchanged");
    assert.equal(readFileSync(displacedOwnedFile, "utf8"), DEFAULT_REVIEW_GATE_CONFIG_JSON);
    assert.equal(fs.existsSync(primary), false, "the replaced pathname is not published");
  } finally {
    t.mock.restoreAll();
    cleanupNativeTempTestRoot(root, [ownedTemporaryFile, replacementFile]);
  }
});

test("native default failed writes clean only the owned temporary file and retain the write error", (t) => {
  const root = makeTestRoot("native-temp-write-failure");
  const agentDir = join(root, "home", ".pi", "agent");
  const workspace = join(root, "workspace");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(workspace);
  const primary = join(agentDir, "review-gate.json");
  let temporaryPath: string | undefined;
  let ownedTemporaryFile: OwnedFixtureFile | undefined;
  const originalOpenSync = fs.openSync.bind(fs) as (
    path: fs.PathOrFileDescriptor,
    flags?: string | number,
    mode?: fs.Mode,
  ) => number;
  const originalWriteSync = fs.writeSync.bind(fs);
  try {
    t.mock.method(
      fs,
      "openSync",
      ((path: fs.PathOrFileDescriptor, flags?: string | number, mode?: fs.Mode): number => {
        if (
          typeof path === "string" &&
          path.startsWith(join(agentDir, ".review-gate.json.")) &&
          path.endsWith(".tmp") &&
          flags === "wx"
        ) {
          temporaryPath = path;
          const fd = originalOpenSync(path, flags, mode);
          ownedTemporaryFile = ownedFixtureFileFromDescriptor(path, fd);
          return fd;
        }
        return originalOpenSync(path, flags as string | number | undefined, mode as fs.Mode | undefined);
      }) as unknown as typeof fs.openSync,
    );
    t.mock.method(
      fs,
      "writeSync",
      ((fd: number, buffer: Buffer, offset: number, length: number, position: number): number => {
        originalWriteSync(fd, buffer, offset, Math.min(length, 8), position);
        throw Object.assign(new Error("controlled native default write failure"), { code: "EIO" });
      }) as unknown as typeof fs.writeSync,
    );

    const registry = new NativeAgentRegistry({ env: { HOME: join(root, "home") } });
    expectError(() => registry.prepare({ workspace }), "could not initialize absent native review-gate config", "(EIO)");
    assert.ok(temporaryPath !== undefined, "the created temporary pathname was captured");
    assert.equal(fs.existsSync(temporaryPath), false, "the owned failed-write temporary file is cleaned");
    assert.equal(fs.existsSync(primary), false, "a failed write is not published");
  } finally {
    t.mock.restoreAll();
    cleanupNativeTempTestRoot(root, [ownedTemporaryFile]);
  }
});

test("native default concurrent primary creation remains no-clobber", (t) => {
  const root = makeTestRoot("native-primary-race");
  const agentDir = join(root, "home", ".pi", "agent");
  const workspace = join(root, "workspace");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(workspace);
  const primary = join(agentDir, "review-gate.json");
  const concurrentBytes = Buffer.from("{\"enabled\":false,\"owner\":\"concurrent-launch\"}\n", "utf8");
  let concurrentMode: number | undefined;
  let concurrentFile: OwnedFixtureFile | undefined;
  const originalLinkSync = fs.linkSync.bind(fs);
  try {
    t.mock.method(
      fs,
      "linkSync",
      ((existingPath: fs.PathLike, newPath: fs.PathLike): void => {
        if (newPath === primary) {
          writeFileSync(primary, concurrentBytes, { mode: 0o640 });
          concurrentMode = statSync(primary).mode & 0o777;
          concurrentFile = ownedFixtureFileFromPath(primary);
        }
        originalLinkSync(existingPath, newPath);
      }) as unknown as typeof fs.linkSync,
    );

    const registry = new NativeAgentRegistry({ env: { HOME: join(root, "home") } });
    const prepared = registry.prepare({ workspace });
    assert.equal(readFileSync(primary).equals(concurrentBytes), true, "the concurrent primary is preserved byte-for-byte");
    assert.equal(statSync(primary).mode & 0o777, concurrentMode, "the concurrent primary permissions are preserved");
    assert.deepEqual(readdirSync(agentDir), ["review-gate.json"], "the owned losing temporary file is removed");
    prepared.release();
  } finally {
    t.mock.restoreAll();
    cleanupNativeTempTestRoot(root, [concurrentFile]);
  }
});

test("prepare creates a private profile with the byte-exact zero-model default config", (t) => {
  const root = makeTestRoot("created");
  const workspace = join(root, "workspace dir");
  mkdirSync(workspace);
  const before = snapshotTree(workspace);
  try {
    // The state root itself is not pre-created; the module must create its own
    // private subtree without touching unrelated siblings. On win32 the state
    // root hangs under one fresh disposable parent this case creates private at
    // creation through the production exclusive creator (created-protected
    // with an OICI-protected descriptor), so the native run can prove real
    // NTFS privacy for the actual created objects below; the state root and
    // every profile target are still never pre-created, and nothing under
    // test is ever re-ACL'd. POSIX uses the root directly, unchanged.
    const sentinel = join(root, "unrelated sibling.txt");
    writeFileSync(sentinel, "unrelated", "utf8");

    const stateParent = process.platform === "win32"
      ? createWindowsProtectedParent(root, "protected parent")
      : root;
    const stateRoot = join(stateParent, "state root");
    const createRequests = process.platform === "win32"
      ? observePrivateCreateRequests(t, stateRoot)
      : undefined;

    const registry = new ProfileRegistry({ stateRoot });
    const prepared = registry.prepare({ workspace });

    assert.equal(prepared.created, true);
    assert.equal(prepared.workspace, resolve(workspace));
    assert.ok(prepared.agentDir.startsWith(join(stateRoot, "profiles", "session-host-")));

    // Private permissions: the profile directory is 0700, the config 0600.
    const configPath = join(prepared.agentDir, "review-gate.json");
    if (process.platform === "win32") {
      // A Windows stat mode derives only from the host read-only attribute and
      // can never report a 0700 directory or a 0600 file, so the native run
      // proves two separate facts about exactly these objects: their real
      // security descriptors are private — each read from the object itself,
      // never inferred from the protected parent alone — and the creation path
      // made the exact mode requests POSIX would honour. A mode request
      // proves no ACL privacy; the descriptors prove the privacy.
      assert.ok(createRequests !== undefined, "the native run installed the scoped create observer");
      const profilesRoot = join(stateRoot, "profiles");
      assert.deepEqual(
        createRequests.mkdirs,
        [{ path: profilesRoot, options: { recursive: true, mode: 0o700 } }],
        "creating the generated profiles directory requested exactly one mode 0700",
      );
      assert.deepEqual(
        createRequests.mkdtemps,
        [{ prefix: join(profilesRoot, "session-host-") }],
        "the unique profile directory came from exactly one scoped exclusive mkdtemp",
      );
      assert.equal(createRequests.configOpens.length, 1, "exactly one scoped exclusive config create was observed");
      const [configCreate] = createRequests.configOpens;
      assert.equal(configCreate.flags, "wx");
      assert.equal(configCreate.mode, 0o600, "the exclusive config create requested mode 0600");
      const published = lstatSync(configPath, { bigint: true });
      assert.ok(published.isFile() && published.dev !== 0n && published.ino !== 0n);
      assert.deepEqual(
        [published.dev, published.ino],
        [configCreate.dev, configCreate.ino],
        "the published config is the created descriptor's regular file",
      );
      const profileDirectory = lstatSync(prepared.agentDir, { bigint: true });
      assert.ok(profileDirectory.isDirectory() && profileDirectory.dev !== 0n && profileDirectory.ino !== 0n);
      assert.equal(statSync(configPath).mode & 0o777, 0o666, "the host reports the writable config file as 0666");
      assertWindowsPrivateChild(prepared.agentDir, "dir", "the created profile directory");
      assertWindowsPrivateChild(configPath, "file", "the created default config");
    } else {
      assert.equal(statSync(prepared.agentDir).mode & 0o777, 0o700);
      assert.equal(statSync(configPath).mode & 0o777, 0o600);
    }

    // Byte-exact documented native defaults, still enabled.
    assert.equal(readFileSync(configPath, "utf8"), DEFAULT_REVIEW_GATE_CONFIG_JSON);
    const parsed = JSON.parse(readFileSync(configPath, "utf8")) as {
      enabled: boolean;
      review: { activeReviewers: unknown[] };
      externalAgents: Record<string, unknown>;
      execution: { workerResources: Record<string, unknown>; routes: { execute: string[]; research: string[] } };
    };
    assert.equal(parsed.enabled, true);
    assert.deepEqual(parsed.review.activeReviewers, []);
    assert.deepEqual(parsed.externalAgents, {});
    assert.deepEqual(parsed.execution, { workerResources: {}, routes: { execute: [], research: [] } });

    // Only the config is initialized; no settings/keybindings/models/mcp/auth
    // files copied or symlinked, the workspace keeps exactly its prior
    // content (config resolution never depends on the launching cwd), and
    // unrelated siblings of the new state tree are untouched.
    assert.deepEqual(readdirSync(prepared.agentDir), ["review-gate.json"]);
    assertTreesEqual(before, workspace);
    assert.equal(readFileSync(sentinel, "utf8"), "unrelated");

    // Admission is per-instance state: profiles persist after release with
    // their exact object identities and bytes.
    const profileIdentity = lstatSync(prepared.agentDir, { bigint: true });
    const configIdentity = lstatSync(configPath, { bigint: true });
    prepared.release();
    assert.equal(readFileSync(configPath, "utf8"), DEFAULT_REVIEW_GATE_CONFIG_JSON);
    const releasedProfile = lstatSync(prepared.agentDir, { bigint: true });
    const releasedConfig = lstatSync(configPath, { bigint: true });
    assert.deepEqual(
      [releasedProfile.dev, releasedProfile.ino, releasedConfig.dev, releasedConfig.ino],
      [profileIdentity.dev, profileIdentity.ino, configIdentity.dev, configIdentity.ino],
      "release preserves the created profile directory and config object identities",
    );
    if (process.platform === "win32") {
      assertWindowsPrivateChild(prepared.agentDir, "dir", "the profile directory after release");
      assertWindowsPrivateChild(configPath, "file", "the default config after release");
    }
  } finally {
    t.mock.restoreAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("created default config bytes match the standalone launcher's documented defaults", () => {
  // dist-test/tests/session-host-profiles.test.js -> repository root.
  const launcher = require(join(__dirname, "..", "..", "scripts", "pi-review-gate-launcher.cjs")) as {
    DEFAULT_CONFIG_CONTENT: string;
  };
  assert.equal(
    launcher.DEFAULT_CONFIG_CONTENT,
    DEFAULT_REVIEW_GATE_CONFIG_JSON,
    "session-host default config must stay identical to the shared standalone launcher zero-model defaults",
  );
});

test("existing supplied profile is adopted untouched, including unknown fields and auth files", () => {
  const root = makeTestRoot("supplied");
  const workspace = join(root, "workspace");
  const profile = join(root, "profile");
  mkdirSync(workspace);
  mkdirSync(profile);
  try {
    writeConfig(
      profile,
      JSON.stringify({
        enabled: true,
        review: { activeReviewers: [{ source: "external", id: "custom" }] },
        externalAgents: {},
        execution: { workerResources: {}, routes: { execute: ["x"], research: [] } },
        customNativeField: { note: "user-owned", nested: [1, 2] },
      }),
    );
    writeConfig(profile, JSON.stringify({ theme: "dark" }), "settings.json");
    writeConfig(profile, JSON.stringify("sk-do-not-copy-secret"), "auth.json");

    const before = snapshotTree(profile);
    const beforeWorkspace = snapshotTree(workspace);

    const registry = new ProfileRegistry({ stateRoot: join(root, "state") });
    const prepared = registry.prepare({ workspace, profile });

    assert.equal(prepared.created, false);
    assert.equal(prepared.agentDir, resolve(profile));
    assertTreesEqual(before, profile);
    assertTreesEqual(beforeWorkspace, workspace);
    prepared.release();
    assertTreesEqual(before, profile);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("workspace acceptance: tilde expansion, relative paths, and canonical directories", () => {
  const root = makeTestRoot("paths");
  try {
    const workspace = join(root, "a dir space");
    mkdirSync(workspace);
    const profile = join(root, "profile");
    mkdirSync(profile);
    writeConfig(profile, enabledConfig());
    const registry = new ProfileRegistry({ stateRoot: join(root, "state") });

    // Relative path resolves against the process working directory.
    const relativeWorkspace = relative(process.cwd(), workspace);
    const viaRelative = registry.prepare({ workspace: relativeWorkspace });
    assert.equal(viaRelative.workspace, resolve(workspace));
    viaRelative.release();

    // Bare tilde resolves against a synthetic home wholly inside this test root.
    const syntheticHome = join(root, "synthetic-home");
    mkdirSync(syntheticHome);
    const priorHome = process.env.HOME;
    const priorUserProfile = process.env.USERPROFILE;
    try {
      process.env.HOME = syntheticHome;
      process.env.USERPROFILE = syntheticHome;
      const viaTilde = registry.prepare({ workspace: "~" });
      assert.equal(viaTilde.workspace, realpathSync(syntheticHome));
      viaTilde.release();
    } finally {
      if (priorHome === undefined) delete process.env.HOME;
      else process.env.HOME = priorHome;
      if (priorUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = priorUserProfile;
    }

    // A symlinked workspace canonicalizes to its real directory.
    const link = join(root, "workspace-link");
    symlinkSync(workspace, link, directoryLinkType);
    const viaSymlink = registry.prepare({ workspace: link, profile });
    assert.equal(viaSymlink.workspace, resolve(workspace));
    viaSymlink.release();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("workspace and profile rejections before any launch", () => {
  const root = makeTestRoot("rejects");
  const workspace = join(root, "workspace");
  mkdirSync(workspace);
  try {
    const registry = new ProfileRegistry({ stateRoot: join(root, "state") });

    // Missing workspace / not a directory.
    expectError(
      () => registry.prepare({ workspace: join(root, "missing-dir") }),
      "does not exist",
      resolve(root, "missing-dir"),
    );
    const notDirectory = join(root, "not-a-directory.txt");
    writeFileSync(notDirectory, "file, not dir", "utf8");
    expectError(() => registry.prepare({ workspace: notDirectory }), "is not a directory", notDirectory);

    // Missing profile directory.
    expectError(
      () => registry.prepare({ workspace, profile: join(root, "no-such-profile") }),
      "does not exist",
      "no-such-profile",
    );

    // Profile state directory must never be the workspace.
    expectError(
      () => registry.prepare({ workspace, profile: workspace }),
      "must not be the workspace",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("supplied profile requires a local parseable JSON-object review-gate.json", () => {
  const root = makeTestRoot("config-required");
  const workspace = join(root, "workspace");
  mkdirSync(workspace);
  try {
    const registry = new ProfileRegistry({ stateRoot: join(root, "state") });

    const missing = join(root, "missing-config");
    mkdirSync(missing);
    expectError(
      () => registry.prepare({ workspace, profile: missing }),
      join(missing, "review-gate.json"),
      "shared external configuration",
    );

    const malformed = join(root, "malformed-config");
    mkdirSync(malformed);
    writeConfig(malformed, "{ not json");
    expectError(
      () => registry.prepare({ workspace, profile: malformed }),
      join(malformed, "review-gate.json"),
      "does not contain a valid JSON object",
    );

    const isArray = join(root, "array-config");
    mkdirSync(isArray);
    writeConfig(isArray, "[]");
    expectError(
      () => registry.prepare({ workspace, profile: isArray }),
      join(isArray, "review-gate.json"),
      "does not contain a JSON object",
    );

    // A giant config is refused with a path-level diagnostic that does not
    // expose the file's contents.
    const giant = join(root, "giant-config");
    mkdirSync(giant);
    writeConfig(giant, `{"padding":"${"x".repeat(MAX_PROFILE_CONFIG_BYTES + 16)}"}`);
    const error = expectError(
      () => registry.prepare({ workspace, profile: giant }),
      join(giant, "review-gate.json"),
      `${MAX_PROFILE_CONFIG_BYTES}-byte`,
    );
    assert.ok(!error.message.includes("padding"), "diagnostics must not expose config values");
    assert.ok(!error.message.includes("xxxxx"), "diagnostics must not expose config values");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("active profiles reject shared mutable config files via hardlinks and directory aliases", () => {
  const root = makeTestRoot("aliases");
  try {
    const workspaceA = join(root, "workspace-a");
    const workspaceB = join(root, "workspace-b");
    const profileA = join(root, "profile-a");
    mkdirSync(workspaceA);
    mkdirSync(workspaceB);
    mkdirSync(profileA);

    const registry = new ProfileRegistry({ stateRoot: join(root, "state") });
    const configA = writeConfig(profileA, JSON.stringify({ enabled: true, shared: "marker" }));
    writeConfig(profileA, JSON.stringify({ theme: "shared" }), "settings.json");

    const first = registry.prepare({ workspace: workspaceA, profile: profileA });
    assert.equal(first.agentDir, resolve(profileA));

    // Hardlink alias on the review-gate config itself.
    const profileHardlink = join(root, "profile-hardlink");
    mkdirSync(profileHardlink);
    linkSync(configA, join(profileHardlink, "review-gate.json"));
    writeConfig(profileHardlink, JSON.stringify({ theme: "own" }), "settings.json");
    expectError(
      () => registry.prepare({ workspace: workspaceB, profile: profileHardlink }),
      "review-gate.json",
      profileHardlink,
      profileA,
    );

    // The same profile directory twice (via a directory alias) is rejected
    // while active. The alias is a real link — a real NTFS junction on
    // win32, where an unprivileged directory symlink needs a creation
    // privilege the runner account lacks, and the real directory symlink on
    // POSIX — verified through lstat and its exact realpath target before
    // the admission observes it, so no swallowed setup failure can
    // masquerade as a passing refusal.
    const profileAliasLink = join(root, "profile-a-alias");
    symlinkSync(profileA, profileAliasLink, directoryLinkType);
    assert.ok(lstatSync(profileAliasLink).isSymbolicLink(), "the profile alias is a real directory link");
    assert.equal(realpathSync(profileAliasLink), realpathSync(profileA));
    expectError(
      () => registry.prepare({ workspace: workspaceB, profile: profileAliasLink }),
      "already has an active admission",
      profileA,
    );

    first.release();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/**
 * Windows file-symlink capability probe shared by the four file-symlink
 * cases below: each case's real refusal runs only against a real file
 * symlink, which an unprivileged Windows account cannot create. Inside the
 * calling test's fresh owned fixture root, attempt one real regular-file
 * link from a known valid target to an absent, unique link name. Only that
 * creation being refused with EPERM skips the case: the probe calls t.skip
 * and returns true so the test returns immediately; every other error
 * rethrows, and a created probe link must verify as a real symbolic link
 * through lstat with its exact realpath target before the probe is cleaned
 * up. POSIX and a capable Windows host always run the real assertions
 * below.
 */
function probeFileSymlinkCapability(t: TestContext, root: string): boolean {
  if (process.platform !== "win32") {
    return false;
  }
  const probeRoot = join(root, "file-symlink-probe");
  mkdirSync(probeRoot);
  const probeTarget = writeConfig(probeRoot, enabledConfig());
  const probeLink = join(probeRoot, "probe-alias.json");
  try {
    symlinkSync(probeTarget, probeLink, "file");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EPERM") {
      t.skip("the host account cannot create real file symlinks (EPERM)");
      return true;
    }
    throw error;
  }
  assert.ok(lstatSync(probeLink).isSymbolicLink(), "the probe link is a real symbolic link");
  assert.equal(realpathSync(probeLink), realpathSync(probeTarget));
  rmSync(probeRoot, { recursive: true, force: true });
  return false;
}

test("active profiles reject shared mutable config files via file symlinks and reuse the released profile", (t) => {
  const root = makeTestRoot("aliases");
  try {
    if (probeFileSymlinkCapability(t, root)) return;

    const workspaceA = join(root, "workspace-a");
    const workspaceB = join(root, "workspace-b");
    const profileA = join(root, "profile-a");
    mkdirSync(workspaceA);
    mkdirSync(workspaceB);
    mkdirSync(profileA);

    const registry = new ProfileRegistry({ stateRoot: join(root, "state") });
    writeConfig(profileA, JSON.stringify({ enabled: true, shared: "marker" }));
    writeConfig(profileA, JSON.stringify({ theme: "shared" }), "settings.json");

    const first = registry.prepare({ workspace: workspaceA, profile: profileA });
    assert.equal(first.agentDir, resolve(profileA));

    // Symlink alias: settings.json of a second profile points at profile A's.
    const profileSymlink = join(root, "profile-symlink");
    mkdirSync(profileSymlink);
    writeConfig(profileSymlink, enabledConfig());
    symlinkSync(join(profileA, "settings.json"), join(profileSymlink, "settings.json"), "file");
    expectError(
      () => registry.prepare({ workspace: workspaceB, profile: profileSymlink }),
      "settings.json",
      profileSymlink,
      profileA,
    );

    // After release, the same profile directory is reusable and no longer
    // aliases anything, so all previously rejected admissions now pass.
    first.release();
    const reuse = registry.prepare({ workspace: workspaceB, profile: profileSymlink });
    assert.equal(reuse.agentDir, resolve(profileSymlink));
    reuse.release();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("cross-filename aliases are rejected: candidate settings.json against active review-gate.json", (t) => {
  const root = makeTestRoot("cross-alias");
  try {
    if (probeFileSymlinkCapability(t, root)) return;

    const workspaceA = join(root, "workspace-a");
    const workspaceB = join(root, "workspace-b");
    const profileA = join(root, "profile-a");
    mkdirSync(workspaceA);
    mkdirSync(workspaceB);
    mkdirSync(profileA);

    const registry = new ProfileRegistry({ stateRoot: join(root, "state") });
    writeConfig(profileA, enabledConfig());
    const first = registry.prepare({ workspace: workspaceA, profile: profileA });

    // Candidate review-gate.json is its own JSON object, but its settings.json
    // is an alias of profile A's review-gate.json: file names must not defeat
    // the independence check.
    const profileB = join(root, "profile-b");
    mkdirSync(profileB);
    writeConfig(profileB, enabledConfig());
    symlinkSync(join(profileA, "review-gate.json"), join(profileB, "settings.json"), "file");
    expectError(
      () => registry.prepare({ workspace: workspaceB, profile: profileB }),
      "settings.json",
      "review-gate.json",
      profileB,
      profileA,
    );
    first.release();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("identities are refreshed: a settings.json created in an active profile cannot be aliased", (t) => {
  const root = makeTestRoot("late-file");
  try {
    if (probeFileSymlinkCapability(t, root)) return;

    const workspaceA = join(root, "workspace-a");
    const workspaceB = join(root, "workspace-b");
    const profileA = join(root, "profile-a");
    mkdirSync(workspaceA);
    mkdirSync(workspaceB);
    mkdirSync(profileA);

    const registry = new ProfileRegistry({ stateRoot: join(root, "state") });
    writeConfig(profileA, enabledConfig());
    const first = registry.prepare({ workspace: workspaceA, profile: profileA });

    // The optional file appears only after A's admission (Pi may create it
    // while the instance runs).
    const latePath = join(profileA, "settings.json");
    writeConfig(profileA, JSON.stringify({ theme: "late" }), "settings.json");

    // A second profile aliasing that late file must be rejected even though
    // A's cached identity map predates it.
    const profileB = join(root, "profile-b");
    mkdirSync(profileB);
    writeConfig(profileB, enabledConfig());
    symlinkSync(latePath, join(profileB, "settings.json"), "file");
    expectError(
      () => registry.prepare({ workspace: workspaceB, profile: profileB }),
      "settings.json",
      profileB,
      profileA,
    );
    first.release();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("identities are refreshed: an atomically replaced active config file cannot be aliased", (t) => {
  const root = makeTestRoot("replace");
  try {
    if (probeFileSymlinkCapability(t, root)) return;

    const workspaceA = join(root, "workspace-a");
    const workspaceB = join(root, "workspace-b");
    const profileA = join(root, "profile-a");
    mkdirSync(workspaceA);
    mkdirSync(workspaceB);
    mkdirSync(profileA);

    const registry = new ProfileRegistry({ stateRoot: join(root, "state") });
    writeConfig(profileA, enabledConfig());
    const settingsPath = writeConfig(profileA, JSON.stringify({ theme: "before" }), "settings.json");
    const first = registry.prepare({ workspace: workspaceA, profile: profileA });

    // Atomic replacement: a new file is written elsewhere and renamed over
    // the existing settings.json while A is active.
    const replacementPath = join(root, "replacement.json");
    writeFileSync(replacementPath, JSON.stringify({ theme: "after" }), { encoding: "utf8", mode: 0o600 });
    renameSync(replacementPath, settingsPath);

    const profileB = join(root, "profile-b");
    mkdirSync(profileB);
    writeConfig(profileB, enabledConfig());
    symlinkSync(settingsPath, join(profileB, "settings.json"), "file");
    expectError(
      () => registry.prepare({ workspace: workspaceB, profile: profileB }),
      "settings.json",
      profileB,
      profileA,
    );
    first.release();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("state roots are resolved through symlinks before anything is created", () => {
  const root = makeTestRoot("state-symlink");
  try {
    const workspace = join(root, "workspace");
    mkdirSync(workspace);
    const registry = new ProfileRegistry({ stateRoot: join(root, "out-of-tree-state") });

    // A symlinked state root outside the workspace is accepted and canonicalizes.
    const realState = join(root, "real-state");
    mkdirSync(realState);
    symlinkSync(realState, join(root, "out-of-tree-state"), directoryLinkType);
    const prepared = registry.prepare({ workspace });
    assert.ok(prepared.agentDir.startsWith(join(realState, "profiles", "session-host-")));
    assert.ok(statSync(prepared.agentDir).isDirectory());
    prepared.release();

    // A state root resolving INTO the workspace is rejected before anything
    // is created inside the workspace.
    const innerState = join(workspace, "inner-state");
    mkdirSync(innerState);
    symlinkSync(innerState, join(root, "in-workspace-state"), directoryLinkType);
    const beforeWorkspace = snapshotTree(workspace);
    const inWorkspaceRegistry = new ProfileRegistry({ stateRoot: join(root, "in-workspace-state") });
    expectError(
      () => inWorkspaceRegistry.prepare({ workspace }),
      "must never be the workspace",
    );
    assertTreesEqual(beforeWorkspace, workspace);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("workspace children '..state' and '..\\state' stay inside the workspace containment check", () => {
  const root = makeTestRoot("dotdot-state");
  try {
    const workspace = join(root, "workspace");
    mkdirSync(workspace);
    // A child directory whose name starts with ".." is a workspace child, not
    // traversal: generated state rooted there must be rejected. On POSIX a
    // backslash is an ordinary filename character, so "..\\state" is also a
    // (perfectly valid) workspace child.
    const names = process.platform === "win32" ? ["..state"] : ["..state", "..\\state"];
    for (const name of names) {
      const stateRoot = join(workspace, name);
      const beforeWorkspace = snapshotTree(workspace);
      const registry = new ProfileRegistry({ stateRoot });
      expectError(
        () => registry.prepare({ workspace }),
        "must never be the workspace",
        join(stateRoot, "profiles"),
      );
      assertTreesEqual(beforeWorkspace, workspace);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("creation never touches unrelated files when the profiles root cannot be created", () => {
  const root = makeTestRoot("broken-root");
  const workspace = join(root, "workspace");
  mkdirSync(workspace);
  try {
    const sentinel = join(root, "unrelated sentinel.txt");
    writeFileSync(sentinel, "unrelated", "utf8");

    // The state root itself is a regular file: mkdir fails, nothing is created.
    const stateRootFile = join(root, "state-root-not-dir");
    writeFileSync(stateRootFile, "not a directory", "utf8");
    const registryFile = new ProfileRegistry({ stateRoot: stateRootFile });
    expectError(
      () => registryFile.prepare({ workspace }),
      "could not use or create the generated profiles directory",
      stateRootFile,
    );
    assert.equal(readFileSync(sentinel, "utf8"), "unrelated");
    assert.equal(readFileSync(stateRootFile, "utf8"), "not a directory");

    // The profiles root occupies the path as a regular file: creating the
    // generated profiles directory is refused instead of replaced or
    // traversed, and a sentinel sibling inside the state root stays untouched.
    const stateRoot = join(root, "state-root");
    mkdirSync(stateRoot);
    writeFileSync(join(stateRoot, "profiles"), "occupying", "utf8");
    const siblingSentinel = join(stateRoot, "sibling.txt");
    writeFileSync(siblingSentinel, "unrelated", "utf8");
    const registryOccupied = new ProfileRegistry({ stateRoot });
    expectError(
      () => registryOccupied.prepare({ workspace }),
      "could not use or create the generated profiles directory",
      join(stateRoot, "profiles"),
    );
    assert.deepEqual(readdirSync(stateRoot), ["profiles", "sibling.txt"]);
    assert.equal(readFileSync(siblingSentinel, "utf8"), "unrelated");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("generated profiles directory inside the workspace is rejected", () => {
  const root = makeTestRoot("state-in-workspace");
  try {
    const registry = new ProfileRegistry({ stateRoot: root });
    expectError(
      () => registry.prepare({ workspace: root }),
      "must never be the workspace",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("initializeProfileDirectory refuses overwrite and preserves unknown files on failure", (t) => {
  const root = makeTestRoot("init");
  try {
    // Pre-existing config and sentinel: the config is never clobbered and
    // unknown files are preserved (the directory stays when not empty).
    const owned = join(root, "pre-existing");
    mkdirSync(owned);
    writeConfig(owned, `{"enabled":true,"userOwned":"marker"}`);
    writeFileSync(join(owned, "unknown.txt"), "unrelated", "utf8");
    const mode = statSync(join(owned, "review-gate.json")).mode & 0o777;
    expectError(() => initializeProfileDirectory(owned), "could not initialize", owned);
    assert.equal(readFileSync(join(owned, "review-gate.json"), "utf8"), `{"enabled":true,"userOwned":"marker"}`);
    assert.equal(statSync(join(owned, "review-gate.json")).mode & 0o777, mode);
    assert.equal(readFileSync(join(owned, "unknown.txt"), "utf8"), "unrelated");
    assert.ok(statSync(owned).isDirectory());

    // A failed creation in a positively-owned fresh directory (config path
    // occupied by a directory) never force-removes the unknown config path:
    // the sentinel survives and the directory is preserved.
    const occupied = join(root, "occupied");
    mkdirSync(occupied);
    mkdirSync(join(occupied, "review-gate.json"));
    writeFileSync(join(occupied, "unknown.txt"), "unrelated", "utf8");
    expectError(() => initializeProfileDirectory(occupied), "could not initialize", occupied);
    assert.ok(statSync(join(occupied, "review-gate.json")).isDirectory());
    assert.equal(readFileSync(join(occupied, "unknown.txt"), "utf8"), "unrelated");
    assert.ok(statSync(occupied).isDirectory());

    // Success path in a fresh, positively-created mode context.
    const fresh = join(root, "fresh-profile");
    mkdirSync(fresh);
    // #833: on win32 the fresh config reads back 0666 no matter what the
    // create requested, so observe the genuine request for exactly this
    // config pathname and the exclusive open operation behind the mode
    // assertion below.
    const modeRequests = observeModeRequests(
      t,
      (path, flags) => path === join(fresh, "review-gate.json") && flags === "wx",
    );
    initializeProfileDirectory(fresh);
    assert.equal(readFileSync(join(fresh, "review-gate.json"), "utf8"), DEFAULT_REVIEW_GATE_CONFIG_JSON);
    if (process.platform === "win32") {
      assert.equal(modeRequests.opens.length, 1, "the fresh success path performed one scoped exclusive create");
      const [created] = modeRequests.opens;
      assert.equal(created.flags, "wx");
      assert.equal(created.mode, 0o600, "the exclusive create requested mode 0600");
      assert.deepEqual(modeRequests.fchmods, [], "the direct profile create makes no later mode change");
      const createdFile = lstatSync(join(fresh, "review-gate.json"), { bigint: true });
      assert.ok(createdFile.isFile() && createdFile.dev !== 0n && createdFile.ino !== 0n);
      assert.deepEqual(
        [createdFile.dev, createdFile.ino],
        [created.dev, created.ino],
        "the observed descriptor is this exact regular file",
      );
      assert.equal(statSync(join(fresh, "review-gate.json")).mode & 0o777, 0o666, "the host reports the writable fresh config as 0666");
    } else {
      assert.equal(statSync(join(fresh, "review-gate.json")).mode & 0o777, 0o600);
    }
  } finally {
    t.mock.restoreAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("initialization write returning zero bytes fails closed without spinning", (t) => {
  const root = makeTestRoot("zero-write");
  try {
    const profile = join(root, "profile");
    mkdirSync(profile);
    writeFileSync(join(profile, "unknown.txt"), "unrelated", "utf8");
    // #833: on win32 the retained empty config reads back 0666, so observe
    // the genuine exclusive create of exactly this config pathname behind the
    // mode assertion below, before the controlled write failure. Installed
    // after the setup write so setup operations are never captured.
    const modeRequests = observeModeRequests(
      t,
      (path, flags) => path === join(profile, "review-gate.json") && flags === "wx",
    );
    // Controlled production-path zero-write: every writeSync on the open
    // config descriptor returns 0. Without the guard this would spin
    // forever; it must instead report a truthful EIO-like diagnostic and
    // preserve the failed profile without any cleanup.
    t.mock.method(fs, "writeSync", () => 0);
    expectError(
      () => initializeProfileDirectory(profile),
      "EIO",
      "returned 0 bytes",
      "no cleanup was attempted",
      profile,
    );
    // The created-but-empty config stays exactly as the failed write left it:
    // preserved, never removed, and unknown entries are untouched.
    const configStats = fs.statSync(join(profile, "review-gate.json"));
    assert.ok(configStats.isFile());
    if (process.platform === "win32") {
      assert.equal(modeRequests.opens.length, 1, "the zero-write path created the config with exactly one scoped exclusive open");
      const [created] = modeRequests.opens;
      assert.equal(created.flags, "wx");
      assert.equal(created.mode, 0o600, "the retained empty config was created with a 0600 mode request");
      assert.deepEqual(modeRequests.fchmods, [], "the failed write reaches no mode change");
      const retained = lstatSync(join(profile, "review-gate.json"), { bigint: true });
      assert.ok(retained.isFile() && retained.dev !== 0n && retained.ino !== 0n);
      assert.deepEqual(
        [retained.dev, retained.ino],
        [created.dev, created.ino],
        "the observed descriptor is this exact retained empty regular file",
      );
      assert.equal(configStats.mode & 0o777, 0o666, "the host reports the retained writable config as 0666");
    } else {
      assert.equal(configStats.mode & 0o777, 0o600);
    }
    assert.equal(configStats.size, 0);
    assert.equal(readFileSync(join(profile, "unknown.txt"), "utf8"), "unrelated");
  } finally {
    t.mock.restoreAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("initialization failure preserves a concurrently substituted config symlink", (t) => {
  // The substitution below plants a real regular-file symlink, so the shared
  // capability probe decides first: it plants its own fresh owned probe tree
  // and settles here, before this case installs its writeSync mock. Only the
  // exact local Windows EPERM creation refusal registers the deferred skip,
  // so POSIX hosts and every GitHub Actions run reach the genuine
  // substitution, EIO diagnostic, and original-preservation assertions below.
  if (!canCreateTestSymlink(t, "file")) return;
  const root = makeTestRoot("failed-write");
  try {
    const profile = join(root, "profile");
    mkdirSync(profile);
    const config = join(profile, "review-gate.json");
    const original = join(root, "original-config.json");
    writeFileSync(join(profile, "unknown.txt"), "unrelated", "utf8");
    // Controlled production-path write failure: while the initialization
    // call is mid-write, another actor moves the created config away and
    // substitutes the pathname with a symlink to that moved inode.
    t.mock.method(fs, "writeSync", () => {
      renameSync(config, original);
      symlinkSync(original, config, "file");
      throw Object.assign(new Error("controlled write failure"), { code: "EIO" });
    });
    expectError(() => initializeProfileDirectory(profile), "EIO", "no cleanup was attempted", profile);
    // The substituted entry and everything the concurrent actor supplied
    // survives: failed profiles are preserved, never cleaned.
    assert.ok(fs.lstatSync(config).isSymbolicLink());
    assert.equal(fs.readlinkSync(config), original);
    assert.equal(readFileSync(join(profile, "unknown.txt"), "utf8"), "unrelated");
    assert.ok(statSync(original).isFile());
  } finally {
    t.mock.restoreAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("absent optional settings files are fine; release is idempotent and state persists", () => {
  const root = makeTestRoot("release");
  try {
    const workspace = join(root, "workspace");
    mkdirSync(workspace);
    const registry = new ProfileRegistry({ stateRoot: join(root, "state") });
    const first = registry.prepare({ workspace });
    first.release();
    first.release(); // idempotent

    // Re-admission of a created profile as a supplied one works, and the
    // generated files still exist untouched after release.
    const again = registry.prepare({ workspace, profile: first.agentDir });
    assert.equal(again.agentDir, first.agentDir);
    assert.equal(again.created, false);
    // Optional mutable config files beyond review-gate.json are not needed.
    for (const filename of PROFILE_MUTABLE_CONFIG_FILENAMES.slice(1)) {
      assert.ok(!statSync(join(first.agentDir, filename), { throwIfNoEntry: false }));
    }
    assert.equal(readFileSync(join(first.agentDir, "review-gate.json"), "utf8"), DEFAULT_REVIEW_GATE_CONFIG_JSON);
    again.release();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
test("present-but-unusable optional config entries fail closed; truly absent stays fine", (t) => {
  const root = makeTestRoot("unusable-entries");
  try {
    const workspace = join(root, "workspace");
    mkdirSync(workspace);
    const registry = new ProfileRegistry({ stateRoot: join(root, "state") });

    const buildProfile = (name: string): string => {
      const profile = join(root, name);
      mkdirSync(profile);
      writeConfig(profile, enabledConfig());
      return profile;
    };

    if (canCreateTestSymlink(t, "file")) {
      const missingTarget = join(root, "no-such-shared-target");
      // Two dangling settings.json symlinks to the SAME missing target would
      // couple both profiles on first write; admission must already fail for
      // the first one instead of treating the entry as absent.
      const danglingA = buildProfile("dangling-a");
      symlinkSync(missingTarget, join(danglingA, "settings.json"), "file");
      const danglingBeforeA = snapshotTree(danglingA);
      expectError(
        () => registry.prepare({ workspace, profile: danglingA }),
        join(danglingA, "settings.json"),
        "symlink to a missing or unreadable target",
      );
      assertTreesEqual(danglingBeforeA, danglingA);

      const danglingB = buildProfile("dangling-b");
      symlinkSync(missingTarget, join(danglingB, "settings.json"), "file");
      expectError(
        () => registry.prepare({ workspace, profile: danglingB }),
        join(danglingB, "settings.json"),
        "symlink to a missing or unreadable target",
      );

      // Cyclic symlink: present, resolvable by lstat, unusable.
      const cyclic = buildProfile("cyclic");
      symlinkSync(join(cyclic, "settings.json"), join(cyclic, "settings.json"), "file");
      expectError(
        () => registry.prepare({ workspace, profile: cyclic }),
        join(cyclic, "settings.json"),
        "refusing to admit a profile with an unusable config file",
      );
    }

    // Present non-regular optional entry (directory named settings.json).
    const nonRegular = buildProfile("non-regular");
    mkdirSync(join(nonRegular, "settings.json"));
    expectError(
      () => registry.prepare({ workspace, profile: nonRegular }),
      join(nonRegular, "settings.json"),
      "is present but is not a regular file",
    );

    // Unreadable optional entry, exercised in every environment (including
    // as root, where real file modes are ignored) via a controlled fs error
    // on the owned fixture's settings.json pathname.
    {
      const controlled = buildProfile("mock-unreadable");
      const settingsPath = writeConfig(controlled, JSON.stringify({ theme: "owned" }), "settings.json");
      const controlledBefore = snapshotTree(controlled);
      const originalOpenSync = fs.openSync.bind(fs) as (
        path: fs.PathOrFileDescriptor,
        flags?: string | number,
        mode?: fs.Mode,
      ) => number;
      const openMock = t.mock.method(
        fs,
        "openSync",
        ((path: fs.PathOrFileDescriptor, flags?: string | number, mode?: fs.Mode): number => {
          if (path === settingsPath) {
            throw Object.assign(new Error("controlled EACCES"), { code: "EACCES" });
          }
          return originalOpenSync(path, flags as string | number | undefined, mode as fs.Mode | undefined);
        }) as unknown as typeof fs.openSync,
      );
      try {
        expectError(
          () => registry.prepare({ workspace, profile: controlled }),
          settingsPath,
          "(EACCES)",
          "refusing to admit a profile with an unusable config file",
        );
      } finally {
        // Restore before post-prepare assertions: readFileSync routes through
        // the same module-object openSync on current Node, so a still-active
        // mock would corrupt the untouched-input snapshot.
        openMock.mock.restore();
      }
      assertTreesEqual(controlledBefore, controlled);
    }

    // The same rejection via a real permission error. Windows ignores
    // chmod 000 for reads, so there one non-inheriting deny-read ACE on this
    // fresh owned settings.json makes the host itself refuse the open. POSIX
    // strips the mode bits (root ignores them, so that environment is excluded
    // from this variant rather than producing a dishonest negative).
    if (process.platform === "win32") {
      const unreadable = buildProfile("unreadable");
      const settingsPath = writeConfig(unreadable, JSON.stringify({ theme: "owned" }), "settings.json");
      // Taken while still readable, so the comparison after the deny ACE is
      // removed covers the real file bytes.
      const unreadableBefore = snapshotTree(unreadable);
      const denySid = currentNumericSid();
      applyFileReadDeny(settingsPath, denySid);
      try {
        let refusal: unknown;
        try {
          readFileSync(settingsPath);
        } catch (error) {
          refusal = error;
        }
        const code = (refusal as NodeJS.ErrnoException | undefined)?.code;
        assert.ok(
          code === "EACCES" || code === "EPERM",
          `the denied settings.json must genuinely refuse reads, got: ${String(refusal)}`,
        );
        expectError(
          () => registry.prepare({ workspace, profile: unreadable }),
          settingsPath,
          "is present but not a readable regular file",
          `(${code})`,
          "refusing to admit a profile with an unusable config file",
        );
      } finally {
        removeFileReadDeny(settingsPath, denySid);
      }
      assertTreesEqual(unreadableBefore, unreadable);
    } else if (process.getuid?.() !== 0) {
      const unreadable = buildProfile("unreadable");
      writeConfig(unreadable, JSON.stringify({ theme: "owned" }), "settings.json");
      const settingsPath = join(unreadable, "settings.json");
      chmodSync(settingsPath, 0o000);
      const unreadableBefore = snapshotTree(unreadable);
      expectError(
        () => registry.prepare({ workspace, profile: unreadable }),
        settingsPath,
        "not a readable regular file",
      );
      assertTreesEqual(unreadableBefore, unreadable);
    }

    // A valid, independently aliased-but-not-active profile still admits:
    // truly absent optional files remain fine.
    const plain = buildProfile("plain");
    const admitted = registry.prepare({ workspace, profile: plain });
    assert.equal(admitted.agentDir, resolve(plain));
    admitted.release();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("FIFO config pathnames are rejected without blocking via the nonblocking bounded read", (t) => {
  const root = makeTestRoot("fifo");
  try {
    const workspace = join(root, "workspace");
    const profile = join(root, "profile");
    mkdirSync(workspace);
    mkdirSync(profile);
    // The required review-gate.json pathname itself is the FIFO fixture: no
    // regular file is pre-created at that path (mkfifo would fail otherwise).
    // Windows has no FIFO files, and Git's mkfifo only pretends to make one. A
    // folder is what can stand at that pathname there without being a file.
    const windows = process.platform === "win32";
    try {
      if (windows) mkdirSync(join(profile, "review-gate.json"));
      else execFileSync("mkfifo", [join(profile, "review-gate.json")], { stdio: "ignore" });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        // Honest capability skip: no POSIX FIFO creation available here (this
        // is a platform-capability boundary, not a hidden test failure).
        t.skip("mkfifo is not available on this platform");
        return;
      }
      throw error; // fixture problems must fail loudly, never hide as skips
    }

    // Opening a FIFO read-only without O_NONBLOCK would park until a writer
    // appears; the descriptor-based path must reject it immediately and
    // without hanging.
    const registry = new ProfileRegistry({ stateRoot: join(root, "state") });
    expectError(
      () => registry.prepare({ workspace, profile }),
      join(profile, "review-gate.json"),
      "is not a regular file",
    );
    const kept = fs.lstatSync(join(profile, "review-gate.json"));
    assert.ok(windows ? kept.isDirectory() : kept.isFIFO());
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Opt-in workspace creation (issue #493) on the ONE shared workspace resolver.
// ---------------------------------------------------------------------------

test("resolveWorkspaceDirectory creates nested directories only on an exact true, reusing existing ones unchanged", () => {
  const root = makeTestRoot("create-workspace");
  try {
    const nested = join(root, "a dir space", "nested", "deeper");
    assert.equal(resolveWorkspaceDirectory(nested, "workspace", { createWorkspace: true }), realpathSync(nested));
    assert.deepEqual(readdirSync(nested), [], "the created directory is empty");

    const existing = join(root, "existing");
    mkdirSync(existing);
    writeFileSync(join(existing, "keep.txt"), "kept\n", "utf8");
    const before = statSync(existing);
    assert.equal(resolveWorkspaceDirectory(existing, "workspace", { createWorkspace: true }), realpathSync(existing));
    const after = statSync(existing);
    assert.equal(after.ino, before.ino);
    assert.equal(after.mode, before.mode, "no permission change on reuse");
    assert.deepEqual(readdirSync(existing), ["keep.txt"]);

    // Default-off: absence, false, and the legacy resolver never create anything.
    for (const call of [
      () => resolveWorkspaceDirectory(join(root, "off-absent", "x"), "workspace"),
      () => resolveWorkspaceDirectory(join(root, "off-false", "x"), "workspace", { createWorkspace: false }),
      () => resolveExistingDirectory(join(root, "off-legacy", "x"), "workspace"),
    ]) {
      expectError(call, "does not exist or is not accessible (ENOENT)");
    }
    for (const name of ["off-absent", "off-false", "off-legacy"]) {
      assert.equal(fs.existsSync(join(root, name)), false, `${name}: nothing was created`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("resolveWorkspaceDirectory creation keeps the shared tilde, relative, and symlink meanings", () => {
  const root = makeTestRoot("create-workspace-spellings");
  const priorHome = process.env.HOME;
  const priorUserProfile = process.env.USERPROFILE;
  try {
    const relativeTarget = join(root, "relative", "child");
    assert.equal(
      resolveWorkspaceDirectory(relative(process.cwd(), relativeTarget), "workspace", { createWorkspace: true }),
      realpathSync(relativeTarget),
      "a relative spelling is created against the process working directory",
    );
    const home = join(root, "synthetic-home");
    mkdirSync(home);
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    assert.equal(
      resolveWorkspaceDirectory("~/made/by/tilde", "workspace", { createWorkspace: true }),
      realpathSync(join(home, "made", "by", "tilde")),
      "a leading ~/ expands against the home directory before creation",
    );
    const real = join(root, "real");
    mkdirSync(real);
    const link = join(root, "link");
    symlinkSync(real, link, directoryLinkType);
    assert.equal(resolveWorkspaceDirectory(join(link, "inside"), "workspace", { createWorkspace: true }), realpathSync(join(real, "inside")));
  } finally {
    if (priorHome === undefined) delete process.env.HOME;
    else process.env.HOME = priorHome;
    if (priorUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = priorUserProfile;
    rmSync(root, { recursive: true, force: true });
  }
});

test("resolveWorkspaceDirectory creation failures stay on the workspace error path without cleanup or retry", (t) => {
  const root = makeTestRoot("create-workspace-errors");
  try {
    const file = join(root, "regular-file");
    writeFileSync(file, "file\n", "utf8");
    // An existing regular file keeps the ordinary refusal.
    expectError(() => resolveWorkspaceDirectory(file, "workspace", { createWorkspace: true }), "is not a directory", file);
    // A path under a regular file cannot be created (deterministic even as root).
    expectError(
      () => resolveWorkspaceDirectory(join(file, "under"), "workspace", { createWorkspace: true }),
      "could not be created",
      join(file, "under"),
    );
    assert.equal(readFileSync(file, "utf8"), "file\n");

    // A permission refusal for one exact synthetic target, without chmod or root
    // assumptions: the real mkdir is delegated for everything else. This proves the
    // error path, not native OS ACL enforcement.
    const denied = join(root, "denied", "child");
    const originalMkdirSync = fs.mkdirSync.bind(fs) as typeof fs.mkdirSync;
    let deniedCalls = 0;
    t.mock.method(fs, "mkdirSync", ((path: fs.PathLike, options?: fs.MakeDirectoryOptions) => {
      if (path === denied) {
        deniedCalls += 1;
        throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
      }
      return originalMkdirSync(path, options);
    }) as unknown as typeof fs.mkdirSync);
    expectError(() => resolveWorkspaceDirectory(denied, "workspace", { createWorkspace: true }), "could not be created (EACCES)", denied);
    assert.equal(deniedCalls, 1, "exactly one creation attempt, never a retry");
    assert.equal(fs.existsSync(denied), false);
    t.mock.restoreAll();

    // A later failure leaves directories that ordinary recursive creation made.
    const kept = join(root, "kept", "parent");
    const registry = new ProfileRegistry({ stateRoot: join(root, "state") });
    expectError(() => registry.prepare({ workspace: kept, profile: join(root, "no-such-profile"), createWorkspace: true }), "does not exist");
    assert.ok(statSync(kept).isDirectory(), "created directories remain after a later admission failure (no rollback)");
  } finally {
    t.mock.restoreAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("NativeAgentRegistry creates only the opted-in workspace, never a config or agent directory", () => {
  const root = makeTestRoot("create-workspace-native");
  try {
    const home = join(root, "home");
    const agentDir = join(home, ".pi", "agent");
    mkdirSync(agentDir, { recursive: true });
    writeConfig(agentDir, enabledConfig());
    const registry = new NativeAgentRegistry({ env: { HOME: home } });
    const missing = join(root, "missing-workspace", "nested");
    expectError(() => registry.prepare({ workspace: missing }), "does not exist");
    assert.equal(fs.existsSync(join(root, "missing-workspace")), false, "default-off admission creates nothing");
    const prepared = registry.prepare({ workspace: missing, createWorkspace: true });
    assert.equal(prepared.workspace, realpathSync(missing));
    assert.deepEqual(readdirSync(missing), [], "only the empty workspace was created");
    assert.deepEqual(readdirSync(agentDir), ["review-gate.json"], "the agent directory is unchanged");
    prepared.release();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
