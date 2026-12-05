import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, type Stats, unlinkSync, writeFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, realpath, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, sep, win32 } from "node:path";
import test from "node:test";
import { normalizeConfig, type ReviewGateConfig } from "../src/config";
import { RUNTIME_ROLE_ENV } from "../src/session-host/launch";
import {
  createNativeCliLauncher,
  scanNativeArgPositions,
  type NativeCliLaunchDescriptor,
  type NativeCodexOwnedLaunchPlan,
} from "../src/session-host/native-cli-launch";
import { NATIVE_HOOK_BOOTSTRAP_ENV, type NativeHookBootstrap } from "../src/session-host/native-hook-protocol";
import { NATIVE_CLAUDE_ATTACH_ROUTE_ARG } from "../src/session-host/native-claude-attach-route-carrier";
import { NATIVE_CLAUDE_ATTACH_ROUTE_DIRNAME } from "../src/session-host/native-claude-attach-routing-store";
import {
  NATIVE_MCP_ARTIFACT_ROOT_PREFIX,
  NATIVE_MCP_SERVER_NAME_PREFIX,
  NATIVE_MCP_SERVER_NAME_SUFFIX_LENGTH,
  isValidNativeMcpServerName,
  prepareNativeMcpLaunch,
  type NativeMcpLaunchOutcome,
  type NativeMcpLaunchPreparationInput,
  type NativeMcpStagingStage,
} from "../src/session-host/native-mcp-launch-prep";
import { encodeNativeMcpBootstrap, encodeNativeMcpStartupCatalog, type NativeMcpBootstrap } from "../src/session-host/native-mcp-protocol";
import { peerStorageRefusalDetail } from "../src/session-host/network/peer-storage-diagnostics";
import {
  NATIVE_MCP_STARTUP_CATALOG_FILE_NAME,
  proveWindowsNativeMcpAncestry,
  readNativeMcpBootstrapFile,
  readNativeMcpStartupCatalogFile,
} from "../src/session-host/native-mcp-relay";
import { createPeerStatePermissionPolicy } from "../src/session-host/network/peer-state-permissions";
import type { PeerStatePermissionPolicy } from "../src/session-host/network/peer-state-permission-policy";
import {
  WINDOWS_LAUNCH_ARTIFACT_LEASE_PREFIX,
  WINDOWS_LAUNCH_ARTIFACT_RELEASE_BLOCKER,
  verifyWindowsLaunchArtifactProof,
  type WindowsLaunchArtifactLease,
} from "../src/session-host/native-windows-launch-artifact-lease";
import { retainedFixtureBase } from "./helpers/scratch-fixture-base";

/**
 * #682 native MCP relay launch preparation. Everything here is synthetic: no
 * provider CLI or relay process runs, no broker is started, no live session is
 * created, and no provider configuration, approval, or credential is read or
 * written. Fixtures and staged artifacts live under the system temporary
 * directory only.
 *
 * Conflict evidence is split deliberately: the tests below prove the refusals
 * this module can actually observe (operator argv in real option position,
 * including an entry naming the selected host server). A same-name server
 * configured only in another provider layer is accepted residual risk, never
 * read here, and therefore never asserted as detected.
 *
 * Windows policy map — which cases pay the real trusted DACL helper, and which
 * do not. Proving a Windows DACL costs a trusted PowerShell round trip per
 * checked entry, so the `permissions` seam `prepareNativeMcpLaunch` already
 * exposes is used in the cases whose assertion is not the DACL. Every case runs
 * the same production code on the same real filesystem, with the same title and
 * the same assertions on both platforms; POSIX never consults a Windows policy,
 * so the seam is inert there.
 *
 * PRODUCTION policy — the native Windows ACL evidence, and the only cases whose
 * staged artifacts really carry a private DACL:
 *   - "Claude preparation stages one private bootstrap ..." (positive private
 *     staging and the per-entry DACL assertions for the Claude route);
 *   - "owned Codex preparation emits one -c mcp_servers override ..." (the same
 *     for the owned Codex route);
 *   - "the staged bootstrap satisfies the landed relay reader contract ..." and
 *     "missing or relative relay entry points ..." (real staging read back by
 *     the unseamed production relay reader, junction parent included);
 *   - "the launcher arms Claude and owned Codex with the same host name ..."
 *     (the real launcher through real staging for both providers);
 *   - "Windows staging refuses missing entry points or an unprovable parent
 *     ..." and "a Windows launch whose artifact parent cannot be proven ..."
 *     (the real policy refusing a missing or unprovable parent, and an existing
 *     owned parent whose real DACL it refuses as unsafe);
 *   - and the single `config-protected` point of the rollback matrix, which is
 *     the one rollback that must remove a just-protected file whose handle is
 *     still open next to an already-written private bootstrap under a real
 *     private DACL.
 *
 * SYNTHETIC recording policy (see {@link SyntheticWindowsPolicy}) — argv wiring,
 * scan classification, staging order, rollback, artifact identity, and cleanup:
 *   "operator MCP flags in real option position ...", "an omitted MCP option
 *   preserves every launch exactly ...", "a non-strict operator --mcp-config is
 *   joined ...", "owned Codex places the override on the backend render only
 *   ...", "both providers stage the same supplied host server name ...", "an
 *   operator argv entry that names the selected host server declines ...",
 *   "cleanup removes only the exact inodes ...", "a failure at any staging point
 *   rolls back every created entry ..." (every point except the Windows
 *   `config-protected` one), "an unlinked-then-recreated bootstrap ...", "a
 *   cleanup lookup that fails ...", "a staging failure whose rollback
 *   cannot remove ...", and "an artifact whose identity could never be read
 *   ...". Those cases still run the real launcher, the real staging, rollback,
 *   and cleanup code against the real filesystem; they claim no ACL fact, and a
 *   synthetic-staged artifact can never pass the production reader or
 *   `assertWindowsPrivate`.
 *
 * The same native Windows path is also accepted end to end, with no seam, in
 * ./session-host-native-mcp-windows-relay.test.ts (production staging, a real
 * relay subprocess consuming the bootstrap, replay and private-ACL refusals,
 * cleanup). Nothing here replaces that evidence with a weaker one.
 */

/**
 * The stable host-wide server name a trusted owner supplies: generated once per
 * host and persisted by the host (synthetic value here). Never per launch.
 */
const HOST_SERVER_NAME = `${NATIVE_MCP_SERVER_NAME_PREFIX}${"0123456789abcdef".repeat(2)}`;

const INSTANCE_ID = "33333333-3333-4333-8333-333333333333";
const GENERATION = "44444444-4444-4444-8444-444444444444";
const MCP_TOKEN = "f0e1d2c3b4a5968778695a4b3c2d1e0ff0e1d2c3b4a5968778695a4b3c2d1e0f";
const HOOK_TOKEN = "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90";
const DIGEST = "b".repeat(64);
const OWNED_CONTROL = ["app-server", "--listen", "ws://127.0.0.1:0", "--ws-auth", "capability-token", "--ws-token-sha256", DIGEST];
const OWNED_TUI_CONNECTION = {
  args: ["--remote", "ws://127.0.0.1:4567", "--remote-auth-token-env", "PRG_SYNTHETIC_REMOTE_TOKEN"],
  env: { PATH: "/usr/bin", PRG_SYNTHETIC_REMOTE_TOKEN: "synthetic" },
};

function mcpBootstrapFor(backend: "claude" | "codex"): NativeMcpBootstrap {
  return {
    version: 1,
    type: "native_mcp_bootstrap",
    socketPath: "/tmp/prg-synthetic-status-broker.sock",
    generation: GENERATION,
    instanceId: INSTANCE_ID,
    backend,
    token: MCP_TOKEN,
  };
}

function hookBootstrapFor(backend: "claude" | "codex"): NativeHookBootstrap {
  return {
    version: 1,
    socketPath: "/tmp/prg-synthetic-status-broker.sock",
    generation: GENERATION,
    instanceId: INSTANCE_ID,
    backend,
    token: HOOK_TOKEN,
  };
}

// The full runner shares its TMPDIR across test-file processes. Count only
// this file's default launch artifacts, never another file's live leases.
const hostTemp = tmpdir();
const tempVariables = ["TMPDIR", "TEMP", "TMP"] as const;
const savedTemp = tempVariables.map((key) => process.env[key]);
let fileTemp: string | undefined;

/**
 * Native Windows runs exercise the real Windows staging backend: the win32
 * descriptors, the existing trusted DACL policy, and native executables. The
 * POSIX protection walk needs a numeric uid that Windows does not have, so a
 * simulated POSIX preparation can only (correctly) decline there.
 */
const WINDOWS = process.platform === "win32";
const PLATFORM: "linux" | "win32" = WINDOWS ? "win32" : "linux";
const POSIX_ONLY = WINDOWS ? "POSIX mode bits and uid ownership have no Windows equivalent; the DACL counterpart runs instead" : false;
/** The trusted host value Windows staging carries as the relay's one environment entry. */
const WINDOWS_PS_MODULE_PATH = "C:\\Fixture Windows\\Modules;C:\\Fixture Windows\\System32\\Modules";
const WINDOWS_HOST_ENVIRONMENT: NodeJS.ProcessEnv = { PSModulePath: WINDOWS_PS_MODULE_PATH };
const windowsPolicy = WINDOWS ? createPeerStatePermissionPolicy({ platform: "win32" }) : undefined;

/**
 * Windows staging needs a parent the production ancestry rule proves. A host
 * temporary directory may grant Modify to other principals (and is then
 * correctly refused), so this file owns one uniquely named disposable tree
 * directly under the trusted host's LOCALAPPDATA. Only directories this file
 * creates there receive a private DACL, through the existing policy; nothing
 * pre-existing is changed, and the exact tree (by identity) is removed after
 * the file. An unprovable base fails the file instead of skipping it.
 */
let windowsTree: { path: string; dev: bigint; ino: bigint } | undefined;
/** The default `artifactParent` every Windows preparation in this file uses. */
let windowsDefaultParent: string | undefined;

function requireWindowsPolicy() {
  if (windowsPolicy === undefined) throw new Error("the Windows permission policy exists only on Windows");
  return windowsPolicy;
}

type PolicyMethod = keyof PeerStatePermissionPolicy;

/**
 * The one substitution the cases below make on Windows: a recording stand-in for
 * the trusted DACL helper, passed through the `permissions` seam
 * `prepareNativeMcpLaunch` already exposes (test seam only — production passes
 * nothing and uses the real policy).
 *
 * A case uses it only when the DACL is not what that case asserts: argv wiring,
 * scan classification, staging order, rollback, artifact identity, and cleanup.
 * Those cases still run the real launcher, the real staging, rollback, and
 * cleanup code, on the real filesystem, under this file's owned disposable tree
 * — only the ACL proof is substituted, so they stop paying a fresh trusted
 * PowerShell round trip for every created entry.
 *
 * What the record proves: production reached the policy, in order, naming each
 * entry it had just created, and each such entry really existed on disk as the
 * empty object of the expected kind inside this file's owned tree.
 *
 * What it can never prove: any DACL, owner, or privacy fact. It installs
 * nothing, refuses to protect anything outside the owned tree, and the
 * privacy-certifying methods (`assertPrivateDirectory`, `assertPrivateFile`,
 * `assertProtectedExecutable`) refuse outright — so a synthetic-staged artifact
 * can never be presented as native ACL evidence: `assertWindowsPrivate` and the
 * unseamed production `readNativeMcpBootstrapFile` both fail on it, loudly.
 * Nothing is cached between cases: each case builds its own instance.
 */
class SyntheticWindowsPolicy implements PeerStatePermissionPolicy {
  readonly #label: string;
  readonly #calls: { readonly method: PolicyMethod; readonly path: string }[] = [];

  constructor(label: string) {
    this.#label = label;
  }

  /** `[method, path]` for every recorded call naming `directory` or anything below it. */
  stepsUnder(directory: string): Array<[PolicyMethod, string]> {
    return this.#calls
      .filter((call) => call.path === directory || call.path.startsWith(`${directory}${sep}`))
      .map((call) => [call.method, call.path]);
  }

  /** Forget what was recorded so far, so a case sees only its own staging. */
  reset(): void {
    this.#calls.length = 0;
  }

  assertOwnerControlledDirectory(path: string): void {
    this.#observe("assertOwnerControlledDirectory", path, "dir");
  }

  assertReplacementProtectedAncestor(path: string): void {
    this.#observe("assertReplacementProtectedAncestor", path, "dir");
  }

  protectCreatedDirectory(path: string): void {
    this.#observe("protectCreatedDirectory", path, "dir", { owned: true, empty: true });
  }

  protectCreatedFile(path: string): void {
    this.#observe("protectCreatedFile", path, "file", { owned: true, empty: true });
  }

  assertPrivateDirectory(path: string): never {
    throw this.#refusal("assertPrivateDirectory", path, "this policy proves no DACL, so it certifies no privacy");
  }

  assertPrivateFile(path: string): never {
    throw this.#refusal("assertPrivateFile", path, "this policy proves no DACL, so it certifies no privacy");
  }

  assertProtectedExecutable(path: string): never {
    throw this.#refusal("assertProtectedExecutable", path, "this policy proves no DACL, so it certifies no privacy");
  }

  #refusal(method: PolicyMethod, path: string, why: string): Error {
    return new Error(`synthetic Windows policy (${this.#label}) refused ${method} on ${path}: ${why}`);
  }

  /**
   * Record the proof and verify only what a real filesystem observation can
   * verify here: the path names a real object of the expected kind (and, for a
   * protect, the empty object the caller claims, inside this file's owned tree).
   */
  #observe(
    method: PolicyMethod,
    path: string,
    kind: "dir" | "file",
    options: { owned?: boolean; empty?: boolean } = {},
  ): void {
    let observed: Stats;
    try {
      observed = lstatSync(path);
    } catch {
      throw this.#refusal(method, path, "it is not an object this process can observe");
    }
    if (observed.isSymbolicLink() || (kind === "dir" ? !observed.isDirectory() : !observed.isFile())) {
      throw this.#refusal(method, path, `it is not a real ${kind === "dir" ? "directory" : "regular file"}`);
    }
    if (options.owned === true) {
      const tree = windowsTree;
      if (tree === undefined || !(path === tree.path || path.startsWith(`${tree.path}${sep}`))) {
        throw this.#refusal(method, path, "it is outside this file's owned disposable fixture tree");
      }
    }
    if (options.empty === true) {
      const used = kind === "dir" ? readdirSync(path).length !== 0 : observed.size !== 0;
      if (used) throw this.#refusal(method, path, "it is not the empty created object the caller claims");
    }
    this.#calls.push({ method, path });
  }
}

/**
 * A fresh recording synthetic policy for one case. POSIX never consults a
 * Windows policy, so the instance is simply unused there and the case runs
 * exactly as it does today.
 */
function syntheticWindowsPolicy(label: string): SyntheticWindowsPolicy {
  return new SyntheticWindowsPolicy(label);
}

/**
 * Create a directory and, on Windows, give it (and only it) a private DACL
 * through the existing policy — unless the case runs on the synthetic policy and
 * claims no DACL evidence anywhere, in which case this stays an ordinary 0700
 * directory in the owned tree and pays no real protection at all. POSIX is
 * identical either way (the mode is the whole proof there).
 */
async function protectedDirectory(path: string, syntheticAcl?: SyntheticWindowsPolicy): Promise<string> {
  await mkdir(path, { mode: 0o700 });
  if (WINDOWS && syntheticAcl === undefined) requireWindowsPolicy().protectCreatedDirectory(path);
  return path;
}

test.before(async () => {
  fileTemp = await mkdtemp(join(hostTemp, "native-mcp-prep-file-"));
  for (const key of tempVariables) process.env[key] = fileTemp;
  if (!WINDOWS) return;
  const policy = requireWindowsPolicy();
  const localAppData = process.env.LOCALAPPDATA;
  if (typeof localAppData !== "string" || localAppData.length === 0) throw new Error("native Windows staging fixtures need LOCALAPPDATA");
  const base = realpathSync.native(localAppData);
  // Proven BEFORE anything is created beneath it, by the production walk.
  assert.equal(proveWindowsNativeMcpAncestry(base, policy), "proven", `the fixture base ${base} must pass the production ancestry rule`);
  const tree = mkdtempSync(join(base, "prg-mcp-launch-prep-"));
  const identity = lstatSync(tree, { bigint: true });
  windowsTree = { path: tree, dev: identity.dev, ino: identity.ino };
  policy.protectCreatedDirectory(tree);
  windowsDefaultParent = await protectedDirectory(join(tree, "default-parent"));
  assert.equal(proveWindowsNativeMcpAncestry(windowsDefaultParent, policy), "proven");
});

test.after(async () => {
  for (const [index, key] of tempVariables.entries()) {
    const previous = savedTemp[index];
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  }
  // Both removals are attempted independently: the Windows tree lives outside
  // the scratch runner's root, so a failure removing the temp tree must never
  // strand it. Any failure is surfaced after both attempts.
  const removeFileTemp = async (): Promise<void> => {
    if (fileTemp !== undefined) await rm(fileTemp, { recursive: true, force: true });
  };
  const removeWindowsTree = async (): Promise<void> => {
    if (windowsTree === undefined) return;
    // Only the exact tree this file created: a replaced path is left and reported.
    const current = lstatSync(windowsTree.path, { bigint: true, throwIfNoEntry: false });
    if (current === undefined) return;
    if (!current.isDirectory() || current.isSymbolicLink() || current.dev !== windowsTree.dev || current.ino !== windowsTree.ino) {
      throw new Error(`the Windows fixture tree ${windowsTree.path} was replaced; it is left in place`);
    }
    await rm(windowsTree.path, { recursive: true, force: true });
  };
  const results = await Promise.allSettled([removeFileTemp(), removeWindowsTree()]);
  const failures = results.flatMap((result) => result.status === "rejected" ? [result.reason] : []);
  if (failures.length > 0) throw new AggregateError(failures, "native MCP launch-prep fixture teardown failed");
});

