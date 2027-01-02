/**
 * Owner contract for shipped skill installation (scripts/shipped-skills.cjs).
 *
 * These tests drive the owner through its injected capabilities with an
 * in-memory marker store and synthetic homes. They cover the decisions the
 * owner makes: when a recorded installation is current, what is checked before
 * the first publication, what each fault leaves behind, and when the prior
 * generic copies and the marker may change.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

interface FileRecord { destination: string; size: string; mtimeNs: string; ino: string }
interface SkillEntry { label: string; path: string }
interface Marker {
  schema: number;
  applicationIdentity: string;
  files: FileRecord[];
  installed: SkillEntry[];
  publishedAt: string;
}
type InstallResult = { ok: boolean; published?: boolean; skills?: SkillEntry[]; error?: string };
interface ShippedSkills {
  ensureShippedSkills(options: Record<string, unknown>): InstallResult;
  migrateGenericSkillFiles(homeDir: string, platform?: string): void;
}
interface PlanEntry { name: string; label: string; files: Array<{ source: string[]; destination: string[] }> }

const requireCjs = createRequire(path.join(process.cwd(), "tests", "contract-skills.test.ts"));
const owner = requireCjs("../scripts/shipped-skills.cjs") as {
  SKILLS_MARKER_NAME: string;
  SKILL_PUBLISH_PLAN: PlanEntry[];
  createShippedSkills(capabilities: Record<string, unknown>): ShippedSkills;
};

const SCHEMA = 7;
const PLANNED = owner.SKILL_PUBLISH_PLAN.flatMap((skill) => skill.files.map((file) => ({
  source: file.source,
  installed: [".agents", "skills", skill.name, ...file.destination],
})));
const LEGACY = [
  ["orchestrator", "SKILL.md"],
  ["orchestrator", "references", "recovery.md"],
  ["research", "SKILL.md"],
];

function write(file: string, content: string | Buffer): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

/** One owner instance over a synthetic package and home, recording every observable step in order. */
function makeFixture(t: TestContext) {
  const root = fs.mkdtempSync(path.join(tmpdir(), "skills-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const packageRoot = path.join(root, "package");
  const homeDir = path.join(root, "home");
  fs.mkdirSync(homeDir);
  const sources = PLANNED.map((file) => path.join(packageRoot, ...file.source));
  const destinations = PLANNED.map((file) => path.join(homeDir, ...file.installed));
  sources.forEach((source, index) => write(source, `packaged ${index}\n`));

  const state = {
    marker: undefined as string | undefined,
    markerFault: false,
    undeletable: undefined as string | undefined,
  };
  const events: string[] = [];
  const notes: string[] = [];
  const skills = owner.createShippedSkills({
    APPLICATION_SCHEMA: SCHEMA,
    applicationStateRoot: (agentDir: string) => `state of ${agentDir}`,
    isPlainObject: (value: unknown) => value !== null && typeof value === "object" && !Array.isArray(value),
    isPositiveIntegerString: (value: unknown) => typeof value === "string" && /^[0-9]{1,20}$/u.test(value),
    isSafeAbsolutePath: (value: unknown) => typeof value === "string" && path.isAbsolute(value),
    joinForPlatform: (platform: string, ...segments: string[]) =>
      (platform === "win32" ? path.win32 : path.posix).join(...segments),
    note: (text: string) => { notes.push(text); },
    removeQuietly: (target: string) => {
      if (target === state.undeletable) return;
      fs.rmSync(target, { force: true });
      events.push(`remove ${path.relative(homeDir, target)}`);
    },
    readMarker: (stateRoot: string, name: string, validate: (value: unknown) => boolean) => {
      assert.equal(stateRoot, "state of agent");
      assert.equal(name, owner.SKILLS_MARKER_NAME);
      const parsed: unknown = state.marker === undefined ? null : JSON.parse(state.marker);
      return parsed !== null && validate(parsed) ? parsed : null;
    },
    writeMarker: (stateRoot: string, name: string, value: unknown) => {
      assert.equal(stateRoot, "state of agent");
      assert.equal(name, owner.SKILLS_MARKER_NAME);
      events.push("marker");
      if (state.markerFault) throw new Error("injected marker failure");
      state.marker = JSON.stringify(value);
    },
  });

  const rename = fs.renameSync;
  t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    assert.equal(path.dirname(String(from)), path.dirname(String(to)), "a file is staged beside its destination");
    rename(from, to);
    events.push(`publish ${path.relative(homeDir, String(to))}`);
  });

  const ensure = (overrides: Record<string, unknown> = {}): InstallResult =>
    skills.ensureShippedSkills({ agentDir: "agent", packageRoot, homeDir, applicationIdentity: "source:a", ...overrides });
  /** The marker as recorded, for inspection or for storing an edited copy. */
  const marker = (): Marker => {
    assert.ok(state.marker !== undefined, "a completed installation is recorded");
    return JSON.parse(state.marker) as Marker;
  };
  const legacy = LEGACY.map((segments) => path.join(homeDir, ".agents", "skills", ...segments));
  const installLegacy = (): void => LEGACY.forEach((segments, index) => write(legacy[index],
    fs.readFileSync(path.join(process.cwd(), "tests", "fixtures", "skill-migration", ...segments))));
  const takeEvents = (): string[] => events.splice(0);
  return { packageRoot, homeDir, sources, destinations, state, notes, skills, ensure, marker, legacy, installLegacy, takeEvents };
}

