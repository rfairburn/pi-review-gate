import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  HOST_COORDINATION_FILENAME, hostOwnershipPath, openHostState, sessionHostStateDir,
} from "../src/session-host/roster-store";

const { holdAgentDirectory } = require(join(process.cwd(), "scripts/managed-generations.cjs"));

// Both publishers use the same lock. The launcher returns its release handle;
// the host releases the entry internally once it has claimed ownership.
function exercise(t: TestContext, owner: "launcher" | "host", scenario: "fail" | "replace" | "unreadable"): void {
  const agentDir = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), "coord-"));
  t.after(() => fs.rmSync(agentDir, { recursive: true, force: true }));
  const dir = sessionHostStateDir(agentDir);
  fs.mkdirSync(dir, { mode: 0o700 });
  const lock = join(dir, HOST_COORDINATION_FILENAME);
  const backup = join(dir, "original");
  const { openSync, fstatSync, linkSync, lstatSync } = fs;
  const fault = Object.assign(new Error("injected identity failure"), { code: "EIO" });
  let candidateFd: number | undefined;
  let failed = false;
  let linked = false;
  let acquiring = true;
  t.mock.method(fs, "openSync", (...args: Parameters<typeof openSync>) => {
    const fd = openSync(...args);
    if (String(args[0]).startsWith(`${lock}.`)) candidateFd = fd;
    if (args[0] === hostOwnershipPath(agentDir)) acquiring = false;
    return fd;
  });
  t.mock.method(fs, "fstatSync", (...args: Parameters<typeof fstatSync>) => {
    if (scenario === "fail" && !failed && args[0] === candidateFd) {
      failed = true;
      throw fault;
    }
    return fstatSync(...args);
  });
  t.mock.method(fs, "linkSync", (from: fs.PathLike, to: fs.PathLike) => {
    linkSync(from, to);
    if (to !== lock) return;
    linked = true;
    if (scenario === "replace") {
      // Keep the old inode alive. A same-pid replacement with identical bytes
      // must not become the identity used by this acquisition's release.
      fs.renameSync(lock, backup);
      fs.copyFileSync(backup, lock, fs.constants.COPYFILE_EXCL);
    }
  });
  t.mock.method(fs, "lstatSync", (...args: Parameters<typeof lstatSync>) => {
    if (scenario === "unreadable" && linked && acquiring && args[0] === lock) throw fault;
    return lstatSync(...args);
  });

  if (owner === "launcher") {
    const lease = holdAgentDirectory(agentDir);
    acquiring = false;
    lease?.release();
    assert.equal(Boolean(lease), scenario !== "fail");
  } else {
    const opened = openHostState({ agentDir, hostId: "coordination-test" });
    assert.equal(opened.status, "opened");
    opened.state.release();
  }
  assert.equal(failed, scenario === "fail");
  assert.equal(linked, scenario !== "fail");
  assert.equal(fs.readdirSync(dir).some(name => name.startsWith(`${HOST_COORDINATION_FILENAME}.`)), false);
  if (scenario === "replace") assert.deepEqual(fs.readFileSync(lock), fs.readFileSync(backup));
  else assert.equal(fs.existsSync(lock), false);
}

test("host handoff releases the launcher lock but not an identical replacement", t => {
  for (const replace of [false, true]) {
    const agentDir = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), "handoff-"));
    let opened: ReturnType<typeof openHostState> | undefined;
    const lock = join(sessionHostStateDir(agentDir), HOST_COORDINATION_FILENAME);
    const backup = `${lock}.original`;
    const outer = holdAgentDirectory(agentDir);
    t.after(() => {
      if (opened?.status === "opened") opened.state.release();
      outer?.release();
      fs.rmSync(agentDir, { recursive: true, force: true });
    });
    assert.ok(outer);
    const nested = holdAgentDirectory(agentDir);
    assert.ok(nested);
    nested.release();
    assert.ok(fs.existsSync(lock), "nested release leaves the launcher hold intact");

    // Ownership creation happens after recognition and before handoff release.
    const { openSync } = fs;
    const mock = t.mock.method(fs, "openSync", (...args: Parameters<typeof openSync>) => {
      if (replace && args[0] === hostOwnershipPath(agentDir) && args[1] === "wx") {
        fs.renameSync(lock, backup);
        fs.copyFileSync(backup, lock, fs.constants.COPYFILE_EXCL);
      }
      return openSync(...args);
    });
    opened = openHostState({ agentDir, hostId: "handoff-test" });
    mock.mock.restore();
    assert.equal(opened.status, "opened");
    if (replace) assert.deepEqual(fs.readFileSync(lock), fs.readFileSync(backup));
    else assert.equal(fs.existsSync(lock), false, "ordinary handoff releases the lock");
  }
});

for (const owner of ["launcher", "host"] as const) {
  test(`${owner} publishes no coordination lock when candidate identity is unavailable`, t => exercise(t, owner, "fail"));
  test(`${owner} releases its lock without a post-link identity lookup during acquisition`, t => exercise(t, owner, "unreadable"));
  test(`${owner} leaves an identical replacement coordination record in place`, t => exercise(t, owner, "replace"));
}