async function fixture(
  run: (root: string, bin: string) => Promise<void>,
  mode = 0o700,
  syntheticAcl?: SyntheticWindowsPolicy,
): Promise<void> {
  // The unprotected-parent checks deliberately need no private ancestor. The
  // runner's private invocation root would correctly shield those paths.
  // On Windows every case root is a protected directory inside the owned tree,
  // so it (and any protected directory beneath it) is a provable parent — except
  // for a case that runs entirely on the synthetic policy: it claims no DACL
  // evidence anywhere, so its own root gets no real protection either.
  const base = WINDOWS
    ? windowsTree!.path
    : mode === 0o755 ? retainedFixtureBase(process.env.PI_TEST_SCRATCH_ROOT ? undefined : hostTemp) : tmpdir();
  const allocatedRoot = await mkdtemp(join(base, "native-mcp-prep-"));
  try {
    const root = await realpath(allocatedRoot);
    if (WINDOWS) {
      if (syntheticAcl === undefined) requireWindowsPolicy().protectCreatedDirectory(root);
    } else await chmod(root, mode);
    const bin = join(root, "bin");
    await mkdir(bin, { recursive: true });
    await run(root, bin);
  } finally {
    if (!WINDOWS) await chmod(allocatedRoot, 0o700).catch(() => undefined);
    await rm(allocatedRoot, { recursive: true, force: true });
  }
}

/**
 * A native executable placeholder that is never run: an extensionless POSIX
 * file, or a `.exe` on Windows (a bare Windows name selects only launchable
 * PATHEXT candidates). Returns the path the launcher will be configured with.
 */
async function fakeExecutable(path: string): Promise<string> {
  const file = WINDOWS ? `${path}.exe` : path;
  await writeFile(file, "#!/bin/sh\necho never invoked\n");
  await chmod(file, 0o755);
  return file;
}

/**
 * The launcher under test on this host's own platform. On Windows the
 * existing `nativeMcpPreparation` seam runs the REAL preparation with this
 * file's explicit, proven parent and deterministic trusted host environment,
 * so nothing ever falls back to the real LOCALAPPDATA. `syntheticAcl`
 * substitutes only the Windows ACL proof inside that same real preparation
 * (see {@link SyntheticWindowsPolicy}); POSIX never consults a Windows policy.
 */
function launcherFor(
  config: ReviewGateConfig,
  options: { ownedCodexBackend?: boolean; syntheticAcl?: SyntheticWindowsPolicy } = {},
) {
  const { syntheticAcl, ...launcherOptions } = options;
  return createNativeCliLauncher(config, {
    platform: PLATFORM,
    ...launcherOptions,
    ...(WINDOWS
      ? {
        nativeMcpPreparation: (request: NativeMcpLaunchPreparationInput) => prepareNativeMcpLaunch({
          ...request,
          artifactParent: windowsDefaultParent!,
          hostEnvironment: WINDOWS_HOST_ENVIRONMENT,
          ...(syntheticAcl === undefined ? {} : { permissions: syntheticAcl }),
        }),
      }
      : {}),
  });
}

/** The exact relay environment a server definition carries on this host: Windows only. */
const RELAY_ENV: { env?: { PSModulePath: string } } = WINDOWS ? { env: { PSModulePath: WINDOWS_PS_MODULE_PATH } } : {};
/** The same entry as the owned Codex inline TOML table suffix. */
const CODEX_ENV_SUFFIX = WINDOWS ? `,env={PSModulePath=${JSON.stringify(WINDOWS_PS_MODULE_PATH)}}` : "";

/**
 * A replacement at `path` with a DIFFERENT identity from the owned entry. POSIX
 * keeps the original inode allocated through the lease's pinned descriptor, so
 * an unlink then recreate cannot reuse it. Windows closes each completed
 * artifact's handle, so the original is renamed to a unique test-owned sibling
 * on the same volume (staying allocated) before the replacement is created
 * exclusively. Returns the moved original, if any, for the caller to remove
 * after its survival assertions.
 */
async function replaceWithFresh(path: string, contents: string, movedDir: string): Promise<string | undefined> {
  const original = lstatSync(path, { bigint: true });
  let moved: string | undefined;
  if (WINDOWS) {
    moved = join(movedDir, `moved-original-${original.ino}-${Date.now()}`);
    await rename(path, moved);
  } else {
    await unlink(path);
  }
  await writeFile(path, contents, { mode: 0o600, flag: "wx" });
  const replacement = lstatSync(path, { bigint: true });
  assert.ok(replacement.dev !== original.dev || replacement.ino !== original.ino, "the fixture really replaced the identity");
  return moved;
}

/** Remove a test-owned leftover registered by this test (never anything else). */
async function removeOwned(path: string | undefined): Promise<void> {
  if (path !== undefined) await rm(path, { force: true });
}

/** On Windows the policy's own DACL proof of a private staged directory or file. */
function assertWindowsPrivate(path: string, kind: "dir" | "file"): void {
  const policy = requireWindowsPolicy();
  if (kind === "dir") policy.assertPrivateDirectory(path);
  else policy.assertPrivateFile(path);
}

function configWith(externalAgents: Record<string, unknown>): ReviewGateConfig {
  return normalizeConfig({ enabled: true, externalAgents });
}

/** The owner-supplied MCP option for one launch. */
function mcpOption(backend: "claude" | "codex", serverName: string = HOST_SERVER_NAME) {
  return { bootstrap: mcpBootstrapFor(backend), serverName };
}

function input(
  backend: "claude" | "codex",
  args: readonly string[],
  overrides: Partial<NativeMcpLaunchPreparationInput> = {},
): NativeMcpLaunchPreparationInput {
  return {
    backend,
    bootstrap: mcpBootstrapFor(backend),
    platform: PLATFORM,
    scan: scanNativeArgPositions(backend, args, "synthetic-target"),
    env: { PATH: "/usr/bin" },
    ownedCodexBackend: backend === "codex",
    serverName: HOST_SERVER_NAME,
    // Windows: the real policy, an explicit proven parent (never a fallback),
    // and a deterministic trusted host environment.
    ...(WINDOWS ? { artifactParent: windowsDefaultParent!, hostEnvironment: WINDOWS_HOST_ENVIRONMENT } : {}),
    ...overrides,
  };
}

/**
 * `input` with one case's synthetic Windows policy substituted for the
 * protection proof, and nothing else: the same real staging on the same real
 * filesystem under the same proven parent. POSIX is identical to `input` — the
 * seam is Windows-only and never consulted there. Such a case proves no Windows
 * ACL fact (see {@link SyntheticWindowsPolicy}).
 */
function seamedInput(
  backend: "claude" | "codex",
  args: readonly string[],
  syntheticAcl: SyntheticWindowsPolicy,
  overrides: Partial<NativeMcpLaunchPreparationInput> = {},
): NativeMcpLaunchPreparationInput {
  return input(backend, args, {
    ...overrides,
    ...(WINDOWS ? { permissions: syntheticAcl } : {}),
  });
}

/** Every file under `dir`, recursively, with its contents. */
function filesUnder(dir: string): { path: string; text: string }[] {
  const out: { path: string; text: string }[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    const stats = lstatSync(path);
    if (stats.isDirectory()) out.push(...filesUnder(path));
    else if (stats.isFile()) out.push({ path, text: readFileSync(path, "utf8") });
  }
  return out;
}

/** Where this file's default preparations stage: the system temp dir, or the Windows proven parent. */
function defaultArtifactParent(): string {
  return WINDOWS ? windowsDefaultParent! : tmpdir();
}

function artifactRootCount(): number {
  // A failed read is never "no artifacts": it fails the calling assertion.
  return readdirSync(defaultArtifactParent()).filter((name) => name.startsWith(NATIVE_MCP_ARTIFACT_ROOT_PREFIX)).length;
}

function prepared(outcome: NativeMcpLaunchOutcome | undefined) {
  assert.equal(outcome?.mcp, "prepared", `expected prepared, got ${JSON.stringify(outcome)}`);
  if (outcome?.mcp !== "prepared") throw new Error("unreachable");
  return outcome;
}

function unavailable(outcome: NativeMcpLaunchOutcome | undefined, reason: string): void {
  assert.equal(outcome?.mcp, "unavailable", `expected unavailable, got ${JSON.stringify(outcome)}`);
  if (outcome?.mcp !== "unavailable") throw new Error("unreachable");
  assert.equal(outcome.reason, reason);
}

/**
 * The one-shot bootstrap file of an ordinary unmarked launch. Every lease this
 * suite's existing cases prepare is unmarked, so it always has one; the marked
 * (route-only) cases assert its ABSENCE instead.
 */
function bootstrapFileOf(lease: { readonly bootstrapFile?: string }): string {
  const bootstrapFile = lease.bootstrapFile;
  assert.ok(bootstrapFile !== undefined, "an unmarked launch must stage a bootstrap file");
  return bootstrapFile;
}

function ownedPlanOf(descriptor: NativeCliLaunchDescriptor): NativeCodexOwnedLaunchPlan {
  assert.ok(descriptor.ownedCodex !== undefined, "an owned Codex plan is attached");
  return descriptor.ownedCodex!;
}

function assertNoToken(value: unknown, label: string): void {
  const text = JSON.stringify(value);
  assert.ok(!text.includes(MCP_TOKEN), `${label} carries the MCP token`);
}

const relayEntry = join(__dirname, "..", "src", "session-host", "native-mcp-relay.js");

test("Claude preparation stages one private bootstrap and one single-server --mcp-config, with exact modes and no secret outside the bootstrap", async () => {
  // PRODUCTION Windows policy: this is the native private-staging evidence, so
  // the per-entry DACL assertions below are real ones.
  const before = artifactRootCount();
  const outcome = prepared(await prepareNativeMcpLaunch(input("claude", ["--model", "opus"])));
  try {
    assert.equal(outcome.route, "claude-mcp-config");
    assert.equal(outcome.placement, "claude-tui");
    assert.equal(outcome.serverName, HOST_SERVER_NAME);
    const root = outcome.lease.root;
    assert.equal(root, await realpath(root), "the root is canonical");
    assert.ok(root.startsWith(join(await realpath(defaultArtifactParent()), NATIVE_MCP_ARTIFACT_ROOT_PREFIX)));
    // POSIX proves 0700/0600 mode bits; Windows proves the private DACL through the same policy.
    if (WINDOWS) assertWindowsPrivate(root, "dir");
    else assert.equal(statSync(root).mode & 0o777, 0o700);
    const configFile = join(root, "claude-mcp-config.json");
    // One attached flag only: no strict mode, permissions, tools, or prompts.
    assert.deepEqual(outcome.args, [`--mcp-config=${configFile}`]);
    assert.deepEqual(readdirSync(root).sort(), ["claude-mcp-config.json", "native-mcp-bootstrap.json"]);
    for (const name of readdirSync(root)) {
      const stats = lstatSync(join(root, name));
      assert.ok(stats.isFile());
      if (WINDOWS) assertWindowsPrivate(join(root, name), "file");
      else assert.equal(stats.mode & 0o777, 0o600, `${name} is 0600`);
    }
    assert.equal(bootstrapFileOf(outcome.lease), join(root, "native-mcp-bootstrap.json"));
    assert.equal(readFileSync(bootstrapFileOf(outcome.lease), "utf8"), encodeNativeMcpBootstrap(mcpBootstrapFor("claude")));
    const configText = readFileSync(configFile, "utf8");
    assert.ok(!configText.includes(MCP_TOKEN));
    assert.deepEqual(JSON.parse(configText), {
      mcpServers: {
        [HOST_SERVER_NAME]: {
          type: "stdio",
          command: process.execPath,
          args: [relayEntry, "--bootstrap-file", bootstrapFileOf(outcome.lease)],
          // Windows carries exactly the one trusted PSModulePath; POSIX carries no env.
          ...RELAY_ENV,
        },
      },
    });
    assertNoToken({ ...outcome, lease: { root: outcome.lease.root, bootstrapFile: bootstrapFileOf(outcome.lease) } }, "the outcome");
  } finally {
    const cleanup = await outcome.lease.cleanup();
    assert.deepEqual(cleanup.preserved, []);
    assert.deepEqual(cleanup.absent, []);
    assert.equal(cleanup.removed.length, 3);
    assert.deepEqual(await outcome.lease.cleanup(), cleanup, "cleanup is idempotent");
  }
  assert.equal(artifactRootCount(), before, "no artifact root is left behind");
});

/**
 * #912: the store's own seed spelling, as a marked Windows launch's pointer.
 * Nothing here opens it: the carrier validates the string, and the store's
 * seed-bound reader in the child owns the file.
 */
const WINDOWS_ROUTE_SEED
  = `C:\\Users\\op\\AppData\\Local\\pi-review-gate\\state\\${NATIVE_CLAUDE_ATTACH_ROUTE_DIRNAME}\\0123456789abcdef0123456789abcdef.seed.json`;
const WINDOWS_ONLY = WINDOWS ? false : "a marked launch stages its configuration through the production Windows artifact policy";

test("#912 a marked Claude MCP launch is staged route-only: the locator is its argv, and no credential file exists", { skip: WINDOWS_ONLY }, async () => {
  const before = artifactRootCount();
  const outcome = prepared(await prepareNativeMcpLaunch(input("claude", [], {
    platform: "win32", claudeAttachRouteSeedPath: WINDOWS_ROUTE_SEED,
  })));
  try {
    const root = outcome.lease.root;
    // The whole point of the route: this launch has no credential record of its
    // own, so preparation writes no second one anywhere.
    assert.equal(outcome.lease.bootstrapFile, undefined, "a marked launch stages no bootstrap file");
    assert.deepEqual(readdirSync(root), ["claude-mcp-config.json"], "the generated definition is the only artifact");
    const configFile = join(root, "claude-mcp-config.json");
    assert.deepEqual(outcome.args, [`--mcp-config=${configFile}`]);
    assert.deepEqual(JSON.parse(readFileSync(configFile, "utf8")), {
      mcpServers: {
        [HOST_SERVER_NAME]: {
          type: "stdio",
          command: process.execPath,
          // No bootstrap-file pair at all: the closed locator is the only thing
          // the provider hands this child, and the child reads its route from it.
          args: [relayEntry, NATIVE_CLAUDE_ATTACH_ROUTE_ARG, WINDOWS_ROUTE_SEED],
          ...RELAY_ENV,
        },
      },
    });
    assertNoToken(outcome, "the outcome");
    assert.ok(!readFileSync(configFile, "utf8").includes(MCP_TOKEN), "no token enters the generated definition");
  } finally {
    const cleanup = await outcome.lease.cleanup();
    assert.deepEqual(cleanup.preserved, []);
    assert.deepEqual(cleanup.absent, [], "there was no bootstrap file to report consumed");
  }
  assert.equal(artifactRootCount(), before, "no artifact root is left behind");
});

test("#912 an unusable route locator declines the MCP lane closed, with nothing staged", async () => {
  for (const overrides of [
    // The route sibling instead of the seed.
    { platform: "win32" as const, claudeAttachRouteSeedPath: WINDOWS_ROUTE_SEED.replace(".seed.json", ".json") },
    // A locator Claude could rewrite: this lane's args pass through Claude's own
    // `${…}` expansion, so a well-formed Windows seed that carries one is
    // refused here even though the carrier itself accepts the path.
    { platform: "win32" as const, claudeAttachRouteSeedPath: WINDOWS_ROUTE_SEED.replace("state", "state-${PRG_ROUTE_ROOT}") },
    // A POSIX pointer on a POSIX launch: that provider child keeps the marker.
    { platform: "linux" as const, claudeAttachRouteSeedPath: "/home/u/state/native-claude-attach-route/x.seed.json" },
    // A pointer for a Codex launch: no hosted Claude child receives it.
    { platform: "win32" as const, claudeAttachRouteSeedPath: WINDOWS_ROUTE_SEED, backend: "codex" as const },
    { platform: "win32" as const, claudeAttachRouteSeedPath: "" },
  ]) {
    const { backend = "claude", ...rest } = overrides;
    // "Nothing was staged" is measured on this preparation's own staging points,
    // not on a count of the shared artifact parent: other test files run in
    // parallel and create or remove roots there at any moment, which can move
    // that count without this lane staging anything. The probe's liveness is
    // proven by the staging tests that assert every stage in order.
    const stages: NativeMcpStagingStage[] = [];
    unavailable(await prepareNativeMcpLaunch(input(backend, [], {
      ...rest,
      stagingProbe: (stage) => { stages.push(stage); },
    })), "attach-route-locator-unusable");
    assert.deepEqual(stages, [], `${JSON.stringify(overrides)}: a refusal stages nothing`);
  }
});

