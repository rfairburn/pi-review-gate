import assert from "node:assert/strict";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { prepareNativeSessionStorage } from "../src/native-session-storage";

function fixture(t: TestContext, base = realpathSync(tmpdir())) {
  const root = mkdtempSync(join(base, "prg-session-directory-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, "workspace");
  mkdirSync(cwd);
  const timestamp = "2026-11-11T11:22:33.456Z";
  const sessionId = "native-session-123";
  const session = (dir: string) => {
    const file = join(dir, `${timestamp.replace(/[:.]/g, "-")}_${sessionId}.jsonl`);
    return {
      identity: { cwd, sessionId, sessionFile: file },
      context: { sessionManager: {
        flushed: false,
        getCwd: () => cwd,
        getSessionId: () => sessionId,
        getSessionFile: () => file,
        getSessionDir: () => dir,
        getHeader: () => ({ type: "session", timestamp, cwd, id: sessionId }),
      } },
    };
  };
  return { root, cwd, session };
}

test("live Pi manager-shaped evidence can prepare missing default or custom storage without creating a transcript", async (t) => {
  const { root, session } = fixture(t);
  for (const dir of [join(root, "agent", "sessions", "--workspace--"), join(root, "custom", "nested", "sessions")]) {
    const { context, identity } = session(dir);
    assert.equal(existsSync(dir), false);
    await prepareNativeSessionStorage(context, identity);
    assert.deepEqual(readdirSync(dir), []);
    if (process.platform !== "win32") assert.equal(statSync(dir).mode & 0o077, 0);
    // An already provisioned host (including 1.7) keeps its existing path
    // and does not need the live proof for fresh creation.
    writeFileSync(identity.sessionFile, "existing transcript");
    const inode = statSync(dir).ino;
    await prepareNativeSessionStorage(undefined, identity);
    assert.equal(statSync(dir).ino, inode);
    assert.deepEqual(readdirSync(dir), [identity.sessionFile.slice(dir.length + 1)]);
  }
});

test("missing storage is not created from an unbound file, directory, or header", async (t) => {
  const { root, session } = fixture(t);
  const dir = join(root, "missing");
  const { context, identity } = session(dir);
  const withManager = (patch: Record<string, unknown>) => ({ sessionManager: { ...context.sessionManager, ...patch } });
  const inheritedFreshness = withManager({});
  delete (inheritedFreshness.sessionManager as { flushed?: boolean }).flushed;
  Object.setPrototypeOf(inheritedFreshness.sessionManager, { flushed: false });
  const getterFreshness = withManager({});
  Object.defineProperty(getterFreshness.sessionManager, "flushed", { get: () => false });
  for (const candidate of [undefined, withManager({ getSessionDir: () => root }), withManager({ getHeader: () => ({}) }),
    withManager({ flushed: undefined }), inheritedFreshness, getterFreshness]) {
    await assert.rejects(prepareNativeSessionStorage(candidate, identity), /could not be prepared safely/);
  }
  const explicitFile = join(dir, "prior.jsonl");
  await assert.rejects(prepareNativeSessionStorage(withManager({ getSessionFile: () => explicitFile }), {
    ...identity, sessionFile: explicitFile,
  }), /could not be prepared safely/);
  assert.equal(existsSync(dir), false);
});

test("a previously loaded native conversation cannot recreate its missing storage", async (t) => {
  const { root, session } = fixture(t);
  const dir = join(root, "moved-conversation");
  const { context, identity } = session(dir);
  for (const entries of [[], [{ type: "message", message: { role: "user", content: "previous conversation" } }]]) {
    const loaded = { sessionManager: { ...context.sessionManager, flushed: true, getEntries: () => entries } };
    await assert.rejects(prepareNativeSessionStorage(loaded, identity), /could not be prepared safely/);
    assert.equal(existsSync(dir), false, "no replacement session directory is created");
    assert.equal(existsSync(`${identity.sessionFile}.pi-review-gate-state.json`), false);
  }
});

test("POSIX refuses an ancestor redirect introduced after the directory was validated", (t) => {
  if (process.platform === "win32") {
    t.skip("POSIX cwd custody; Windows has separate native handle witnesses");
    return;
  }
  const { root } = fixture(t);
  const ancestor = join(root, "ancestor");
  const moved = join(root, "moved");
  const foreign = join(root, "foreign");
  mkdirSync(ancestor);
  mkdirSync(foreign);
  const helper = resolve(__dirname, "../../scripts/native-session-storage-posix.cjs");
  const result = spawnSync(process.execPath, ["-e", `
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    const { prepareInDedicatedChild } = require(process.argv[1]);
    const [ancestor, moved, foreign] = process.argv.slice(2);
    const originalLstat = fs.lstatSync;
    let attempts = 0;
    fs.lstatSync = (name, args) => {
      if (name === 'new') {
        attempts++;
        fs.renameSync(ancestor, moved);
        fs.symlinkSync(foreign, ancestor, 'dir');
      }
      return originalLstat(name, args);
    };
    assert.throws(() => prepareInDedicatedChild(ancestor + '/new'), /could not be prepared safely/);
    assert.equal(attempts, 1);
  `, helper, ancestor, moved, foreign], { encoding: "utf8", timeout: 10_000, env: { NODE_DISABLE_COMPILE_CACHE: "1" } });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readdirSync(foreign), []);
  assert.deepEqual(readdirSync(moved), []);
});

test("POSIX mkdir cannot follow a replaced ancestor even after the last pathname check", (t) => {
  if (process.platform === "win32") {
    t.skip("POSIX cwd custody; Windows has separate native handle witnesses");
    return;
  }
  const { root } = fixture(t);
  const ancestor = join(root, "ancestor");
  const moved = join(root, "moved");
  const foreign = join(root, "foreign");
  mkdirSync(ancestor);
  mkdirSync(foreign);
  const helper = resolve(__dirname, "../../scripts/native-session-storage-posix.cjs");
  const result = spawnSync(process.execPath, ["-e", `
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    const { prepareInDedicatedChild } = require(process.argv[1]);
    const [ancestor, moved, foreign] = process.argv.slice(2);
    const originalMkdir = fs.mkdirSync;
    let attempts = 0;
    fs.mkdirSync = (name, args) => {
      attempts++;
      fs.renameSync(ancestor, moved);
      fs.symlinkSync(foreign, ancestor, 'dir');
      return originalMkdir(name, args);
    };
    assert.throws(() => prepareInDedicatedChild(ancestor + '/new'), /could not be prepared safely/);
    assert.equal(attempts, 1);
  `, helper, ancestor, moved, foreign], { encoding: "utf8", timeout: 10_000, env: { NODE_DISABLE_COMPILE_CACHE: "1" } });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readdirSync(foreign), [], "the redirect never receives the mkdir");
  assert.deepEqual(readdirSync(moved), ["new"], "the syscall remains in the verified parent object");
});

