import { constants, lstatSync } from "node:fs";
import { copyFile, mkdir, readFile, readdir } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";

const prepare = require(resolve("scripts/prepare-application.cjs")) as {
  MARKER_NAME: string;
  DDGS_MARKER_NAME: string;
  SKILLS_MARKER_NAME: string;
  SKILL_PUBLISH_PLAN: Array<{
    name: string;
    label: string;
    files: Array<{ destination: string[] }>;
  }>;
  applicationStateRoot(agentDir: string): string;
  buildCacheRoot(agentDir: string): string;
  writeMarker(stateRoot: string, name: string, value: unknown, maxBytes?: number): void;
};

const GENERATION_RECEIPT_NAME = ".pi-review-gate-complete.json";
const MAX_APPLICATION_MARKER_BYTES = 4 * 1024 * 1024;
const REQUIRED_GENERATION_FILES = [
  "package.json",
  "dist/src/index.js",
  "dist/src/session-host/main.js",
  "dist/src/web/cli.js",
];

export type PreparedLauncherStateMode = "application" | "ddgs" | "all";

interface DirectoryIdentity {
  dev: string;
  ino: string;
  mode: string;
}

export interface ApplicationMarker {
  preparedRoot: string;
  buildCacheRoot: string;
  preparedRootIdentity: DirectoryIdentity;
  [key: string]: unknown;
}

export interface PreparedLauncherState {
  current: ApplicationMarker;
  ddgs: Record<string, unknown>;
  skills: Record<string, unknown>;
  receipt: Record<string, unknown>;
  sourceRoot: string;
  home: string;
  generation: string;
}

async function readJson(path: string): Promise<Record<string, unknown>> {
  const value = JSON.parse(await readFile(path, "utf8")) as unknown;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`expected a JSON object in ${path}`);
  }
  return value as Record<string, unknown>;
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function directoryIdentity(path: string): DirectoryIdentity {
  const stats = lstatSync(path, { bigint: true });
  if (!stats.isDirectory() || stats.isSymbolicLink()) {
    throw new Error(`prepared generation is not a real directory: ${path}`);
  }
  return {
    dev: stats.dev.toString(),
    ino: stats.ino.toString(),
    mode: Number(stats.mode & 0o777n).toString(),
  };
}

async function copyRealFile(source: string, destination: string): Promise<void> {
  const sourceStats = lstatSync(source, { bigint: true });
  if (!sourceStats.isFile() || sourceStats.isSymbolicLink()) {
    throw new Error(`prepared generation input is not a regular file: ${source}`);
  }
  await mkdir(dirname(destination), { recursive: true });
  await copyFile(source, destination, constants.COPYFILE_EXCL);
  const destinationStats = lstatSync(destination, { bigint: true });
  if (!destinationStats.isFile() || destinationStats.isSymbolicLink()) {
    throw new Error(`cloned generation output is not a regular file: ${destination}`);
  }
}

async function copyRealTree(source: string, destination: string): Promise<void> {
  const stats = lstatSync(source, { bigint: true });
  if (stats.isSymbolicLink()) throw new Error(`prepared generation contains a symlink: ${source}`);
  if (stats.isDirectory()) {
    await mkdir(destination, { recursive: true });
    for (const entry of await readdir(source, { withFileTypes: true })) {
      await copyRealTree(join(source, entry.name), join(destination, entry.name));
    }
    return;
  }
  if (!stats.isFile()) throw new Error(`prepared generation contains a special file: ${source}`);
  await copyRealFile(source, destination);
}

/** Capture the real prepared generation and its two readiness markers. */
export async function capturePreparedLauncherState(
  fixture: { agentDir: string; home: string },
): Promise<PreparedLauncherState> {
  const stateRoot = prepare.applicationStateRoot(fixture.agentDir);
  const current = await readJson(join(stateRoot, prepare.MARKER_NAME)) as unknown as ApplicationMarker;
  if (typeof current.preparedRoot !== "string" || typeof current.buildCacheRoot !== "string") {
    throw new Error("the prepared application marker is incomplete");
  }
  const ddgs = await readJson(join(stateRoot, prepare.DDGS_MARKER_NAME));
  const skills = await readJson(join(stateRoot, prepare.SKILLS_MARKER_NAME));
  const sourceRoot = current.preparedRoot;
  const receipt = await readJson(join(sourceRoot, GENERATION_RECEIPT_NAME));
  return { current, ddgs, skills, receipt, sourceRoot, home: fixture.home, generation: basename(sourceRoot) };
}