test("#912 a route-marked ordinary launch refuses a relay entry point Claude would expand, before staging; an unmarked launch is unchanged", async () => {
  // Never-executed stand-ins whose real absolute paths spell a literal `${…}`:
  // Claude expands that inside a stdio server's command and args, so the staged
  // definition would not name the relay it was prepared with.
  const fixture = realpathSync(mkdtempSync(join(tmpdir(), "native-mcp-interpolated-entry-")));
  try {
    const interpolated = join(fixture, "entry-${PRG_RELAY_ROOT}");
    mkdirSync(interpolated);
    const node = join(interpolated, WINDOWS ? "node.exe" : "node");
    const relay = join(interpolated, "native-mcp-relay.js");
    writeFileSync(node, "never executed\n");
    writeFileSync(relay, "// never executed\n");
    for (const entrypoints of [
      { nodeExecutable: node, relayEntry: relayEntry },
      { nodeExecutable: process.execPath, relayEntry: relay },
    ]) {
      const stages: NativeMcpStagingStage[] = [];
      unavailable(await prepareNativeMcpLaunch(input("claude", [], {
        platform: "win32", claudeAttachRouteSeedPath: WINDOWS_ROUTE_SEED, entrypoints,
        stagingProbe: (stage) => { stages.push(stage); },
      })), "relay-entry-unavailable");
      assert.deepEqual(stages, [], `${JSON.stringify(entrypoints)}: a refusal stages nothing`);
    }
    // Without a route locator the same entry point keeps the existing staging.
    const unmarked = prepared(await prepareNativeMcpLaunch(input("claude", [], {
      entrypoints: { nodeExecutable: process.execPath, relayEntry: relay },
    })));
    await unmarked.lease.cleanup();
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});

test("the staged bootstrap satisfies the landed relay reader contract, and its consumption is reported as absent at cleanup", async () => {
  // PRODUCTION Windows policy on both sides: the artifacts must be really
  // private, because the unseamed production relay reader is what proves so.
  for (const backend of ["claude", "codex"] as const) {
    const outcome = prepared(await prepareNativeMcpLaunch(input(backend, [])));
    const read = readNativeMcpBootstrapFile(bootstrapFileOf(outcome.lease));
    assert.deepEqual(read, { ok: true, bootstrap: mcpBootstrapFor(backend) }, `${backend} bootstrap is accepted by the relay reader`);
    // Read once: a second read finds nothing.
    assert.equal(readNativeMcpBootstrapFile(bootstrapFileOf(outcome.lease)).ok, false);
    const cleanup = await outcome.lease.cleanup();
    assert.deepEqual(cleanup.absent, [bootstrapFileOf(outcome.lease)]);
    assert.deepEqual(cleanup.preserved, []);
    assert.ok(cleanup.removed.includes(outcome.lease.root));
  }
});

test("owned Codex preparation emits one -c mcp_servers override for the backend only; a non-owned Codex launch is declined with nothing staged", async () => {
  // PRODUCTION Windows policy: this is the native private-staging evidence for
  // the owned Codex route (the decline below never reaches a policy).
  const before = artifactRootCount();
  const outcome = prepared(await prepareNativeMcpLaunch(input("codex", ["-c", "model=\"o3\""])));
  try {
    assert.equal(outcome.route, "codex-owned-backend-config");
    assert.equal(outcome.placement, "codex-owned-backend");
    const file = bootstrapFileOf(outcome.lease);
    assert.deepEqual(outcome.args, [
      "-c",
      `mcp_servers.${HOST_SERVER_NAME}={command=${JSON.stringify(process.execPath)},args=[${JSON.stringify(relayEntry)},"--bootstrap-file",${JSON.stringify(file)}]${CODEX_ENV_SUFFIX}}`,
    ]);
    assert.deepEqual(readdirSync(outcome.lease.root), ["native-mcp-bootstrap.json"], "Codex stages the bootstrap only");
    assertNoToken(outcome.args, "the Codex override");
  } finally {
    await outcome.lease.cleanup();
  }
  unavailable(await prepareNativeMcpLaunch(input("codex", [], { ownedCodexBackend: false })), "codex-backend-not-owned");
  assert.equal(artifactRootCount(), before);
});

test("operator MCP flags in real option position decline instead of overriding; the same spellings past -- are prompt data", async () => {
  // The assertion is which argv the one scanner treats as a conflict, never what
  // a DACL says: the accepted launches run on the synthetic recording policy.
  const acl = syntheticWindowsPolicy("operator MCP flags in real option position");
  const before = artifactRootCount();
  // Claude: a strict scope, a separated --mcp-config without a readable operand,
  // or a visible selected-name entry. A plain --mcp-config is joined (below).
  const claudeConflicts: string[][] = [
    ["--strict-mcp-config"],
    ["--strict-mcp-config=true"],
    ["--model", "opus", "--strict-mcp-config", "--mcp-config", "{}"],
    ["--mcp-config", "/etc/operator.json", "--strict-mcp-config"],
    // Claude hands `--name` the `--` as its value and still parses the strict flag.
    ["--mcp-config=/etc/operator.json", "--name", "--", "--strict-mcp-config"],
    ["--mcp-config"],
    ["--mcp-config", "--", "prompt"],
    ["--model", "opus", "--mcp-config", "--", "--mcp-config", "/etc/operator.json"],
  ];
  for (const args of claudeConflicts) {
    unavailable(await prepareNativeMcpLaunch(input("claude", args)), "operator-mcp-override");
  }
  const codexConflicts: string[][] = [
    ["-c", "mcp_servers={}"],
    ["-c", `mcp_servers.${HOST_SERVER_NAME}.command="x"`],
    [`-cmcp_servers.${HOST_SERVER_NAME}.enabled=false`],
    [`--config= mcp_servers . ${HOST_SERVER_NAME} .args=[]`],
    ["--config", `mcp_servers."${HOST_SERVER_NAME}"={}`],
  ];
  for (const args of codexConflicts) {
    unavailable(await prepareNativeMcpLaunch(input("codex", args)), "operator-mcp-override");
  }
  assert.equal(artifactRootCount(), before, "a declined request stages nothing");

  // Unrelated servers and prompt data are not conflicts; neither is a plain
  // operator --mcp-config, nor a strict spelling that is another option's operand.
  for (const [backend, args] of [
    ["claude", ["--", "--mcp-config", "--strict-mcp-config"]],
    ["claude", ["--settings", "/etc/operator-settings.json"]],
    ["claude", ["--mcp-config", "/etc/operator.json"]],
    ["claude", ["--mcp-config=/etc/operator.json"]],
    ["claude", ["--append-system-prompt", "--strict-mcp-config"]],
    // Past a genuine terminator the strict spelling is prompt data.
    ["claude", ["--mcp-config=/etc/operator.json", "--", "--strict-mcp-config"]],
    ["claude", ["--system-prompt", "--strict-mcp-config", "--mcp-config", "/etc/operator.json"]],
    ["codex", ["-c", "mcp_servers.other.command=\"x\"", "-c", "mcp_servers_note=1"]],
  ] as const) {
    const outcome = prepared(await prepareNativeMcpLaunch(seamedInput(backend, args, acl)));
    await outcome.lease.cleanup();
  }
});

test("Windows staging refuses missing entry points or an unprovable parent without staging", async () => {
  // PRODUCTION Windows policy: these are the native refusals — a missing entry
  // point, an unprovable parent, and an existing owned parent whose real DACL the
  // policy refuses as unsafe — staging nothing, on the real policy.
  // Off Windows, Windows paths are not this host's absolute paths and the
  // default trusted DACL helper cannot run, so the parent is unprovable; the
  // unsafe-DACL variant needs a real NTFS descriptor, and the POSIX counterpart
  // (a group/other-writable existing parent) runs in its own case below.
  await fixture(async (root) => {
    const before = artifactRootCount();
    const entriesBefore = readdirSync(root).sort();
    const missingParent = join(root, "missing-parent");
    for (const backend of ["claude", "codex"] as const) {
      unavailable(await prepareNativeMcpLaunch(input(backend, [], {
        platform: "win32",
        entrypoints: WINDOWS
          ? { nodeExecutable: join(root, "missing-node.exe"), relayEntry }
          : { nodeExecutable: "C:\\missing\\node.exe", relayEntry: "C:\\missing\\relay.js" },
        artifactParent: WINDOWS ? root : "C:\\nowhere",
      })), "relay-entry-unavailable");
      const seen: NativeMcpStagingStage[] = [];
      unavailable(await prepareNativeMcpLaunch(input(backend, [], {
        platform: "win32",
        ...(WINDOWS ? { artifactParent: missingParent } : {}),
        stagingProbe: (stage) => { seen.push(stage); },
      })), "artifact-path-unprotected");
      assert.deepEqual(seen, [], "no staging point was ever reached");
    }
    // The unsafe-ACL counterpart of the POSIX group/other-writable parent case:
    // an EXISTING, uniquely named directory this case created under the owned
    // tree, whose REAL DACL the production policy can only refuse. The one ACL
    // change is a write-attributes ACE for the untrusted BUILTIN\Users alias on
    // this exact owned directory — no read, write-data, delete, or ACL authority
    // is granted to anyone — and the exact directory is removed here (the whole
    // owned tree goes with it in `test.after` regardless). Nothing pre-existing
    // is touched, and no fallback to the real LOCALAPPDATA is possible.
    if (WINDOWS) {
      const unsafeParent = join(root, "unsafe-acl-parent");
      await mkdir(unsafeParent, { mode: 0o700 });
      // A fixed system binary, resolved from the inherited system root like the
      // policy's own helper is; only its exit status is consulted, never output.
      const systemRoot = process.env.SystemRoot ?? process.env.WINDIR ?? "";
      const grant = spawnSync(join(systemRoot, "System32", "icacls.exe"), [unsafeParent, "/grant", "*S-1-5-32-545:(OI)(CI)(WA)"], {
        encoding: "utf8", windowsHide: true, timeout: 30_000,
      });
      assert.equal(grant.status, 0, "the unsafe ACE was installed on this case's own disposable parent");
      // The production policy itself refuses this descriptor, for the fixed reason.
      let refusal: string | undefined;
      try {
        requireWindowsPolicy().assertOwnerControlledDirectory(unsafeParent);
      } catch (error) {
        refusal = peerStorageRefusalDetail(error)?.reason;
      }
      assert.equal(refusal, "unsafe-permissions", "the real policy refuses this parent's real DACL");
      for (const backend of ["claude", "codex"] as const) {
        const unsafeSeen: NativeMcpStagingStage[] = [];
        unavailable(await prepareNativeMcpLaunch(input(backend, [], {
          artifactParent: unsafeParent,
          stagingProbe: (stage) => { unsafeSeen.push(stage); },
        })), "artifact-path-unprotected");
        assert.deepEqual(unsafeSeen, [], `${backend} reached no staging point under the unsafe parent`);
      }
      assert.deepEqual(readdirSync(unsafeParent), [], "the refused parent holds no staged entry");
      await rm(unsafeParent, { recursive: true, force: true });
    }
    assert.deepEqual(readdirSync(root).sort(), entriesBefore);
    assert.ok(filesUnder(root).every((file) => !file.text.includes(MCP_TOKEN)));
    assert.equal(artifactRootCount(), before);
  });
});

test("contract violations are refusals that stage nothing", async () => {
  // Portable: every refusal here happens before any path or policy work, on
  // this host's own platform.
  const before = artifactRootCount();
  await assert.rejects(prepareNativeMcpLaunch(input("claude", [], { platform: "freebsd" })), /freebsd is unsupported/u);
  await assert.rejects(
    prepareNativeMcpLaunch(input("claude", [], { bootstrap: mcpBootstrapFor("codex") })),
    /registered for codex and cannot arm a claude launch/u,
  );
  // An observer hook bootstrap never authenticates the MCP lane.
  await assert.rejects(
    prepareNativeMcpLaunch(input("claude", [], { bootstrap: hookBootstrapFor("claude") as unknown as NativeMcpBootstrap })),
    /missing, malformed, or carries an unexpected field/u,
  );
  await assert.rejects(
    prepareNativeMcpLaunch(input("claude", [], { bootstrap: { ...mcpBootstrapFor("claude"), extra: 1 } as unknown as NativeMcpBootstrap })),
    /unexpected field/u,
  );
  await assert.rejects(
    prepareNativeMcpLaunch(input("claude", [], { env: { [RUNTIME_ROLE_ENV]: "executor" } })),
    new RegExp(RUNTIME_ROLE_ENV, "u"),
  );
  assert.equal(artifactRootCount(), before, "no refusal staged an artifact");
});

test("missing or relative relay entry points and unusable or unprotected artifact parents are declined with nothing left behind", async () => {
  // PRODUCTION Windows policy: the linked-parent case stages a real private root
  // under a real junction and reads it back through the unseamed reader.
  await fixture(async (root, bin) => {
    const relay = join(bin, "native-mcp-relay.js");
    await writeFile(relay, "// never invoked\n");
    for (const entrypoints of [
      { nodeExecutable: process.execPath, relayEntry: join(bin, "missing.js") },
      { nodeExecutable: "node", relayEntry: relay },
      { nodeExecutable: process.execPath, relayEntry: bin },
    ]) {
      unavailable(await prepareNativeMcpLaunch(input("claude", [], { entrypoints, artifactParent: root })), "relay-entry-unavailable");
    }
    unavailable(await prepareNativeMcpLaunch(input("claude", [], { artifactParent: "relative/dir" })), "artifact-path-unprotected");
    // A parent that cannot be canonicalized is rejected before anything is created.
    unavailable(await prepareNativeMcpLaunch(input("claude", [], { artifactParent: join(root, "missing") })), "artifact-path-unprotected");

    // A linked parent is canonicalized: the paths handed to the provider are real.
    // Windows uses a directory junction, which needs no symbolic-link privilege.
    const real = await protectedDirectory(join(root, "real"));
    await symlink(real, join(root, "link"), WINDOWS ? "junction" : undefined);
    const viaLink = prepared(await prepareNativeMcpLaunch(input("claude", [], { artifactParent: join(root, "link") })));
    try {
      assert.ok(viaLink.lease.root.startsWith(`${real}${sep}`));
      assert.equal(readNativeMcpBootstrapFile(bootstrapFileOf(viaLink.lease)).ok, true);
    } finally {
      await viaLink.lease.cleanup();
    }
    assert.deepEqual(readdirSync(real), []);
    assert.deepEqual(readdirSync(root).sort(), ["bin", "link", "real"], "nothing was left in the parent");
  });
});

test("a group/other-writable artifact parent is declined with nothing left behind", { skip: POSIX_ONLY }, async () => {
  // A parent another local user could rename entries in (group/other-writable,
  // not sticky, not shielded by a private ancestor) is refused before the token
  // is ever written, exactly as the relay would refuse it. POSIX mode bits only:
  // Windows has no `chmod 0777` equivalent; its unprotected-parent refusals
  // (relative, missing) run in the test above on the real policy.
  await fixture(async (root) => {
    const open = join(root, "world-writable");
    await mkdir(open);
    await chmod(open, 0o777);
    unavailable(await prepareNativeMcpLaunch(input("claude", [], { artifactParent: open })), "artifact-path-unprotected");
    assert.deepEqual(readdirSync(open), [], "the rejected root was removed");
  }, 0o755);
});

test("cleanup removes only the exact inodes it created and preserves a replaced file or a foreign entry", async () => {
  // The assertion is inode-exact cleanup on the real filesystem, not the DACL.
  const acl = syntheticWindowsPolicy("cleanup preserves a replacement and a foreign entry");
  await fixture(async (root) => {
    const replaced = prepared(await prepareNativeMcpLaunch(seamedInput("claude", [], acl, { artifactParent: root })));
    const configFile = join(replaced.lease.root, "claude-mcp-config.json");
    // Replace the file at the same path with a different identity (POSIX: the
    // lease's pinned descriptor keeps the original inode allocated across an
    // unlink; Windows: the original is moved aside and stays allocated). The
    // replacement can never carry the owned identity and is preserved.
    const movedConfig = await replaceWithFresh(configFile, "{}\n", root);
    try {
      const first = await replaced.lease.cleanup();
      assert.deepEqual(first.removed, [bootstrapFileOf(replaced.lease)]);
      assert.deepEqual([...first.preserved].sort(), [configFile, replaced.lease.root].sort());
      assert.equal(readFileSync(configFile, "utf8"), "{}\n", "the replacement survives");
    } finally {
      await replaced.lease.cleanup();
      await removeOwned(movedConfig);
      await rm(replaced.lease.root, { recursive: true, force: true });
    }

    const foreign = prepared(await prepareNativeMcpLaunch(seamedInput("codex", [], acl, { artifactParent: root })));
    const intruder = join(foreign.lease.root, "foreign.txt");
    await writeFile(intruder, "not ours\n");
    const second = await foreign.lease.cleanup();
    assert.deepEqual(second.removed, [bootstrapFileOf(foreign.lease)]);
    assert.deepEqual(second.preserved, [foreign.lease.root]);
    assert.equal(readFileSync(intruder, "utf8"), "not ours\n", "the foreign entry survives");
  }, 0o700, acl);
});

test("an omitted MCP option preserves every launch exactly; an armed Claude launch adds only the attached flag in real option position", async () => {
  // The assertion is what each launch renders, not what a DACL says: every
  // preparation here runs the real launcher and the real staging, with only the
  // Windows ACL proof on the synthetic recording policy.
  const acl = syntheticWindowsPolicy("omitted and armed Claude launches");
  await fixture(async (root, bin) => {
    const claudeCommand = await fakeExecutable(join(bin, "claude"));
    await fakeExecutable(join(bin, "codex"));
    const workspace = join(root, "workspace");
    await mkdir(workspace);
    const before = artifactRootCount();
    const config = configWith({
      op: { adapter: "claude-cli", command: claudeCommand, args: ["--model", "opus", "--", "literal prompt"], review: {} },
    });
    const launcher = launcherFor(config, { syntheticAcl: acl });
    const owned = launcherFor(config, { ownedCodexBackend: true, syntheticAcl: acl });
    const base = { workspace, env: { PATH: bin } };

    for (const [run, backend] of [[launcher, "claude"], [launcher, "codex"], [owned, "codex"]] as const) {
      const plain = await run(backend, base);
      const absent = await run(backend, { ...base, nativeMcp: undefined });
      assert.ok(!("nativeMcp" in plain) && !("nativeMcp" in absent), "no outcome without the option");
      assert.deepEqual(absent.args, plain.args);
      assert.deepEqual(absent.env, plain.env);
      if (plain.ownedCodex !== undefined) {
        assert.deepEqual(ownedPlanOf(absent).renderBackend(OWNED_CONTROL, {}).args, plain.ownedCodex.renderBackend(OWNED_CONTROL, {}).args);
      }
    }
    assert.equal(artifactRootCount(), before, "no option, no artifact");

    const unarmed = await launcher("claude", { ...base, targetId: "external:op" });
    const armed = await launcher("claude", { ...base, targetId: "external:op", nativeMcp: mcpOption("claude") });
    const mcp = prepared(armed.nativeMcp);
    try {
      assert.deepEqual(unarmed.args, ["--model", "opus", "--", "literal prompt"]);
      assert.deepEqual(armed.args, ["--model", "opus", ...mcp.args, "--", "literal prompt"]);
      assert.deepEqual(armed.env, unarmed.env, "the environment gains nothing");
      assertNoToken({ args: armed.args, env: armed.env }, "the Claude descriptor");

      // Together with the hook observer: independent credentials, hook flag first.
      const both = await launcher("claude", {
        ...base,
        nativeHook: { bootstrap: hookBootstrapFor("claude") },
        nativeMcp: mcpOption("claude"),
      });
      try {
        assert.equal(both.nativeHook?.observation, "prepared");
        const bothMcp = prepared(both.nativeMcp);
        if (both.nativeHook?.observation !== "prepared") throw new Error("unreachable");
        assert.deepEqual(both.args, [...both.nativeHook.args, ...bothMcp.args]);
        assertNoToken({ args: both.args, env: both.env }, "the combined descriptor");
        assert.ok(!both.env[NATIVE_HOOK_BOOTSTRAP_ENV]!.includes(MCP_TOKEN));
        await bothMcp.lease.cleanup();
      } finally {
        if (both.nativeHook?.observation === "prepared") await both.nativeHook.lease.cleanup();
      }
    } finally {
      await mcp.lease.cleanup();
    }

    // An operator --mcp-config is joined: their tokens stay exactly as configured
    // and our attached flag follows them as one more value of the same option.
    const operatorConfig = configWith({
      op: { adapter: "claude-cli", command: claudeCommand, args: ["--mcp-config", "/etc/operator.json"], review: {} },
    });
    const joined = await launcherFor(operatorConfig, { syntheticAcl: acl })("claude", {
      ...base, targetId: "external:op", nativeMcp: mcpOption("claude"),
    });
    const joinedMcp = prepared(joined.nativeMcp);
    try {
      assert.deepEqual(joined.args, ["--mcp-config", "/etc/operator.json", ...joinedMcp.args]);
    } finally {
      await joinedMcp.lease.cleanup();
    }

    // An operator --strict-mcp-config keeps its scope: declined, argv unchanged.
    const strictConfig = configWith({
      op: { adapter: "claude-cli", command: claudeCommand, args: ["--mcp-config", "/etc/operator.json", "--strict-mcp-config"], review: {} },
    });
    const declined = await launcherFor(strictConfig, { syntheticAcl: acl })("claude", {
      ...base, targetId: "external:op", nativeMcp: mcpOption("claude"),
    });
    unavailable(declined.nativeMcp, "operator-mcp-override");
    assert.deepEqual(declined.args, ["--mcp-config", "/etc/operator.json", "--strict-mcp-config"]);
    assert.equal(artifactRootCount(), before, "every lease was released");
  }, 0o700, acl);
});

/**
 * The `--mcp-config` value Claude's own option parser would build from `argv`,
 * transcribed from the parser observed in the installed CLI for the spellings
 * these fixtures use: a separated occurrence takes the next token
 * unconditionally and then every token up to the next option-like one (length
 * > 1, leading `-`); an attached `--mcp-config=v` takes exactly `v`; repeated
 * occurrences concatenate; a required-value option takes the next token as
 * data; `--` ends option parsing. Only the options these fixtures spell are
 * modeled, so this is a fixture oracle, not a second production parser.
 */
function claudeParsedMcpConfig(argv: readonly string[]): string[] {
  const valueOptions = new Set([
    "--model", "--name", "-n", "--system-prompt", "--append-system-prompt", "--settings",
    "--system-prompt-file", "--append-system-prompt-file", "--prefill",
  ]);
  const isOption = (token: string): boolean => token.length > 1 && token.startsWith("-");
  const values: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!;
    if (token === "--") break;
    if (token === "--mcp-config") {
      // The first value is taken unconditionally (even `--`).
      if (index + 1 >= argv.length) throw new Error("option '--mcp-config <configs...>' argument missing");
      values.push(argv[++index]!);
      while (index + 1 < argv.length && !isOption(argv[index + 1]!)) values.push(argv[++index]!);
      continue;
    }
    if (token.startsWith("--mcp-config=")) {
      values.push(token.slice("--mcp-config=".length));
      continue;
    }
    if (valueOptions.has(token)) index += 1;
  }
  return values;
}

