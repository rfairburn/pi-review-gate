import assert from "node:assert/strict";
import { chmod, lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";
import { resolveApplicationCommand } from "../src/application-command";
import { applicationCommandAvailable } from "../src/settings/validation";
import { recordRealFilesystemSpellings } from "./helpers/real-fs-spelling-recorder";
import { canCreateTestSymlink } from "./helpers/test-symlink-capability";

/**
 * The single shared application-command resolver (issue #277) behind both the
 * settings availability probe and the native interactive CLI launch
 * descriptors. These tests pin the discovery semantics the probe already had
 * (explicit path, PATH order, empty entries, PATHEXT, Windows case handling,
 * regular-file + execute evidence) and prove the two entry points agree.
 * Nothing here launches a command: only filesystem evidence is inspected.
 */
async function fixture(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "application-command-")));
  try { await run(directory); }
  finally { await rm(directory, { recursive: true, force: true }); }
}

async function executable(path: string): Promise<void> {
  await writeFile(path, "not invoked\n");
  await chmod(path, 0o755);
}

/**
 * What the resolver actually selected, canonicalized: an anchored hit keeps the
 * caller's spelling with the base prefixed, so identity is compared through the
 * filesystem rather than the string.
 */
async function selected(
  command: string,
  environment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  cwd?: string,
): Promise<string | undefined> {
  const located = await resolveApplicationCommand(command, environment, platform, cwd);
  return located === undefined ? undefined : await realpath(located);
}

test("resolveApplicationCommand returns the exact located file, or nothing at all", async () => {
  await fixture(async (directory) => {
    const command = join(directory, "claude");
    assert.equal(await resolveApplicationCommand(command), undefined);
    await mkdir(command);
    assert.equal(await resolveApplicationCommand(command), undefined);
    await rm(command, { recursive: true });
    await executable(command);
    assert.equal(await resolveApplicationCommand(command), command);
    if (process.platform !== "win32") {
      await chmod(command, 0o644);
      assert.equal(await resolveApplicationCommand(command), undefined);
    }
  });
});

test("PATH discovery keeps first-match order, skips empty entries, and never re-searches for an explicit path", async () => {
  await fixture(async (directory) => {
    const first = join(directory, "bin1");
    const second = join(directory, "bin2");
    await mkdir(first);
    await mkdir(second);
    await executable(join(first, "codex"));
    await executable(join(second, "codex"));
    // Entries are joined with the host PATH delimiter, the one the resolver
    // splits a non-Windows lookup on, so the fixture spells two entries the
    // way the host filesystem carries them.
    assert.equal(await resolveApplicationCommand("codex", { PATH: `${first}${delimiter}${second}` }, "linux"), join(first, "codex"));
    assert.equal(await resolveApplicationCommand("codex", { PATH: `${second}${delimiter}${first}` }, "linux"), join(second, "codex"));
    // An empty PATH entry would mean the current directory: never searched.
    assert.equal(await resolveApplicationCommand("codex", { PATH: "" }, "linux"), undefined);
    // An explicit path is tested exactly as given; PATH is never consulted.
    assert.equal(await resolveApplicationCommand(join(directory, "missing", "codex"), { PATH: first }, "linux"), undefined);
    assert.equal(await resolveApplicationCommand("./codex", { PATH: first }, "linux"), undefined);
  });
});

test("Windows discovery keeps PATHEXT and case-insensitive environment semantics", async () => {
  await fixture(async (directory) => {
    await executable(join(directory, "codex.cmd"));
    await executable(join(directory, "claude.exe"));
    const environment = { PATH: `${join(directory, "missing")};${directory}`, PATHEXT: ".EXE;.CMD" };
    assert.equal(await resolveApplicationCommand("codex", environment, "win32"), join(directory, "codex.cmd"));
    assert.equal(await resolveApplicationCommand("claude", environment, "win32"), join(directory, "claude.exe"));
    assert.equal(await resolveApplicationCommand("codex.cmd", environment, "win32"), join(directory, "codex.cmd"));
    assert.equal(await resolveApplicationCommand("codex", { ...environment, PATHEXT: ".EXE" }, "win32"), undefined);
    assert.equal(await resolveApplicationCommand("codex", { PATH: directory }, "win32"), join(directory, "codex.cmd"));
    assert.equal(await resolveApplicationCommand("codex", { Path: directory, PathExt: ".CMD" }, "win32"), join(directory, "codex.cmd"));
    assert.equal(await resolveApplicationCommand("codex", { PATH: "", Path: directory, PATHEXT: ".CMD" }, "win32"), undefined);
    assert.equal(await resolveApplicationCommand(join(directory, "claude"), environment, "win32"), join(directory, "claude.exe"));
    assert.equal(await resolveApplicationCommand("codex", { PATH: "" }, "win32"), undefined);
  });
});