const published = (index: number): string => `publish ${path.join(...PLANNED[index].installed)}`;
const removed = (index: number): string => `remove ${path.join(".agents", "skills", ...LEGACY[index])}`;
const everyPublication = PLANNED.map((_, index) => published(index));

/** Staged files left anywhere under the home. */
function stagedLeftovers(homeDir: string): string[] {
  return fs.readdirSync(homeDir, { recursive: true }).map(String).filter((name) => name.includes(".skill-publish."));
}

test("a first installation publishes in plan order, then migrates, then records exactly what it installed", (t) => {
  const f = makeFixture(t);
  f.installLegacy();
  const result = f.ensure();

  assert.deepEqual(f.takeEvents(), [...everyPublication, removed(0), removed(1), removed(2), "marker"]);
  assert.equal(result.ok, true);
  assert.equal(result.published, true);
  const marker = f.marker();
  assert.equal(marker.schema, SCHEMA);
  assert.equal(marker.applicationIdentity, "source:a");
  assert.deepEqual(marker.files, f.destinations.map((destination) => {
    const stats = fs.lstatSync(destination, { bigint: true });
    return { destination, size: String(stats.size), mtimeNs: String(stats.mtimeNs), ino: String(stats.ino) };
  }));
  const entries = owner.SKILL_PUBLISH_PLAN.map((skill) => ({
    label: skill.label,
    path: path.join(f.homeDir, ".agents", "skills", skill.name, "SKILL.md"),
  }));
  assert.deepEqual(result.skills, entries);
  assert.deepEqual(marker.installed, entries);
  f.destinations.forEach((destination, index) =>
    assert.equal(fs.readFileSync(destination, "utf8"), `packaged ${index}\n`));
});

test("a current installation needs no packaged source and changes nothing", (t) => {
  const f = makeFixture(t);
  const first = f.ensure();
  f.takeEvents();
  fs.rmSync(f.packageRoot, { recursive: true });
  const recorded = f.state.marker;
  const reads = t.mock.method(fs, "readFileSync");
  const sourceChecks = t.mock.method(fs, "statSync");

  assert.deepEqual(f.ensure({ packageRoot: undefined }), { ok: true, published: false, skills: first.skills });
  assert.equal(reads.mock.callCount(), 0);
  assert.equal(sourceChecks.mock.callCount(), 0);
  assert.deepEqual(f.takeEvents(), []);
  assert.equal(f.state.marker, recorded);
});

const staleMarkers: Array<[string, (marker: Marker) => void]> = [
  ["another schema", (marker) => { marker.schema += 1; }],
  ["another application identity", (marker) => { marker.applicationIdentity = "source:b"; }],
  ["no files", (marker) => { marker.files = []; }],
  ["a missing file", (marker) => { marker.files.pop(); }],
  ["an extra file", (marker) => { marker.files.push(marker.files[0]); }],
  ["files in another order", (marker) => { marker.files.reverse(); }],
  ["a relative destination", (marker) => { marker.files[0].destination = "SKILL.md"; }],
  ["another destination", (marker) => { marker.files[0].destination += ".other"; }],
  ["another size", (marker) => { marker.files[1].size += "1"; }],
  ["another modification time", (marker) => { marker.files[2].mtimeNs = "1"; }],
  ["another inode", (marker) => { marker.files[3].ino = marker.files[3].ino === "1" ? "2" : "1"; }],
  ["a malformed size", (marker) => { marker.files[0].size = "-1"; }],
  ["a malformed modification time", (marker) => { marker.files[0].mtimeNs = ""; }],
  ["a malformed inode", (marker) => { marker.files[0].ino = "x"; }],
];