test("a non-strict operator --mcp-config is joined: every operator token stays in place and the one parsed option gains our file last; strict and unarmed launches are unchanged", async () => {
  // The assertion is argv placement and the operator's own files staying intact.
  // Every preparation here runs the real launcher and the real staging, with only
  // the Windows ACL proof on the synthetic recording policy.
  const acl = syntheticWindowsPolicy("operator --mcp-config joining");
  await fixture(async (root, bin) => {
    const claudeCommand = await fakeExecutable(join(bin, "claude"));
    const workspace = join(root, "workspace");
    await mkdir(workspace);
    // Prompt files whose names look like flags (Claude reads them relative to the workspace).
    await writeFile(join(workspace, "--"), "Operator prompt configuration.\n");
    await writeFile(join(workspace, "--mcp-config"), "Operator prompt configuration.\n");
    // Real operator files: they must never be opened for writing, replaced, or chmodded.
    const opA = join(root, "operator-a.json");
    const opB = join(root, "operator b.json");
    // A dash-leading relative operand (resolved by Claude, never by this host).
    const opDash = "-operator-dash.json";
    const operatorFiles = [opA, opB];
    for (const [index, path] of operatorFiles.entries()) {
      await writeFile(path, `${JSON.stringify({ mcpServers: { [`operator_${index}`]: { type: "stdio", command: "/bin/true" } } })}\n`);
      await chmod(path, 0o640);
    }
    const snapshot = () => operatorFiles.map((path) => {
      const stats = lstatSync(path, { bigint: true });
      return { path, text: readFileSync(path, "utf8"), ino: stats.ino, mode: stats.mode, mtime: stats.mtimeNs, ctime: stats.ctimeNs };
    });
    const filesBefore = snapshot();
    const inlineServer = JSON.stringify({ mcpServers: { operator_inline: { type: "stdio", command: "/bin/true", args: ["--strict-mcp-config"] } } });
    const before = artifactRootCount();

    // [operator argv, index our flag must land at]
    const cases: [string[], number][] = [
      // Separated, one value.
      [["--mcp-config", opA], 2],
      // Attached.
      [[`--mcp-config=${opA}`], 1],
      // Separated variadic: several values, including inline JSON with option-like text inside.
      [["--mcp-config", opA, opB, inlineServer, "--model", "opus"], 6],
      // Repeated, mixed spellings around unrelated options.
      [[`--mcp-config=${opA}`, "--name", "row", "--mcp-config", opB, inlineServer, "--settings", "/etc/s.json"], 8],
      // A dash-leading operand is taken as the value of a separated occurrence.
      [["--mcp-config", opDash, opB], 3],
      // Before the boundary: past `--` the same spellings are prompt data.
      [["--mcp-config", opA, opB, "--", "--mcp-config", "/not/an/input.json", "prompt"], 3],
      // Before an option still missing its operand.
      [["--mcp-config", opA, "--model"], 2],
      // An option-like operand of another option is data, not an MCP option.
      [["--system-prompt", "--mcp-config", "--model", "opus"], 4],
      [["--append-system-prompt", "--strict-mcp-config", "--mcp-config", opA], 4],
      // Empty attached value: Claude drops it; we preserve it.
      [["--mcp-config=", "--mcp-config", opA], 3],
      // An extensionless relative config named like a subcommand is a value of the run.
      [["--mcp-config", opA, "mcp", "--model", "opus"], 5],
      // `--` as a required operand is data and option parsing continues.
      [["--name", "--", "--mcp-config", opA], 4],
      // Prompt-file options take a required filename, even one that looks like a flag:
      // our flag never becomes that filename, and their operand is never an MCP option.
      [[`--mcp-config=${opA}`, "--system-prompt-file", "--"], 3],
      [["--append-system-prompt-file", "--mcp-config", "--mcp-config", opA], 4],
      // The same holds for a required-value option `--help` does not document.
      [["--prefill", "--mcp-config", "--mcp-config", opA], 4],
      // A genuine terminator: the strict spelling past it is prompt data.
      [[`--mcp-config=${opA}`, "--", "--strict-mcp-config"], 1],
      // A prefix-sharing inline server name is joined.
      [["--mcp-config", JSON.stringify({ mcpServers: { [`${HOST_SERVER_NAME}_backup`]: { type: "stdio", command: "/bin/true" } } })], 2],
    ];
    for (const [operatorArgs, at] of cases) {
      const config = configWith({ op: { adapter: "claude-cli", command: claudeCommand, args: operatorArgs, review: {} } });
      const launcher = launcherFor(config, { syntheticAcl: acl });
      const request = { workspace, env: { PATH: bin }, targetId: "external:op" };
      const unarmed = await launcher("claude", request);
      assert.ok(!("nativeMcp" in unarmed));
      assert.deepEqual(unarmed.args, operatorArgs, "unarmed: exactly the operator argv");
      const armed = await launcher("claude", { ...request, nativeMcp: mcpOption("claude") });
      const mcp = prepared(armed.nativeMcp);
      try {
        const ours = join(mcp.lease.root, "claude-mcp-config.json");
        assert.deepEqual(mcp.args, [`--mcp-config=${ours}`]);
        const expected = [...operatorArgs];
        expected.splice(at, 0, `--mcp-config=${ours}`);
        assert.deepEqual(armed.args, expected, JSON.stringify(operatorArgs));
        // One native option value: the operator inputs, unchanged and in order, then ours.
        assert.deepEqual(claudeParsedMcpConfig(armed.args), [...claudeParsedMcpConfig(operatorArgs), ours]);
        assert.deepEqual(armed.env, unarmed.env, "the environment gains nothing");
        assertNoToken({ args: armed.args, env: armed.env }, "the joined descriptor");
        assert.ok(!armed.args.some((arg) => /strict-mcp-config|permission|allowed-?tools/iu.test(arg) && !operatorArgs.includes(arg)));
      } finally {
        await mcp.lease.cleanup();
      }
    }

    // An armed restoration keeps a well-formed variadic run as configuration:
    // both operator configs, then ours, then the exact resume id, before the
    // real terminator. A malformed run (`--mcp-config -- …`) and real prompt
    // data stay refused.
    {
      const resumeConversationId = "0f8e2a4c-6b1d-4c3e-9a7f-5d2b8c1e4a60";
      const request = { workspace, env: { PATH: bin }, targetId: "external:op", resumeConversationId };
      const restoreWith = (operatorArgs: string[]) => launcherFor(
        configWith({ op: { adapter: "claude-cli", command: claudeCommand, args: operatorArgs, review: {} } }),
        { syntheticAcl: acl },
      );
      const restored = await restoreWith(["--mcp-config", opA, opB, "--"])("claude", { ...request, nativeMcp: mcpOption("claude") });
      const mcp = prepared(restored.nativeMcp);
      try {
        assert.deepEqual(restored.args, ["--mcp-config", opA, opB, ...mcp.args, "--resume", resumeConversationId, "--"]);
        assert.deepEqual(claudeParsedMcpConfig(restored.args), [opA, opB, join(mcp.lease.root, "claude-mcp-config.json")]);
      } finally {
        await mcp.lease.cleanup();
      }
      // A prompt-file operand is configuration, like a --system-prompt value.
      const withPromptFile = await restoreWith(["--system-prompt-file", "prompt.txt", "--mcp-config", opA])("claude", {
        ...request, nativeMcp: mcpOption("claude"),
      });
      const promptFileMcp = prepared(withPromptFile.nativeMcp);
      try {
        assert.deepEqual(withPromptFile.args, ["--system-prompt-file", "prompt.txt", "--mcp-config", opA, ...promptFileMcp.args, "--resume", resumeConversationId]);
      } finally {
        await promptFileMcp.lease.cleanup();
      }
      for (const operatorArgs of [
        ["--mcp-config", "--", opA],
        ["--mcp-config", opA, "--model", "opus", "a prompt"],
        ["--mcp-config", opA, "--", "a prompt"],
        // An undocumented option's value is consumed by the scan but never proves configuration.
        ["--prefill", "draft text", "--mcp-config", opA],
        // ...including one shaped like an option, which the raw positional check would accept.
        ["--prefill", "--file", "--mcp-config", opA],
        ["--mcp-config", opA, "--plan-mode-instructions", "--model"],
      ]) {
        await assert.rejects(restoreWith(operatorArgs)("claude", { ...request, nativeMcp: mcpOption("claude") }), /cannot restore/u, JSON.stringify(operatorArgs));
        if (operatorArgs[0] === "--prefill" || operatorArgs.includes("--plan-mode-instructions")) {
          await assert.rejects(restoreWith(operatorArgs)("claude", request), /unproven startup value for --(prefill|plan-mode-instructions)/u);
        }
      }
    }

    // Strict scope, a malformed separated occurrence, or a visible selected-name
    // entry: declined with nothing staged and the exact operator argv.
    const escapedKey = `{"mcpServers":{"${HOST_SERVER_NAME.replace(/_/gu, "\\u005f")}":{"type":"stdio","command":"/bin/true"}}}`;
    for (const operatorArgs of [
      ["--mcp-config", opA, "--strict-mcp-config"],
      ["--strict-mcp-config", `--mcp-config=${opA}`, "--mcp-config", opB],
      // The strict flag after a `--` that is `--name`'s value is real.
      [`--mcp-config=${opA}`, "--name", "--", "--strict-mcp-config"],
      // A real strict flag after a prompt filename that spells `--mcp-config`.
      ["--system-prompt-file", "--mcp-config", "--strict-mcp-config", "--mcp-config", opA],
      ["--append-system-prompt-file", "--", "--strict-mcp-config", `--mcp-config=${opA}`],
      ["--prefill", "--mcp-config", "--strict-mcp-config", "--mcp-config", opA],
      ["--mcp-config", opA, escapedKey],
      ["--model", "opus", "--mcp-config", "--", "prompt"],
      ["--mcp-config", opA, JSON.stringify({ mcpServers: { [HOST_SERVER_NAME]: { type: "stdio", command: "/bin/true" } } })],
    ]) {
      const config = configWith({ op: { adapter: "claude-cli", command: claudeCommand, args: operatorArgs, review: {} } });
      const launcher = launcherFor(config, { syntheticAcl: acl });
      const request = { workspace, env: { PATH: bin }, targetId: "external:op" };
      const unarmed = await launcher("claude", request);
      const declined = await launcher("claude", { ...request, nativeMcp: mcpOption("claude") });
      unavailable(declined.nativeMcp, "operator-mcp-override");
      assert.deepEqual(declined.args, operatorArgs);
      assert.deepEqual(declined.args, unarmed.args);
      assert.deepEqual(declined.env, unarmed.env);
    }
    assert.equal(artifactRootCount(), before, "every lease was released and no decline staged anything");
    assert.deepEqual(snapshot(), filesBefore, "operator MCP files are never modified");
  }, 0o700, acl);
});

test("the one scanner records Claude's variadic --mcp-config values as data without reclassifying any token", () => {
  const options = (args: string[]) => scanNativeArgPositions("claude", args, "synthetic-target").options;
  assert.deepEqual(options(["--mcp-config", "a.json", "b.json", "-", "--model", "opus", "prompt"]), [
    { tokenIndex: 0, name: "--mcp-config", operand: "a.json", variadicValues: ["b.json", "-"] },
    { tokenIndex: 4, name: "--model", operand: "opus" },
  ]);
  // Attached: exactly one value, the following token is not continued.
  assert.deepEqual(options(["--mcp-config=a.json", "prompt"]), [{ tokenIndex: 0, name: "--mcp-config", attached: "a.json" }]);
  // A separated operand is taken unconditionally; the run stops at an option-like token or `--`.
  assert.deepEqual(options(["--mcp-config", "-dash.json", "b.json", "--", "c.json"]), [
    { tokenIndex: 0, name: "--mcp-config", operand: "-dash.json", variadicValues: ["b.json"] },
  ]);
  // Claude takes `--` as a required operand (declined by preparation as malformed),
  // and the variadic run continues after it.
  assert.deepEqual(options(["--mcp-config", "--", "a.json"]), [
    { tokenIndex: 0, name: "--mcp-config", operand: "--", variadicValues: ["a.json"] },
  ]);
  // `--` as another option's operand: parsing continues, so a later strict flag is real.
  const strictAfterName = scanNativeArgPositions("claude", ["--mcp-config=o.json", "--name", "--", "--strict-mcp-config"], "synthetic-target");
  assert.equal(strictAfterName.terminatorIndex, -1);
  assert.deepEqual(strictAfterName.options.map((option) => option.name), ["--mcp-config", "--name", "--strict-mcp-config"]);
  assert.equal(strictAfterName.options[1]!.operand, "--");
  // A genuine terminator still ends option parsing.
  const genuine = scanNativeArgPositions("claude", ["--mcp-config=o.json", "--", "--strict-mcp-config"], "synthetic-target");
  assert.equal(genuine.terminatorIndex, 1);
  assert.equal(genuine.insertionIndex, 1);
  assert.deepEqual(genuine.options.map((option) => option.name), ["--mcp-config"]);
  // Codex keeps its boundary rule: a `--` where an operand is expected is the terminator.
  const codex = scanNativeArgPositions("codex", ["-m", "--", "-c", "x=1"], "synthetic-target");
  assert.equal(codex.terminatorIndex, 1);
  assert.equal(codex.insertionIndex, 0);
  // Another option's operand is data, even when it spells an MCP option.
  assert.deepEqual(options(["--system-prompt", "--mcp-config", "x"]), [{ tokenIndex: 0, name: "--system-prompt", operand: "--mcp-config" }]);
  // Non-variadic options never gain continuation values.
  assert.deepEqual(options(["--settings", "s.json", "prompt"]), [{ tokenIndex: 0, name: "--settings", operand: "s.json" }]);
  // Values of the run are operands: an extensionless relative config named `mcp`
  // (or an empty value, which Claude drops) is data, not a subcommand.
  assert.deepEqual(options(["--mcp-config", "a.json", "mcp", "", "--model", "opus"]), [
    { tokenIndex: 0, name: "--mcp-config", operand: "a.json", variadicValues: ["mcp", ""] },
    { tokenIndex: 4, name: "--model", operand: "opus" },
  ]);
  // A genuine bare subcommand stays refused: alone, after other options, or after
  // the attached spelling, which never continues.
  for (const args of [["mcp"], ["--model", "opus", "mcp"], ["--mcp-config=a.json", "mcp"], ["--mcp-config", "a.json", "--model", "opus", "mcp"]]) {
    assert.throws(() => options(args), /headless or service mode/u, JSON.stringify(args));
  }
  // Both spellings of Claude's tool allow/deny lists are refused like the camel-case ones.
  for (const args of [
    ["--mcp-config", "a.json", "--allowed-tools", "Read"],
    ["--mcp-config=a.json", "--disallowed-tools=Read"],
    ["--allowed-tools=Read"],
    ["--disallowed-tools", "Read"],
    ["--mcp-config", "a.json", "--allowedTools", "Read"],
  ]) {
    assert.throws(() => options(args), /approval or sandbox bypass option/u, JSON.stringify(args));
  }
  // Past a genuine terminator the same spelling is prompt data.
  assert.deepEqual(options(["--mcp-config=a.json", "--", "--allowed-tools", "Read"]).map((option) => option.name), ["--mcp-config"]);
  // Undocumented required-value options consume their operand like documented ones.
  assert.deepEqual(options(["--prefill", "--strict-mcp-config", "--mcp-config=a.json"]), [
    { tokenIndex: 0, name: "--prefill", operand: "--strict-mcp-config" },
    { tokenIndex: 2, name: "--mcp-config", attached: "a.json" },
  ]);
  // Printable-string validation still covers the run.
  assert.throws(() => options(["--mcp-config", "a.json", "b\u0007.json"]), /not a printable string/u);
});