test("a supplied base directory anchors relative discovery to the run directory", async () => {
  await fixture(async (directory) => {
    // Two workspaces carry the SAME relative spellings. Neither exists beside
    // the calling process, so an anchored hit can only come from the base.
    const first = join(directory, "workspace one");
    const second = join(directory, "workspace two");
    await mkdir(join(first, "bin"), { recursive: true });
    await mkdir(join(second, "bin"), { recursive: true });
    await executable(join(first, "wrapper"));
    await executable(join(second, "wrapper"));
    await executable(join(first, "bin", "claude"));
    await executable(join(second, "bin", "claude"));
    // Unanchored (the settings availability probe) stays exactly as it was.
    assert.equal(await resolveApplicationCommand("./wrapper", {}, "linux"), undefined);
    assert.equal(await resolveApplicationCommand("claude", { PATH: "bin" }, "linux"), undefined);
    // Anchored: each base resolves its own file, exactly as
    // `spawn(command, args, { cwd })` resolves it.
    assert.equal(await selected("./wrapper", {}, "linux", first), join(first, "wrapper"));
    assert.equal(await selected("./wrapper", {}, "linux", second), join(second, "wrapper"));
    assert.equal(await selected("claude", { PATH: "bin" }, "linux", first), join(first, "bin", "claude"));
    assert.equal(await selected("claude", { PATH: "bin" }, "linux", second), join(second, "bin", "claude"));
    // A relative entry keeps its PATH precedence against an absolute one, and
    // anchoring never reorders the search. The two entries are joined with the
    // host PATH delimiter, the one the resolver splits a non-Windows lookup on.
    assert.equal(await selected("claude", { PATH: `bin${delimiter}${join(second, "bin")}` }, "linux", first), join(first, "bin", "claude"));
    assert.equal(await selected("claude", { PATH: `${join(second, "bin")}${delimiter}bin` }, "linux", first), join(second, "bin", "claude"));
    // An absolute spelling is never rewritten by the base, and stays exact.
    assert.equal(await resolveApplicationCommand(join(second, "wrapper"), {}, "linux", first), join(second, "wrapper"));
    assert.equal(await resolveApplicationCommand(join(first, "bin", "claude"), { PATH: "bin" }, "linux", second), join(first, "bin", "claude"));
  });
});

