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
  for (const candidate of [undefined, withManager({ getSessionDir: () => root }), withManager({ getHeader: () => ({}) })]) {
    await assert.rejects(prepareNativeSessionStorage(candidate, identity), /could not be prepared safely/);
  }
  const explicitFile = join(dir, "prior.jsonl");
  await assert.rejects(prepareNativeSessionStorage(withManager({ getSessionFile: () => explicitFile }), {
    ...identity, sessionFile: explicitFile,
  }), /could not be prepared safely/);
  assert.equal(existsSync(dir), false);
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

test("real pinned Pi saves fresh default and custom session state before the first message", { timeout: 120_000 }, (t) => {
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
  for (const kind of ["default", "absolute", "relative"] as const) {
    const { root, cwd } = fixture(t);
    const home = join(root, "home");
    const temp = join(root, "tmp");
    const profile = join(root, "agent");
    mkdirSync(home);
    mkdirSync(temp);
    const custom = join("custom", "nested", "sessions");
    const target = kind === "default" ? join(profile, "sessions") : join(cwd, custom);
    assert.equal(existsSync(target), false);
    const args: string[] = [cli, "--mode", "rpc", "--offline", "--no-extensions", "--no-context-files", "--extension", entry];
    if (kind !== "default") args.push("--session-dir", kind === "relative" ? custom : target);
    // Direct Node entry (the tested Windows command shim has distinct coverage).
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
    const events = result.stdout.trim().split(/\r?\n/u).map((line) => JSON.parse(line) as {
      type?: string; id?: string; success?: boolean; data?: { sessionFile?: string; sessionId?: string };
    });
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
  }
});