test("a marker that does not describe this installation is revalidated without rewriting identical files", (t) => {
  const f = makeFixture(t);
  f.ensure();
  f.takeEvents();
  const correct = f.marker();
  for (const [name, edit] of staleMarkers) {
    const stale = structuredClone(correct);
    edit(stale);
    f.state.marker = JSON.stringify(stale);
    assert.equal(f.ensure().published, true, name);
    assert.deepEqual(f.takeEvents(), ["marker"], `${name}: only the record is renewed`);
    assert.deepEqual(f.marker().files, correct.files, name);
    assert.equal(f.ensure().published, false, `${name}: the renewed record is current`);
  }
});

test("a changed or missing installed file republishes only that file", (t) => {
  const f = makeFixture(t);
  f.ensure();
  f.takeEvents();

  fs.writeFileSync(f.destinations[1], "edited by the user\n");
  assert.equal(f.ensure().published, true);
  assert.deepEqual(f.takeEvents(), [published(1), "marker"]);
  fs.rmSync(f.destinations[3]);
  assert.equal(f.ensure().published, true);
  assert.deepEqual(f.takeEvents(), [published(3), "marker"]);
  assert.equal(f.ensure().published, false);
});

test("every packaged source is checked before anything is published", (t) => {
  const f = makeFixture(t);
  f.installLegacy();
  const last = f.sources.length - 1;
  fs.rmSync(f.sources[last]);
  assert.deepEqual(f.ensure(), { ok: false, error: `packaged skill file is missing: ${f.sources[last]}` });

  // A directory is not a packaged file, and the first unusable source is the one reported.
  fs.rmSync(f.sources[1]);
  fs.mkdirSync(f.sources[1]);
  assert.deepEqual(f.ensure(), { ok: false, error: `packaged skill file is missing: ${f.sources[1]}` });

  assert.deepEqual(f.takeEvents(), []);
  assert.equal(f.state.marker, undefined);
  for (const destination of f.destinations) assert.equal(fs.existsSync(path.dirname(destination)), false);
  for (const copy of f.legacy) assert.equal(fs.existsSync(copy), true);
});

test("a blocked publication stops there, and a later run completes the rest", (t) => {
  const f = makeFixture(t);
  f.installLegacy();
  const kept = path.join(f.destinations[2], "user-file");
  write(kept, "keep\n");

  assert.deepEqual(f.ensure(), {
    ok: false,
    error: `could not refresh the shipped skill file at ${f.destinations[2]}; re-run the launcher`,
  });
  assert.deepEqual(f.takeEvents().filter((event) => !event.includes(".skill-publish.")), [published(0), published(1)]);
  assert.match(f.notes.join(""), /exists but is not a replaceable regular file/u);
  assert.equal(fs.readFileSync(kept, "utf8"), "keep\n");
  assert.equal(f.state.marker, undefined, "a partial installation is never recorded");
  for (const copy of f.legacy) assert.equal(fs.existsSync(copy), true, "prior copies survive a partial installation");
  assert.deepEqual(stagedLeftovers(f.homeDir), []);

  fs.rmSync(f.destinations[2], { recursive: true });
  assert.equal(f.ensure().published, true);
  assert.deepEqual(f.takeEvents(),
    [published(2), published(3), published(4), removed(0), removed(1), removed(2), "marker"]);
});

test("a skill directory that cannot be created is reported by path", (t) => {
  const f = makeFixture(t);
  write(path.join(f.homeDir, ".agents"), "user-owned file\n");
  assert.deepEqual(f.ensure(), {
    ok: false,
    error: `could not create the skill directory ${path.dirname(f.destinations[0])} (permission denied?)`,
  });
  assert.equal(f.state.marker, undefined);
});

test("a fault at any publication step keeps the installed bytes and leaves no staged file", async (t) => {
  const steps: Array<["openSync" | "readFileSync" | "chmodSync" | "renameSync", RegExp]> = [
    ["openSync", /could not create a temporary file in /u],
    ["readFileSync", /could not stage .* for publication to /u],
    ["chmodSync", /could not set permissions on the staged skill file/u],
    ["renameSync", /unexpected failure publishing the skill file to .* \(EIO: injected failure\); re-run the launcher/u],
  ];
  for (const [method, message] of steps) {
    await t.test(method, (t) => {
      const f = makeFixture(t);
      f.ensure();
      const recorded = f.state.marker;
      fs.writeFileSync(f.destinations[0], "installed earlier\n");
      const original = fs[method] as (...args: unknown[]) => unknown;
      const fault = t.mock.method(fs, method, (...args: unknown[]) => {
        // Reading the installed file still works; only the publication step fails.
        if (args[0] === f.destinations[0]) return original(...args);
        throw Object.assign(new Error("injected failure"), { code: "EIO" });
      });
      const result = f.ensure();
      fault.mock.restore();

      assert.deepEqual(result, {
        ok: false,
        error: `could not refresh the shipped skill file at ${f.destinations[0]}; re-run the launcher`,
      });
      assert.match(f.notes.join(""), message);
      assert.equal(fs.readFileSync(f.destinations[0], "utf8"), "installed earlier\n");
      assert.deepEqual(stagedLeftovers(f.homeDir), []);
      assert.equal(f.state.marker, recorded);
    });
  }
});