test("anchoring keeps a '..' that belongs to a symlinked directory for the filesystem", async (t) => {
  if (!canCreateTestSymlink(t, "dir")) return;
  await fixture(async (directory) => {
    // workspace/link -> other/subdir, and only `other/` carries a wrapper.
    // On POSIX, `spawn("./link/../wrapper", { cwd: workspace })` therefore
    // reads other/wrapper, because that `..` is subdir's parent, not
    // workspace's. Win32 instead collapses `link/..` lexically to the
    // workspace before following any link (see the win32 branch below), so
    // each host branch states that host's genuine traversal semantics.
    const other = join(directory, "other");
    await mkdir(join(other, "subdir"), { recursive: true });
    await executable(join(other, "wrapper"));
    const workspace = join(directory, "workspace");
    await mkdir(workspace);
    // The link target is an existing directory, so the link is created with
    // the explicit real-symlink "dir" type (never a junction). Node ignores
    // the type on POSIX. On Windows the type makes the link itself resolvable;
    // the host-dependent branch below then asserts that host's genuine
    // traversal semantics rather than one platform's claim on another.
    await symlink(join(other, "subdir"), join(workspace, "link"), "dir");
    // Real symlink identity, and resolution through the link to a unique
    // target inside subdir: this exact file exists only in the link's target.
    await writeFile(join(other, "subdir", "unique-target-inside-subdir"), "the one file inside the link's target directory\n");
    assert.ok((await lstat(join(workspace, "link"))).isSymbolicLink(), "the planted entry is a real symbolic link");
    assert.equal(await realpath(join(workspace, "link")), await realpath(join(other, "subdir")),
      "the link resolves through itself to the exact target directory");
    assert.equal(await readFile(join(workspace, "link", "unique-target-inside-subdir"), "utf8"),
      "the one file inside the link's target directory\n",
      "resolution through the link lands on the unique target inside subdir");
    // Every candidate spelling handed to the real filesystem during the
    // resolutions below is recorded by a call-through that forwards to the
    // real fs.stat and fs.access unmodified and is restored in the finally.
    const observed = recordRealFilesystemSpellings();
    try {
      if (process.platform === "win32") {
        // Win32 path resolution collapses `link/..` lexically — to the link's
        // own parent, the selected workspace — BEFORE it follows any link, so
        // the uncleaned spelling below lands inside the workspace itself. A
        // decoy with its own content waits exactly there; the same-named file
        // that only link-following traversal would reach is a distinct file.
        const decoy = join(workspace, "wrapper");
        await writeFile(decoy, "workspace lexical-parent decoy\n");
        await chmod(decoy, 0o755);
        assert.notEqual(await readFile(join(other, "wrapper"), "utf8"), "workspace lexical-parent decoy\n",
          "the decoy is a distinct file: content read through the spelling can name only one of them");
        // prefixBase's exact joining: the workspace base, one host separator,
        // and the command spelling preserved UNCLEANED.
        const spell = `${workspace}\\./link/../wrapper`;
        assert.equal(await resolveApplicationCommand("./link/../wrapper", {}, "win32", workspace), spell,
          "the resolver hands the real fs the exact uncollapsed spelling, and that spelling genuinely resolves — via Win32's lexical parent of the link — to the selected workspace, never to other/wrapper");
        assert.deepEqual(observed.statPaths.filter((path) => path === spell), [spell],
          "the real fs.stat received exactly this UNCLEANED spelling once");
        assert.deepEqual(observed.accessPaths.filter((path) => path === spell), [spell],
          "the real fs X_OK check received exactly this UNCLEANED spelling once");
        assert.equal(await readFile(spell, "utf8"), "workspace lexical-parent decoy\n",
          "the file the real filesystem opens under that spelling is the workspace decoy, not the same-named file reached through the link");
        // The same spelling with no base supplied stays a miss relative to the
        // host process cwd on this host too.
        assert.equal(await resolveApplicationCommand("./link/../wrapper", {}, "win32"), undefined,
          "with no base the spelling resolves where the calling process is, and nothing is there");
        // PATH construction keeps every component the same way on this host:
        // the `link/..` entry is anchored to the workspace with its `..`
        // intact, and the workspace decoy is what the search lands on.
        await writeFile(join(workspace, "wrapper.cmd"), "workspace lexical-parent decoy for PATH\n");
        await chmod(join(workspace, "wrapper.cmd"), 0o755);
        await writeFile(join(other, "wrapper.cmd"), "reachable only by following the link\n");
        await chmod(join(other, "wrapper.cmd"), 0o755);
        const pathSpell = `${workspace}\\link/..\\wrapper.cmd`;
        assert.equal(await resolveApplicationCommand("wrapper.cmd", { PATH: "link/..", PATHEXT: ".CMD" }, "win32", workspace), pathSpell,
          "the anchored PATH candidate keeps link/.. uncollapsed and lands on the workspace decoy");
        assert.deepEqual(observed.statPaths.filter((path) => path === pathSpell), [pathSpell],
          "the real fs.stat received exactly this uncollapsed PATH spelling once");
        assert.deepEqual(observed.accessPaths.filter((path) => path === pathSpell), [pathSpell],
          "the real fs X_OK check received exactly this uncollapsed PATH spelling once");
        assert.equal(await readFile(pathSpell, "utf8"), "workspace lexical-parent decoy for PATH\n",
          "the PATH search genuinely read the workspace decoy, not the file beside the link target");
      } else {
        // POSIX: the filesystem follows the link before applying `..`, so the
        // uncleaned spelling below reads other/wrapper.
        const posixSpell = `${workspace}/./link/../wrapper`;
        assert.equal(await selected("./link/../wrapper", {}, "linux", workspace), join(other, "wrapper"),
          "a lexical collapse would look for workspace/wrapper instead of the file the spawn runs");
        assert.deepEqual(observed.statPaths.filter((path) => path === posixSpell), [posixSpell],
          "the real fs.stat received exactly this UNCLEANED spelling once");
        assert.deepEqual(observed.accessPaths.filter((path) => path === posixSpell), [posixSpell],
          "the real fs X_OK check received exactly this UNCLEANED spelling once");
        // The same spelling resolves exactly as before with no base supplied.
        assert.equal(await resolveApplicationCommand("./link/../wrapper", {}, "linux"), undefined);
        // PATH construction preserves the symlink-dependent parent too. The decoy
        // below would be selected if the relative PATH entry were joined (and its
        // `..` collapsed) before the base was applied.
        await executable(join(workspace, "wrapper"));
        const posixPathSpell = `${workspace}/link/../wrapper`;
        assert.equal(await selected("wrapper", { PATH: "link/.." }, "linux", workspace), join(other, "wrapper"));
        assert.deepEqual(observed.statPaths.filter((path) => path === posixPathSpell), [posixPathSpell],
          "the real fs.stat received exactly this uncollapsed PATH spelling once");
        assert.deepEqual(observed.accessPaths.filter((path) => path === posixPathSpell), [posixPathSpell],
          "the real fs X_OK check received exactly this uncollapsed PATH spelling once");
      }
      // Without a base the historical joined construction stays in force.
      assert.equal(await resolveApplicationCommand("wrapper", { PATH: "link/.." }, "linux"), undefined);
      // A relative PATH entry is prefixed the same component-preserving way, and a
      // base with a trailing separator still contributes exactly one separator.
      await mkdir(join(workspace, "bin"));
      await executable(join(workspace, "bin", "claude"));
      assert.equal(await selected("claude", { PATH: "bin" }, "linux", workspace), join(workspace, "bin", "claude"));
      assert.equal(await selected("claude", { PATH: "bin" }, "linux", `${workspace}/`), join(workspace, "bin", "claude"));
    } finally {
      observed.restore();
    }
  });
});

