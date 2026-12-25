import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants as fsConstants, closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, type Stats, unlinkSync, writeFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, realpath, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, sep, win32 } from "node:path";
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
import { inspectPeerStateAcl, type WindowsAclAceEvidence } from "../src/session-host/network/peer-state-windows-permissions";
import type { PeerStatePermissionPolicy } from "../src/session-host/network/peer-state-permission-policy";
import { WindowsArtifactCreatedButUnverifiedError } from "../src/session-host/network/peer-state-permission-policy";
import { retainedFixtureBase } from "./helpers/scratch-fixture-base";
import { shareWindowsAclHelper, useOneShotAclHelper } from "./helpers/shared-windows-acl-helper";

shareWindowsAclHelper();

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
 * exposes is used by default for ordinary cases. nativeInput passes no policy, so
 * the product picks its own default, and nativeFixture protects the case root for
 * real; the DACL cases use both. Every case
 * runs the same production code on the same real filesystem, with the same title and
 * the same assertions on both platforms; POSIX never consults a Windows policy,
 * so the seam is inert there.
 *
 * PRODUCTION policy — native Windows ACL evidence and the refusal/rollback
 * cases that must use it:
 *   - "Claude preparation stages one private bootstrap ..." (positive private
 *     staging and the per-entry DACL assertions for the Claude route);
 *   - "owned Codex preparation emits one -c mcp_servers override ..." (the same
 *     for the owned Codex route);
 *   - "the staged bootstrap satisfies the landed relay reader contract ..." and
 *     "missing or relative relay entry points ..." (real staging read back by
 *     the unseamed production relay reader, junction parent included);
 *   - "the launcher arms Claude and owned Codex with the same host name ..."
 *     (the real launcher through real staging for both providers);
 *   - "#911: a withdrawal whose removal fails ..." (the real catalog and
 *     bootstrap must be private for the unseamed relay reader);
 *   - "Windows staging refuses missing entry points or an unusable parent ..."
 *     (the native refusal case anchored by the Windows coverage manifest), and
 *   - "a Windows artifact parent that grants Modify to other principals still
 *     stages ..." (#921: a real sandbox-style Modify grant above and on the
 *     artifact parent, which the production policy itself refuses as unsafe,
 *     stages a private root the unseamed reader consumes, with no existing
 *     descriptor rewritten);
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
 *   ...". The unusable-artifact-parent launch is also synthetic: it asserts a
 *   missing-parent refusal, not a DACL. The ordinary #912 route cases and
 *   otherwise unmarked input/fixture staging use the same default.
 *   Those cases still run the real launcher, the real staging, rollback,
 *   and cleanup code against the real filesystem; they claim no ACL fact, and a
 *   synthetic-staged artifact can never pass the production reader or
 *   `assertWindowsPrivate`.
 *
 * The same native Windows path is also accepted end to end, with no seam, in
 * ./session-host-native-mcp-windows-relay-claude-bootstrap-windows-native.test.ts
 * (production staging, a real relay subprocess consuming the bootstrap, replay
 * and private-ACL refusals, cleanup). Nothing here replaces that evidence with
 * a weaker one.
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
 * Windows staging owns one uniquely named disposable tree directly under the
 * trusted host's LOCALAPPDATA, so no case depends on what the host's temporary
 * directory's own descriptor happens to grant. Only directories this file creates
 * there receive a private DACL, through the existing policy; nothing pre-existing
 * is changed, and the exact tree (by identity) is removed after the file. Because
 * that teardown removes a pathname recursively, the base is admitted only while it
 * is protected against replacement — a fixture-only cleanup boundary, not a
 * production rule: staging and consumption still classify nothing above the
 * artifact, and the Modify-grant case still grants access below this base
 * (#921 review pass 4 F1). An unusable base fails the file instead of skipping it.
 */
let windowsTree: { path: string; dev: bigint; ino: bigint } | undefined;
/** The default `artifactParent` every Windows preparation in this file uses. */
let windowsDefaultParent: string | undefined;

/**
 * The skip condition of the sandbox-grant case below (#921 review pass 1 F1):
 * only the platform itself skips it. A Windows checkout whose platform policy
 * does not supply the identity-bound artifact proofs must FAIL this acceptance
 * case rather than skip it — real positive Windows staging is exactly what the
 * case proves, and the only alternative proof would read an operator-managed
 * directory, which this product surface no longer performs.
 */
const WINDOWS_SANDBOX_GRANT_SKIP = !WINDOWS
  ? "an unmapped-principal Modify grant and its DACL proof are Windows-only"
  : false;

function requireWindowsPolicy() {
  if (windowsPolicy === undefined) throw new Error("the Windows permission policy exists only on Windows");
  return windowsPolicy;
}

// The identity-bound artifact proofs (#921) are named here structurally: the
// recording stand-in implements them whether or not this checkout's shared
// policy interface has gained them yet.
type PolicyMethod = keyof PeerStatePermissionPolicy
  | "createPrivateArtifactDirectory"
  | "protectCreatedArtifactDirectory"
  | "protectCreatedArtifactFile"
  | "assertPrivateArtifactDirectory"
  | "assertPrivateArtifactFile";

/** The exact object a proof is bound to — Node's own dev/ino pair. */
type ArtifactIdentity = { readonly dev: bigint; readonly ino: bigint };

/**
 * #1055: one proof/creation step a synthetic policy refuses, so the same
 * scenario can run on the sync lane (the member throws) and on the async lane
 * (the awaited member rejects) and the outcomes compared.
 */
type ArtifactRefusalPoint = "root-create" | "root-protect" | "file-create" | "file-protect"
  | "root-create-unverified" | "file-create-unverified";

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
  /** #1055: the one step this instance refuses, or `undefined` for none. */
  readonly #refuseAt: ArtifactRefusalPoint | undefined;

  constructor(label: string, refuseAt: ArtifactRefusalPoint | undefined = undefined) {
    this.#label = label;
    this.#refuseAt = refuseAt;
  }

  /** The shared refusal text for one injected refusal point. */
  protected injectedRefusal(point: ArtifactRefusalPoint): Error {
    return new Error(`synthetic Windows policy (${this.#label}) refused the ${point} step by injection`);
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

  /**
   * #921 review F1: the creation half of the Windows root contract, modelled on
   * the real helper's shape — the identity is taken from the created object
   * before this returns, and `removeEmpty` is bound to it, so a replacement at
   * the same name is never deleted and a used object never is either.
   */
  createPrivateArtifactDirectory(prefix: string): {
    readonly path: string; readonly dev: bigint; readonly ino: bigint; removeEmpty(): void; createPrivateFile(name: string): number;
    removeFile(name: string, expected: ArtifactIdentity): void;
  } {
    if (this.#refuseAt === "root-create") throw this.injectedRefusal("root-create");
    const path = mkdtempSync(prefix);
    // #1055 review: a root the policy created but could not verify — it is
    // named and kept, never removed (#921 pass 1 F2).
    if (this.#refuseAt === "root-create-unverified") throw new WindowsArtifactCreatedButUnverifiedError(path);
    // The policy names the object it created when it cannot verify it (#921 pass 1
    // F2), so this stand-in carries the same fact: the created path, nothing else.
    let identity: ReturnType<typeof lstatSync>;
    try {
      identity = lstatSync(path, { bigint: true });
    } catch {
      throw new WindowsArtifactCreatedButUnverifiedError(path);
    }
    const receipt: {
      path: string; dev: bigint; ino: bigint; removeEmpty(): void; createPrivateFile(name: string): number;
      removeFile(name: string, expected: ArtifactIdentity): void;
    } = {
      path,
      dev: identity.dev,
      ino: identity.ino,
      removeEmpty: (): void => {
        const current = lstatSync(path, { bigint: true });
        if (current.dev !== receipt.dev || current.ino !== receipt.ino) {
          throw this.#refusal("createPrivateArtifactDirectory", path, "the name no longer denotes the created directory");
        }
        if (readdirSync(path).length !== 0) {
          throw this.#refusal("createPrivateArtifactDirectory", path, "the created directory is not empty");
        }
        rmdirSync(path);
      },
      // #921 review pass 4 F1: children are created against this exact root, so
      // a root replaced at its name can never receive one.
      createPrivateFile: (name: string): number => {
        if (this.#refuseAt === "file-create") throw this.injectedRefusal("file-create");
        const current = lstatSync(path, { bigint: true });
        if (current.dev !== receipt.dev || current.ino !== receipt.ino) {
          throw this.#refusal("createPrivateArtifactDirectory", path, "the name no longer denotes the created directory");
        }
        const child = join(path, name);
        // #1055 review: a child the policy created but could not hand back.
        if (this.#refuseAt === "file-create-unverified") {
          const created = openSync(child, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0), 0o600);
          closeSync(created);
          throw new WindowsArtifactCreatedButUnverifiedError(child);
        }
        try {
          return openSync(child, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0), 0o600);
        } catch (error) {
          // A child this call created but could not hand back is named, never
          // guessed (#921 pass 1 F2).
          if (existsSync(child)) throw new WindowsArtifactCreatedButUnverifiedError(child);
          throw error;
        }
      },
      // #921 review pass 5 F3: removal is bound to this root and to the exact
      // child, so a replacement at the name is refused, never deleted.
      removeFile: (name: string, expected: ArtifactIdentity): void => {
        const currentRoot = lstatSync(path, { bigint: true });
        if (currentRoot.dev !== receipt.dev || currentRoot.ino !== receipt.ino) {
          throw this.#refusal("createPrivateArtifactDirectory", path, "the name no longer denotes the created directory");
        }
        const child = join(path, name);
        const current = lstatSync(child, { bigint: true });
        if (current.dev !== expected.dev || current.ino !== expected.ino) {
          throw this.#refusal("createPrivateArtifactDirectory", child, "the name no longer denotes the created file");
        }
        unlinkSync(child);
      },
    };
    return receipt;
  }

  /**
   * #921 (review F1): the identity-bound proofs the native MCP lane asks for.
   * Recorded and checked like the protects above (this file's owned, empty, just
   * created object) and bound to the exact object the caller names by identity;
   * like the real ones, they read no directory above it.
   */
  protectCreatedArtifactDirectory(path: string, expected: ArtifactIdentity): void {
    if (this.#refuseAt === "root-protect") throw this.injectedRefusal("root-protect");
    this.#boundTo("protectCreatedArtifactDirectory", path, expected);
    this.#observe("protectCreatedArtifactDirectory", path, "dir", { owned: true, empty: true });
  }

  protectCreatedArtifactFile(path: string, expected: ArtifactIdentity): void {
    if (this.#refuseAt === "file-protect") throw this.injectedRefusal("file-protect");
    this.#boundTo("protectCreatedArtifactFile", path, expected);
    this.#observe("protectCreatedArtifactFile", path, "file", { owned: true, empty: true });
  }

  #boundTo(method: PolicyMethod, path: string, expected: ArtifactIdentity): void {
    let stats: ReturnType<typeof lstatSync>;
    try {
      stats = lstatSync(path, { bigint: true });
    } catch {
      throw this.#refusal(method, path, "it is not an object this process can observe");
    }
    if (stats.dev !== expected.dev || stats.ino !== expected.ino) {
      throw this.#refusal(method, path, "it no longer denotes the object the caller holds a descriptor to");
    }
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
 * Fixture setup only: give one freshly created fixture directory its private
 * DACL with the policy's artifact-only proof when it has one (#921), and
 * otherwise with the Network proof, so no case here depends on what the
 * descriptor of a directory above this file's tree happens to grant.
 */
/**
 * Fixture setup only: give one freshly created fixture directory its private
 * DACL with the policy's identity-bound artifact proof (#921) — the exact object
 * this file just created, never a directory above it. There is no fallback to
 * the Network proof, because that proof reads an operator-managed parent, which
 * neither this product surface nor its fixtures consult.
 */
function protectFixture(policy: PeerStatePermissionPolicy, directory: string): void {
  const artifact = (policy as { protectCreatedArtifactDirectory?: (path: string, expected: ArtifactIdentity) => void })
    .protectCreatedArtifactDirectory;
  // Fixture hardening uses only the artifact-directory proof. It never calls
  // Network's `protectCreatedDirectory`, which inspects the operator-owned
  // parent; where the shared helper does not expose the artifact proof yet (an
  // isolated checkout without that slice), the fixture is simply left as the OS
  // created it, and the artifact-level gates are what decide the case.
  if (typeof artifact !== "function") return;
  const identity = lstatSync(directory, { bigint: true });
  artifact.call(policy, directory, { dev: identity.dev, ino: identity.ino });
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
  if (WINDOWS && syntheticAcl === undefined) protectFixture(requireWindowsPolicy(), path);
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
  // This guard protects the test harness's recursive pathname teardown only.
  assert.equal(proveWindowsNativeMcpAncestry(base, policy), "proven",
    `refusing recursive fixture cleanup under an unprotected base: ${base}`);
  const tree = mkdtempSync(join(base, "prg-mcp-launch-prep-"));
  const identity = lstatSync(tree, { bigint: true });
  windowsTree = { path: tree, dev: identity.dev, ino: identity.ino };
  protectFixture(policy, tree);
  windowsDefaultParent = await protectedDirectory(join(tree, "default-parent"));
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

/** True when a directory owned by this user with no group/other bits (a private ancestor) is on the path. */
function hasPrivateAncestor(path: string): boolean {
  const uid = process.getuid!();
  for (let dir = realpathSync(path); ; dir = dirname(dir)) {
    const stats = lstatSync(dir);
    if (stats.uid === uid && (stats.mode & 0o077) === 0) return true;
    if (dirname(dir) === dir) return false;
  }
}

/**
 * The unprotected-parent cases need a base no private ancestor shields. The
 * host temporary directory is such a base on Linux (`/tmp`), but macOS gives
 * each user a private one (`/var/folders/.../T`, mode 0700), which correctly
 * shields everything beneath it. There the shared system temporary directory
 * is used instead. If neither is usable the case fails before it runs rather
 * than passing on a shielded parent.
 */
function unshieldedFixtureBase(preferred: string): string {
  for (const base of [preferred, retainedFixtureBase("/tmp")]) {
    if (!hasPrivateAncestor(base)) return base;
  }
  throw new Error(`no fixture base without a private ancestor is available (tried ${preferred} and /tmp)`);
}

async function fixture(
  run: (root: string, bin: string) => Promise<void>,
  mode = 0o700,
  syntheticAcl?: SyntheticWindowsPolicy,
  nativeWindows = false,
): Promise<void> {
  // The unprotected-parent checks deliberately need no private ancestor. The
  // runner's private invocation root would correctly shield those paths, and so
  // would macOS's per-user temporary directory (see unshieldedFixtureBase).
  // On Windows every case root is inside the owned tree. Synthetic cases use
  // the recording policy for their root too; nativeFixture alone asks for the
  // genuine policy so the production DACL cases retain their real protected
  // parent and artifact ancestry.
  const fixturePolicy = syntheticAcl ?? (WINDOWS && !nativeWindows ? syntheticWindowsPolicy("fixture root") : undefined);
  const base = WINDOWS
    ? windowsTree!.path
    : mode === 0o755 ? unshieldedFixtureBase(retainedFixtureBase(process.env.PI_TEST_SCRATCH_ROOT ? undefined : hostTemp)) : tmpdir();
  const allocatedRoot = await mkdtemp(join(base, "native-mcp-prep-"));
  try {
    const root = await realpath(allocatedRoot);
    if (WINDOWS) {
      if (fixturePolicy === undefined) protectFixture(requireWindowsPolicy(), root);
      else protectFixture(fixturePolicy, root);
    } else await chmod(root, mode);
    const bin = join(root, "bin");
    await mkdir(bin, { recursive: true });
    await run(root, bin);
  } finally {
    if (!WINDOWS) await chmod(allocatedRoot, 0o700).catch(() => undefined);
    await rm(allocatedRoot, { recursive: true, force: true });
  }
}

/** A fixture root on the genuine Windows policy, for a production DACL case. */
async function nativeFixture(run: (root: string, bin: string) => Promise<void>): Promise<void> {
  return fixture(run, 0o700, undefined, true);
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
    // Windows: synthetic protection by default for argv/staging assertions,
    // an explicit proven parent (never a fallback), and a deterministic trusted
    // host environment. nativeInput opts a DACL case back into the real policy.
    ...(WINDOWS ? {
      artifactParent: windowsDefaultParent!,
      hostEnvironment: WINDOWS_HOST_ENVIRONMENT,
      permissions: syntheticWindowsPolicy("input staging"),
    } : {}),
    ...overrides,
  };
}

/**
 * The same input for a DACL evidence case. It passes no policy at all, so the
 * product selects its own Windows default, exactly as a real launch does.
 */
function nativeInput(
  backend: "claude" | "codex",
  args: readonly string[],
  overrides: Partial<NativeMcpLaunchPreparationInput> = {},
): NativeMcpLaunchPreparationInput {
  const { permissions: _synthetic, ...native } = input(backend, args, overrides);
  return native;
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
  const outcome = prepared(await prepareNativeMcpLaunch(nativeInput("claude", ["--model", "opus"])));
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
    const outcome = prepared(await prepareNativeMcpLaunch(nativeInput(backend, [])));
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
  const outcome = prepared(await prepareNativeMcpLaunch(nativeInput("codex", ["-c", "model=\"o3\""])));
  try {
    assert.equal(outcome.route, "codex-owned-backend-config");
    assert.equal(outcome.placement, "codex-owned-backend");
    const file = bootstrapFileOf(outcome.lease);
    assert.deepEqual(outcome.args, [
      "-c",
      `mcp_servers.${HOST_SERVER_NAME}={command=${JSON.stringify(process.execPath)},args=[${JSON.stringify(relayEntry)},"--bootstrap-file",${JSON.stringify(file)}],tool_timeout_sec=420${CODEX_ENV_SUFFIX}}`,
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

test("Windows staging refuses missing entry points or an unusable parent without staging", async () => {
  // PRODUCTION Windows policy: these are the native refusals — a missing entry
  // point and a parent that is not a usable real directory — staging nothing, on
  // the real policy. What a parent's own descriptor GRANTS is no longer among
  // them (#921; the counterpart positive case follows).
  // Use the same missing path in this host's spelling on every platform. An
  // omitted parent selects the default and tests helper failure, not this guard.
  await nativeFixture(async (root) => {
    const before = artifactRootCount();
    const entriesBefore = readdirSync(root).sort();
    const missingParent = join(root, "missing-parent");
    for (const backend of ["claude", "codex"] as const) {
      unavailable(await prepareNativeMcpLaunch(nativeInput(backend, [], {
        platform: "win32",
        entrypoints: WINDOWS
          ? { nodeExecutable: join(root, "missing-node.exe"), relayEntry }
          : { nodeExecutable: "C:\\missing\\node.exe", relayEntry: "C:\\missing\\relay.js" },
        artifactParent: WINDOWS ? root : "C:\\nowhere",
      })), "relay-entry-unavailable");
      const seen: NativeMcpStagingStage[] = [];
      unavailable(await prepareNativeMcpLaunch(nativeInput(backend, [], {
        platform: "win32",
        artifactParent: missingParent,
        stagingProbe: (stage) => { seen.push(stage); },
      })), "artifact-path-unprotected");
      assert.deepEqual(seen, [], "no staging point was ever reached");
    }
    assert.deepEqual(readdirSync(root).sort(), entriesBefore);
    assert.ok(filesUnder(root).every((file) => !file.text.includes(MCP_TOKEN)));
    assert.equal(artifactRootCount(), before);
  });
});

/** Runs the fixed system ACL editor on one path; only its status and stdout are used. */
function icacls(path: string, ...arguments_: string[]): { status: number | null; stdout: string } {
  const systemRoot = process.env.SystemRoot ?? process.env.WINDIR ?? "";
  const ran = spawnSync(join(systemRoot, "System32", "icacls.exe"), [path, ...arguments_], {
    encoding: "utf8", windowsHide: true, timeout: 30_000,
  });
  return { status: ran.status, stdout: ran.stdout ?? "" };
}

/**
 * One ACL snapshot used as before/after evidence. A failed query carries no
 * evidence, so it fails here rather than comparing two empty strings.
 */
function aclSnapshot(directory: string, label: string): string {
  const snapshot = icacls(directory);
  assert.equal(snapshot.status, 0, `the ACL snapshot of the ${label} failed: ${snapshot.stdout}`);
  return snapshot.stdout;
}

/** The standard Modify access mask Windows writes for an `(M)` grant. */
const WINDOWS_MODIFY_RIGHTS = 0x1301bf;
/** `OBJECT_INHERIT_ACE` and `CONTAINER_INHERIT_ACE`. */
const OBJECT_INHERIT_ACE = 0x01;
const CONTAINER_INHERIT_ACE = 0x02;

/**
 * A freshly generated SID that names no account on this host: a machine-relative
 * principal with random authority components, so no run can collide with a real
 * account and no principal name resolves for it. The grant is then purely an ACE
 * on a descriptor — which is exactly what the product must be indifferent to
 * (#921 review pass 5).
 */
function freshUnmappedTestSid(): string {
  const hex = randomUUID().replaceAll("-", "");
  const authority = [0, 1, 2].map((index) => 100_000_000 + (Number.parseInt(hex.slice(index * 10, index * 10 + 8), 16) % 900_000_000));
  const rid = 1000 + (Number.parseInt(hex.slice(30, 34), 16) % 900);
  return `S-1-5-21-${authority[0]}-${authority[1]}-${authority[2]}-${rid}`;
}

/**
 * Ask Windows to translate the generated SID to an `NTAccount` and report which of
 * the three outcomes happened: `"unmapped"` only when the lookup itself refused the
 * SID (`IdentityNotMappedException`, its own exit code), `"resolved"` when an
 * account was found, and `"error"` for anything else — including a SID the parser
 * rejected, an interpreter failure, or a missing shell. An unrelated failure can
 * therefore never be read as proof that the principal is unmapped. The digits come
 * from {@link freshUnmappedTestSid}, so nothing here is operator- or path-derived
 * (#921 review pass 1, non-blocking observation).
 */
function sidNamesNoAccount(sid: string): "unmapped" | "resolved" | "error" {
  const systemRoot = process.env.SystemRoot ?? process.env.WINDIR ?? "";
  const ran = spawnSync(
    join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command",
      `$s = New-Object System.Security.Principal.SecurityIdentifier('${sid}'); `
      + "try { $null = $s.Translate([System.Security.Principal.NTAccount]); exit 0 } "
      + "catch [System.Security.Principal.IdentityNotMappedException] { exit 2 } "
      + "catch { exit 3 }"],
    { encoding: "utf8", windowsHide: true, timeout: 60_000 },
  );
  if (ran.status === 0) return "resolved";
  return ran.status === 2 ? "unmapped" : "error";
}

/**
 * Install a real inheritable Modify ACE for `sid` on `directory` — on a directory
 * this case owns. `icacls` cannot do this: it maps every principal before applying
 * a grant and fails an unmapped SID with `ERROR_NONE_MAPPED`. The `Get-Acl` and
 * `Set-Acl` cmdlets cannot do it here either: this host's Windows PowerShell cannot
 * load `Microsoft.PowerShell.Security` (its type data conflicts with the PowerShell
 * 7 module directories on `PSModulePath`). So the fixture uses the security-
 * descriptor API directly, which reads the existing DACL, adds one rule, and writes
 * it back — and which takes the SID as given. Both values cross the process
 * boundary in the child's environment, never inside the script text
 * (#921 review pass 5).
 */
function installInheritableModifyAce(directory: string, sid: string): { status: number | null; output: string } {
  const systemRoot = process.env.SystemRoot ?? process.env.WINDIR ?? "";
  const ran = spawnSync(
    join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command",
      "$ErrorActionPreference = 'Stop'; "
      + "$acl = [System.IO.Directory]::GetAccessControl($env:PRG_ACL_TARGET); "
      + "$sid = New-Object System.Security.Principal.SecurityIdentifier($env:PRG_ACL_SID); "
      + "$inherit = [System.Security.AccessControl.InheritanceFlags]::ContainerInherit -bor "
      + "[System.Security.AccessControl.InheritanceFlags]::ObjectInherit; "
      + "$rule = New-Object System.Security.AccessControl.FileSystemAccessRule("
      + "$sid, [System.Security.AccessControl.FileSystemRights]::Modify, $inherit, "
      + "[System.Security.AccessControl.PropagationFlags]::None, "
      + "[System.Security.AccessControl.AccessControlType]::Allow); "
      + "$acl.AddAccessRule($rule); [System.IO.Directory]::SetAccessControl($env:PRG_ACL_TARGET, $acl)"],
    { encoding: "utf8", windowsHide: true, timeout: 60_000, env: { ...process.env, PRG_ACL_TARGET: directory, PRG_ACL_SID: sid } },
  );
  return { status: ran.status, output: `${ran.stdout ?? ""}${ran.stderr ?? ""}` };
}

/** One descriptor ACE proven to be the fixture's Modify grant, explicit or inherited. */
function assertModifyAce(ace: WindowsAclAceEvidence | undefined, label: string, inherited: boolean): void {
  assert.ok(ace !== undefined, `${label}: an ACE for the fresh test SID is present`);
  assert.equal(ace.aceType, "allow", `${label}: the ACE grants access`);
  assert.equal(ace.rights & WINDOWS_MODIFY_RIGHTS, WINDOWS_MODIFY_RIGHTS, `${label}: the ACE carries Modify rights`);
  assert.equal(
    ace.inherit & (OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE),
    OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE,
    `${label}: the grant is inheritable by child objects and containers`,
  );
  assert.equal(ace.inherited, inherited, `${label}: ${inherited ? "is the inherited copy" : "is the explicit grant"}`);
}

test("a Windows artifact parent that grants Modify to other principals still stages, and no existing descriptor is rewritten", {
  skip: WINDOWS_SANDBOX_GRANT_SKIP,
}, async () => {
  // #921, on the real policy and a real NTFS descriptor. The fixture is the
  // sandbox-shaped grant the old ancestry rule refused: an INHERITABLE Modify
  // ACE for a freshly generated SID that names no account on this host, on a
  // uniquely named directory this case created under the owned tree. Its child —
  // the artifact parent — inherits that ACE, so an unnameable principal holds
  // Modify both ABOVE and directly ON the artifact parent, exactly like a
  // `%LOCALAPPDATA%\Temp` a sandbox group was given Modify on. Nothing
  // pre-existing is touched, the grant is on this case's own directory, and the
  // whole owned tree goes with `test.after`.
  //
  // What must hold: the production policy still refuses both descriptors (so
  // the grant is real and would have blocked this before #921); the product
  // never asks — it stages a root whose OWN descriptor is private, writes the
  // credential only after that proof, and the unseamed production reader reads
  // and consumes the bootstrap; and the two existing descriptors are
  // byte-identical before and after, because this product surface neither
  // repairs nor rewrites an operator directory.
  await nativeFixture(async (root) => {
    const ancestor = join(root, "sandbox-ancestor");
    await mkdir(ancestor, { mode: 0o700 });
    const parent = join(ancestor, "artifact-parent");
    await mkdir(parent, { mode: 0o700 });
    const testSid = freshUnmappedTestSid();
    // Only a genuine "no mapping" proves the point; a probe that could not run is a
    // fixture failure, never silent acceptance of the grant's premise.
    assert.equal(sidNamesNoAccount(testSid), "unmapped",
      `the fixture SID ${testSid} must name no account on this host`);
    const grant = installInheritableModifyAce(ancestor, testSid);
    assert.equal(grant.status, 0, `the Modify grant was installed on this case's own ancestor: ${grant.output}`);
    for (const [label, directory] of [["ancestor", ancestor], ["parent", parent]] as const) {
      // The refusal this lane no longer performs, proven with the real policy.
      let refusal: string | undefined;
      try {
        requireWindowsPolicy().assertOwnerControlledDirectory(directory);
      } catch (error) {
        refusal = peerStorageRefusalDetail(error)?.reason;
      }
      assert.equal(refusal, "unsafe-permissions", `the real policy refuses the ${label}'s real DACL`);
    }
    // The grant is real, and it is real in both places, proven with the product's
    // own read-only descriptor observation rather than `icacls` text: the ancestor
    // carries the explicit inheritable Modify ACE for the fresh SID, and the
    // artifact parent carries the copy Windows produced by inheritance
    // (#921 review pass 5).
    const ancestorAcl = inspectPeerStateAcl(ancestor);
    const parentAcl = inspectPeerStateAcl(parent);
    assert.notEqual(ancestorAcl, null, "the granted ancestor's real descriptor is observable");
    assert.notEqual(parentAcl, null, "the granted artifact parent's real descriptor is observable");
    const onAncestor = ancestorAcl!.evidence.aces.filter((ace) => ace.sid === testSid);
    const onParent = parentAcl!.evidence.aces.filter((ace) => ace.sid === testSid);
    assert.equal(onAncestor.length, 1, "the granted ancestor carries exactly one ACE for the fresh test SID");
    assert.equal(onParent.length, 1, "the granted artifact parent carries exactly one ACE for the fresh test SID");
    assertModifyAce(onAncestor[0], "the granted ancestor", false);
    assertModifyAce(onParent[0], "the granted artifact parent", true);
    const descriptorsBefore = [aclSnapshot(ancestor, "granted ancestor"), aclSnapshot(parent, "granted artifact parent")];

    for (const backend of ["claude", "codex"] as const) {
      const staged = prepared(await prepareNativeMcpLaunch(nativeInput(backend, [], { artifactParent: parent })));
      try {
        const bootstrapFile = bootstrapFileOf(staged.lease);
        // The created artifact is private by its OWN descriptor.
        assertWindowsPrivate(staged.lease.root, "dir");
        assertWindowsPrivate(bootstrapFile, "file");
        // The consumer repeats only those direct proofs: the real reader, no
        // seam, reads and consumes this bootstrap under the granted ancestry.
        const read = readNativeMcpBootstrapFile(bootstrapFile);
        assert.equal(read.ok, true, `the production reader consumed the record: ${JSON.stringify(read)}`);
        if (read.ok) assert.deepEqual(read.bootstrap, mcpBootstrapFor(backend));
        assert.equal(readNativeMcpBootstrapFile(bootstrapFile).ok, false, "the one-shot record is gone");
      } finally {
        await staged.lease.cleanup();
      }
    }
    assert.deepEqual(readdirSync(parent), [], "the granted parent holds no staged entry");
    assert.deepEqual([aclSnapshot(ancestor, "granted ancestor"), aclSnapshot(parent, "granted artifact parent")], descriptorsBefore,
      "no existing directory's descriptor was read into a decision or rewritten");
    assert.ok(filesUnder(root).every((file) => !file.text.includes(MCP_TOKEN)), "no credential byte was left behind");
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
  await nativeFixture(async (root, bin) => {
    const relay = join(bin, "native-mcp-relay.js");
    await writeFile(relay, "// never invoked\n");
    for (const entrypoints of [
      { nodeExecutable: process.execPath, relayEntry: join(bin, "missing.js") },
      { nodeExecutable: "node", relayEntry: relay },
      { nodeExecutable: process.execPath, relayEntry: bin },
    ]) {
      unavailable(await prepareNativeMcpLaunch(nativeInput("claude", [], { entrypoints, artifactParent: root })), "relay-entry-unavailable");
    }
    unavailable(await prepareNativeMcpLaunch(nativeInput("claude", [], { artifactParent: "relative/dir" })), "artifact-path-unprotected");
    // A parent that cannot be canonicalized is rejected before anything is created.
    unavailable(await prepareNativeMcpLaunch(nativeInput("claude", [], { artifactParent: join(root, "missing") })), "artifact-path-unprotected");

    // A linked parent is canonicalized: the paths handed to the provider are real.
    // Windows uses a directory junction, which needs no symbolic-link privilege.
    const real = await protectedDirectory(join(root, "real"));
    await symlink(real, join(root, "link"), WINDOWS ? "junction" : undefined);
    const viaLink = prepared(await prepareNativeMcpLaunch(nativeInput("claude", [], { artifactParent: join(root, "link") })));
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

test("an other-writable artifact parent is declined with nothing left behind", { skip: POSIX_ONLY }, async () => {
  // A parent another local user could rename entries in (other-writable,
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

test("routed POSIX MCP requires a private state root but accepts a group-writable ancestor (#1045)", { skip: POSIX_ONLY }, async () => {
  // The live shape: `~/.pi/agent` is 0775 under a umask of 0002 while the
  // session-host state directory inside it is 0700. The 0o755 fixture selects
  // the UNSHIELDED base (no private ancestor), so the positive case fails under
  // the old group-write ancestor refusal. A product-owned state root that is
  // not private must still decline, before anything is staged.
  await fixture(async (root) => {
    const agent = join(root, "agent");
    await mkdir(agent);
    await chmod(agent, 0o775);
    const state = join(agent, "session-host");
    await mkdir(state);
    await chmod(state, 0o700);
    const outcome = prepared(await prepareNativeMcpLaunch(input("claude", [], { posixClaudeStateRoot: realpathSync(state) })));
    try {
      assert.ok(outcome.lease.root.startsWith(`${realpathSync(state)}${sep}`));
      assert.equal(readNativeMcpBootstrapFile(bootstrapFileOf(outcome.lease)).ok, true, "the relay accepts the staged bootstrap");
    } finally {
      await outcome.lease.cleanup();
    }
    assert.deepEqual(readdirSync(state), [], "nothing was left in the state directory");

    await chmod(state, 0o775);
    unavailable(await prepareNativeMcpLaunch(input("claude", [], {
      posixClaudeStateRoot: realpathSync(state),
      stagingProbe: () => assert.fail("a non-private state root must not be staged into"),
    })), "artifact-path-unprotected");
    assert.deepEqual(readdirSync(state), [], "a declined state root is left untouched");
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

test("a Windows launch whose artifact parent is not a usable directory stages nothing and changes nothing", async () => {
  // The parent cannot be canonicalized, so nothing is staged and the fixture's
  // descriptors are unchanged because no write ever happened. This refusal does
  // not assert a DACL; use the recording policy for its fixture and preparation.
  const acl = syntheticWindowsPolicy("unusable artifact parent");
  await fixture(async (root, bin) => {
    const exe = await fakeExecutable(join(bin, WINDOWS ? "claude" : "claude.exe"));
    const workspace = join(root, "workspace");
    await mkdir(workspace);
    const before = artifactRootCount();
    const entriesBefore = readdirSync(root).sort();
    // Exercise the real missing-parent guard on both the Windows host and a
    // POSIX test host simulating Windows; neither can select a default parent.
    const launcher = createNativeCliLauncher(configWith({
      op: { adapter: "claude-cli", command: exe, args: ["--model", "opus"], review: {} },
    }), {
      platform: "win32",
      nativeMcpPreparation: (request: NativeMcpLaunchPreparationInput) => prepareNativeMcpLaunch({
        ...request,
        artifactParent: join(root, "missing-parent"),
        ...(WINDOWS ? { hostEnvironment: WINDOWS_HOST_ENVIRONMENT, permissions: acl } : {}),
      }),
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

test("the launcher arms Claude and owned Codex with the same host name and no provider proof, declines an observed selected-name conflict, and refuses an absent or invalid name before discovery", async (t) => {
  useOneShotAclHelper(t); // production's one process per check
  // PRODUCTION Windows policy: this is the native launcher evidence — the real
  // launcher through real staging for both providers, with a real private config.
  await nativeFixture(async (root, bin) => {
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
      const outcome = await prepareNativeMcpLaunch(nativeInput("claude", [], {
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
          ["protectCreatedArtifactDirectory", outcome.lease.root],
          ["protectCreatedArtifactFile", join(outcome.lease.root, "native-mcp-bootstrap.json")],
          ["protectCreatedArtifactFile", join(outcome.lease.root, "claude-mcp-config.json")],
        ]);
      }
    } finally {
      await outcome.lease.cleanup();
    }
    assert.deepEqual(readdirSync(parent), []);
  }, 0o700, acl);
});

test("a world-writable, non-sticky parent is rejected before any staging point is reached", { skip: POSIX_ONLY }, async () => {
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
      // The policy created that root, so a root it kept must still be reported:
      // the staging rollback contract names every entry it could not verify
      // (#921 pass 1 F2). Nothing may be claimed removed, and nothing is written.
      assert.deepEqual(outcome.rollback, { removed: [], absent: [], preserved: [join(parent, entries[0]!)] });
      assert.deepEqual(readdirSync(join(parent, entries[0]!)), [], "nothing was written into it");
    });
  }, 0o700, acl);

  // The same contract for a child: the policy created the file, but Node could
  // not reopen it for identity, so the lane removes nothing through the name and
  // reports the created path instead (#921 pass 1 F2).
  await fixture(async (root) => {
    const parent = await protectedDirectory(join(root, "parent"), acl);
    let createdFd: number | undefined;
    let refused = false;
    await withFsFaults({
      afterOpen: (path, fd) => { if (basename(path) === "native-mcp-bootstrap.json") createdFd = fd; },
      fstat: (fd) => {
        if (createdFd === undefined || fd !== createdFd) return;
        refused = true;
        throw Object.assign(new Error("EIO: i/o error, fstat"), { code: "EIO" });
      },
    }, async () => {
      const outcome = await prepareNativeMcpLaunch(seamedInput("claude", [], acl, { artifactParent: parent }));
      assert.equal(outcome.mcp, "unavailable");
      if (outcome.mcp !== "unavailable") throw new Error("unreachable");
      assert.equal(outcome.reason, "artifact-staging-failed");
      assert.equal(refused, true, "the created child could not be reopened for identity");
      const stagedRoot = join(parent, readdirSync(parent)[0]!);
      const bootstrap = join(stagedRoot, "native-mcp-bootstrap.json");
      assert.deepEqual([...(outcome.rollback?.preserved ?? [])].sort(), [bootstrap, stagedRoot].sort(),
        "the created child and its root are both reported, never silently deleted");
      assert.equal(readFileSync(bootstrap, "utf8"), "", "the child is left exactly as it was created");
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
  const outcome = prepared(await prepareNativeMcpLaunch(nativeInput("codex", [], { bootstrap })));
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

/* ------------------------------------------------------------------------- *
 * #1055: the awaited Windows artifact lane (async policy members)            *
 * ------------------------------------------------------------------------- */

/**
 * The Windows artifact policy seam is never consulted on POSIX, so the async
 * lane and its proofs run only where the seam is real. The file still
 * compiles and runs on POSIX with these cases skipped.
 */
const WINDOWS_ASYNC_SKIP = WINDOWS ? false : "the Windows artifact policy seam is never consulted on POSIX";

/**
 * #1055: the recording synthetic policy plus the AWAITED artifact members.
 * Every awaited member delays its round trip by `delayMs` first (so an event
 * loop starved by a synchronous staging would be observable), performs the
 * identical checks its sync counterpart performs, records under its async
 * name, and refuses at the same injected point. It deliberately does NOT
 * route through the sync members: any call to a sync policy member would land
 * in the base class's record, and any call to a sync receipt method lands in
 * {@link AsyncSyntheticWindowsPolicy.syncLaneCalls} — both of which the tests
 * assert stay empty on the awaited lane.
 */
class AsyncSyntheticWindowsPolicy extends SyntheticWindowsPolicy {
  /** `[async member, path]` for every awaited call that completed, in order. */
  readonly asyncSteps: Array<[string, string]> = [];
  /** The name of every awaited removal actually performed, in order. */
  readonly removals: string[] = [];
  /** Receipt-level SYNC member calls; must stay empty on the awaited lane. */
  readonly syncLaneCalls: string[] = [];
  readonly #delayMs: number;
  readonly #refuseAt: ArtifactRefusalPoint | undefined;
  /** #1055 review: refuse the Nth completed call of one async member instead. */
  readonly #refuseOn: { readonly method: string; readonly nth: number } | undefined;
  readonly #callCounts = new Map<string, number>();

  constructor(
    label: string,
    delayMs: number,
    refuseAt: ArtifactRefusalPoint | undefined = undefined,
    refuseOn: { readonly method: string; readonly nth: number } | undefined = undefined,
  ) {
    super(label);
    this.#delayMs = delayMs;
    this.#refuseAt = refuseAt;
    this.#refuseOn = refuseOn;
  }

  /** True exactly on the Nth call of one async member, counting every call. */
  #refusedNth(method: string): boolean {
    const count = (this.#callCounts.get(method) ?? 0) + 1;
    this.#callCounts.set(method, count);
    return this.#refuseOn !== undefined && this.#refuseOn.method === method && count === this.#refuseOn.nth;
  }

  #delay(): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, this.#delayMs));
  }

  #refusal(point: ArtifactRefusalPoint): never {
    throw this.injectedRefusal(point);
  }

  /** The same closed observation the sync proofs make, recorded under the async name. */
  #observeAsync(method: string, path: string, kind: "dir" | "file", expected: ArtifactIdentity | undefined, requireEmpty: boolean): void {
    let stats: ReturnType<typeof lstatSync>;
    try {
      stats = lstatSync(path, { bigint: true });
    } catch {
      throw new Error(`synthetic async policy refused ${method} on ${path}: not observable`);
    }
    if (stats.isSymbolicLink() || (kind === "dir" ? !stats.isDirectory() : !stats.isFile())) {
      throw new Error(`synthetic async policy refused ${method} on ${path}: not a real ${kind}`);
    }
    if (expected !== undefined && (stats.dev !== expected.dev || stats.ino !== expected.ino)) {
      throw new Error(`synthetic async policy refused ${method} on ${path}: it no longer denotes the created object`);
    }
    if (requireEmpty && (kind === "dir" ? readdirSync(path).length !== 0 : stats.size !== 0n)) {
      throw new Error(`synthetic async policy refused ${method} on ${path}: not the empty created object`);
    }
    const tree = windowsTree;
    if (tree === undefined || !(path === tree.path || path.startsWith(`${tree.path}${sep}`))) {
      throw new Error(`synthetic async policy refused ${method} on ${path}: outside the owned fixture tree`);
    }
    this.asyncSteps.push([method, path]);
  }

  async createPrivateArtifactDirectoryAsync(prefix: string): Promise<{
    readonly path: string; readonly dev: bigint; readonly ino: bigint;
    removeEmpty(): void; createPrivateFile(name: string): number; removeFile(name: string, expected: ArtifactIdentity): void;
    removeEmptyAsync(): Promise<void>; createPrivateFileAsync(name: string): Promise<number>; removeFileAsync(name: string, expected: ArtifactIdentity): Promise<void>;
  }> {
    await this.#delay();
    if (this.#refuseAt === "root-create") this.#refusal("root-create");
    const path = mkdtempSync(prefix);
    // #1055 review: a root the awaited policy created but could not verify.
    if (this.#refuseAt === "root-create-unverified") throw new WindowsArtifactCreatedButUnverifiedError(path);
    let identity: ReturnType<typeof lstatSync>;
    try {
      identity = lstatSync(path, { bigint: true });
    } catch {
      throw new WindowsArtifactCreatedButUnverifiedError(path);
    }
    this.asyncSteps.push(["createPrivateArtifactDirectoryAsync", path]);
    const root = { path, dev: identity.dev, ino: identity.ino };
    const createChild = (name: string): number => {
      const current = lstatSync(path, { bigint: true });
      if (current.dev !== root.dev || current.ino !== root.ino) {
        throw new Error("synthetic async policy refused child creation: the root was replaced");
      }
      const child = join(path, name);
      try {
        return openSync(child, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0), 0o600);
      } catch (error) {
        if (existsSync(child)) throw new WindowsArtifactCreatedButUnverifiedError(child);
        throw error;
      }
    };
    const removeChild = (name: string, expected: ArtifactIdentity): void => {
      const currentRoot = lstatSync(path, { bigint: true });
      if (currentRoot.dev !== root.dev || currentRoot.ino !== root.ino) {
        throw new Error("synthetic async policy refused child removal: the root was replaced");
      }
      const child = join(path, name);
      const current = lstatSync(child, { bigint: true });
      if (current.dev !== expected.dev || current.ino !== expected.ino) {
        throw new Error("synthetic async policy refused child removal: the file was replaced");
      }
      unlinkSync(child);
    };
    const removeEmpty = (): void => {
      const current = lstatSync(path, { bigint: true });
      if (current.dev !== root.dev || current.ino !== root.ino) {
        throw new Error("synthetic async policy refused root removal: the root was replaced");
      }
      if (readdirSync(path).length !== 0) throw new Error("synthetic async policy refused root removal: not empty");
      rmdirSync(path);
    };
    return {
      path,
      dev: identity.dev,
      ino: identity.ino,
      // The sync receipt members exist (the lane's receipt check requires them)
      // but must never be called on the awaited lane; a call is recorded.
      createPrivateFile: (name: string): number => {
        this.syncLaneCalls.push(`createPrivateFile:${name}`);
        return createChild(name);
      },
      removeFile: (name: string, expected: ArtifactIdentity): void => {
        this.syncLaneCalls.push(`removeFile:${name}`);
        removeChild(name, expected);
      },
      removeEmpty: (): void => {
        this.syncLaneCalls.push("removeEmpty");
        removeEmpty();
      },
      createPrivateFileAsync: async (name: string): Promise<number> => {
        await this.#delay();
        if (this.#refuseAt === "file-create" || this.#refusedNth("createPrivateFileAsync")) this.#refusal("file-create");
        const fd = createChild(name);
        // #1055 review: a child the awaited policy created but could not hand
        // back: it is named and kept, never removed.
        if (this.#refuseAt === "file-create-unverified") {
          closeSync(fd);
          throw new WindowsArtifactCreatedButUnverifiedError(join(path, name));
        }
        this.asyncSteps.push(["createPrivateFileAsync", join(path, name)]);
        return fd;
      },
      removeFileAsync: async (name: string, expected: ArtifactIdentity): Promise<void> => {
        await this.#delay();
        removeChild(name, expected);
        this.removals.push(name);
        this.asyncSteps.push(["removeFileAsync", join(path, name)]);
      },
      removeEmptyAsync: async (): Promise<void> => {
        await this.#delay();
        removeEmpty();
        this.removals.push("<root>");
        this.asyncSteps.push(["removeEmptyAsync", path]);
      },
    };
  }

  async protectCreatedArtifactDirectoryAsync(path: string, expected: ArtifactIdentity): Promise<void> {
    await this.#delay();
    if (this.#refuseAt === "root-protect") this.#refusal("root-protect");
    this.#observeAsync("protectCreatedArtifactDirectoryAsync", path, "dir", expected, true);
  }

  async protectCreatedArtifactFileAsync(path: string, expected: ArtifactIdentity): Promise<void> {
    await this.#delay();
    if (this.#refuseAt === "file-protect" || this.#refusedNth("protectCreatedArtifactFileAsync")) this.#refusal("file-protect");
    this.#observeAsync("protectCreatedArtifactFileAsync", path, "file", expected, true);
  }
}

/**
 * Wrap one SYNC synthetic policy so every artifact-lane call — the three
 * policy members and the receipt's three methods — lands in `log`, in call
 * order, under its sync name. The awaited policy records the same sequence
 * itself, so the two lanes can be compared step for step.
 */
function recordSyncArtifactSteps(policy: SyntheticWindowsPolicy, log: Array<[string, string]>): void {
  type Receipt = ReturnType<SyntheticWindowsPolicy["createPrivateArtifactDirectory"]>;
  const create = policy.createPrivateArtifactDirectory.bind(policy);
  policy.createPrivateArtifactDirectory = ((prefix: string): Receipt => {
    const receipt = create(prefix);
    log.push(["createPrivateArtifactDirectory", receipt.path]);
    const createFile = receipt.createPrivateFile.bind(receipt);
    receipt.createPrivateFile = ((name: string): number => {
      const fd = createFile(name);
      log.push(["createPrivateFile", join(receipt.path, name)]);
      return fd;
    }) as Receipt["createPrivateFile"];
    const removeFile = receipt.removeFile.bind(receipt);
    receipt.removeFile = ((name: string, expected: ArtifactIdentity): void => {
      removeFile(name, expected);
      log.push(["removeFile", join(receipt.path, name)]);
    }) as Receipt["removeFile"];
    const removeEmpty = receipt.removeEmpty.bind(receipt);
    receipt.removeEmpty = ((): void => {
      removeEmpty();
      log.push(["removeEmpty", receipt.path]);
    }) as Receipt["removeEmpty"];
    return receipt;
  }) as SyntheticWindowsPolicy["createPrivateArtifactDirectory"];
  const protectDirectory = policy.protectCreatedArtifactDirectory.bind(policy);
  policy.protectCreatedArtifactDirectory = ((path: string, expected: ArtifactIdentity): void => {
    protectDirectory(path, expected);
    log.push(["protectCreatedArtifactDirectory", path]);
  }) as SyntheticWindowsPolicy["protectCreatedArtifactDirectory"];
  const protectFile = policy.protectCreatedArtifactFile.bind(policy);
  policy.protectCreatedArtifactFile = ((path: string, expected: ArtifactIdentity): void => {
    protectFile(path, expected);
    log.push(["protectCreatedArtifactFile", path]);
  }) as SyntheticWindowsPolicy["protectCreatedArtifactFile"];
}

/** One recorded step, normalized: async names lose their suffix, and the staged root becomes `<root>`. */
function normalizeArtifactStep(step: readonly [string, string], root: string): string {
  const method = step[0].replace(/Async$/u, "");
  const path = step[1];
  const where = path === root ? "<root>"
    : path.startsWith(`${root}${sep}`) ? `<root>${path.slice(root.length).split(sep).join("/")}` : path;
  return `${method} ${where}`;
}

/** One cleanup result with the staged root replaced by `<root>` (separator-neutral) and each list sorted. */
function normalizeCleanup(
  cleanup: NativeMcpArtifactCleanupLike,
  root: string,
): { removed: string[]; absent: string[]; preserved: string[] } {
  const norm = (paths: readonly string[]): string[] => paths
    .map((path) => path === root ? "<root>"
      : path.startsWith(`${root}${sep}`) ? `<root>${path.slice(root.length).split(sep).join("/")}` : path)
    .sort();
  return { removed: norm(cleanup.removed), absent: norm(cleanup.absent), preserved: norm(cleanup.preserved) };
}

/** The comparable facts of one prepared outcome, with the staged root replaced by `<root>`. */
function comparablePreparedOutcome(
  outcome: ReturnType<typeof prepared>,
  root: string,
): unknown {
  return {
    mcp: "prepared",
    route: outcome.route,
    placement: outcome.placement,
    serverName: outcome.serverName,
    args: outcome.args.map((arg) => arg.split(root).join("<root>")),
  };
}

type NativeMcpArtifactCleanupLike = { readonly removed: readonly string[]; readonly absent: readonly string[]; readonly preserved: readonly string[] };

test("#1055: the awaited lane keeps the host event loop running while Claude and Codex staging and cleanup await the policy", { skip: WINDOWS_ASYNC_SKIP }, async () => {
  const delayMs = 200;
  await fixture(async (root) => {
    for (const backend of ["claude", "codex"] as const) {
      const acl = new AsyncSyntheticWindowsPolicy(`event loop ${backend}`, delayMs);
      const seen: NativeMcpStagingStage[] = [];
      let ticks = 0;
      const timer = setInterval(() => { ticks += 1; }, 10);
      let unrelatedSettled = false;
      const unrelated = new Promise<void>((resolve) => setTimeout(() => { unrelatedSettled = true; resolve(); }, 40));
      const outcome = prepared(await prepareNativeMcpLaunch(seamedInput(backend, [], acl, {
        artifactParent: root,
        stagingProbe: (stage) => { seen.push(stage); },
      })));
      clearInterval(timer);
      const stagedCalls = backend === "claude" ? 6 : 4;
      assert.ok(ticks >= 5, `${backend} staging: the 10 ms ticker kept firing during ${stagedCalls} delayed round trips (${ticks} ticks)`);
      assert.equal(unrelatedSettled, true, `${backend} staging: an unrelated timer settled during staging`);
      await unrelated;
      try {
        const expectedStages: NativeMcpStagingStage[] = backend === "claude"
          ? ["root-before-open", "root-created", "bootstrap-opened", "bootstrap-protected", "bootstrap-written", "config-opened", "config-protected", "config-written"]
          : ["root-before-open", "root-created", "bootstrap-opened", "bootstrap-protected", "bootstrap-written"];
        assert.deepEqual(seen, expectedStages, `${backend}: the probe stages are unchanged and in order`);
        const expectedSteps = backend === "claude"
          ? ["createPrivateArtifactDirectory <root>", "protectCreatedArtifactDirectory <root>",
            "createPrivateFile <root>/native-mcp-bootstrap.json", "protectCreatedArtifactFile <root>/native-mcp-bootstrap.json",
            "createPrivateFile <root>/claude-mcp-config.json", "protectCreatedArtifactFile <root>/claude-mcp-config.json"]
          : ["createPrivateArtifactDirectory <root>", "protectCreatedArtifactDirectory <root>",
            "createPrivateFile <root>/native-mcp-bootstrap.json", "protectCreatedArtifactFile <root>/native-mcp-bootstrap.json"];
        assert.deepEqual(
          acl.asyncSteps.map((step) => normalizeArtifactStep(step, outcome.lease.root)),
          expectedSteps,
          `${backend}: the awaited members ran in exactly the sync order`,
        );
        // The sync members were never consulted on the awaited lane.
        assert.deepEqual(acl.stepsUnder(root), [], `${backend}: no sync policy member ran`);
        assert.deepEqual(acl.syncLaneCalls, [], `${backend}: no sync receipt member ran`);

        let cleanupTicks = 0;
        const cleanupTimer = setInterval(() => { cleanupTicks += 1; }, 10);
        const cleanup = await outcome.lease.cleanup();
        clearInterval(cleanupTimer);
        assert.ok(cleanupTicks >= 3, `${backend} cleanup: the 10 ms ticker kept firing during the delayed removals (${cleanupTicks} ticks)`);
        const expectedRemoved = backend === "claude"
          ? ["<root>", "<root>/claude-mcp-config.json", "<root>/native-mcp-bootstrap.json"]
          : ["<root>", "<root>/native-mcp-bootstrap.json"];
        assert.deepEqual(normalizeCleanup(cleanup, outcome.lease.root), { removed: expectedRemoved.sort(), absent: [], preserved: [] });
        assert.equal(existsSync(outcome.lease.root), false, `${backend}: the root is gone`);
      } finally {
        await outcome.lease.cleanup();
      }
    }
    assert.deepEqual(readdirSync(root).filter((name) => name.startsWith(NATIVE_MCP_ARTIFACT_ROOT_PREFIX)), [], "every awaited-lane lease cleaned up fully");
  }, 0o700, new AsyncSyntheticWindowsPolicy("event loop fixture", 0));
});

test("#1055: the async request/proof sequence and the outcome equal the sync lane's for the same scenario", { skip: WINDOWS_ASYNC_SKIP }, async () => {
  await fixture(async (root) => {
    const syncAcl = syntheticWindowsPolicy("sync/async parity (sync lane)");
    const syncLog: Array<[string, string]> = [];
    recordSyncArtifactSteps(syncAcl, syncLog);
    const sync = prepared(await prepareNativeMcpLaunch(seamedInput("claude", [], syncAcl, { artifactParent: root })));
    const syncOutcome = comparablePreparedOutcome(sync, sync.lease.root);
    const syncCleanup = normalizeCleanup(await sync.lease.cleanup(), sync.lease.root);
    const syncSteps = syncLog.map((step) => normalizeArtifactStep(step, sync.lease.root));

    const asyncAcl = new AsyncSyntheticWindowsPolicy("sync/async parity (awaited lane)", 150);
    const async = prepared(await prepareNativeMcpLaunch(seamedInput("claude", [], asyncAcl, { artifactParent: root })));
    const asyncOutcome = comparablePreparedOutcome(async, async.lease.root);
    const asyncCleanup = normalizeCleanup(await async.lease.cleanup(), async.lease.root);
    const asyncSteps = asyncAcl.asyncSteps.map((step) => normalizeArtifactStep(step, async.lease.root));

    assert.deepEqual(asyncSteps, syncSteps, "the awaited lane drives the identical member sequence, including cleanup");
    assert.deepEqual(asyncOutcome, syncOutcome, "the prepared outcome (args, route, placement, server name) is identical");
    assert.deepEqual(asyncCleanup, syncCleanup, "the cleanup result (removed/absent/preserved) is identical");
  }, 0o700, undefined);
});

test("#1055: a refusal at each async step yields the same unavailable outcome and rollback as the sync lane, and never a prepared lease", { skip: WINDOWS_ASYNC_SKIP }, async () => {
  const points: ArtifactRefusalPoint[] = ["root-create", "root-protect", "file-create", "file-protect"];
  await fixture(async (root) => {
    for (const point of points) {
      const syncAcl = new SyntheticWindowsPolicy(`refusal parity ${point} (sync)`, point);
      const sync = await prepareNativeMcpLaunch(seamedInput("claude", [], syncAcl, { artifactParent: root }));
      const syncLeft = readdirSync(root).filter((name) => name.startsWith(NATIVE_MCP_ARTIFACT_ROOT_PREFIX));
      const asyncAcl = new AsyncSyntheticWindowsPolicy(`refusal parity ${point} (async)`, 150, point);
      const async = await prepareNativeMcpLaunch(seamedInput("claude", [], asyncAcl, { artifactParent: root }));
      const asyncLeft = readdirSync(root).filter((name) => name.startsWith(NATIVE_MCP_ARTIFACT_ROOT_PREFIX));
      unavailable(sync, "artifact-staging-failed");
      unavailable(async, "artifact-staging-failed");
      if (sync.mcp !== "unavailable" || async.mcp !== "unavailable") throw new Error(`${point}: unreachable`);
      // The outcomes carry no path here: every refusal either created nothing
      // or rolled back completely, so no rollback list survives on either lane.
      assert.equal(sync.rollback, undefined, `${point}: the sync lane reports no surviving rollback`);
      assert.equal(async.rollback, undefined, `${point}: the awaited lane reports no surviving rollback`);
      assert.deepEqual({ ...async, rollback: undefined }, { ...sync, rollback: undefined }, `${point}: the outcome is identical`);
      assert.deepEqual(asyncLeft, syncLeft, `${point}: the same leftovers on disk`);
      assert.deepEqual(asyncLeft, [], `${point}: nothing survives on either lane`);
    }
  }, 0o700, undefined);
});

test("#1055: double and concurrent cleanup share one in-flight result and remove each object exactly once", { skip: WINDOWS_ASYNC_SKIP }, async () => {
  await fixture(async (root) => {
    const acl = new AsyncSyntheticWindowsPolicy("concurrent cleanup", 150);
    const outcome = prepared(await prepareNativeMcpLaunch(seamedInput("codex", [], acl, {
      artifactParent: root,
      bootstrap: codexContinuityBootstrap(),
    })));
    const bootstrapFile = bootstrapFileOf(outcome.lease);
    const first = outcome.lease.cleanup();
    const second = outcome.lease.cleanup();
    // Nothing may be staged after cleanup has started, even before it finished.
    assert.equal(outcome.lease.stageStartupCatalog!(STARTUP_TOOLS), "refused", "cleanup has already started");
    const [a, b] = await Promise.all([first, second]);
    const c = await outcome.lease.cleanup();
    assert.equal(a, b, "concurrent callers receive the same in-flight result");
    assert.equal(c, a, "a later caller receives the same completed result");
    assert.deepEqual(acl.removals, [basename(bootstrapFile), "<root>"], "each object was removed exactly once");
    assert.deepEqual(normalizeCleanup(a, outcome.lease.root), {
      removed: ["<root>", "<root>/native-mcp-bootstrap.json"].sort(), absent: [], preserved: [],
    });
    assert.equal(existsSync(outcome.lease.root), false);
  }, 0o700, undefined);
});

test("#1055: a policy without the async artifact members still stages and cleans up on the unchanged sync members", { skip: WINDOWS_ASYNC_SKIP }, async () => {
  await fixture(async (root) => {
    const acl = syntheticWindowsPolicy("sync fallback");
    assert.equal((acl as Partial<PeerStatePermissionPolicy>).createPrivateArtifactDirectoryAsync, undefined, "the policy offers no async member");
    const outcome = prepared(await prepareNativeMcpLaunch(seamedInput("claude", [], acl, { artifactParent: root })));
    assert.deepEqual(acl.stepsUnder(outcome.lease.root), [
      ["protectCreatedArtifactDirectory", outcome.lease.root],
      ["protectCreatedArtifactFile", join(outcome.lease.root, "native-mcp-bootstrap.json")],
      ["protectCreatedArtifactFile", join(outcome.lease.root, "claude-mcp-config.json")],
    ], "the sync proof sequence is unchanged");
    const cleanup = await outcome.lease.cleanup();
    assert.deepEqual(normalizeCleanup(cleanup, outcome.lease.root), {
      removed: ["<root>", "<root>/claude-mcp-config.json", "<root>/native-mcp-bootstrap.json"].sort(), absent: [], preserved: [],
    });
    assert.equal(existsSync(outcome.lease.root), false);
  }, 0o700, undefined);
});

/**
 * #1055 review: make one SYNC synthetic policy refuse the Nth call of one
 * artifact member (the startup catalog is the second file of a Codex
 * continuity staging), so the awaited lane's Nth-call refusal can be compared
 * against the unchanged sync lane.
 */
function refuseNthArtifactCall(
  policy: SyntheticWindowsPolicy,
  method: "createPrivateFile" | "protectCreatedArtifactFile",
  nth: number,
): void {
  let count = 0;
  const refuse = (): never => {
    throw new Error(`synthetic Windows policy refused the ${nth}th ${method} call by injection`);
  };
  if (method === "createPrivateFile") {
    const create = policy.createPrivateArtifactDirectory.bind(policy);
    policy.createPrivateArtifactDirectory = ((prefix: string) => {
      const receipt = create(prefix);
      const createFile = receipt.createPrivateFile.bind(receipt);
      receipt.createPrivateFile = ((name: string): number => {
        count += 1;
        if (count === nth) refuse();
        return createFile(name);
      }) as typeof receipt.createPrivateFile;
      return receipt;
    }) as typeof policy.createPrivateArtifactDirectory;
  } else {
    const protect = policy.protectCreatedArtifactFile.bind(policy);
    policy.protectCreatedArtifactFile = ((path: string, expected: ArtifactIdentity): void => {
      count += 1;
      if (count === nth) refuse();
      protect(path, expected);
    }) as typeof policy.protectCreatedArtifactFile;
  }
}

test("#1055 review: stageStartupCatalogAsync stages through the awaited lane, keeps the loop running, and matches the sync step sequence", { skip: WINDOWS_ASYNC_SKIP }, async () => {
  const catalogName = "native-mcp-startup-catalog.json";
  await fixture(async (root) => {
    // The sync lane reference: same scenario, sync-only policy.
    const syncAcl = syntheticWindowsPolicy("catalog parity (sync)");
    const syncLog: Array<[string, string]> = [];
    recordSyncArtifactSteps(syncAcl, syncLog);
    const sync = prepared(await prepareNativeMcpLaunch(seamedInput("codex", [], syncAcl, {
      artifactParent: root,
      bootstrap: codexContinuityBootstrap(),
    })));
    assert.equal(sync.lease.stageStartupCatalog!(STARTUP_TOOLS), "staged");
    const syncSteps = syncLog.map((step) => normalizeArtifactStep(step, sync.lease.root));
    await sync.lease.cleanup();

    // The awaited lane: the catalog must run through the ASYNC members.
    const asyncAcl = new AsyncSyntheticWindowsPolicy("catalog async lane", 200);
    const async = prepared(await prepareNativeMcpLaunch(seamedInput("codex", [], asyncAcl, {
      artifactParent: root,
      bootstrap: codexContinuityBootstrap(),
    })));
    let ticks = 0;
    const timer = setInterval(() => { ticks += 1; }, 10);
    const status = await async.lease.stageStartupCatalogAsync!(STARTUP_TOOLS);
    clearInterval(timer);
    assert.equal(status, "staged");
    assert.ok(ticks >= 5, `the 10 ms ticker kept firing during the two delayed catalog round trips (${ticks} ticks)`);
    const catalogSteps = asyncAcl.asyncSteps.slice(4).map((step) => normalizeArtifactStep(step, async.lease.root));
    assert.deepEqual(catalogSteps, [
      `createPrivateFile <root>/${catalogName}`,
      `protectCreatedArtifactFile <root>/${catalogName}`,
    ], "the catalog's creation and proof ran through the awaited receipt members");
    assert.deepEqual(asyncAcl.syncLaneCalls, [], "no sync receipt member ran for the catalog");
    assert.deepEqual(
      asyncAcl.asyncSteps.map((step) => normalizeArtifactStep(step, async.lease.root)),
      syncSteps,
      "the full staging sequence (bootstrap + catalog) is identical to the sync lane",
    );
    const cleanup = await async.lease.cleanup();
    assert.ok(cleanup.removed.includes(join(async.lease.root, catalogName)), "cleanup removes the awaited-staged catalog");
    assert.deepEqual(cleanup.preserved, []);
  }, 0o700, undefined);
});

test("#1055 review: an async catalog staging refused at file create or file protect rolls back exactly the catalog, like the sync lane", { skip: WINDOWS_ASYNC_SKIP }, async () => {
  await fixture(async (root) => {
    for (const method of ["createPrivateFile", "protectCreatedArtifactFile"] as const) {
      // The startup catalog is the second file of the Codex continuity staging.
      const syncAcl = syntheticWindowsPolicy(`catalog refusal ${method} (sync)`);
      refuseNthArtifactCall(syncAcl, method, 2);
      const sync = prepared(await prepareNativeMcpLaunch(seamedInput("codex", [], syncAcl, {
        artifactParent: root,
        bootstrap: codexContinuityBootstrap(),
      })));
      const syncStatus = sync.lease.stageStartupCatalog!(STARTUP_TOOLS);
      const syncEntries = readdirSync(sync.lease.root);
      const syncCleanup = normalizeCleanup(await sync.lease.cleanup(), sync.lease.root);

      const asyncAcl = new AsyncSyntheticWindowsPolicy(`catalog refusal ${method} (async)`, 150, undefined, { method: `${method}Async`, nth: 2 });
      const async = prepared(await prepareNativeMcpLaunch(seamedInput("codex", [], asyncAcl, {
        artifactParent: root,
        bootstrap: codexContinuityBootstrap(),
      })));
      const asyncStatus = await async.lease.stageStartupCatalogAsync!(STARTUP_TOOLS);
      const asyncEntries = readdirSync(async.lease.root);
      const asyncCleanup = normalizeCleanup(await async.lease.cleanup(), async.lease.root);

      assert.equal(asyncStatus, "failed", `${method}: the refused catalog stage reports failure on the awaited lane`);
      assert.equal(syncStatus, asyncStatus, `${method}: both lanes report the same status`);
      assert.deepEqual(asyncEntries, ["native-mcp-bootstrap.json"], `${method}: only the bootstrap survives`);
      assert.deepEqual(asyncEntries, syncEntries, `${method}: the same leftovers on both lanes`);
      assert.deepEqual(asyncCleanup, syncCleanup, `${method}: identical cleanup accounting`);
    }
  }, 0o700, undefined);
});

test("#1055 review: cleanup started during a pending async catalog stage takes the recorded catalog over, removing it exactly once", { skip: WINDOWS_ASYNC_SKIP }, async () => {
  await fixture(async (root) => {
    const acl = new AsyncSyntheticWindowsPolicy("catalog/cleanup overlap", 150);
    const outcome = prepared(await prepareNativeMcpLaunch(seamedInput("codex", [], acl, {
      artifactParent: root,
      bootstrap: codexContinuityBootstrap(),
    })));
    const catalogPath = join(outcome.lease.root, "native-mcp-startup-catalog.json");
    const stage = outcome.lease.stageStartupCatalogAsync!(STARTUP_TOOLS);
    const cleanupPromise = outcome.lease.cleanup();
    const status = await stage;
    const cleanup = await cleanupPromise;
    assert.equal(status, "failed", "a cleanup that started mid-stage prevents a staged result");
    assert.deepEqual(acl.removals, ["native-mcp-startup-catalog.json", "native-mcp-bootstrap.json", "<root>"],
      "each object was removed exactly once, the overlapped catalog included");
    assert.ok(cleanup.removed.includes(catalogPath), "cleanup removed the recorded overlapped catalog");
    assert.deepEqual(cleanup.preserved, []);
    assert.equal(existsSync(outcome.lease.root), false);
  }, 0o700, undefined);
});

test("#1055 review: a withdrawal during a pending async catalog stage prevents a staged result and rolls the catalog back once", { skip: WINDOWS_ASYNC_SKIP }, async () => {
  await fixture(async (root) => {
    const acl = new AsyncSyntheticWindowsPolicy("catalog/withdrawal overlap", 150);
    const outcome = prepared(await prepareNativeMcpLaunch(seamedInput("codex", [], acl, {
      artifactParent: root,
      bootstrap: codexContinuityBootstrap(),
    })));
    const catalogPath = join(outcome.lease.root, "native-mcp-startup-catalog.json");
    const stage = outcome.lease.stageStartupCatalogAsync!(STARTUP_TOOLS);
    const withdrawn = outcome.lease.withdrawStartupCatalog!();
    const status = await stage;
    assert.equal(withdrawn, true, "nothing was staged yet when the lane was revoked");
    assert.equal(status, "failed", "the withdrawal prevented a staged result");
    assert.equal(existsSync(catalogPath), false, "the pending catalog was rolled back through the awaited discard");
    assert.deepEqual(acl.removals, ["native-mcp-startup-catalog.json"], "the awaited discard removed it exactly once");
    const cleanup = await outcome.lease.cleanup();
    assert.ok(cleanup.removed.includes(catalogPath), "the rollback is reported as removed by cleanup");
    assert.deepEqual(cleanup.preserved, []);
    assert.equal(outcome.lease.withdrawStartupCatalog!(), true, "a later withdrawal is idempotent");
  }, 0o700, undefined);
});

test("#1055 review: a created-but-unverified root or child is preserved and reported identically on both lanes", { skip: WINDOWS_ASYNC_SKIP }, async () => {
  await fixture(async (root) => {
    for (const point of ["root-create-unverified", "file-create-unverified"] as const) {
      const expected = point === "root-create-unverified"
        ? ["<root>"]
        : ["<root>", "<root>/native-mcp-bootstrap.json"];
      const preserved: string[][] = [];
      for (const lane of ["sync", "async"] as const) {
        const before = new Set(readdirSync(root));
        const acl = lane === "sync"
          ? new SyntheticWindowsPolicy(`unverified ${point} (sync)`, point)
          : new AsyncSyntheticWindowsPolicy(`unverified ${point} (async)`, 150, point);
        const outcome = await prepareNativeMcpLaunch(seamedInput("claude", [], acl, { artifactParent: root }));
        const added = readdirSync(root).filter((name) => name.startsWith(NATIVE_MCP_ARTIFACT_ROOT_PREFIX) && !before.has(name));
        unavailable(outcome, "artifact-staging-failed");
        if (outcome.mcp !== "unavailable") throw new Error("unreachable");
        assert.ok(outcome.rollback !== undefined, `${point} ${lane}: the created object is reported, not hidden`);
        assert.equal(added.length, 1, `${point} ${lane}: the created root is kept on disk`);
        const stagedRoot = join(root, added[0]!);
        const preservedNow = normalizeCleanup(outcome.rollback, stagedRoot);
        assert.deepEqual([...preservedNow.preserved], expected,
          `${point} ${lane}: the created object is reported as preserved`);
        assert.equal(existsSync(stagedRoot), true, `${point} ${lane}: nothing was removed by pathname`);
        if (point === "file-create-unverified") {
          assert.equal(readFileSync(join(stagedRoot, "native-mcp-bootstrap.json"), "utf8"), "", `${point} ${lane}: the child is left exactly as created`);
        }
        preserved.push([...preservedNow.preserved]);
        // The kept tree lives under this case's root and goes with its teardown.
      }
      assert.deepEqual(preserved[1], preserved[0], `${point}: both lanes report the identical rollback`);
    }
  }, 0o700, undefined);
});

test("#1055: the launcher awaits the startup catalog's async stager before it returns the descriptor and never calls the sync stager", async () => {
  // Only the order is asserted here; the stager itself is the real lease's
  // (covered above). The synthetic policy keeps the DACL out of the case.
  const acl = syntheticWindowsPolicy("owned Codex startup catalog staging order");
  await fixture(async (root, bin) => {
    const codexCommand = await fakeExecutable(join(bin, "codex"));
    const workspace = join(root, "workspace");
    await mkdir(workspace);
    const before = artifactRootCount();
    const config = configWith({ op: { adapter: "codex-cli", command: codexCommand, args: [], review: {} } });
    const calls: string[] = [];
    let stagedTools: unknown;
    let releaseStage!: () => void;
    const stageGate = new Promise<void>((resolve) => { releaseStage = resolve; });
    const launcher = createNativeCliLauncher(config, {
      platform: PLATFORM,
      ownedCodexBackend: true,
      nativeMcpPreparation: async (request: NativeMcpLaunchPreparationInput) => {
        const real = await prepareNativeMcpLaunch({
          ...request,
          ...(WINDOWS ? { artifactParent: windowsDefaultParent!, hostEnvironment: WINDOWS_HOST_ENVIRONMENT, permissions: acl } : {}),
        });
        if (real.mcp !== "prepared") return real;
        return {
          ...real,
          lease: {
            ...real.lease,
            stageStartupCatalog: () => {
              calls.push("sync");
              return "staged" as const;
            },
            stageStartupCatalogAsync: async (tools) => {
              calls.push("async-started");
              stagedTools = tools;
              await stageGate;
              calls.push("async-settled");
              return "staged" as const;
            },
          },
        };
      },
    });
    let resolved = false;
    const pending = launcher("codex", {
      workspace,
      env: { PATH: bin },
      targetId: "external:op",
      nativeMcp: { bootstrap: codexContinuityBootstrap(), serverName: HOST_SERVER_NAME, startupCatalog: { baseline: STARTUP_TOOLS } },
    }).then((descriptor) => {
      resolved = true;
      return descriptor;
    });
    for (let attempt = 0; attempt < 2000 && !calls.includes("async-started"); attempt += 1) {
      await new Promise((resolve) => { setTimeout(resolve, 5); });
    }
    assert.deepEqual(calls, ["async-started"], "the launcher reached the awaited stager");
    await new Promise((resolve) => { setTimeout(resolve, 50); });
    assert.equal(resolved, false, "the descriptor is not returned while the stager is pending");
    releaseStage();
    const descriptor = await pending;
    const mcp = prepared(descriptor.nativeMcp);
    try {
      assert.deepEqual(calls, ["async-started", "async-settled"], "the sync stager is never called");
      assert.deepEqual(stagedTools, STARTUP_TOOLS);
    } finally {
      await mcp.lease.cleanup();
    }
    assert.equal(artifactRootCount(), before);
  }, 0o700, acl);
});