test("owned Codex places the override on the backend render only, after the operator's -c tokens; the TUI, descriptor, and non-owned Codex stay unarmed", async () => {
  // The assertion is where the owned renders place the override, not the DACL.
  const acl = syntheticWindowsPolicy("owned Codex backend render placement");
  await fixture(async (root, bin) => {
    const codexCommand = await fakeExecutable(join(bin, "codex"));
    const workspace = join(root, "workspace");
    await mkdir(workspace);
    const before = artifactRootCount();
    const config = configWith({
      op: { adapter: "codex-cli", command: codexCommand, args: ["-c", "mcp_servers.other.command=\"x\"", "-m", "o3"], review: {} },
    });
    const owned = launcherFor(config, { ownedCodexBackend: true, syntheticAcl: acl });
    const request = { workspace, env: { PATH: bin }, targetId: "external:op" };
    const unarmed = await owned("codex", request);
    const armed = await owned("codex", { ...request, nativeMcp: mcpOption("codex") });
    const mcp = prepared(armed.nativeMcp);
    try {
      assert.equal(mcp.placement, "codex-owned-backend");
      assert.deepEqual(armed.args, unarmed.args, "the ordinary descriptor argv is unarmed");
      assert.deepEqual(armed.env, unarmed.env);
      const unarmedBackend = ownedPlanOf(unarmed).renderBackend(OWNED_CONTROL, { PATH: bin });
      const armedBackend = ownedPlanOf(armed).renderBackend(OWNED_CONTROL, { PATH: bin });
      assert.deepEqual(unarmedBackend.args, ["-c", "mcp_servers.other.command=\"x\"", ...OWNED_CONTROL]);
      assert.deepEqual(armedBackend.args, ["-c", "mcp_servers.other.command=\"x\"", ...mcp.args, ...OWNED_CONTROL]);
      assert.deepEqual(armedBackend.env, unarmedBackend.env, "the backend environment gains nothing");
      const unarmedTui = ownedPlanOf(unarmed).renderTui(OWNED_TUI_CONNECTION);
      const armedTui = ownedPlanOf(armed).renderTui(OWNED_TUI_CONNECTION);
      assert.deepEqual(armedTui.args, unarmedTui.args, "the TUI never receives the MCP override");
      assert.deepEqual(armedTui.env, unarmedTui.env);
      assertNoToken({ a: armed.args, b: armedBackend, t: armedTui, e: armed.env, be: ownedPlanOf(armed).backendEnv }, "the owned renders");
    } finally {
      await mcp.lease.cleanup();
    }

    const plain = launcherFor(config, { syntheticAcl: acl });
    const plainUnarmed = await plain("codex", request);
    const legacy = await plain("codex", { ...request, nativeMcp: mcpOption("codex") });
    unavailable(legacy.nativeMcp, "codex-backend-not-owned");
    assert.deepEqual(legacy.args, plainUnarmed.args);
    assert.deepEqual(legacy.env, plainUnarmed.env);
    assert.equal(artifactRootCount(), before);
  }, 0o700, acl);
});

test("a malformed or cross-backend MCP option is refused before environment, discovery, hook, or artifact work", async () => {
  await fixture(async (root, bin) => {
    await fakeExecutable(join(bin, "claude"));
    const workspace = join(root, "workspace");
    await mkdir(workspace);
    const before = artifactRootCount();
    const hookRootsBefore = readdirSync(tmpdir()).filter((name) => name.startsWith("prg-native-hook-")).length;
    const launcher = launcherFor(configWith({}));
    // PATH points nowhere: a later stage would fail with "not found", so the MCP
    // refusal surfacing proves it ran first.
    const request = { workspace, env: { PATH: join(root, "nowhere") }, nativeHook: { bootstrap: hookBootstrapFor("claude") } };
    for (const nativeMcp of [
      { bootstrap: mcpBootstrapFor("codex") },
      { bootstrap: hookBootstrapFor("claude") },
      {},
      null,
    ]) {
      await assert.rejects(
        launcher("claude", { ...request, nativeMcp: nativeMcp as never }),
        /native MCP (bootstrap is registered for codex|launch option must carry)/u,
      );
    }
    assert.equal(artifactRootCount(), before);
    assert.equal(readdirSync(tmpdir()).filter((name) => name.startsWith("prg-native-hook-")).length, hookRootsBefore);
  });
});

test("a Windows launch whose artifact parent cannot be proven keeps its descriptor unchanged and stages nothing", async () => {
  // PRODUCTION Windows policy: the real policy refuses the exact missing parent,
  // so the descriptor really is unchanged because nothing could be staged.
  await fixture(async (root, bin) => {
    const exe = await fakeExecutable(join(bin, WINDOWS ? "claude" : "claude.exe"));
    const workspace = join(root, "workspace");
    await mkdir(workspace);
    const before = artifactRootCount();
    const entriesBefore = readdirSync(root).sort();
    // Off Windows the default trusted DACL helper cannot prove anything. On
    // native Windows the real preparation runs against an exact missing parent
    // inside the owned fixture, so the real policy refuses it and nothing can
    // fall back to the real LOCALAPPDATA.
    const launcher = createNativeCliLauncher(configWith({
      op: { adapter: "claude-cli", command: exe, args: ["--model", "opus"], review: {} },
    }), {
      platform: "win32",
      ...(WINDOWS ? {
        nativeMcpPreparation: (request: NativeMcpLaunchPreparationInput) => prepareNativeMcpLaunch({
          ...request,
          artifactParent: join(root, "missing-parent"),
          hostEnvironment: WINDOWS_HOST_ENVIRONMENT,
        }),
      } : {}),
    });
    const request = { workspace, env: { PATH: bin }, targetId: "external:op" };
    const unarmed = await launcher("claude", request);
    const armed = await launcher("claude", { ...request, nativeMcp: mcpOption("claude") });
    unavailable(armed.nativeMcp, "artifact-path-unprotected");
    assert.deepEqual(armed.args, unarmed.args);
    assert.deepEqual(armed.env, unarmed.env);
    assert.deepEqual(readdirSync(root).sort(), entriesBefore);
    assert.equal(artifactRootCount(), before);
  });
});

/** Another valid stable host name, to prove the name is the supplied one rather than a constant. */
const OTHER_HOST_SERVER_NAME = `${NATIVE_MCP_SERVER_NAME_PREFIX}${"f".repeat(NATIVE_MCP_SERVER_NAME_SUFFIX_LENGTH)}`;

test("both providers stage the same supplied host server name with no provider proof or inventory; the name is the caller's, not a constant", async () => {
  // The assertion is which name the generated definitions carry, not the DACL.
  const acl = syntheticWindowsPolicy("the supplied host server name");
  const before = artifactRootCount();
  assert.ok(isValidNativeMcpServerName(HOST_SERVER_NAME) && isValidNativeMcpServerName(OTHER_HOST_SERVER_NAME));
  for (const serverName of [HOST_SERVER_NAME, OTHER_HOST_SERVER_NAME]) {
    // The ordinary path: no operator MCP settings, no compatibility proof.
    // Each lease is released by its own finally, so a later failure cannot strand an earlier one.
    const claude = prepared(await prepareNativeMcpLaunch(seamedInput("claude", [], acl, { serverName })));
    try {
      assert.equal(claude.serverName, serverName);
      const configFile = join(claude.lease.root, "claude-mcp-config.json");
      assert.deepEqual(Object.keys(JSON.parse(readFileSync(configFile, "utf8")).mcpServers), [serverName]);
      const codex = prepared(await prepareNativeMcpLaunch(seamedInput("codex", [], acl, { serverName })));
      try {
        assert.equal(codex.serverName, serverName);
        assert.equal(codex.args.length, 2);
        assert.equal(codex.args[0], "-c");
        assert.ok(codex.args[1]!.startsWith(`mcp_servers.${serverName}={command=`), codex.args[1]);
      } finally {
        await codex.lease.cleanup();
      }
    } finally {
      await claude.lease.cleanup();
    }
  }
  assert.equal(artifactRootCount(), before);
});

test("an absent or invalid host server name is refused before any role check, path work, or artifact", async () => {
  const before = artifactRootCount();
  const invalid: unknown[] = [
    undefined,
    null,
    42,
    "",
    "pi_review_gate",
    NATIVE_MCP_SERVER_NAME_PREFIX,
    `${NATIVE_MCP_SERVER_NAME_PREFIX}${"a".repeat(NATIVE_MCP_SERVER_NAME_SUFFIX_LENGTH - 1)}`,
    `${NATIVE_MCP_SERVER_NAME_PREFIX}${"a".repeat(NATIVE_MCP_SERVER_NAME_SUFFIX_LENGTH + 1)}`,
    `${NATIVE_MCP_SERVER_NAME_PREFIX}${"A".repeat(NATIVE_MCP_SERVER_NAME_SUFFIX_LENGTH)}`,
    `${NATIVE_MCP_SERVER_NAME_PREFIX}${"g".repeat(NATIVE_MCP_SERVER_NAME_SUFFIX_LENGTH)}`,
    `other_${"a".repeat(NATIVE_MCP_SERVER_NAME_SUFFIX_LENGTH)}`,
    ` ${HOST_SERVER_NAME}`,
    `${HOST_SERVER_NAME}\n`,
    HOST_SERVER_NAME.toUpperCase(),
    "claude-opus-4",
  ];
  for (const backend of ["claude", "codex"] as const) {
    for (const serverName of invalid) {
      assert.equal(isValidNativeMcpServerName(serverName), false, `${JSON.stringify(serverName)} is not a host server name`);
      await assert.rejects(
        prepareNativeMcpLaunch(input(backend, [], { serverName: serverName as string, env: { [RUNTIME_ROLE_ENV]: "executor" } })),
        /stable host MCP server name/u,
      );
    }
    const { serverName: _omitted, ...withoutName } = input(backend, []);
    await assert.rejects(prepareNativeMcpLaunch(withoutName as NativeMcpLaunchPreparationInput), /stable host MCP server name/u);
  }
  assert.equal(artifactRootCount(), before, "no refusal staged an artifact");
});

test("an operator argv entry that names the selected host server declines; unrelated and differently named servers stay untouched", async () => {
  // The assertion is which operator entry the scan sees as naming the selected
  // server; the accepted launches run on the synthetic recording policy.
  const acl = syntheticWindowsPolicy("an operator entry naming the selected server");
  const before = artifactRootCount();
  // Observed conflicts: the selected name in real option position, by tool namespace.
  for (const args of [
    ["-c", `mcp_servers.${HOST_SERVER_NAME}.enabled=false`],
    ["--config", `mcp_servers.${HOST_SERVER_NAME.toUpperCase()}.command="x"`],
    ["-c", "mcp_servers.github.command=\"gh\"", "-c", `mcp_servers."${HOST_SERVER_NAME}"={}`],
  ]) {
    unavailable(await prepareNativeMcpLaunch(input("codex", args)), "operator-mcp-override");
  }
  // Claude: an inline JSON --mcp-config input that defines the selected server
  // (decoded key, by tool namespace) declines, in every supported spelling, as
  // does an input that starts like JSON but does not parse.
  const inline = (name: string) => JSON.stringify({ mcpServers: { [name]: { type: "stdio", command: "/bin/true" } } });
  const escapedKey = `{"mcpServers":{"${HOST_SERVER_NAME.replace(/_/gu, "\\u005f")}":{"type":"stdio","command":"/bin/true"}}}`;
  assert.ok(!escapedKey.includes(HOST_SERVER_NAME), "the escaped spelling hides the literal name");
  assert.deepEqual(Object.keys(JSON.parse(escapedKey).mcpServers), [HOST_SERVER_NAME]);
  for (const args of [
    ["--mcp-config", inline(HOST_SERVER_NAME)],
    [`--mcp-config=${inline(HOST_SERVER_NAME.toUpperCase())}`],
    ["--mcp-config", "/etc/operator.json", inline(HOST_SERVER_NAME.replace(/_/gu, "-"))],
    ["--mcp-config=/etc/a.json", "--model", "opus", "--mcp-config", "/etc/b.json", "-", inline(HOST_SERVER_NAME)],
    ["--mcp-config", escapedKey],
    [`--mcp-config= ${escapedKey} `],
    ["--mcp-config", "/etc/operator.json", `{"mcpServers":{"${HOST_SERVER_NAME}":`],
  ]) {
    unavailable(await prepareNativeMcpLaunch(input("claude", args)), "operator-mcp-override");
  }
  assert.equal(artifactRootCount(), before, "a declined request stages nothing");

  // Other inline servers and file paths are joined; their contents are never read.
  for (const args of [
    ["--mcp-config", inline("operator_one"), "/etc/operator.json"],
    [`--mcp-config=${inline(`${NATIVE_MCP_SERVER_NAME_PREFIX}extra`)}`],
    // A prefix-sharing server name is a different server.
    ["--mcp-config", inline(`${HOST_SERVER_NAME}_backup`)],
    [`--mcp-config=${inline(`backup_${HOST_SERVER_NAME}`)}`],
    // A file path is opaque even when it happens to spell the host name.
    ["--mcp-config", `/etc/${HOST_SERVER_NAME}.json`, `./${HOST_SERVER_NAME}`],
    // The selected name past the boundary is prompt data, not an input.
    ["--mcp-config", "/etc/operator.json", "--", inline(HOST_SERVER_NAME)],
  ]) {
    const outcome = prepared(await prepareNativeMcpLaunch(seamedInput("claude", args, acl)));
    await outcome.lease.cleanup();
  }
  // The same inline entry is unrelated when the host selected another name.
  const other = prepared(await prepareNativeMcpLaunch(seamedInput("claude", ["--mcp-config", inline(HOST_SERVER_NAME)], acl, {
    serverName: OTHER_HOST_SERVER_NAME,
  })));
  await other.lease.cleanup();
  assert.equal(artifactRootCount(), before);

  // The same operator entry is unrelated when the host selected another name,
  // as are the legacy fixed name and prefix-sharing names.
  for (const args of [
    ["-c", `mcp_servers.${HOST_SERVER_NAME}.enabled=false`],
    ["-c", "mcp_servers.pi_review_gate.command=\"x\"", "-c", `mcp_servers.${NATIVE_MCP_SERVER_NAME_PREFIX}extra.command="y"`],
  ]) {
    const outcome = prepared(await prepareNativeMcpLaunch(seamedInput("codex", args, acl, { serverName: OTHER_HOST_SERVER_NAME })));
    assert.ok(outcome.args[1]!.startsWith(`mcp_servers.${OTHER_HOST_SERVER_NAME}=`));
    await outcome.lease.cleanup();
  }
  assert.equal(artifactRootCount(), before);
});