/**
 * Seed a fresh fixture from a real prepared template without copying config,
 * leases, or any test-owned state. The caller chooses which independent
 * readiness markers to reuse; application preparation is still required when
 * only the DDGS marker is selected. Shipped skills are copied only on explicit
 * opt-in, and only for fixtures that are not testing skill publication itself.
 */
export async function seedPreparedLauncherState(
  fixture: { agentDir: string; home: string },
  state: PreparedLauncherState,
  mode: PreparedLauncherStateMode,
  options: { skills?: boolean } = {},
): Promise<void> {
  const stateRoot = prepare.applicationStateRoot(fixture.agentDir);
  await mkdir(stateRoot, { recursive: true, mode: 0o700 });
  let current: ApplicationMarker | undefined;

  if (mode !== "ddgs") {
    const buildRoot = prepare.buildCacheRoot(fixture.agentDir);
    await mkdir(buildRoot, { recursive: true, mode: 0o700 });
    const preparedRoot = join(buildRoot, state.generation);
    // A warm launch needs the real package identity, compiled entry points,
    // completion receipt, and shipped resources. Copy those real files rather
    // than the source-only checkout or a synthetic marker. Cold preparation,
    // completeness, and failure cases never use this seed path.
    await mkdir(preparedRoot, { recursive: true });
    for (const relative of REQUIRED_GENERATION_FILES) {
      await copyRealFile(join(state.sourceRoot, relative), join(preparedRoot, relative));
    }
    await copyRealTree(join(state.sourceRoot, "skills"), join(preparedRoot, "skills"));
    const identity = directoryIdentity(preparedRoot);
    const receipt = cloneJson(state.receipt);
    receipt.rootIdentity = identity;
    prepare.writeMarker(preparedRoot, GENERATION_RECEIPT_NAME, receipt);

    current = cloneJson(state.current);
    current.preparedRoot = preparedRoot;
    current.buildCacheRoot = buildRoot;
    current.preparedRootIdentity = identity;
  }

  if (options.skills === true) {
    if (mode === "ddgs") throw new Error("skills reuse requires the application marker");
    const marker = cloneJson(state.skills);
    const files: Array<Record<string, string>> = [];
    for (const skill of prepare.SKILL_PUBLISH_PLAN) {
      for (const file of skill.files) {
        const relative = join(".agents", "skills", skill.name, ...file.destination);
        const source = join(state.home, relative);
        const destination = join(fixture.home, relative);
        const sourceStats = lstatSync(source, { bigint: true });
        if (!sourceStats.isFile() || sourceStats.isSymbolicLink()) {
          throw new Error(`prepared skill source is not a regular file: ${source}`);
        }
        await mkdir(dirname(destination), { recursive: true });
        await copyFile(source, destination, constants.COPYFILE_EXCL);
        const stats = lstatSync(destination, { bigint: true });
        if (!stats.isFile() || stats.isSymbolicLink()) {
          throw new Error(`cloned skill destination is not a regular file: ${destination}`);
        }
        files.push({
          destination,
          size: stats.size.toString(),
          mtimeNs: stats.mtimeNs.toString(),
          ino: stats.ino.toString(),
        });
      }
    }
    marker.files = files;
    marker.installed = prepare.SKILL_PUBLISH_PLAN.map((skill) => ({
      label: skill.label,
      path: join(fixture.home, ".agents", "skills", skill.name, "SKILL.md"),
    }));
    prepare.writeMarker(stateRoot, prepare.SKILLS_MARKER_NAME, marker);
  }

  if (mode !== "application") {
    prepare.writeMarker(stateRoot, prepare.DDGS_MARKER_NAME, cloneJson(state.ddgs));
  }
  // Publish the application marker last so a partial clone can never look current.
  if (mode !== "ddgs") {
    if (current === undefined) throw new Error("application marker was not cloned");
    prepare.writeMarker(stateRoot, prepare.MARKER_NAME, current, MAX_APPLICATION_MARKER_BYTES);
  }
}