test("a destination that is not a regular file after publication is refused", (t) => {
  const f = makeFixture(t);
  const lstat = fs.lstatSync as (...args: unknown[]) => unknown;
  t.mock.method(fs, "lstatSync", (target: unknown, ...rest: unknown[]) =>
    lstat(target === f.destinations[0] ? f.homeDir : target, ...rest));
  assert.deepEqual(f.ensure(), {
    ok: false,
    error: `the published skill file at ${f.destinations[0]} is not a regular file`,
  });
  assert.deepEqual(f.takeEvents(), [published(0)]);
  assert.equal(f.state.marker, undefined);
});

test("an unwritable marker does not fail the installation, and the next run revalidates it", (t) => {
  const f = makeFixture(t);
  f.state.markerFault = true;
  assert.equal(f.ensure().ok, true);
  assert.deepEqual(f.takeEvents(), [...everyPublication, "marker"]);
  f.state.markerFault = false;
  assert.equal(f.ensure().published, true);
  assert.deepEqual(f.takeEvents(), ["marker"]);
  assert.equal(f.ensure().published, false);
});

test("migration removes only proven copies and keeps the recovery file with a kept orchestrator", (t) => {
  const f = makeFixture(t);
  f.installLegacy();
  fs.appendFileSync(f.legacy[0], "user edit\n");
  f.skills.migrateGenericSkillFiles(f.homeDir);
  assert.deepEqual(f.takeEvents(), [removed(2)]);

  // A proven orchestrator copy that could not be deleted also keeps its recovery file.
  f.installLegacy();
  f.state.undeletable = f.legacy[0];
  f.skills.migrateGenericSkillFiles(f.homeDir);
  assert.deepEqual(f.takeEvents(), [removed(2)]);
  assert.equal(fs.existsSync(f.legacy[1]), true);

  f.state.undeletable = undefined;
  f.skills.migrateGenericSkillFiles(f.homeDir);
  assert.deepEqual(f.takeEvents(), [removed(0), removed(1)]);
  assert.equal(f.notes.length, 4, "each completed removal is reported once");
});

test("the requested platform decides every planned path", (t) => {
  const f = makeFixture(t);
  const packageRoot = path.join(f.packageRoot, "absent");
  for (const [platform, join] of [["win32", path.win32.join], ["linux", path.posix.join]] as const) {
    assert.deepEqual(f.ensure({ platform, packageRoot }), {
      ok: false,
      error: `packaged skill file is missing: ${join(packageRoot, ...PLANNED[0].source)}`,
    });
  }

  // Readiness compares the same platform's destinations; nothing is written to reach this decision.
  const homeDir = "C:\\Users\\synthetic";
  const files = PLANNED.map((file) => ({
    destination: path.win32.join(homeDir, ...file.installed), size: "1", mtimeNs: "2", ino: "3",
  }));
  const validated = owner.createShippedSkills({
    joinForPlatform: (platform: string, ...segments: string[]) =>
      (platform === "win32" ? path.win32 : path.posix).join(...segments),
    readMarker: () => ({ schema: SCHEMA, applicationIdentity: "source:a", files }),
  });
  const checked: unknown[] = [];
  t.mock.method(fs, "lstatSync", (target: unknown) => {
    checked.push(target);
    return { isFile: () => true, isSymbolicLink: () => false, size: 1n, mtimeNs: 2n, ino: 3n };
  });
  const result = validated.ensureShippedSkills({ stateRoot: "state", homeDir, platform: "win32", applicationIdentity: "source:a" });
  assert.equal(result.published, false);
  assert.deepEqual(checked, files.map((file) => file.destination));
  assert.equal(result.skills?.[0].path, "C:\\Users\\synthetic\\.agents\\skills\\pi-review-gate-orchestrator\\SKILL.md");
});