test("the launcher arms Claude and owned Codex with the same host name and no provider proof, declines an observed selected-name conflict, and refuses an absent or invalid name before discovery", async () => {
  // PRODUCTION Windows policy: this is the native launcher evidence — the real
  // launcher through real staging for both providers, with a real private config.
  await fixture(async (root, bin) => {
    await fakeExecutable(join(bin, "claude"));
    const codexCommand = await fakeExecutable(join(bin, "codex"));
    const workspace = join(root, "workspace");
    await mkdir(workspace);
    const before = artifactRootCount();
    const base = { workspace, env: { PATH: bin } };
    const launcher = launcherFor(configWith({}));
    const owned = launcherFor(configWith({}), { ownedCodexBackend: true });

    // Each lease is released by its own finally, so a later failure cannot strand an earlier one.
    const claude = await launcher("claude", { ...base, nativeMcp: mcpOption("claude") });
    const claudeMcp = prepared(claude.nativeMcp);
    try {
      assert.equal(claudeMcp.serverName, HOST_SERVER_NAME);
      const configFile = join(claudeMcp.lease.root, "claude-mcp-config.json");
      assert.ok(claude.args.includes(`--mcp-config=${configFile}`));
      assert.deepEqual(Object.keys(JSON.parse(readFileSync(configFile, "utf8")).mcpServers), [HOST_SERVER_NAME]);
      const codex = await owned("codex", { ...base, nativeMcp: mcpOption("codex") });
      const codexMcp = prepared(codex.nativeMcp);
      try {
        assert.equal(codexMcp.serverName, HOST_SERVER_NAME);
        const backendArgs = ownedPlanOf(codex).renderBackend(OWNED_CONTROL, { PATH: bin }).args;
        assert.ok(backendArgs.some((arg) => arg.startsWith(`mcp_servers.${HOST_SERVER_NAME}=`)));
        // No approval, permission, or trust posture moves on either child.
        for (const arg of [...claude.args, ...backendArgs]) {
          assert.ok(!/permission|approval|allowed-?tools|strict-mcp|trust|sandbox/iu.test(arg), arg);
        }
      } finally {
        await codexMcp.lease.cleanup();
      }
    } finally {
      await claudeMcp.lease.cleanup();
    }

    // An operator entry for the selected name is an observed conflict: declined, renders unchanged.
    const conflicting = launcherFor(configWith({
      op: { adapter: "codex-cli", command: codexCommand, args: ["-c", `mcp_servers.${HOST_SERVER_NAME}.command="x"`], review: {} },
    }), { ownedCodexBackend: true });
    const request = { ...base, targetId: "external:op" };
    const unarmed = await conflicting("codex", request);
    const declined = await conflicting("codex", { ...request, nativeMcp: mcpOption("codex") });
    unavailable(declined.nativeMcp, "operator-mcp-override");
    assert.deepEqual(
      ownedPlanOf(declined).renderBackend(OWNED_CONTROL, { PATH: bin }).args,
      ownedPlanOf(unarmed).renderBackend(OWNED_CONTROL, { PATH: bin }).args,
    );

    // PATH points nowhere: the name refusal surfacing proves it ran before discovery.
    const nowhere = { workspace, env: { PATH: join(root, "nowhere") } };
    for (const nativeMcp of [
      { bootstrap: mcpBootstrapFor("claude") },
      { bootstrap: mcpBootstrapFor("claude"), serverName: "pi_review_gate" },
      { bootstrap: mcpBootstrapFor("claude"), serverName: "claude-opus-4" },
    ]) {
      await assert.rejects(launcher("claude", { ...nowhere, nativeMcp: nativeMcp as never }), /stable host MCP server name/u);
    }
    assert.equal(artifactRootCount(), before);
  });
});

test("a failure at any staging point rolls back every created entry, and an unprotected parent is rejected before anything is created", async () => {
  // The assertion is that real staging rolls back exactly what it created on the
  // real filesystem; nothing here asserts what a DACL says.
  const acl = syntheticWindowsPolicy("staging rollback matrix");
  const stages: NativeMcpStagingStage[] = [
    "root-before-open", "root-created",
    "bootstrap-opened", "bootstrap-protected", "bootstrap-written",
    "config-opened", "config-protected", "config-written",
  ];
  // On native Windows the `config-protected` point runs unseamed instead: it is
  // the one rollback where a just-protected file whose handle is still open has
  // to be removed alongside an already-written private bootstrap, under a real
  // private DACL — an interaction the retained production success and relay cases
  // never see, because their handles closed. Every other point stays synthetic, so
  // all eight points still run on both platforms.
  const syntheticStages = WINDOWS ? stages.filter((stage) => stage !== "config-protected") : stages;
  await fixture(async (root) => {
    const parent = await protectedDirectory(join(root, "parent"), acl);
    for (const failAt of syntheticStages) {
      const seen: NativeMcpStagingStage[] = [];
      const outcome = await prepareNativeMcpLaunch(seamedInput("claude", [], acl, {
        artifactParent: parent,
        stagingProbe: (stage) => {
          seen.push(stage);
          if (stage === failAt) throw new Error(`injected failure at ${stage}`);
        },
      }));
      unavailable(outcome, "artifact-staging-failed");
      assert.equal(seen[seen.length - 1], failAt, `the probe reached ${failAt}`);
      assert.deepEqual(readdirSync(parent), [], `nothing survives a failure at ${failAt}`);
    }
    if (WINDOWS) {
      // PRODUCTION Windows policy for exactly that point: the real policy protects
      // this parent, the artifact root, and both files before the fault is injected.
      const protectedParent = await protectedDirectory(join(root, "production-parent"));
      const seen: NativeMcpStagingStage[] = [];
      const outcome = await prepareNativeMcpLaunch(input("claude", [], {
        artifactParent: protectedParent,
        stagingProbe: (stage) => {
          seen.push(stage);
          if (stage === "config-protected") throw new Error("injected failure at config-protected");
        },
      }));
      unavailable(outcome, "artifact-staging-failed");
      assert.equal(seen[seen.length - 1], "config-protected", "the probe reached config-protected");
      assert.deepEqual(readdirSync(protectedParent), [], "nothing survives a failure at config-protected");
    }
    // Without a fault every stage is observed in order.
    acl.reset();
    const seen: NativeMcpStagingStage[] = [];
    const outcome = prepared(await prepareNativeMcpLaunch(seamedInput("claude", [], acl, { artifactParent: parent, stagingProbe: (stage) => { seen.push(stage); } })));
    try {
      assert.deepEqual(seen, stages);
      // On Windows the synthetic policy is the only substitution here, so the
      // record also proves the real staging code drove the real policy contract,
      // in order, for each entry it created. POSIX proves the same order through
      // `seen` and its mode bits, and never consults a Windows policy at all.
      if (WINDOWS) {
        assert.deepEqual(acl.stepsUnder(outcome.lease.root), [
          ["protectCreatedDirectory", outcome.lease.root],
          ["protectCreatedFile", join(outcome.lease.root, "native-mcp-bootstrap.json")],
          ["protectCreatedFile", join(outcome.lease.root, "claude-mcp-config.json")],
        ]);
      }
    } finally {
      await outcome.lease.cleanup();
    }
    assert.deepEqual(readdirSync(parent), []);
  }, 0o700, acl);
});

test("a group/other-writable parent is rejected before any staging point is reached", { skip: POSIX_ONLY }, async () => {
  // POSIX mode bits only; Windows unprotected parents are refused by the real
  // policy in the relay-entry/parent test above.
  await fixture(async (root) => {
    const open = join(root, "world-writable");
    await mkdir(open);
    await chmod(open, 0o777);
    const seen: NativeMcpStagingStage[] = [];
    unavailable(await prepareNativeMcpLaunch(input("codex", [], { artifactParent: open, stagingProbe: (stage) => { seen.push(stage); } })), "artifact-path-unprotected");
    assert.deepEqual(seen, [], "no staging point was ever reached");
    assert.deepEqual(readdirSync(open), [], "nothing was created in the unprotected parent");
    // Nothing anywhere in the fixture carries the token.
    assert.ok(filesUnder(root).every((file) => !file.text.includes(MCP_TOKEN)));
  }, 0o755);
});

test("an unlinked-then-recreated bootstrap is preserved, while a consumed bootstrap with no replacement is reported absent", async () => {
  // The assertion is identity, pinned descriptors, and what cleanup may report.
  const acl = syntheticWindowsPolicy("a recreated bootstrap and a consumed one");
  await fixture(async (root) => {
    const openDescriptors = (): number | undefined => {
      try { return readdirSync("/proc/self/fd").length; } catch { return undefined; }
    };
    const descriptorsBefore = openDescriptors();
    const recreated = prepared(await prepareNativeMcpLaunch(seamedInput("codex", [], acl, { artifactParent: root })));
    if (descriptorsBefore !== undefined) {
      // The root and the bootstrap stay pinned while the lease is live.
      assert.equal(openDescriptors(), descriptorsBefore + 2);
    }
    // A replacement with a different identity at the bootstrap path (see replaceWithFresh).
    const movedBootstrap = await replaceWithFresh(bootstrapFileOf(recreated.lease), "replacement\n", root);
    try {
      const first = await recreated.lease.cleanup();
      assert.deepEqual(first.removed, []);
      assert.deepEqual(first.absent, []);
      assert.deepEqual([...first.preserved].sort(), [bootstrapFileOf(recreated.lease), recreated.lease.root].sort());
      assert.equal(readFileSync(bootstrapFileOf(recreated.lease), "utf8"), "replacement\n", "the replacement survives");
      if (descriptorsBefore !== undefined) assert.equal(openDescriptors(), descriptorsBefore, "cleanup releases every pinned descriptor");
    } finally {
      await recreated.lease.cleanup();
      await removeOwned(movedBootstrap);
      await rm(recreated.lease.root, { recursive: true, force: true });
    }

    const consumed = prepared(await prepareNativeMcpLaunch(seamedInput("codex", [], acl, { artifactParent: root })));
    await unlink(bootstrapFileOf(consumed.lease));
    const second = await consumed.lease.cleanup();
    assert.deepEqual(second.absent, [bootstrapFileOf(consumed.lease)]);
    assert.deepEqual(second.removed, [consumed.lease.root]);
    assert.deepEqual(second.preserved, []);
    assert.deepEqual(readdirSync(root).filter((name) => name.startsWith(NATIVE_MCP_ARTIFACT_ROOT_PREFIX)), []);
  }, 0o700, acl);
});

test("a cleanup lookup that fails for any reason but a missing entry preserves the file instead of reporting it absent", async () => {
  // The assertion is what cleanup may conclude from a failed lookup, not the DACL.
  const acl = syntheticWindowsPolicy("a cleanup lookup that fails");
  // The module calls `lstatSync` through the shared builtin at call time, so a
  // scoped wrapper injects EACCES for exactly the chosen paths.
  const fsModule = require("node:fs") as { lstatSync: (...args: unknown[]) => unknown };
  const original = fsModule.lstatSync;
  const failing = new Set<string>();
  fsModule.lstatSync = (...args: unknown[]) => {
    if (typeof args[0] === "string" && failing.has(args[0])) {
      throw Object.assign(new Error(`EACCES: permission denied, lstat '${args[0]}'`), { code: "EACCES" });
    }
    return original.apply(fsModule, args);
  };
  try {
    await fixture(async (root) => {
      // The bootstrap lookup fails: the credential file survives and is preserved.
      const unreadable = prepared(await prepareNativeMcpLaunch(seamedInput("codex", [], acl, { artifactParent: root })));
      failing.add(bootstrapFileOf(unreadable.lease));
      const first = await unreadable.lease.cleanup();
      failing.clear();
      assert.deepEqual(first.absent, []);
      assert.deepEqual(first.removed, []);
      assert.deepEqual([...first.preserved].sort(), [bootstrapFileOf(unreadable.lease), unreadable.lease.root].sort());
      assert.equal(readFileSync(bootstrapFileOf(unreadable.lease), "utf8"), encodeNativeMcpBootstrap(mcpBootstrapFor("codex")));
      await rm(unreadable.lease.root, { recursive: true, force: true });

      // The root lookup fails too: nothing is reported absent and nothing is removed.
      const unreadableRoot = prepared(await prepareNativeMcpLaunch(seamedInput("claude", [], acl, { artifactParent: root })));
      failing.add(unreadableRoot.lease.root);
      const second = await unreadableRoot.lease.cleanup();
      failing.clear();
      assert.deepEqual(second.absent, []);
      assert.deepEqual(second.removed, []);
      assert.equal(second.preserved.length, 3);
      assert.ok(lstatSync(bootstrapFileOf(unreadableRoot.lease)).isFile(), "the bootstrap is still on disk");
      await rm(unreadableRoot.lease.root, { recursive: true, force: true });

      // The genuinely consumed case still reports absent.
      const consumed = prepared(await prepareNativeMcpLaunch(seamedInput("codex", [], acl, { artifactParent: root })));
      await unlink(bootstrapFileOf(consumed.lease));
      const third = await consumed.lease.cleanup();
      assert.deepEqual(third.absent, [bootstrapFileOf(consumed.lease)]);
      assert.deepEqual(third.removed, [consumed.lease.root]);
    }, 0o700, acl);
  } finally {
    fsModule.lstatSync = original;
  }
});

/**
 * Scoped fault injection through the shared `node:fs` builtin, which the module
 * reads at call time. Every wrapper is restored before the test settles.
 */
async function withFsFaults(
  faults: {
    lstat?: (path: string) => boolean;
    afterOpen?: (path: string, fd: number) => void;
    fstat?: (fd: number) => void;
  },
  run: () => Promise<void>,
): Promise<void> {
  const fsModule = require("node:fs") as Record<string, (...args: unknown[]) => unknown>;
  const originals = { lstatSync: fsModule.lstatSync!, openSync: fsModule.openSync!, fstatSync: fsModule.fstatSync! };
  fsModule.lstatSync = (...args: unknown[]) => {
    if (typeof args[0] === "string" && faults.lstat?.(args[0])) {
      throw Object.assign(new Error(`EACCES: permission denied, lstat '${args[0]}'`), { code: "EACCES" });
    }
    return originals.lstatSync.apply(fsModule, args);
  };
  fsModule.openSync = (...args: unknown[]) => {
    const fd = originals.openSync.apply(fsModule, args) as number;
    if (typeof args[0] === "string") faults.afterOpen?.(args[0], fd);
    return fd;
  };
  fsModule.fstatSync = (...args: unknown[]) => {
    if (typeof args[0] === "number") faults.fstat?.(args[0]);
    return originals.fstatSync.apply(fsModule, args);
  };
  try {
    await run();
  } finally {
    Object.assign(fsModule, originals);
  }
}

test("a staging failure whose rollback cannot remove the written bootstrap reports the surviving paths instead of hiding them", async () => {
  // The assertion is what a failed rollback reports about real files on disk.
  const acl = syntheticWindowsPolicy("a rollback that cannot remove the bootstrap");
  await fixture(async (root) => {
    const parent = await protectedDirectory(join(root, "parent"), acl);
    let unreadable: string | undefined;
    await withFsFaults({ lstat: (path) => path === unreadable }, async () => {
      const outcome = await prepareNativeMcpLaunch(seamedInput("codex", [], acl, {
        artifactParent: parent,
        stagingProbe: (stage) => {
          if (stage !== "bootstrap-written") return;
          const [rootName] = readdirSync(parent);
          unreadable = join(parent, rootName!, "native-mcp-bootstrap.json");
          throw new Error("injected failure after the bootstrap was written");
        },
      }));
      unreadable = undefined;
      assert.equal(outcome.mcp, "unavailable");
      if (outcome.mcp !== "unavailable") throw new Error("unreachable");
      assert.equal(outcome.reason, "artifact-staging-failed");
      const [rootName] = readdirSync(parent);
      const stagedRoot = join(parent, rootName!);
      const bootstrapFile = join(stagedRoot, "native-mcp-bootstrap.json");
      assert.deepEqual(outcome.rollback?.removed, []);
      assert.deepEqual([...(outcome.rollback?.preserved ?? [])].sort(), [bootstrapFile, stagedRoot].sort());
      assert.equal(readFileSync(bootstrapFile, "utf8"), encodeNativeMcpBootstrap(mcpBootstrapFor("codex")), "the bootstrap is still on disk");
      assertNoToken(outcome, "the failure outcome");
    });
  }, 0o700, acl);

  // A clean rollback adds no rollback field at all.
  await fixture(async (root) => {
    const outcome = await prepareNativeMcpLaunch(seamedInput("codex", [], acl, {
      artifactParent: root,
      stagingProbe: (stage) => { if (stage === "bootstrap-written") throw new Error("injected"); },
    }));
    assert.deepEqual(outcome, { mcp: "unavailable", backend: "codex", reason: "artifact-staging-failed" });
  }, 0o700, acl);
});

test("an artifact whose identity could never be read is never removed: a replacement survives and is reported", async () => {
  // The assertion is ownership of real created entries under injected IO faults.
  const acl = syntheticWindowsPolicy("an artifact identity that could never be read");
  await fixture(async (root) => {
    const parent = await protectedDirectory(join(root, "parent"), acl);
    let target: { path: string; fd: number } | undefined;
    let swapped = false;
    // Windows: the open original is moved aside (staying allocated) rather than
    // unlinked, so the exclusive replacement can never reuse its name or identity.
    const movedOriginal = join(root, "moved-original-bootstrap");
    try {
      await withFsFaults({
        // Separator-neutral: the staged bootstrap's own file name.
        afterOpen: (path, fd) => { if (basename(path) === "native-mcp-bootstrap.json") target = { path, fd }; },
        fstat: (fd) => {
          if (swapped || target === undefined || fd !== target.fd) return;
          swapped = true;
          // Something else now stands at the path before the identity is read.
          if (WINDOWS) renameSync(target.path, movedOriginal);
          else unlinkSync(target.path);
          writeFileSync(target.path, "synthetic replacement\n", { mode: 0o600, flag: "wx" });
          throw Object.assign(new Error("EIO: i/o error, fstat"), { code: "EIO" });
        },
      }, async () => {
        const outcome = await prepareNativeMcpLaunch(seamedInput("claude", [], acl, { artifactParent: parent }));
        assert.equal(outcome.mcp, "unavailable");
        if (outcome.mcp !== "unavailable") throw new Error("unreachable");
        assert.equal(outcome.reason, "artifact-staging-failed");
        assert.ok(target !== undefined, "the bootstrap open was observed");
        assert.ok(swapped, "the replacement was installed before the identity read");
        const stagedRoot = join(parent, readdirSync(parent)[0]!);
        assert.deepEqual([...(outcome.rollback?.preserved ?? [])].sort(), [target!.path, stagedRoot].sort());
        assert.equal(readFileSync(target!.path, "utf8"), "synthetic replacement\n", "the replacement survives");
      });
    } finally {
      // The moved original is this test's own leftover (Windows only).
      await removeOwned(movedOriginal);
    }
  }, 0o700, acl);

  // A root whose identity could not be recorded right after creation is not
  // removed by ownership alone; it is reported as preserved.
  await fixture(async (root) => {
    const parent = await protectedDirectory(join(root, "parent"), acl);
    let failRoot = true;
    await withFsFaults({
      lstat: (path) => failRoot && path.startsWith(join(parent, NATIVE_MCP_ARTIFACT_ROOT_PREFIX)),
    }, async () => {
      const outcome = await prepareNativeMcpLaunch(seamedInput("codex", [], acl, { artifactParent: parent }));
      failRoot = false;
      assert.equal(outcome.mcp, "unavailable");
      if (outcome.mcp !== "unavailable") throw new Error("unreachable");
      assert.equal(outcome.reason, "artifact-staging-failed");
      const entries = readdirSync(parent);
      assert.equal(entries.length, 1, "the unverified root was left in place");
      assert.deepEqual(outcome.rollback, { removed: [], absent: [], preserved: [join(parent, entries[0]!)] });
      assert.deepEqual(readdirSync(join(parent, entries[0]!)), [], "nothing was written into it");
    });
  }, 0o700, acl);
});