test("preparing missing session storage never creates through a redirect", async (t) => {
  const { root, session } = fixture(t);
  const real = join(root, "real");
  const alias = join(root, "alias");
  mkdirSync(real);
  symlinkSync(real, alias, process.platform === "win32" ? "junction" : "dir");
  const { context, identity } = session(join(alias, "missing"));
  await assert.rejects(prepareNativeSessionStorage(context, identity), /could not be prepared safely/);
  assert.deepEqual(readdirSync(real), []);
  assert.equal(existsSync(dirname(identity.sessionFile)), false);
});

test("fresh Pi storage can be prepared through the macOS system temp alias", async (t) => {
  if (process.platform !== "darwin") {
    t.skip("requires macOS /tmp -> /private/tmp");
    return;
  }
  for (const alias of ["/tmp", "/var/tmp"]) {
    assert.equal(realpathSync(alias), `/private${alias}`);
    const { root, session } = fixture(t, alias);
    const dir = join(root, "sessions");
    const { context, identity } = session(dir);
    await prepareNativeSessionStorage(context, identity);
    assert.equal(realpathSync(dir), `/private${dir}`);
    assert.deepEqual(readdirSync(dir), []);
  }
});

test("real pinned Pi prepares fresh storage and never replaces missing loaded storage", { timeout: 150_000 }, (t) => {
  const agent = process.env.PI_REVIEW_GATE_INSTALLED_AGENT;
  const entry = process.env.PI_REVIEW_GATE_CANDIDATE_ENTRY;
  const exact = process.env.PI_REVIEW_GATE_EXPECT_PI_VERSION;
  if (!agent || !entry || !exact) {
    const message = "set the installed Pi package, exact version and candidate build for native RPC coverage";
    if (process.env.PI_REVIEW_GATE_REQUIRE_PI_HOST === "1") assert.fail(message);
    t.skip(message);
    return;
  }
  const manifest = JSON.parse(readFileSync(join(agent, "package.json"), "utf8")) as {
    name?: string; version?: string; bin?: { pi?: string };
  };
  assert.equal(manifest.name, "@earendil-works/pi-coding-agent");
  assert.equal(manifest.version, exact);
  assert.ok(manifest.bin?.pi, "the installed package must declare its CLI");
  const cli = join(agent, manifest.bin.pi);
  interface RpcEvent {
    type?: string;
    id?: string;
    method?: string;
    message?: string;
    success?: boolean;
    data?: { sessionFile?: string; sessionId?: string };
  }
  for (const kind of ["default", "absolute", "relative"] as const) {
    const { root, cwd, session } = fixture(t);
    const home = join(root, "home");
    const temp = join(root, "tmp");
    const profile = join(root, "agent");
    mkdirSync(home);
    mkdirSync(temp);
    const custom = join("custom", "nested", "sessions");
    const target = kind === "default" ? join(profile, "sessions") : join(cwd, custom);
    assert.equal(existsSync(target), false);
    const start = (options: string[]): RpcEvent[] => {
      const args: string[] = [cli, "--mode", "rpc", "--offline", "--no-extensions", "--no-context-files", ...options, "--extension", entry];
      // Direct Node entry (the Windows command shim has separate coverage).
      // No provider credentials or caller profile are passed to this child.
      const result: SpawnSyncReturns<string> = spawnSync(process.execPath, args, {
        cwd, encoding: "utf8", timeout: 25_000, windowsHide: true,
        env: {
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
          TMPDIR: temp, TMP: temp, TEMP: temp,
          PI_CODING_AGENT_DIR: profile, PI_TELEMETRY: "0", NODE_DISABLE_COMPILE_CACHE: "1",
        },
        input: '{"id":"fresh","type":"get_state"}\n',
      });
      assert.ifError(result.error);
      assert.equal(result.status, 0, `${kind} RPC startup: ${result.stderr}`);
      return result.stdout.trim().split(/\r?\n/u).map((line) => JSON.parse(line) as RpcEvent);
    };
    const events = start(kind === "default" ? [] : ["--session-dir", kind === "relative" ? custom : target]);
    assert.deepEqual(events.filter((event) => event.type === "extension_error"), []);
    const response = events.find((event) => event.id === "fresh");
    assert.equal(response?.success, true);
    const { sessionFile, sessionId } = response.data ?? {};
    assert.ok(sessionFile && sessionId, "the real session must expose a persistent identity");
    const transcript = resolve(cwd, sessionFile);
    assert.equal(kind === "default" ? dirname(dirname(transcript)) : dirname(transcript), target);
    assert.equal(existsSync(transcript), false, "Pi must not persist a transcript without a conversation");
    const saved = JSON.parse(readFileSync(`${transcript}.pi-review-gate-state.json`, "utf8"));
    assert.equal(saved.sessionFile, sessionFile);
    assert.equal(saved.sessionId, sessionId);

    if (kind === "absolute") {
      // Pi has loaded a real transcript before session_start. An earlier
      // extension moves its storage at that boundary, leaving the identity
      // live but exactly the expected parent absent when Review Gate starts.
      const { context, identity } = session(target);
      const moved = join(root, "moved-store");
      const observer = join(root, "move-loaded-storage.cjs");
      const header = { ...context.sessionManager.getHeader(), version: 3 };
      const message = { type: "message", id: "00000001", parentId: null, timestamp: header.timestamp,
        message: { role: "user", content: "previous conversation", timestamp: 0 } };
      writeFileSync(identity.sessionFile, `${JSON.stringify(header)}\n${JSON.stringify(message)}\n`);
      writeFileSync(observer, `module.exports = (pi) => pi.on('session_start', (_event, ctx) => {
        const assert = require('node:assert/strict');
        assert.equal(ctx.sessionManager.getSessionId(), ${JSON.stringify(identity.sessionId)});
        assert.ok(ctx.sessionManager.getEntries().some(e => e.type === 'message'));
        require('node:fs').renameSync(${JSON.stringify(target)}, ${JSON.stringify(moved)});
      });\n`);
      const resumed = start(["--session-dir", target, "--session", identity.sessionFile, "--extension", observer]);
      assert.deepEqual(resumed.filter((event) => event.type === "extension_error"), []);
      assert.ok(resumed.some((event) => event.method === "notify"
        && event.message?.includes("Pi session storage could not be prepared")));
      assert.ok(existsSync(join(moved, identity.sessionFile.slice(target.length + 1))));
      assert.equal(existsSync(target), false, "no replacement directory or sidecar after loading prior state");
    }
  }
});
