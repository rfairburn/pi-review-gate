import { execFile } from "node:child_process";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

type SavedEntry = { path: string; bytes?: Buffer; mode: number };
const saved = new Map<string, readonly SavedEntry[]>();

/**
 * Build a test repository in the empty folder `dir`, or copy the one that
 * `build` made for the same `key` earlier in this test process.
 *
 * Starting Git is the slowest part of these fixtures. Each copy has its own
 * bytes, with no shared files or objects, and runs one Git command. `build` must
 * depend only on `key`, and must not write absolute paths into the repository.
 */
export async function buildOrCopyRepository(key: string, dir: string, build: () => Promise<unknown>): Promise<void> {
  const empty = (await readdir(dir)).length === 0;
  const entries = saved.get(key);
  if (!empty || entries === undefined) {
    await build();
    if (empty) saved.set(key, await readEntries(dir));
    return;
  }
  for (const { path, bytes, mode } of entries) {
    if (bytes === undefined) await mkdir(join(dir, path));
    else await writeFile(join(dir, path), bytes, { mode });
  }
  // The copied index still describes the first repository's files.
  if (entries.some(({ path }) => path === join(".git", "index"))) {
    await execFileAsync("git", ["update-index", "-q", "--refresh"], { cwd: dir });
  }
}

/** A repository in the empty folder `dir` with one commit holding `files`. */
export async function createCommittedRepository(dir: string, files: Record<string, string>, message = "init"): Promise<void> {
  await buildOrCopyRepository(JSON.stringify([files, message]), dir, async () => {
    const env = { ...process.env, GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@test.com", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@test.com" };
    await execFileAsync("git", ["init", "--quiet"], { cwd: dir, env });
    for (const [name, content] of Object.entries(files)) await writeFile(join(dir, name), content, "utf8");
    await execFileAsync("git", ["add", "."], { cwd: dir, env });
    await execFileAsync("git", ["commit", "--quiet", "-m", message], { cwd: dir, env });
  });
}

async function readEntries(dir: string, prefix = ""): Promise<SavedEntry[]> {
  const entries: SavedEntry[] = [];
  for (const entry of await readdir(join(dir, prefix), { withFileTypes: true })) {
    const path = join(prefix, entry.name);
    if (entry.isDirectory()) entries.push({ path, mode: 0 }, ...await readEntries(dir, path));
    else if (entry.isFile()) {
      const file = join(dir, path);
      entries.push({ path, bytes: await readFile(file), mode: (await stat(file)).mode & 0o777 });
    } else throw new Error(`the test repository holds ${path}, which is neither a plain file nor a folder`);
  }
  return entries;
}