/* ------------------------------------------------------------------------- *
 * #911: the Codex startup catalog staged through a continuity lease          *
 * ------------------------------------------------------------------------- */

const STARTUP_SKIP = WINDOWS ? "the Codex startup catalog is staged and read here through the POSIX proofs; no Windows host arms it" : false;
const STARTUP_TOOLS = [
  { name: "SubtasksStart", description: "Start work.", inputSchema: { type: "object", properties: { task: { type: "string" } } } },
  { name: "SubtasksInspect", inputSchema: { type: "object" } },
];

function codexContinuityBootstrap(): NativeMcpBootstrap {
  return { ...mcpBootstrapFor("codex"), codexContinuity: true };
}

test("#911: only a Codex continuity lease offers the startup catalog stager; Claude and legacy leases are unchanged", { skip: STARTUP_SKIP }, async () => {
  const cases = [
    { label: "legacy Codex", backend: "codex" as const, bootstrap: mcpBootstrapFor("codex"), offered: false },
    { label: "Claude", backend: "claude" as const, bootstrap: mcpBootstrapFor("claude"), offered: false },
    { label: "Claude continuity", backend: "claude" as const, bootstrap: { ...mcpBootstrapFor("claude"), claudeContinuity: true as const }, offered: false },
    { label: "Codex continuity", backend: "codex" as const, bootstrap: codexContinuityBootstrap(), offered: true },
  ];
  for (const entry of cases) {
    const outcome = prepared(await prepareNativeMcpLaunch(input(entry.backend, [], { bootstrap: entry.bootstrap })));
    try {
      assert.equal(typeof outcome.lease.stageStartupCatalog === "function", entry.offered, entry.label);
      assert.equal(readdirSync(outcome.lease.root).includes(NATIVE_MCP_STARTUP_CATALOG_FILE_NAME), false, `${entry.label}: nothing staged by preparation`);
    } finally {
      await outcome.lease.cleanup();
    }
  }
});

test("#911: a staged startup catalog is private, canonical, launch-bound, tokenless, read by the relay reader, one-shot, and removed by cleanup", { skip: STARTUP_SKIP }, async () => {
  const bootstrap = codexContinuityBootstrap();
  const outcome = prepared(await prepareNativeMcpLaunch(input("codex", [], { bootstrap })));
  const catalogPath = join(outcome.lease.root, NATIVE_MCP_STARTUP_CATALOG_FILE_NAME);
  let cleaned = false;
  try {
    assert.equal(outcome.lease.stageStartupCatalog!(STARTUP_TOOLS), "staged");
    assert.deepEqual(readdirSync(outcome.lease.root).sort(), ["native-mcp-bootstrap.json", NATIVE_MCP_STARTUP_CATALOG_FILE_NAME].sort());
    assert.equal(statSync(catalogPath).mode & 0o777, 0o600, "the catalog is private");
    const text = readFileSync(catalogPath, "utf8");
    assert.equal(text, encodeNativeMcpStartupCatalog({
      version: 1, type: "native_mcp_startup_catalog", backend: "codex",
      instanceId: bootstrap.instanceId, generation: bootstrap.generation, tools: STARTUP_TOOLS,
    }), "exactly the canonical, launch-bound record");
    assertNoToken(text, "the startup catalog");
    assert.equal(outcome.lease.stageStartupCatalog!(STARTUP_TOOLS), "refused", "at most once");
    assert.equal(readFileSync(catalogPath, "utf8"), text, "the first file is untouched");

    // The relay side: accepted beside the continuity bootstrap, which stays unconsumed.
    assert.deepEqual(readNativeMcpStartupCatalogFile(bootstrapFileOf(outcome.lease), bootstrap), { ok: true, tools: STARTUP_TOOLS });
    assert.deepEqual(readNativeMcpBootstrapFile(bootstrapFileOf(outcome.lease)), { ok: true, bootstrap });
    assert.deepEqual(readNativeMcpStartupCatalogFile(bootstrapFileOf(outcome.lease), bootstrap), { ok: true, tools: STARTUP_TOOLS }, "never consumed");

    const cleanup = await outcome.lease.cleanup();
    cleaned = true;
    assert.ok(cleanup.removed.includes(catalogPath), "cleanup removes the catalog");
    assert.ok(cleanup.removed.includes(outcome.lease.root));
    assert.deepEqual(cleanup.preserved, []);
  } finally {
    if (!cleaned) await outcome.lease.cleanup();
  }

  // After cleanup nothing can be staged.
  const late = prepared(await prepareNativeMcpLaunch(input("codex", [], { bootstrap })));
  await late.lease.cleanup();
  assert.equal(late.lease.stageStartupCatalog!(STARTUP_TOOLS), "refused");
  assert.equal(lstatSync(late.lease.root, { throwIfNoEntry: false }), undefined, "no root was recreated");
});

test("#911: a malformed, empty, duplicate, foreign-keyed, or oversized startup catalog is refused before any file exists", { skip: STARTUP_SKIP }, async () => {
  const bootstrap = codexContinuityBootstrap();
  const refusals: Array<[string, unknown]> = [
    ["empty", []],
    ["duplicate", [STARTUP_TOOLS[1], STARTUP_TOOLS[1]]],
    ["extra key", [{ ...STARTUP_TOOLS[1], annotations: { readOnlyHint: true } }]],
    ["non-object schema", [{ name: "X", inputSchema: { type: "string" } }]],
    ["bad name", [{ name: "", inputSchema: { type: "object" } }]],
    ["oversized", [{ name: "Big", description: "x".repeat(1024 * 1024), inputSchema: { type: "object" } }]],
  ];
  for (const [label, tools] of refusals) {
    const outcome = prepared(await prepareNativeMcpLaunch(input("codex", [], { bootstrap })));
    try {
      assert.equal(outcome.lease.stageStartupCatalog!(tools as typeof STARTUP_TOOLS), "refused", label);
      assert.deepEqual(readdirSync(outcome.lease.root), ["native-mcp-bootstrap.json"], `${label}: nothing created`);
      assert.equal(readNativeMcpStartupCatalogFile(bootstrapFileOf(outcome.lease), bootstrap).ok, false);
    } finally {
      await outcome.lease.cleanup();
    }
  }
});

test("#911: a startup catalog staging failure at any point rolls back exactly that file and leaves the bootstrap", { skip: STARTUP_SKIP }, async () => {
  const bootstrap = codexContinuityBootstrap();
  for (const point of ["catalog-opened", "catalog-protected", "catalog-written"] as NativeMcpStagingStage[]) {
    const outcome = prepared(await prepareNativeMcpLaunch(input("codex", [], {
      bootstrap,
      stagingProbe: (stage) => { if (stage === point) throw new Error(`injected ${stage}`); },
    })));
    const catalogPath = join(outcome.lease.root, NATIVE_MCP_STARTUP_CATALOG_FILE_NAME);
    let cleaned = false;
    try {
      assert.equal(outcome.lease.stageStartupCatalog!(STARTUP_TOOLS), "failed", point);
      assert.deepEqual(readdirSync(outcome.lease.root), ["native-mcp-bootstrap.json"], `${point}: the catalog was rolled back`);
      assert.equal(readNativeMcpStartupCatalogFile(bootstrapFileOf(outcome.lease), bootstrap).ok, false, `${point}: no fallback`);
      assert.deepEqual(readNativeMcpBootstrapFile(bootstrapFileOf(outcome.lease)), { ok: true, bootstrap });
      const cleanup = await outcome.lease.cleanup();
      cleaned = true;
      assert.ok(cleanup.removed.includes(catalogPath), `${point}: the rollback is reported as removed`);
      assert.ok(cleanup.removed.includes(outcome.lease.root));
      assert.deepEqual(cleanup.preserved, []);
    } finally {
      if (!cleaned) await outcome.lease.cleanup();
    }
  }
});

test("#911: withdrawing the startup catalog removes a staged file at once, refuses later staging, and is offered only beside the stager", { skip: STARTUP_SKIP }, async () => {
  const bootstrap = codexContinuityBootstrap();
  const staged = prepared(await prepareNativeMcpLaunch(input("codex", [], { bootstrap })));
  const catalogPath = join(staged.lease.root, NATIVE_MCP_STARTUP_CATALOG_FILE_NAME);
  try {
    assert.equal(staged.lease.stageStartupCatalog!(STARTUP_TOOLS), "staged");
    assert.equal(staged.lease.withdrawStartupCatalog!(), true);
    assert.deepEqual(readdirSync(staged.lease.root), ["native-mcp-bootstrap.json"], "the catalog is gone at once");
    assert.equal(readNativeMcpStartupCatalogFile(bootstrapFileOf(staged.lease), bootstrap).ok, false, "a relay can no longer confirm it");
    assert.equal(staged.lease.withdrawStartupCatalog!(), true, "idempotent");
    const cleanup = await staged.lease.cleanup();
    assert.ok(cleanup.removed.includes(catalogPath));
    assert.deepEqual(cleanup.preserved, []);
  } finally {
    await staged.lease.cleanup();
  }

  // Withdrawn before staging: nothing can be staged afterwards.
  const early = prepared(await prepareNativeMcpLaunch(input("codex", [], { bootstrap })));
  try {
    assert.equal(early.lease.withdrawStartupCatalog!(), true);
    assert.equal(early.lease.stageStartupCatalog!(STARTUP_TOOLS), "refused");
    assert.deepEqual(readdirSync(early.lease.root), ["native-mcp-bootstrap.json"]);
  } finally {
    await early.lease.cleanup();
  }

  // Claude and legacy Codex leases have neither method.
  for (const backend of ["claude", "codex"] as const) {
    const outcome = prepared(await prepareNativeMcpLaunch(input(backend, [])));
    try {
      assert.equal(outcome.lease.withdrawStartupCatalog, undefined, backend);
    } finally {
      await outcome.lease.cleanup();
    }
  }
});

const NON_ROOT_POSIX = WINDOWS
  ? "POSIX directory modes and descriptor truncation are the subject"
  : typeof process.getuid === "function" && process.getuid() === 0 ? "root ignores the directory write bit" : false;

test("#911: a withdrawal that cannot unlink the catalog name still invalidates the staged inode, so the relay refuses it", { skip: NON_ROOT_POSIX }, async () => {
  const bootstrap = codexContinuityBootstrap();
  const outcome = prepared(await prepareNativeMcpLaunch(input("codex", [], { bootstrap })));
  const catalogPath = join(outcome.lease.root, NATIVE_MCP_STARTUP_CATALOG_FILE_NAME);
  try {
    assert.equal(outcome.lease.stageStartupCatalog!(STARTUP_TOOLS), "staged");
    // A private launch directory the host can no longer write: still acceptable to the relay's walk.
    await chmod(outcome.lease.root, 0o500);
    assert.deepEqual(readNativeMcpStartupCatalogFile(bootstrapFileOf(outcome.lease), bootstrap), { ok: true, tools: STARTUP_TOOLS },
      "before withdrawal the read-only directory alone changes nothing");
    assert.equal(outcome.lease.withdrawStartupCatalog!(), false, "the name could not be removed");
    assert.equal(lstatSync(catalogPath).isFile(), true, "the catalog name remains");
    assert.equal(statSync(catalogPath).size, 0, "the exact staged inode was emptied through the lease's descriptor");
    assert.equal(readNativeMcpStartupCatalogFile(bootstrapFileOf(outcome.lease), bootstrap).ok, false, "the relay can no longer confirm it");
    assert.deepEqual(readNativeMcpBootstrapFile(bootstrapFileOf(outcome.lease)), { ok: true, bootstrap }, "the bootstrap is untouched");
  } finally {
    await chmod(outcome.lease.root, 0o700);
    const cleanup = await outcome.lease.cleanup();
    assert.ok(cleanup.removed.includes(catalogPath), "lease cleanup still removes the recorded catalog");
    assert.deepEqual(cleanup.preserved, []);
  }
});

test("#911: a withdrawal whose removal fails still empties the staged catalog, on Windows through its retained handle, so the relay refuses it", async () => {
  // PRODUCTION Windows policy: the relay reader must prove the real catalog private before it refuses on content.
  const bootstrap = codexContinuityBootstrap();
  const outcome = prepared(await prepareNativeMcpLaunch(input("codex", [], { bootstrap })));
  const catalogPath = join(outcome.lease.root, NATIVE_MCP_STARTUP_CATALOG_FILE_NAME);
  let cleaned = false;
  try {
    assert.equal(outcome.lease.stageStartupCatalog!(STARTUP_TOOLS), "staged");
    assert.deepEqual(readNativeMcpStartupCatalogFile(bootstrapFileOf(outcome.lease), bootstrap), { ok: true, tools: STARTUP_TOOLS });
    // The catalog lookup fails only during the withdrawal, so its name cannot be removed.
    let withdrawn: boolean | undefined;
    await withFsFaults({ lstat: (path) => path === catalogPath }, async () => {
      withdrawn = outcome.lease.withdrawStartupCatalog!();
    });
    assert.equal(withdrawn, false, "the removal failed");
    assert.equal(lstatSync(catalogPath).isFile(), true, "the catalog name remains");
    assert.equal(statSync(catalogPath).size, 0, "the exact staged file was emptied");
    assert.equal(readNativeMcpStartupCatalogFile(bootstrapFileOf(outcome.lease), bootstrap).ok, false, "the relay refuses it");
    assert.equal(outcome.lease.stageStartupCatalog!(STARTUP_TOOLS), "refused", "nothing can be staged afterwards");
    const cleanup = await outcome.lease.cleanup();
    cleaned = true;
    assert.ok(cleanup.removed.includes(catalogPath), "lease cleanup removes the emptied catalog");
    assert.ok(cleanup.removed.includes(outcome.lease.root));
    assert.deepEqual(cleanup.preserved, []);
  } finally {
    if (!cleaned) await outcome.lease.cleanup();
  }
});

test("#911: late staging refuses a launch root that no longer names the lease's own directory and leaves the replacement untouched", { skip: STARTUP_SKIP }, async () => {
  const bootstrap = codexContinuityBootstrap();
  const outcome = prepared(await prepareNativeMcpLaunch(input("codex", [], { bootstrap })));
  const root = outcome.lease.root;
  const aside = `${root}.aside`;
  renameSync(root, aside);
  let restored = false;
  try {
    // A private replacement at the same path: it passes the protected-path walk.
    await mkdir(root, { mode: 0o700 });
    await chmod(root, 0o700);
    assert.equal(outcome.lease.stageStartupCatalog!(STARTUP_TOOLS), "refused");
    assert.deepEqual(readdirSync(root), [], "nothing was written into the replacement");
    rmdirSync(root);
    renameSync(aside, root);
    restored = true;
    assert.deepEqual(readdirSync(root), ["native-mcp-bootstrap.json"], "the lease's own root is unchanged");
  } finally {
    if (!restored) {
      try { rmdirSync(root); } catch { /* already gone */ }
      renameSync(aside, root);
    }
    const cleanup = await outcome.lease.cleanup();
    assert.deepEqual(cleanup.preserved, [], "the restored root cleans up fully");
  }
});

/**
 * Explicit Windows protected launch-artifact mode: a marked hosted Claude
 * launch whose one MCP configuration is staged through the existing opaque
 * launch-artifact lease (lane `native-mcp-config`) instead of this module's
 * owned temporary root.
 *
 * Synthetic like the rest of this file: no provider CLI, relay, broker, or
 * authentication. The route seed is only a STRING (the carrier is shape-only
 * and the child's reader owns the file), so it is never created.
 *
 * - Structural cases (every host): admission declines before any filesystem
 *   effect. They prove the mode never falls back to the default staging (no
 *   staging point fires) and that each decline happens before the entry-point
 *   check (the entry points supplied there do not exist, so a later decline
 *   would report `relay-entry-unavailable` instead).
 * - Native NTFS cases (Windows only): the real lease and the real trusted DACL
 *   helper under the suite's owned Windows tree, with state roots created
 *   through the existing protected creator. Leases are released and the
 *   fixture is removed by identity at teardown. The lease itself
 *   deletes nothing, which is exactly what these cases assert; the fixture
 *   teardown is what removes the retained entries.
 */
const stateDirectoryCreator = require(join(process.cwd(), "scripts", "session-host-state-directory.cjs")) as {
  createPrivateStateDirectory: (target: string) => { outcome: string; reason?: string };
};

const PROTECTED_NATIVE_SKIP = WINDOWS ? false : "native NTFS proof of the launch-artifact lease requires a Windows host";
const PROTECTED_LANE = "native-mcp-config" as const;
const PROTECTED_SEED_LEAF = "0123456789abcdef0123456789abcdef.seed.json";
/** A well-formed exact state root for structural cases; never opened by them. */
const PROTECTED_SYNTHETIC_ROOT = "C:\\Users\\op\\AppData\\Local\\pi-review-gate\\state";
/** Entry points that do not exist: reaching the entry-point check would decline as `relay-entry-unavailable`. */
const PROTECTED_MISSING_ENTRYPOINTS = {
  nodeExecutable: "C:\\prg-absent-fixture\\node.exe",
  relayEntry: "C:\\prg-absent-fixture\\native-mcp-relay.js",
};
/** A policy that must never be reached: the mode never consults a substituted policy. */
const PROTECTED_UNREACHABLE_POLICY = new Proxy({}, {
  get() {
    throw new Error("the protected-artifact mode consulted a substituted permission policy");
  },
}) as PeerStatePermissionPolicy;

function protectedSeedFor(stateRoot: string): string {
  return win32.join(stateRoot, NATIVE_CLAUDE_ATTACH_ROUTE_DIRNAME, PROTECTED_SEED_LEAF);
}