test("the base directory anchors Windows relative discovery without rewriting absolute spellings", async () => {
  await fixture(async (directory) => {
    const workspace = join(directory, "workspace");
    await mkdir(join(workspace, "bin"), { recursive: true });
    await executable(join(workspace, "codex.cmd"));
    await executable(join(workspace, "bin", "claude.cmd"));
    assert.equal(await selected("./codex", {}, "win32", workspace), join(workspace, "codex.cmd"));
    assert.equal(await selected("claude", { PATH: "bin", PATHEXT: ".CMD" }, "win32", workspace), join(workspace, "bin", "claude.cmd"));
    if (process.platform === "win32") {
      // On the host that owns the Windows path convention, a drive-qualified
      // request is genuinely absolute, so it is tested exactly as given and
      // nothing is hardcoded to a system volume: the requested file is an
      // owned absolute path under this fixture root, outside the run
      // directory, and the same basename waits in that run directory and on
      // PATH as a decoy that a lookup may never consult.
      const outside = join(directory, "outside the workspace");
      await mkdir(outside, { recursive: true });
      const exact = join(outside, "codex.cmd");
      await executable(exact);
      const environment = { PATH: workspace, PATHEXT: ".CMD" };
      assert.equal(await resolveApplicationCommand(exact, environment, "win32", workspace), exact,
        "an absolute request is returned exactly, never re-searched against the run directory or PATH");
      // Remove only that exact file. The run-directory and PATH decoy are
      // still in place, and the answer is still nothing: the miss does not
      // fall through to a lower-priority search.
      await rm(exact);
      assert.equal(await resolveApplicationCommand(exact, environment, "win32", workspace), undefined,
        "an absent absolute request must not fall through to the run-directory or PATH decoy");
      // Control: that decoy is a real selectable candidate for the bare name,
      // so the miss above is the absolute-request rule at work, not a fixture
      // whose search path leads nowhere.
      assert.equal(await resolveApplicationCommand("codex", environment, "win32", workspace), join(workspace, "codex.cmd"));
    } else {
      // A drive-qualified command is absolute in the Windows convention, so the
      // base never prefixes it: the decoy file whose literal POSIX name is that
      // drive spelling stays unreachable.
      await executable(join(workspace, "C:\\codex"));
      assert.equal(await resolveApplicationCommand("C:\\codex", {}, "win32", workspace), undefined);
    }
  });
});

test("the settings availability probe and the shared resolver never disagree", async () => {
  await fixture(async (directory) => {
    const bin = join(directory, "bin");
    await mkdir(bin);
    await executable(join(bin, "claude"));
    await writeFile(join(bin, "codex"), "not executable\n");
    await chmod(join(bin, "codex"), 0o644);
    const cases: Array<[string, NodeJS.ProcessEnv, NodeJS.Platform]> = [
      ["claude", { PATH: bin }, "darwin"],
      ["codex", { PATH: bin }, "darwin"],
      ["nothing", { PATH: bin }, "darwin"],
      ["codex", { PATH: bin }, "win32"],
      ["claude", { PATH: `${join(directory, "missing")};${bin}`, PATHEXT: ".EXE;.CMD" }, "win32"],
      [join(bin, "claude"), {}, "linux"],
      [join(bin, "codex"), {}, "linux"],
    ];
    for (const [command, environment, platform] of cases) {
      const located = await resolveApplicationCommand(command, environment, platform);
      assert.equal(await applicationCommandAvailable(command, environment, platform), located !== undefined, `disagreement for ${command}`);
    }
  });
});
