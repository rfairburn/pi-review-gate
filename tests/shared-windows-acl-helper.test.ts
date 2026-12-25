/**
 * The reusable permission helper gives the same answers as production (#1182).
 *
 * Several native Windows test files send their permission checks to one
 * PowerShell process (tests/helpers/shared-windows-acl-helper.ts) instead of a
 * new one per check. These cases send the same requests both ways, against real
 * directories, and require identical exit codes and output: for a protected
 * directory, one opened to Everyone, a wrong identity, a missing object and a
 * malformed request, for both permission scripts, awaited and not. The requests
 * that create, protect, consume and remove private files and folders are compared
 * over one identical sequence per route, and the private state folder creator
 * through the folders each route creates.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createPeerStatePermissionPolicy } from "../src/session-host/network/peer-state-permissions";
import {
  inspectPeerStateAcl,
  productionWindowsAclExecutor,
  productionWindowsAclExecutorAsync,
  type WindowsAclExecutor,
} from "../src/session-host/network/peer-state-windows-permissions";
import { shareWindowsAclHelper, sharedAclHelperAnswers, withOneShotAclHelper } from "./helpers/shared-windows-acl-helper";

type Launch = Parameters<WindowsAclExecutor>;
const SKIP = process.platform === "win32" ? false : "the permission helper runs only on Windows";
shareWindowsAclHelper();

test("the reusable permission helper answers exactly as a new process does", { skip: SKIP }, async () => {
  const root = mkdtempSync(join(tmpdir(), "prg-shared-acl-"));
  try {
    const target = join(root, "private");
    mkdirSync(target);
    const facts = lstatSync(target, { bigint: true });
    const identity = { dev: facts.dev, ino: facts.ino };
    const launches: Launch[] = [];
    const recording: WindowsAclExecutor = (...launch) => {
      launches.push(launch);
      return withOneShotAclHelper(() => productionWindowsAclExecutor(...launch));
    };
    const policy = createPeerStatePermissionPolicy({ platform: "win32", windows: { execute: recording } });
    policy.protectCreatedArtifactDirectory!(target, identity);
    policy.assertPrivateArtifactDirectory!(target, identity);
    const artifact = launches.at(-1)!;
    assert.ok(inspectPeerStateAcl(target, { execute: recording }), "the plain script reads the directory");
    const plain = launches.at(-1)!;
    assert.notEqual(artifact[1].at(-1), plain[1].at(-1), "both permission scripts are covered");

    const requests = ([file, args, options]: Launch): [string, Launch][] => {
      const changed = (label: string, input: string): [string, Launch] => {
        assert.notEqual(input, options.input, label);
        return [label, [file, args, { ...options, input }]];
      };
      const request = JSON.parse(options.input) as Record<string, unknown>;
      return [
        ["as sent", [file, args, options]],
        changed("missing object", JSON.stringify({ ...request, path: join(root, "absent") })),
        changed("wrong identity", JSON.stringify({ ...request, artifact: { dev: "1", ino: "12345" } })),
        changed("malformed", "{bad"),
      ];
    };
    const statuses: (number | null)[] = [];
    const compare = async (state: string): Promise<void> => {
      for (const [script, launch] of [["artifact", artifact], ["plain", plain]] as const) {
        for (const [label, sent] of requests(launch)) {
          const expected = withOneShotAclHelper(() => productionWindowsAclExecutor(...sent));
          assert.deepEqual(productionWindowsAclExecutor(...sent), expected, `${state}, ${script}, ${label}`);
          assert.deepEqual(await productionWindowsAclExecutorAsync(...sent), expected, `${state}, ${script}, ${label}, awaited`);
          statuses.push(expected.status);
          if (label === "as sent") {
            assert.equal(expected.status, 0);
            assert.equal(expected.stdout.includes('"S-1-1-0"'), state === "opened", `${state}: Everyone is reported`);
          }
        }
      }
    };
    await compare("private");
    execFileSync("icacls.exe", [target, "/grant", "*S-1-1-0:(R)"], { windowsHide: true, stdio: "ignore" });
    await compare("opened");
    assert.ok(new Set(statuses).size >= 4, `the requests reach different answers: ${statuses}`);
    assert.equal(sharedAclHelperAnswers(), 2 * statuses.length, "every compared request also took the reusable route");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the reusable helper creates, protects, consumes and removes private artifacts as a new process does", { skip: SKIP }, async () => {
  const root = mkdtempSync(join(tmpdir(), "prg-shared-life-"));
  const before = sharedAclHelperAnswers();
  try {
    const sequence = (route: string): { ops: string[]; answers: unknown[] } => {
      const ops: string[] = [];
      const answers: unknown[] = [];
      const home = join(root, route);
      mkdirSync(home);
      const policy = createPeerStatePermissionPolicy({ platform: "win32", windows: { execute: (...launch) => {
        const answer = productionWindowsAclExecutor(...launch);
        ops.push((JSON.parse(launch[2].input) as { op: string }).op);
        // Only the names and native identities of the objects may differ.
        answers.push({ ...answer, stdout: answer.stdout.replaceAll(route, "route")
          .replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, "uuid").replace(/"(dev|ino)":"\d+"/g, '"$1":"id"') });
        return answer;
      } } });
      const identity = (path: string) => { const { dev, ino } = lstatSync(path, { bigint: true }); return { dev, ino }; };
      const artifact = policy.createPrivateArtifactDirectory!(join(home, "artifact-"));
      for (const name of ["consumed.json", "removed.json"]) closeSync(artifact.createPrivateFile(name));
      const consumed = join(artifact.path, "consumed.json");
      const removed = join(artifact.path, "removed.json");
      assert.throws(() => artifact.removeEmpty(), "a folder with files in it is kept");
      assert.equal(policy.consumePrivateArtifactFile!(consumed, artifact, identity(removed)), false, "a wrong identity is refused");
      assert.ok(existsSync(consumed));
      assert.equal(policy.consumePrivateArtifactFile!(consumed, artifact, identity(consumed)), true);
      artifact.removeFile("removed.json", identity(removed));
      assert.deepEqual(readdirSync(artifact.path), []);
      artifact.removeEmpty();
      assert.equal(existsSync(artifact.path), false);
      const folder = join(home, "protected");
      mkdirSync(folder);
      policy.protectCreatedArtifactDirectory!(folder, identity(folder));
      const file = join(folder, "file.json");
      writeFileSync(file, "");
      policy.protectCreatedArtifactFile!(file, identity(file));
      return { ops, answers };
    };
    const production = withOneShotAclHelper(() => sequence("production"));
    assert.equal(sharedAclHelperAnswers(), before, "the first sequence used a new process per check");
    const reused = sequence("reused");
    assert.equal(sharedAclHelperAnswers() - before, reused.ops.length, "the second used the reusable process");
    assert.deepEqual(reused, production);
    assert.deepEqual([...new Set(reused.ops)].sort(), ["consume-file", "create", "create-child", "protect", "remove", "remove-file"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the reusable helper creates the same private state folder as a new process does", { skip: SKIP }, async () => {
  const { createPrivateStateDirectory, createPrivateStateDirectoryAsync } =
    require("../../scripts/session-host-state-directory.cjs") as {
      createPrivateStateDirectory(target: string): { outcome: string };
      createPrivateStateDirectoryAsync(target: string): Promise<{ outcome: string }>;
    };
  const root = mkdtempSync(join(tmpdir(), "prg-shared-create-"));
  const before = sharedAclHelperAnswers();
  try {
    const made = {
      production: withOneShotAclHelper(() => createPrivateStateDirectory(join(root, "production"))),
      shared: createPrivateStateDirectory(join(root, "shared")),
      awaited: await createPrivateStateDirectoryAsync(join(root, "awaited")),
    };
    assert.equal(sharedAclHelperAnswers() - before, 2, "both reusable routes were in use");
    const evidence = (name: string) => withOneShotAclHelper(() => {
      const { evidence, currentSid } = inspectPeerStateAcl(join(root, name)) ?? assert.fail(name);
      return { currentSid, evidence: JSON.parse(JSON.stringify(evidence).replaceAll(name, "folder")) as unknown };
    });
    assert.equal(made.production.outcome, "created-protected");
    for (const name of ["shared", "awaited"] as const) {
      assert.deepEqual(made[name], made.production, name);
      assert.deepEqual(evidence(name), evidence("production"), name);
      assert.equal(createPrivateStateDirectory(join(root, name)).outcome, "existing", name);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the reusable permission helper reports a check that outlives its bound as a killed process, then recovers", { skip: SKIP }, () => {
  let launch: Launch | undefined;
  const inspect = () => inspectPeerStateAcl(tmpdir(), {
    execute: (...sent) => { launch = sent; return productionWindowsAclExecutor(...sent); },
  });
  assert.ok(inspect());
  const [file, args, options] = launch!;
  assert.deepEqual(productionWindowsAclExecutor(file, args, { ...options, timeoutMs: 0 }), { status: null, stdout: "" });
  assert.ok(inspect(), "the next check starts a new helper");
  const short = productionWindowsAclExecutor(file, args, { ...options, maxBufferBytes: 10 });
  assert.equal(short.status, null, "output past the bound is a killed helper, as in production");
  assert.equal(short.stdout.length, 10);
});