/**
 * A Windows-descriptor preparation with NO `artifactParent` and NO
 * `permissions` seam (the protected mode refuses both), and a deterministic
 * trusted host environment.
 */
function protectedInput(
  backend: "claude" | "codex",
  overrides: Partial<NativeMcpLaunchPreparationInput> = {},
  args: readonly string[] = [],
): NativeMcpLaunchPreparationInput {
  return {
    backend,
    bootstrap: mcpBootstrapFor(backend),
    platform: "win32",
    scan: scanNativeArgPositions(backend, args, "synthetic-target"),
    env: { PATH: "C:\\Windows\\System32" },
    ownedCodexBackend: backend === "codex",
    serverName: HOST_SERVER_NAME,
    hostEnvironment: WINDOWS_HOST_ENVIRONMENT,
    ...overrides,
  };
}

function protectedUnavailable(outcome: NativeMcpLaunchOutcome, reason: string) {
  assert.equal(outcome.mcp, "unavailable", `expected unavailable, got ${JSON.stringify(outcome)}`);
  if (outcome.mcp !== "unavailable") throw new Error("unreachable");
  assert.equal(outcome.reason, reason, JSON.stringify(outcome));
  return outcome;
}

function protectedLocalAppData(): string {
  const localAppData = process.env.LOCALAPPDATA;
  if (typeof localAppData !== "string" || localAppData.length === 0) throw new Error("native lease fixtures need LOCALAPPDATA");
  return localAppData;
}

test("the protected-artifact mode declines every launch it does not serve, before any filesystem effect and with no default staging", async () => {
  const seed = protectedSeedFor(PROTECTED_SYNTHETIC_ROOT);
  const root = PROTECTED_SYNTHETIC_ROOT;
  const cases: { label: string; backend?: "claude" | "codex"; overrides: Partial<NativeMcpLaunchPreparationInput>; reason?: string }[] = [
    { label: "POSIX descriptor", overrides: { platform: "linux", windowsProtectedArtifactStateRoot: root } },
    { label: "Codex without a locator", backend: "codex", overrides: { windowsProtectedArtifactStateRoot: root } },
    { label: "unmarked Claude launch", overrides: { windowsProtectedArtifactStateRoot: root } },
    { label: "seed in another root", overrides: { windowsProtectedArtifactStateRoot: `${root}-other`, claudeAttachRouteSeedPath: seed } },
    { label: "seed in a nested root", overrides: { windowsProtectedArtifactStateRoot: win32.dirname(root), claudeAttachRouteSeedPath: seed } },
    { label: "lower-case drive", overrides: { windowsProtectedArtifactStateRoot: `c${root.slice(1)}`, claudeAttachRouteSeedPath: `c${seed.slice(1)}` } },
    { label: "trailing separator", overrides: { windowsProtectedArtifactStateRoot: `${root}\\`, claudeAttachRouteSeedPath: seed } },
    { label: "forward slashes", overrides: { windowsProtectedArtifactStateRoot: root.replaceAll("\\", "/"), claudeAttachRouteSeedPath: seed } },
    { label: "non-string root", overrides: { windowsProtectedArtifactStateRoot: 7 as unknown as string, claudeAttachRouteSeedPath: seed } },
    { label: "empty root", overrides: { windowsProtectedArtifactStateRoot: "", claudeAttachRouteSeedPath: seed } },
    { label: "explicit artifact parent", overrides: { windowsProtectedArtifactStateRoot: root, claudeAttachRouteSeedPath: seed, artifactParent: "C:\\prg-absent-fixture" } },
    { label: "substituted policy", overrides: { windowsProtectedArtifactStateRoot: root, claudeAttachRouteSeedPath: seed, permissions: PROTECTED_UNREACHABLE_POLICY } },
    // The existing locator refusal keeps its precedence: Codex never carries a locator.
    {
      label: "Codex with a locator",
      backend: "codex",
      overrides: { windowsProtectedArtifactStateRoot: root, claudeAttachRouteSeedPath: seed },
      reason: "attach-route-locator-unusable",
    },
  ];
  if (!WINDOWS) {
    // A complete, otherwise admissible request on a non-Windows host: the
    // descriptor alone can never enable the mode.
    cases.push({ label: "non-Windows host", overrides: { windowsProtectedArtifactStateRoot: root, claudeAttachRouteSeedPath: seed } });
  }
  for (const { label, backend = "claude", overrides, reason = "windows-protected-artifact-unusable" } of cases) {
    const stages: NativeMcpStagingStage[] = [];
    const outcome = protectedUnavailable(await prepareNativeMcpLaunch(protectedInput(backend, {
      entrypoints: PROTECTED_MISSING_ENTRYPOINTS,
      ...overrides,
      stagingProbe: (stage) => { stages.push(stage); },
    })), reason);
    assert.deepEqual(stages, [], `${label}: nothing is staged, by either backend`);
    assert.equal(outcome.rollback, undefined, label);
    assert.equal(outcome.windowsProtectedArtifactFailure, undefined, label);
  }
});

test("the protected-artifact opt-in is read once: an accessor that withdraws it after selection still declines, never falls through", async () => {
  // A valid TypeScript getter: the root on the first read, nothing afterwards.
  // Re-reading it would select the mode, fail admission (unmarked launch), and
  // then skip the decline, reaching the default path (`relay-entry-unavailable`
  // with these entry points). One snapshot must decide all three.
  const stages: NativeMcpStagingStage[] = [];
  const request = protectedInput("claude", {
    entrypoints: PROTECTED_MISSING_ENTRYPOINTS,
    stagingProbe: (stage) => { stages.push(stage); },
  });
  let reads = 0;
  Object.defineProperty(request, "windowsProtectedArtifactStateRoot", {
    enumerable: true,
    get: () => (reads++ === 0 ? PROTECTED_SYNTHETIC_ROOT : undefined),
  });
  const outcome = protectedUnavailable(await prepareNativeMcpLaunch(request), "windows-protected-artifact-unusable");
  assert.equal(reads, 1, "the opt-in is read exactly once");
  assert.deepEqual(stages, [], "nothing is staged by the default backend");
  assert.equal(outcome.rollback, undefined);
});

test("the protected-artifact mode keeps the normal admission: operator conflicts and missing entry points decline first", { skip: WINDOWS ? false : "admission reaches these checks only on a Windows host" }, async () => {
  const stateRoot = win32.join(realpathSync.native(protectedLocalAppData()), `prg-absent-${randomUUID().slice(0, 8)}`);
  const marked = { windowsProtectedArtifactStateRoot: stateRoot, claudeAttachRouteSeedPath: protectedSeedFor(stateRoot) };
  for (const args of [["--strict-mcp-config"], ["--mcp-config"], ["--mcp-config", JSON.stringify({ mcpServers: { [HOST_SERVER_NAME]: {} } })]]) {
    protectedUnavailable(await prepareNativeMcpLaunch(protectedInput("claude", { ...marked, entrypoints: PROTECTED_MISSING_ENTRYPOINTS }, args)), "operator-mcp-override");
  }
  protectedUnavailable(await prepareNativeMcpLaunch(protectedInput("claude", { ...marked, entrypoints: PROTECTED_MISSING_ENTRYPOINTS })), "relay-entry-unavailable");
  // The strict bootstrap re-validation still refuses outright.
  await assert.rejects(
    prepareNativeMcpLaunch(protectedInput("claude", { ...marked, bootstrap: mcpBootstrapFor("codex") })),
    /registered for codex/u,
  );
  assert.equal(existsSync(stateRoot), false, "nothing is ever created for a declined launch");
});

interface ProtectedLeaseFixture {
  readonly tree: string;
  /** A fresh private state root created through the existing protected creator. */
  stateRoot(): string;
  /** Release this lease at teardown too (idempotent), before the tree is removed. */
  track(lease: WindowsLaunchArtifactLease | undefined): void;
}

/**
 * One disposable directory under the suite's owned Windows tree. Teardown is
 * registered BEFORE any protection is attempted, releases every tracked lease,
 * and removes only that exact directory (by identity, never through a link).
 */
function protectedLeaseFixture(t: { after: (fn: () => void) => void }): ProtectedLeaseFixture {
  assert.ok(windowsTree !== undefined, "the suite's owned Windows tree exists");
  const tree = mkdtempSync(join(windowsTree.path, "prg-mcp-wla-"));
  const identity = lstatSync(tree, { bigint: true });
  const leases: WindowsLaunchArtifactLease[] = [];
  t.after(() => {
    for (const lease of leases) lease.release();
    const current = lstatSync(tree, { bigint: true });
    assert.ok(!current.isSymbolicLink() && current.isDirectory() && current.dev === identity.dev && current.ino === identity.ino);
    rmSync(tree, { recursive: true, force: false });
  });
  requireWindowsPolicy().protectCreatedDirectory(tree);
  return {
    tree,
    stateRoot() {
      const path = join(tree, `root-${randomUUID().slice(0, 8)}`);
      assert.equal(stateDirectoryCreator.createPrivateStateDirectory(path).outcome, "created-protected");
      return path;
    },
    track(lease) {
      if (lease !== undefined) leases.push(lease);
    },
  };
}

test("native: protected MCP refuses interpolated entrypoint paths before opening a lease", { skip: PROTECTED_NATIVE_SKIP }, async (t) => {
  const fixture = protectedLeaseFixture(t);
  const stateRoot = fixture.stateRoot();
  // A real regular file whose literal name Claude would expand in `command` or
  // `args`; it is never run.
  const literal = join(fixture.tree, "${PRG_FIXTURE_ENTRYPOINT}");
  writeFileSync(literal, "synthetic fixture");
  for (const entrypoints of [
    { nodeExecutable: literal, relayEntry },
    { nodeExecutable: process.execPath, relayEntry: literal },
  ]) {
    protectedUnavailable(await prepareNativeMcpLaunch(protectedInput("claude", {
      windowsProtectedArtifactStateRoot: stateRoot,
      claudeAttachRouteSeedPath: protectedSeedFor(stateRoot),
      entrypoints,
    })), "relay-entry-unavailable");
    assert.deepEqual(readdirSync(stateRoot), [], "the lease was never opened");
  }
});

test("native: a marked Windows Claude launch stages exactly its config through the lease and issues the proof's single attached --mcp-config", { skip: PROTECTED_NATIVE_SKIP }, async (t) => {
  const fixture = protectedLeaseFixture(t);
  const stateRoot = fixture.stateRoot();
  const seed = protectedSeedFor(stateRoot);
  const stages: NativeMcpStagingStage[] = [];
  const outcome = prepared(await prepareNativeMcpLaunch(protectedInput("claude", {
    windowsProtectedArtifactStateRoot: stateRoot,
    claudeAttachRouteSeedPath: seed,
    stagingProbe: (stage) => { stages.push(stage); },
  })));
  const artifact = outcome.windowsProtectedArtifact;
  assert.ok(artifact !== undefined, "the mode hands over the lease and its proof");
  fixture.track(artifact.lease);
  const { lease, proof } = artifact;
  assert.ok(Object.isFrozen(artifact));
  assert.equal(lease.lane, PROTECTED_LANE);
  assert.ok(lease.leaseName.startsWith(WINDOWS_LAUNCH_ARTIFACT_LEASE_PREFIX));
  assert.deepEqual(stages, [], "the default owned-root staging never ran");

  const leaseRoot = join(stateRoot, lease.leaseName);
  const configFile = join(leaseRoot, "claude-mcp-config.json");
  assert.equal(outcome.route, "claude-mcp-config");
  assert.equal(outcome.placement, "claude-tui");
  assert.equal(outcome.serverName, HOST_SERVER_NAME);
  assert.deepEqual(outcome.args, [`--mcp-config=${configFile}`], "exactly one attached token");
  assert.equal(outcome.lease.root, leaseRoot);
  assert.equal(outcome.lease.bootstrapFile, undefined, "a route-only launch stages no bootstrap file");
  assert.equal(outcome.lease.stageStartupCatalog, undefined);

  // Exactly the lease directory under the root, and exactly the one config in it.
  assert.deepEqual(readdirSync(stateRoot), [lease.leaseName]);
  assert.deepEqual(readdirSync(leaseRoot), ["claude-mcp-config.json"]);
  const text = readFileSync(configFile, "utf8");
  assert.equal(text, `${JSON.stringify({
    mcpServers: {
      [HOST_SERVER_NAME]: {
        type: "stdio",
        command: process.execPath,
        args: [relayEntry, NATIVE_CLAUDE_ATTACH_ROUTE_ARG, seed],
        env: { PSModulePath: WINDOWS_PS_MODULE_PATH },
      },
    },
  })}\n`);
  assert.ok(!text.includes(MCP_TOKEN), "no token enters the staged configuration");
  assertNoToken({ ...outcome, lease: { root: outcome.lease.root } }, "the outcome");

  // A real, opaque proof: no properties, verifies for exactly `args` against the
  // handed-over lease, and nothing else.
  assert.deepEqual(Object.keys(proof), []);
  assert.deepEqual(verifyWindowsLaunchArtifactProof(proof, { lease, lane: PROTECTED_LANE, stateRoot, operand: [...outcome.args] }), { ok: true });
  assert.deepEqual(
    verifyWindowsLaunchArtifactProof(proof, { lease, lane: PROTECTED_LANE, stateRoot, operand: ["--mcp-config", configFile] }),
    { ok: false, reason: "operand-mismatch" },
  );
  assert.deepEqual(
    verifyWindowsLaunchArtifactProof(JSON.parse(JSON.stringify(proof)), { lease, lane: PROTECTED_LANE, stateRoot, operand: [...outcome.args] }),
    { ok: false, reason: "unrecognized-proof" },
  );

  // Cleanup releases the lease and claims no deletion: everything is retained.
  const cleanup = await outcome.lease.cleanup();
  assert.deepEqual(cleanup, { removed: [], absent: [], preserved: [configFile, leaseRoot] });
  assert.deepEqual(await outcome.lease.cleanup(), cleanup, "cleanup is idempotent");
  const receipt = lease.release();
  assert.equal(receipt.complete, false);
  assert.equal(receipt.blocker, WINDOWS_LAUNCH_ARTIFACT_RELEASE_BLOCKER);
  assert.deepEqual(receipt.removed, []);
  assert.deepEqual(receipt.entries, [
    { entry: "claude-mcp-config.json", kind: "file", state: "retained-intact" },
    { entry: ".", kind: "directory", state: "retained-intact" },
  ]);
  assert.deepEqual(
    verifyWindowsLaunchArtifactProof(proof, { lease, lane: PROTECTED_LANE, stateRoot, operand: [...outcome.args] }),
    { ok: false, reason: "released" },
    "release revokes the proof",
  );
  assert.equal(readFileSync(configFile, "utf8"), text, "nothing was deleted on release");
});

test("native: a config the lease refuses is released at once and explained by its refusal and redacted receipt", { skip: PROTECTED_NATIVE_SKIP }, async (t) => {
  const fixture = protectedLeaseFixture(t);
  const stateRoot = fixture.stateRoot();
  // A trusted PSModulePath the relay definition would carry, but which the
  // lease's secondary credential screen refuses (`token=` assignment shape).
  const outcome = protectedUnavailable(await prepareNativeMcpLaunch(protectedInput("claude", {
    windowsProtectedArtifactStateRoot: stateRoot,
    claudeAttachRouteSeedPath: protectedSeedFor(stateRoot),
    hostEnvironment: { PSModulePath: "C:\\Fixture\\token=modules" },
  })), "artifact-staging-failed");
  const failure = outcome.windowsProtectedArtifactFailure;
  assert.ok(failure !== undefined && failure.receipt !== undefined, JSON.stringify(outcome));
  assert.equal(failure.refusal, "secret-shaped-content");
  const names = readdirSync(stateRoot);
  assert.equal(names.length, 1, "only the lease directory exists");
  const leaseName = names[0]!;
  assert.equal(failure.receipt.leaseName, leaseName);
  assert.equal(failure.receipt.complete, false);
  assert.deepEqual(failure.receipt.removed, []);
  assert.deepEqual(failure.receipt.entries, [{ entry: ".", kind: "directory", state: "retained-intact" }]);
  assert.ok(!JSON.stringify(failure).includes(stateRoot), "the failure carries no absolute path");
  assert.deepEqual(readdirSync(join(stateRoot, leaseName)), [], "no config was written");
  assert.deepEqual(outcome.rollback, { removed: [], absent: [], preserved: [join(stateRoot, leaseName)] }, "the retained lease directory is reported");
});

test("native: an unprotected or absent state root declines with the lease refusal and no fallback anywhere", { skip: PROTECTED_NATIVE_SKIP }, async (t) => {
  const fixture = protectedLeaseFixture(t);
  const plain = join(fixture.tree, `plain-${randomUUID().slice(0, 8)}`);
  // Inherits the tree's grants, but carries no protected private DACL of its own.
  mkdirSync(plain);
  const absent = join(fixture.tree, `absent-${randomUUID().slice(0, 8)}`);
  const treeBefore = readdirSync(fixture.tree).sort();
  for (const [stateRoot, refusal] of [[plain, "root-unprotected"], [absent, "root-unsafe-object"]] as const) {
    const stages: NativeMcpStagingStage[] = [];
    const outcome = protectedUnavailable(await prepareNativeMcpLaunch(protectedInput("claude", {
      windowsProtectedArtifactStateRoot: stateRoot,
      claudeAttachRouteSeedPath: protectedSeedFor(stateRoot),
      stagingProbe: (stage) => { stages.push(stage); },
    })), "artifact-path-unprotected");
    assert.deepEqual(outcome.windowsProtectedArtifactFailure, { refusal }, stateRoot);
    assert.equal(outcome.rollback, undefined, "nothing was created, so nothing is retained");
    assert.deepEqual(stages, [], "the default owned-root staging never ran");
  }
  assert.deepEqual(readdirSync(plain), []);
  assert.deepEqual(readdirSync(fixture.tree).sort(), treeBefore);
});
