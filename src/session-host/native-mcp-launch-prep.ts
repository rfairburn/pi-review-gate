/**
 * #682: per-launch native MCP relay preparation (launch-preparation slice).
 *
 * A hosted native Claude or owned Codex row can reach the host's trusted tool
 * endpoint through the stdio relay in ./native-mcp-relay, which the provider
 * itself starts as one of its MCP server children. For that to happen at all,
 * the provider must be told — at startup, through its own documented per-launch
 * MCP channel — to start the relay. This module prepares exactly that
 * instruction for one launch: the provider flags to add, and the private
 * artifacts those flags point at. It never spawns anything, never registers a
 * broker source, never reads or writes provider configuration, trust,
 * approvals, permissions, or global state, and never claims that the relay
 * actually started or connected.
 *
 * Preparation is OPTIONAL and owner-supplied. With no MCP option the launch
 * adapter composes exactly the descriptor it composed before this module
 * existed. Nothing in production arms it yet: this slice prepares the contract
 * a future owning session host consumes.
 *
 * Windows relay environment. A provider starts its stdio MCP children with its
 * own minimal environment, and on Windows that environment lacks
 * `PSModulePath`. The relay's Windows bootstrap reader runs the existing
 * trusted DACL helper, which starts Windows PowerShell with the relay's own
 * environment; without `PSModulePath` that PowerShell was observed to hang
 * before running its script, so the relay timed out. A Windows server
 * definition therefore carries exactly ONE environment entry, `PSModulePath`,
 * whose value is the trusted HOST process's own inherited value — the same
 * value the host's own DACL helper runs with — read through the canonical
 * case-insensitive Windows snapshot ({@link snapshotNativeEnvironment}) of
 * that one name only. It is never read from the child environment, the
 * target's configured overlay, a project or provider layer, or a guessed
 * install path; nothing else (no credential, no PATH, no other variable) is
 * carried, there is no per-server environment option, and an absent, empty,
 * oversized, or non-printable value is simply not carried. Neither is a value
 * containing `$`: Claude's MCP configuration documents `${VAR}` and
 * `${VAR:-default}` expansion inside stdio `env` values and no literal escape,
 * so such a value could be rewritten from the provider's own environment
 * rather than the host's. The rule is deliberately broader than the
 * documented `${` forms and applies to both providers, so the two
 * definitions never diverge. POSIX definitions carry no environment at all.
 *
 * Not enforced here: the Windows command-line length of the owned Codex
 * backend. The `-c` override is only one token of a command the owned plan
 * composes later (`renderBackend`, with host-supplied control arguments, and
 * through cmd.exe's 8,191-character line for a `.cmd`/`.bat` shim), so this
 * module cannot see the rendered length.
 *
 * Credential handling. The bootstrap the broker issued for this launch
 * (`registerNativeMcpSource`) is written ONCE, in its canonical encoding, to a
 * private file in a freshly owned directory. Only that file's PATH reaches the
 * provider (in the relay's argv, inside the provider's MCP server definition);
 * the token never appears in the child environment, provider argv, a config
 * file, or an outcome. The relay reads the file once and unlinks it
 * (./native-mcp-relay `readNativeMcpBootstrapFile`). This is a separate record
 * type and token from the status-hook observer bootstrap, which this module
 * never reads, carries, or reuses.
 *
 * #912 Windows route carriage. A hosted Windows Claude Code fork does not hand
 * its child the host's per-launch environment, so a Claude launch marked for a
 * durable attach route names that route's private seed path in the generated
 * server definition's `args` — the closed pair
 * `--claude-attach-route <exact seed path>` — and the child reads it with the
 * store's own seed-bound reader. The pair is an ALTERNATIVE to the bootstrap-file
 * pair, never an addition to it: a marked launch stages no bootstrap file at all,
 * and a relay handed both is refused rather than choosing between them, because
 * two pointers for one launch is a conflict (./native-mcp-relay
 * `selectNativeMcpRelayCredentialArgv`). An unmarked launch is exactly what it
 * was, bootstrap file and all. The locator's rule, validation, and refusal
 * semantics live in ./native-claude-attach-route-carrier; the locator itself is a
 * path and nothing else: no token, endpoint, or generation reaches the server
 * definition. Only the Claude channel carries it; a marked locator on an owned
 * Codex backend is declined, because that backend is composed by this host and
 * inherits its environment normally, so a second channel there would only create
 * two sources of truth for one launch.
 *
 * Codex startup catalog (#911). Only the lease of a Codex continuity launch
 * exposes `stageStartupCatalog`: the launch adapter may stage, once and before
 * the spawn, the host's fixed metadata-only discovery descriptors as one more
 * private file under the fixed name the relay derives from its bootstrap's
 * directory. It reuses this module's owned-root writer and proofs, is bound to
 * the bootstrap's `instanceId` and `generation`, carries no token, and is
 * removed by the same lease cleanup. Claude and legacy Codex leases have no
 * such method, so their artifacts are exactly what they were.
 *
 * Server name. Both providers receive ONE stable, host-wide MCP server name
 * that the trusted owning host supplies (`serverName`): the fixed prefix
 * {@link NATIVE_MCP_SERVER_NAME_PREFIX} followed by exactly
 * {@link NATIVE_MCP_SERVER_NAME_SUFFIX_LENGTH} lowercase hexadecimal digits,
 * generated randomly ONCE per host and persisted by the host — never derived
 * from a model, a row, or a launch, and never generated here. This module only
 * validates the grammar ({@link isValidNativeMcpServerName}); an absent or
 * invalid name is a refusal before any filesystem effect. The name is written
 * only into this launch's own provider instruction: never into workspace or
 * project settings, trust, approval lists, or any scoped authorization.
 *
 * Provider channels (narrow, no invented switches):
 *
 * - **Claude Code**: one `--mcp-config=<file>` whose JSON defines exactly one
 *   stdio server (the supplied name) and nothing else (on Windows, its `env`
 *   holds only the trusted `PSModulePath` described above).
 *   The attached `=` spelling is deliberate: the option is variadic, and the
 *   attached form can never consume a following token as another config. No
 *   `--strict-mcp-config`, no permission mode, no allowed-tools entry, no
 *   preapproval, no prompt, skill, or `alwaysLoad` setting is ever added, so
 *   every MCP tool call still goes through the operator's own native
 *   permission prompts.
 *
 *   Joining an operator `--mcp-config`. Claude's own parser (observed in the
 *   installed CLI) gives `--mcp-config` ONE option value: a separated
 *   occurrence takes its operand and every following token up to the next
 *   option-like one, an attached `--mcp-config=<value>` takes exactly that
 *   value, and repeated occurrences concatenate in argv order. Claude then
 *   loads each entry (a file path or inline JSON) and merges all of their
 *   servers. So when the operator already passes `--mcp-config` WITHOUT
 *   `--strict-mcp-config`, our attached flag is simply appended at the
 *   generated-flag position (after every operator token in real option
 *   position, before any `--` and any option still missing its operand): the
 *   one native option then holds the operator's inputs, unchanged and in their
 *   own order, followed by our private file. Operator tokens are never moved,
 *   rewritten, opened, or read as files; the operator's server set stays
 *   exactly theirs, plus the one host server. Preparation still declines,
 *   leaving argv exactly as configured, when the operator passes
 *   `--strict-mcp-config` (their chosen scope stays theirs), when a separated
 *   `--mcp-config` has no readable operand (missing, or the provider would read
 *   a `--` as its value, a config literally named `--`), or when an inline JSON
 *   input defines a server whose decoded key equals the selected host name by
 *   tool namespace (inline JSON is the only place such a name can be seen
 *   without reading files; an input that starts like JSON but does not parse
 *   is ambiguous and also declines). File-path inputs stay opaque.
 * - **Codex**: only an OWNED app-server backend receives the instruction,
 *   because that backend is the core that starts MCP servers; the interactive
 *   TUI attached to it over `--remote` never does, and a legacy non-owned
 *   Codex launch is declined. The instruction is exactly one
 *   `-c mcp_servers.<name>={command=…,args=[…]}` override (on Windows with
 *   a trusted value, `{command=…,args=[…],env={PSModulePath=…}}`), rendered into
 *   the owned backend's global options after the operator's own `-c`/`--config`
 *   tokens. Unrelated servers are untouched. When the operator already writes
 *   `mcp_servers` as a whole, the selected server's own path (compared by tool
 *   namespace), or a config option with no readable assignment, in real option
 *   position, preparation declines rather than replace theirs.
 *
 * Observed conflicts versus residual risk. The conflicts refused above are the
 * ones actually visible in this launch's supported inputs (the configured argv,
 * read through the launch adapter's one scanner). This module does NOT require,
 * and never builds, a complete inventory of the provider's EFFECTIVE MCP
 * configuration (Claude user/project/local/plugin/managed/connector scopes;
 * Codex user, project, profile, plugin, and managed layers, plus per-thread
 * client overrides): neither provider exposes one that is read-only and bound
 * to the configuration the launched child consumes. A server of the same name
 * configured only in such a layer could therefore replace or merge with this
 * instruction. That residual risk is accepted by design and made negligible by
 * the 128-bit random host suffix: a collision requires the operator to have
 * configured this host's own random name elsewhere.
 *
 * Either route stays subject to the operator's native policy — Claude managed
 * MCP configuration and allow/deny lists, Codex managed requirements, and
 * every approval gate. This module bypasses none of them: a relay the provider
 * declines to start simply never connects, and the row's tool lane stays
 * unavailable.
 *
 * Artifacts are freshly owned and private. The artifact parent (the system
 * temporary directory; on Windows, only when that default is unusable, the
 * trusted host's existing `LOCALAPPDATA` directory under the same lexical
 * rules) is canonicalized and proved acceptable BEFORE anything is created —
 * lexically and by identity only: no existing directory's access control is
 * read or classified anywhere in this module (#921).
 * The root is then a new `mkdtemp` directory and each file is
 * created exclusively without following links. Every entry is recorded from its
 * own descriptor the moment it exists — before any protection change or write —
 * so any later failure rolls it back, and no capability byte is written until
 * that file's protection has been PROVEN:
 *
 * - **POSIX**: the parent must pass the relay's own protected-path walk; the
 *   root is `0700`, and each file is set to `0600` on its own descriptor and
 *   re-read from that descriptor (this user's, exactly `0600`) before writing.
 * - **Windows** (#921): protection of what this module creates uses the
 *   repository's EXISTING platform permission policy
 *   ({@link createPeerStatePermissionPolicy}, the trusted DACL helper) and
 *   nothing else — no new helper, executable, configuration, or protection
 *   fallback — and no existing directory this module did not just create is
 *   read, classified, or changed. The parent is accepted on its real identity
 *   (a non-reparse directory, `realpath`-canonical, canonically spelled) and
 *   NOTHING else: its DACL is operator-managed state — a temporary directory
 *   may grant Modify to a sandbox-style group — and it is never inspected or
 *   rewritten. The created root is given and proven a private DACL by the
 *   policy's artifact-directory proof, which validates that exact newly
 *   created empty object and no ancestor, and each created empty file by
 *   `protectCreatedFile` (whose parent is that already-proven private root);
 *   the path must still name the recorded empty entry after each proof. A
 *   policy that cannot supply the artifact-directory proof proves nothing for
 *   this lane, so the launch is declined before any filesystem effect — never
 *   by falling back to a proof that reads an operator directory. Those are the
 *   same direct artifact proofs the relay's Windows reader repeats before it
 *   opens the bootstrap. There is still no environment or argv carriage of the
 *   token.
 *
 * Descriptors and cleanup. On POSIX the descriptors stay open for the lease
 * lifetime, so no owned inode can be freed and reused by a replacement. On
 * Windows each file descriptor is closed as soon as that file is complete,
 * because Windows defers deleting a file while any handle is open: a held
 * handle would turn the relay's one-shot consumption into a pending delete
 * that neither cleanup nor the non-recursive root removal could observe or
 * finish. The one exception (#911) is the Codex startup catalog, which no
 * relay ever consumes: its writable descriptor is kept until withdrawal or
 * cleanup, so a withdrawal can empty that exact file even when its name cannot
 * be removed, and the handle is closed before any removal. Windows identity is then the volume's file ID (an NTFS file
 * reference carries a reuse sequence number) inside the root's private DACL;
 * the root's own descriptor stays open until cleanup and is closed just
 * before its identity is re-checked and the empty root is removed. Cleanup
 * removes exactly the recorded entries through the recorded root, preserves
 * anything else, never deletes recursively, and reports the relay's
 * consumption of the bootstrap as `absent`.
 */

import {
  closeSync,
  constants as fsConstants,
  fchmodSync,
  fstatSync,
  ftruncateSync,
  lstatSync,
  mkdtempSync,
  openSync,
  realpathSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeSync,
  type BigIntStats,
} from "node:fs";
import { tmpdir } from "node:os";
import { Buffer } from "node:buffer";
import { basename, dirname, isAbsolute, join, resolve as resolvePath } from "node:path";
import {
  rejectAndStripInheritedHostCapabilities,
  snapshotNativeEnvironment,
} from "./launch";
import type { PeerStatePermissionPolicy } from "./network/peer-state-permission-policy";
import { WindowsArtifactCreatedButUnverifiedError } from "./network/peer-state-permission-policy";
import { createPeerStatePermissionPolicy } from "./network/peer-state-permissions";
import {
  encodeNativeMcpBootstrap,
  encodeNativeMcpStartupCatalog,
  isNativeMcpCodexContinuityBootstrap,
  parseNativeMcpBootstrap,
  type NativeMcpBootstrap,
} from "./native-mcp-protocol";
import {
  nativeClaudeAttachRouteArgv,
  resolveNativeClaudeAttachRouteCarrier,
} from "./native-claude-attach-route-carrier";
import { isPrivatePosixClaudeAttachStateRoot } from "./native-claude-attach-routing-store";
import {
  NATIVE_MCP_BOOTSTRAP_FILE_NAME as BOOTSTRAP_FILE_NAME,
  NATIVE_MCP_RELAY_BOOTSTRAP_FLAG,
  NATIVE_MCP_STARTUP_CATALOG_FILE_NAME as STARTUP_CATALOG_FILE_NAME,
  isCanonicalLocalNativeMcpPath,
  isProtectedNativeMcpSocketPath,
  nativeMcpObjectIdentity,
  windowsNativeMcpClaimPath,
  type NativeMcpObjectIdentity,
  type NativeMcpPathStats,
} from "./native-mcp-relay";
import type { NativeMcpToolDescriptor } from "./native-mcp-stdio";
import { isNativeCliBackend, type NativeCliBackend } from "./session-backend";
// Type-only: the launch adapter owns the one argv scanner, and this module only
// reads the facts it already computed. There is no runtime import back.
import type { NativeArgPositionScan } from "./native-cli-launch";

/**
 * Fixed prefix of the stable host-wide MCP server name. The full name is this
 * prefix plus {@link NATIVE_MCP_SERVER_NAME_SUFFIX_LENGTH} lowercase hex digits,
 * a plain identifier valid in both providers' server-name rules and as one
 * Codex configuration path segment.
 *
 * Handoff: the host-side generator/persistence module defines the same
 * grammar; once both land, one of the two definitions should import the other
 * so the grammar has a single owner.
 */
export const NATIVE_MCP_SERVER_NAME_PREFIX = "pi_review_gate_";

/** Number of lowercase hexadecimal digits after the prefix (128 random bits). */
export const NATIVE_MCP_SERVER_NAME_SUFFIX_LENGTH = 32;

const NATIVE_MCP_SERVER_NAME_PATTERN = new RegExp(
  `^${NATIVE_MCP_SERVER_NAME_PREFIX}[0-9a-f]{${NATIVE_MCP_SERVER_NAME_SUFFIX_LENGTH}}$`,
  "u",
);

/**
 * The one validator of the stable host MCP server name grammar at the launch
 * boundary. Anything else — another prefix, uppercase, a shorter or longer
 * suffix, surrounding whitespace, a non-string — is rejected.
 */
export function isValidNativeMcpServerName(value: unknown): value is string {
  return typeof value === "string" && NATIVE_MCP_SERVER_NAME_PATTERN.test(value);
}

/** Claude's documented per-launch MCP configuration option. */
export const CLAUDE_MCP_CONFIG_OPTION = "--mcp-config";

/** Claude's strict-scope option; never emitted, only honored when the operator set it. */
const CLAUDE_STRICT_MCP_CONFIG_OPTION = "--strict-mcp-config";

/** Codex's per-launch configuration override options. */
const CODEX_CONFIG_OPTIONS: readonly string[] = ["-c", "--config"];

/** The Codex configuration table of MCP servers. */
const CODEX_MCP_SERVERS_KEY = "mcp_servers";

/** Fixed artifact names inside one owned root. */
const CLAUDE_CONFIG_FILE_NAME = "claude-mcp-config.json";

/** Prefix of every owned artifact root under the proven artifact parent. */
export const NATIVE_MCP_ARTIFACT_ROOT_PREFIX = "prg-native-mcp-";

/** Which provider channel received the relay instruction. */
export type NativeMcpLaunchRoute =
  /** Claude TUI argv: one `--mcp-config=<file>`. */
  | "claude-mcp-config"
  /** Owned Codex app-server backend argv: one `-c mcp_servers.<host name>=…`. */
  | "codex-owned-backend-config";

/**
 * Which child the generated `args` belong to. A caller must place them exactly
 * there and nowhere else.
 */
export type NativeMcpLaunchPlacement = "claude-tui" | "codex-owned-backend";

/**
 * Closed reasons why the relay instruction was NOT prepared. None of them is a
 * launch failure and none of them changed the operator's launch; the row's
 * tool lane is simply unavailable.
 */
export type NativeMcpLaunchUnavailableReason =
  /** Codex without an owned app-server backend (legacy TUI launch): no owned core to configure. */
  | "codex-backend-not-owned"
  /**
   * The operator's own MCP flags in this launch's argv already cover what we
   * would add (including the selected server name), narrow the scope we would
   * join (Claude `--strict-mcp-config`), or how ours would combine is
   * ambiguous. A plain operator Claude `--mcp-config` is joined, not declined.
   */
  | "operator-mcp-override"
  /** The Node host or the compiled relay entry is not an absolute regular file. */
  | "relay-entry-unavailable"
  /**
   * The artifact root is not canonical or is not a usable real directory, or
   * (Windows) this host's policy cannot prove a private DACL on the artifact
   * directory this lane would create — including a host with no trusted helper.
   */
  | "artifact-path-unprotected"
  /** An artifact could not be staged; `rollback` lists any path that could not safely be removed. */
  | "artifact-staging-failed"
  /**
   * This launch is marked for a durable Claude attach route, but this
   * preparation cannot carry its locator: the descriptor is not Windows, this is
   * an owned Codex backend launch (whose MCP instruction this host composes
   * itself, and whose child inherits this host's environment normally), or the
   * supplied pointer is not exactly the store's own seed path. Nothing is staged,
   * and the unmarked server definition this module would otherwise write is never
   * emitted in its place: the relay's only credential would then be a bootstrap
   * whose host generation may already be dead.
   */
  | "attach-route-locator-unusable";

/** What one lease cleanup actually did. Paths are this module's own artifacts. */
export interface NativeMcpArtifactCleanup {
  readonly removed: readonly string[];
  /** Owned paths already gone — normally the bootstrap the relay consumed. */
  readonly absent: readonly string[];
  /**
   * Owned paths left in place because their identity, ancestry, or contents
   * changed.
   */
  readonly preserved: readonly string[];
}

/**
 * The caller's handle on the artifacts this preparation staged. Release it only
 * AFTER the provider child (and with it the relay) has settled, and after
 * releasing the broker registration; nothing here observes a process or
 * guesses when that happened. Cleanup is idempotent.
 *
 * On POSIX the lease holds one close-on-exec descriptor per owned entry (the
 * root and each file) until cleanup, so no owned inode can be freed and its
 * number reused by a replacement while the lease is live: identity comparison
 * at cleanup is therefore proof, not a heuristic. On Windows only the root's
 * descriptor is held (see the module notes on deferred deletion). An
 * unreleased lease keeps those few descriptors open; owners must always call
 * `cleanup`.
 */
export interface NativeMcpArtifactLease {
  /** Canonical root of the freshly owned artifact directory. */
  readonly root: string;
  /**
   * Canonical path of the one-shot bootstrap file the relay consumes. Absent
   * exactly on a launch marked for a durable route (#912): that launch is staged
   * route-only, so this preparation writes no second credential record at all and
   * the relay authenticates only through the route read. Every unmarked lease
   * keeps the file it always had.
   */
  readonly bootstrapFile?: string;
  cleanup(): Promise<NativeMcpArtifactCleanup>;
  /**
   * #911: present ONLY on the lease of a Codex continuity launch (a Codex
   * bootstrap carrying `codexContinuity: true`); absent on every Claude and
   * legacy Codex lease. Stages, at most once, before the provider child is
   * spawned, the launch's metadata-only startup catalog
   * ({@link NativeMcpStartupCatalogStaging}): the given fixed descriptors,
   * bound to this bootstrap's `instanceId` and `generation`, in their one
   * canonical bounded encoding, as one more private file in this lease's own
   * root (fixed name, exclusive no-follow creation, protection proven before
   * any byte, exactly like the bootstrap). It carries no token. The lease's
   * cleanup removes it with the other owned entries. Never throws.
   */
  readonly stageStartupCatalog?: (tools: readonly NativeMcpToolDescriptor[]) => NativeMcpStartupCatalogStaging;
  /**
   * #911: present exactly where `stageStartupCatalog` is. The owner calls it
   * when it revokes the launch's MCP lane: nothing may be staged afterwards,
   * and a staged catalog is removed at once (identity-checked, like cleanup),
   * so a relay that re-verifies the file before answering from it no longer
   * can. A catalog whose name cannot be removed is emptied instead through the
   * descriptor the lease holds on that exact inode (POSIX), so it fails the
   * relay's non-empty rule. Returns true when no catalog file of this lease
   * remains (one that could not be removed stays for cleanup to report).
   * Never throws.
   */
  readonly withdrawStartupCatalog?: () => boolean;
}

/**
 * #911: `staged` — the catalog file is complete and owned by the lease;
 * `refused` — nothing was created (already attempted, lease cleaned up, an
 * empty, malformed, or oversized catalog, or a path the relay would refuse);
 * `failed` — staging failed after the file was created, and that file was
 * rolled back (or, if it could not be removed safely, stays owned by the lease
 * for its cleanup to report).
 */
export type NativeMcpStartupCatalogStaging = "staged" | "refused" | "failed";

/**
 * The relay instruction is in THIS launch's configuration. It is never a claim
 * that the provider started the relay or that the relay authenticated: native
 * policy can withhold the server, and the relay itself fails closed.
 */
export interface NativeMcpLaunchPrepared {
  readonly mcp: "prepared";
  readonly backend: NativeCliBackend;
  readonly route: NativeMcpLaunchRoute;
  readonly placement: NativeMcpLaunchPlacement;
  /** The supplied stable host server name both provider instructions use. */
  readonly serverName: string;
  /**
   * The generated provider flags, in order. They carry no secret.
   */
  readonly args: readonly string[];
  /** The staged artifacts' handle. */
  readonly lease: NativeMcpArtifactLease;
}

/** The relay instruction deliberately not prepared; the launch proceeds unchanged. */
export interface NativeMcpLaunchUnavailable {
  readonly mcp: "unavailable";
  readonly backend: NativeCliBackend;
  readonly reason: NativeMcpLaunchUnavailableReason;
  /**
   * Present only when a failed staging attempt's rollback left paths it could
   * not safely remove (an unreadable or unverifiable entry, possibly the
   * bootstrap). The owner must treat those paths as still on disk; the
   * registration that issued the bootstrap should be released. No credential
   * value is ever carried here.
   */
  readonly rollback?: NativeMcpArtifactCleanup;
}

export type NativeMcpLaunchOutcome = NativeMcpLaunchPrepared | NativeMcpLaunchUnavailable;

/** Absolute existing files the generated server definition invokes. */
export interface NativeMcpEntrypoints {
  readonly nodeExecutable: string;
  readonly relayEntry: string;
}

/** Input for one preparation. The caller owns every field; none is mutated. */
export interface NativeMcpLaunchPreparationInput {
  readonly backend: NativeCliBackend;
  /** Fresh bootstrap from the broker's `registerNativeMcpSource` for this launch. */
  readonly bootstrap: NativeMcpBootstrap;
  readonly platform: NodeJS.Platform;
  /**
   * #912: the EXACT path of this launch's private durable attach-route seed,
   * supplied only for a hosted Claude launch the caller has marked for a durable
   * route. Supplying it is the mark: the validated closed locator pair is then
   * appended to the generated Claude server definition's `args`, because a hosted
   * Windows provider child does not inherit this host's per-launch environment
   * marker (./native-claude-attach-route-carrier). Absent keeps the definition
   * exactly as it was; a supplied locator this preparation cannot carry declines
   * it instead of writing an unmarked definition the relay could only authenticate
   * with a possibly dead generation's bootstrap.
   */
  readonly claudeAttachRouteSeedPath?: string;
  /**
   * Real-option-position facts from the launch adapter's ONE argv scanner over
   * the configured argv. Conflict detection reads only these facts.
   */
  readonly scan: NativeArgPositionScan;
  /**
   * The environment this launch will hand the child. Only read, never mutated:
   * a genuine worker-role authorization in it is rejected before any artifact
   * exists.
   */
  readonly env: NodeJS.ProcessEnv;
  /**
   * True only when the launch adapter is building an owned Codex app-server
   * plan for this launch. A Codex launch without it is declined.
   */
  readonly ownedCodexBackend: boolean;
  /**
   * The trusted owning host's stable, host-wide MCP server name (see
   * {@link isValidNativeMcpServerName}). Generated once per host and persisted
   * by the host — never per launch, never from a model name. Absent or invalid
   * is a refusal before any filesystem effect.
   */
  readonly serverName: string;
  /**
   * Test seam for literal-path coverage only: production passes nothing and the
   * launch adapter never sets it. Both values still have to be absolute
   * regular files.
   */
  readonly entrypoints?: NativeMcpEntrypoints;
  /**
   * Test seam only: the directory the owned root is created under (defaults to
   * the system temporary directory; on Windows, when that is unusable, the
   * trusted host's `LOCALAPPDATA`). The launch adapter never sets it, the same
   * canonical real-directory rules apply to it, and an explicit value never
   * falls back. Its access control is never read.
   */
  readonly artifactParent?: string;
  /**
   * #1045: the product-owned session-host state root a routed POSIX Claude
   * launch stages into. Unlike a generic parent it must itself be private and
   * owned by this user (the attach store's state-root proof); its
   * operator-managed ancestors are only walked, so a group-writable `~/.pi`
   * stays accepted. A non-private root declines before anything is staged.
   */
  readonly posixClaudeStateRoot?: string;
  /**
   * Test seam only: called at fixed staging points so a test can inject a
   * failure (by throwing). Production passes nothing.
   */
  readonly stagingProbe?: (stage: NativeMcpStagingStage) => void;
  /**
   * Test seam only: the trusted host process environment the Windows relay's
   * one carried `PSModulePath` is read from, and (only when the default
   * temporary parent is unusable) the default fallback's `LOCALAPPDATA`.
   * Production passes nothing and the host's own `process.env` is used — the
   * environment the host's existing DACL helper itself runs with. Only those
   * names are read from it, and only on Windows; it is never the child
   * environment above or a configured overlay. Never consulted on POSIX.
   */
  readonly hostEnvironment?: NodeJS.ProcessEnv;
  /**
   * Test seam only: the Windows protection proof for the artifacts this module
   * creates. Production passes nothing and Windows uses
   * {@link createPeerStatePermissionPolicy} (the existing trusted DACL helper);
   * a test substitutes a policy of the same contract. It must supply the
   * identity-bound `protectCreatedArtifactDirectory` and
   * `protectCreatedArtifactFile` proofs, or the launch is declined. Never
   * consulted on POSIX, never consulted for a directory this module did not
   * create, and never consulted about a directory above one it did.
   */
  readonly permissions?: PeerStatePermissionPolicy;
}

/** The fixed staging points `stagingProbe` observes. */
export type NativeMcpStagingStage =
  | "root-before-open"
  | "root-created"
  | "bootstrap-opened"
  /** The empty bootstrap's protection is proven; no byte has been written yet. */
  | "bootstrap-protected"
  | "bootstrap-written"
  | "config-opened"
  /** The empty Claude config's protection is proven; no byte has been written yet. */
  | "config-protected"
  | "config-written"
  /** #911: the Codex startup catalog, staged later through the lease. */
  | "catalog-opened"
  | "catalog-protected"
  | "catalog-written";

function refuse(reason: string): Error {
  return new Error(`pi-review-gate: refusing to prepare the native MCP relay; ${reason}`);
}

function containsControlCharacter(value: string): boolean {
  return /[\u0000-\u001f\u007f]/.test(value);
}

function unavailable(backend: NativeCliBackend, reason: NativeMcpLaunchUnavailableReason): NativeMcpLaunchUnavailable {
  return { mcp: "unavailable", backend, reason };
}

/** The compiled relay sits beside this module in every shipped and test layout. */
function defaultRelayEntry(): string {
  return join(__dirname, "native-mcp-relay.js");
}

function resolveRelayEntrypoints(entrypoints: NativeMcpEntrypoints | undefined): NativeMcpEntrypoints | null {
  const nodeExecutable = entrypoints?.nodeExecutable ?? process.execPath;
  const relayEntry = entrypoints?.relayEntry ?? defaultRelayEntry();
  for (const candidate of [nodeExecutable, relayEntry]) {
    if (typeof candidate !== "string" || candidate.length === 0
      || !isAbsolute(candidate) || containsControlCharacter(candidate)) return null;
    try {
      if (!statSync(candidate).isFile()) return null;
    } catch {
      return null;
    }
  }
  return { nodeExecutable, relayEntry };
}

/** The one environment name a Windows relay definition may carry. */
const WINDOWS_RELAY_MODULE_PATH_NAME = "PSModulePath";

/** Windows' documented maximum length of one environment variable value. */
const WINDOWS_ENVIRONMENT_VALUE_MAX_LENGTH = 32_767;

/** The Windows relay definition's whole environment: the one trusted entry. */
interface WindowsRelayEnvironment {
  readonly PSModulePath: string;
}

/**
 * One trusted host variable, read through the canonical case-insensitive
 * Windows snapshot of that ONE name: only entries whose name equals `name`
 * case-insensitively are read (no other variable is examined), and differing
 * case variants are the snapshot's own fail-closed refusal (it throws).
 */
function trustedWindowsHostValue(hostEnvironment: NodeJS.ProcessEnv, name: string): unknown {
  const target = name.toUpperCase();
  const candidates: NodeJS.ProcessEnv = {};
  for (const candidate of Object.keys(hostEnvironment)) {
    if (candidate.toUpperCase() === target) candidates[candidate] = hostEnvironment[candidate];
  }
  return snapshotNativeEnvironment(candidates, "win32")[target];
}

/**
 * The trusted host's own `PSModulePath` ({@link trustedWindowsHostValue}).
 * Differing case variants refuse. An absent, empty, oversized,
 * control-character, ill-formed (lone surrogate), or `$`-bearing (provider
 * interpolation syntax) value is not carried: `undefined`, the existing
 * definition.
 */
function trustedWindowsRelayEnvironment(hostEnvironment: NodeJS.ProcessEnv): WindowsRelayEnvironment | undefined {
  const value = trustedWindowsHostValue(hostEnvironment, WINDOWS_RELAY_MODULE_PATH_NAME);
  if (typeof value !== "string" || value.length === 0 || value.length > WINDOWS_ENVIRONMENT_VALUE_MAX_LENGTH
    || containsControlCharacter(value) || /\p{Cs}/u.test(value) || value.includes("$")) return undefined;
  return { [WINDOWS_RELAY_MODULE_PATH_NAME]: value } as WindowsRelayEnvironment;
}

/** One TOML basic string, exactly as Codex's `-c` value parser expects it. */
function tomlBasicString(value: string): string {
  let out = '"';
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (character === "\\") out += "\\\\";
    else if (character === '"') out += '\\"';
    else if (code < 0x20 || code === 0x7f) out += `\\u${code.toString(16).padStart(4, "0")}`;
    else out += character;
  }
  return `${out}"`;
}

/** The relay argv: exactly the one flag and the one absolute bootstrap path. */
function relayArgs(entrypoints: NativeMcpEntrypoints, bootstrapFile: string): string[] {
  return [entrypoints.relayEntry, NATIVE_MCP_RELAY_BOOTSTRAP_FLAG, bootstrapFile];
}

/**
 * The one Claude MCP configuration text: exactly one stdio server under the
 * host name, no tool settings, no approval or loading hints (so the operator's
 * permission prompts apply), and no env except the one trusted Windows
 * `PSModulePath`. Both staging backends write exactly this text.
 */
function claudeMcpConfigText(
  serverName: string,
  entrypoints: NativeMcpEntrypoints,
  serverArgs: readonly string[],
  relayEnvironment: WindowsRelayEnvironment | undefined,
): string {
  return `${JSON.stringify({
    mcpServers: {
      [serverName]: {
        type: "stdio",
        command: entrypoints.nodeExecutable,
        args: serverArgs,
        ...(relayEnvironment === undefined ? {} : { env: { ...relayEnvironment } }),
      },
    },
  })}\n`;
}

/**
 * True when the operator's Claude MCP flags in real option position rule out
 * joining our config to theirs:
 *
 * - `--strict-mcp-config` in any spelling: their deliberately narrowed scope is
 *   never widened.
 * - a separated `--mcp-config` with no operand, or whose operand is `--`
 *   (which the provider reads as a config named `--`): malformed.
 * - an inline JSON input whose `mcpServers` defines a key equal to the selected
 *   host name by tool namespace, compared after JSON decoding (so an escaped
 *   spelling of the name is still caught, and a prefix-sharing name such as
 *   `<host name>_backup` is not), or an input that starts like JSON (`{`) but
 *   does not parse.
 *
 * Every other operator `--mcp-config` is joined, never read: file contents are
 * not opened, so a same-name entry inside an operator FILE is the same accepted
 * residual risk as any other provider layer.
 */
function claudeMcpOverrideConflict(scan: NativeArgPositionScan, serverName: string): boolean {
  const selected = serverNamespace(serverName);
  return scan.options.some((option) => {
    if (option.name === CLAUDE_STRICT_MCP_CONFIG_OPTION) return true;
    if (option.name !== CLAUDE_MCP_CONFIG_OPTION) return false;
    const values = option.attached !== undefined
      ? [option.attached]
      : option.operand !== undefined && option.operand !== "--"
        ? [option.operand, ...(option.variadicValues ?? [])]
        : undefined;
    if (values === undefined) return true;
    return values.some((value) => {
      const names = inlineClaudeMcpServerNames(value);
      return names === undefined || names.some((name) => serverNamespace(name) === selected);
    });
  });
}

/**
 * The server keys an operator `--mcp-config` input defines when it is inline
 * JSON, decoded exactly as JSON. Every other input is a file path that is never
 * opened: `[]`. An input that starts like a JSON object but does not parse is
 * ambiguous (the provider might read it either way): `undefined`. The argv
 * token itself is never altered.
 */
function inlineClaudeMcpServerNames(value: string): readonly string[] | undefined {
  const trimmed = value.trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return trimmed.startsWith("{") ? undefined : [];
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return [];
  const servers: unknown = (parsed as { mcpServers?: unknown }).mcpServers;
  if (servers === null || typeof servers !== "object" || Array.isArray(servers)) return [];
  return Object.keys(servers);
}

/** Codex key segment as the override parser sees it, with stray quoting stripped conservatively. */
function codexKeySegment(segment: string): string {
  return segment.trim().replace(/^["']|["']$/gu, "").trim();
}

/**
 * True when the operator already writes the Codex MCP configuration we would
 * add: the whole `mcp_servers` table (which our same-layer override would
 * merge into or be replaced by) or any path under the selected server name,
 * compared by tool namespace. Other servers are different paths and stay
 * untouched.
 */
function codexMcpOverrideConflict(scan: NativeArgPositionScan, serverName: string): boolean {
  const selected = serverNamespace(serverName);
  return scan.options.some((option) => {
    if (!CODEX_CONFIG_OPTIONS.includes(option.name)) return false;
    const assignment = option.attached ?? option.operand;
    // A config option with no readable assignment is ambiguous: decline.
    if (typeof assignment !== "string") return true;
    const segments = assignment.split("=")[0].split(".").map(codexKeySegment);
    if (segments[0] !== CODEX_MCP_SERVERS_KEY) return false;
    if (segments.length === 1) return true;
    return serverNamespace(segments[1]) === selected;
  });
}

/**
 * The tool-namespace form of a server name. Providers sanitize server names
 * into tool prefixes, so two names that differ only in case or punctuation can
 * still collide; the comparison is deliberately that conservative.
 */
function serverNamespace(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/gu, "_");
}

/** Exact kernel identity of one owned entry, pinned by an open descriptor. */
interface OwnedEntry {
  readonly path: string;
  readonly kind: "file" | "directory";
  readonly dev: bigint;
  readonly ino: bigint;
  fd: number | undefined;
}

function sameIdentity(entry: OwnedEntry, stats: BigIntStats): boolean {
  return stats.dev === entry.dev && stats.ino === entry.ino;
}

function closeQuietly(fd: number | undefined): void {
  if (fd === undefined) return;
  try {
    closeSync(fd);
  } catch {
    // The descriptor is released either way.
  }
}

/**
 * One freshly owned root holding flat files only.
 *
 * Every entry is recorded the moment it exists, from a descriptor opened on
 * it (exclusive no-follow creation for files, a no-follow directory open for
 * the root), and that descriptor stays open until cleanup. A failure at any
 * later step — mode change, write, a second file — therefore always finds the
 * entry in the record and rolls it back. Cleanup removes exactly the pinned
 * inodes through a root that is still the pinned directory; anything else is
 * preserved, never a recursive delete.
 */
/**
 * A staging failure whose rollback already ran, carrying what that rollback
 * did so the caller can report any path it could not safely remove.
 */
class StagingRollbackError extends Error {
  readonly rollback: NativeMcpArtifactCleanup;

  constructor(rollback: NativeMcpArtifactCleanup, cause: unknown) {
    super("native MCP artifact staging failed", { cause });
    this.rollback = rollback;
  }
}

/**
 * #921: the Windows protection proofs this lane needs from the platform
 * permission policy — a private DACL established on, and re-read from, the
 * exact empty directory or file this module just created and pinned, with no
 * inspection of any existing directory above it.
 *
 * Declared structurally here rather than consumed through the shared
 * {@link PeerStatePermissionPolicy} surface because the native MCP lane must
 * never reach the policy's `protectCreatedDirectory`: that Network-lane proof
 * reads its parent's descriptor first, and an existing operator-managed parent
 * (the temporary directory included) is exactly what this lane stopped
 * classifying. A policy that does not supply BOTH proofs proves nothing for
 * this lane; staging is then declined before any filesystem effect
 * ({@link windowsArtifactProtection}), never by falling back to a proof
 * that reads an operator directory.
 *
 * Both proofs are identity-bound (#921 review F1): each carries the exact
 * object this module created — the identity Node read from its own descriptor —
 * so the policy binds its native handle to that object and refuses before it
 * touches anything else. A by-name DACL change could otherwise land on a
 * different object the same path denoted a moment earlier, which is exactly the
 * operator-directory modification this lane must never cause.
 *
 * The shape is declared structurally here and read through one comparable cast,
 * so this lane compiles against a policy that already declares the members on
 * the shared interface and against one that does not, without re-declaring any
 * part of that shared interface.
 */
interface WindowsArtifactProofs {
  /**
   * Creates the artifact root exclusively, already private, and returns the
   * identity read from the CREATION handle plus an identity-bound removal of
   * that exact empty directory (#921 review F1). Neither the creation nor the
   * removal inspects any directory above it.
   */
  createPrivateArtifactDirectory?: (prefix: string) => WindowsArtifactRootReceipt;
  /** Establishes and verifies a private DACL on exactly the empty, newly created directory `expected` denotes. */
  protectCreatedArtifactDirectory?: (path: string, expected: NativeMcpObjectIdentity) => void;
  /** Establishes and verifies a private DACL on exactly the empty, newly created file `expected` denotes. */
  protectCreatedArtifactFile?: (path: string, expected: NativeMcpObjectIdentity) => void;
}

/**
 * What the Windows policy hands back for a root it created: the created path,
 * the identity captured from its own creation handle, and the only removal this
 * lease may use — an identity-bound removal of that exact empty object, never a
 * pathname `rmdir` that could delete a replacement (#921 review F1).
 */
interface WindowsArtifactRootReceipt extends NativeMcpObjectIdentity {
  readonly path: string;
  /** Removes the exact empty directory this receipt was created for; refuses anything else. */
  removeEmpty(): void;
  /**
   * Exclusively creates one private child of THIS exact root — relative to the
   * native directory handle bound to the receipt identity — and returns a
   * writable Node descriptor for the new object (#921 review pass 4 F1). A single
   * filename only, and never a pathname open that a replaced root could redirect.
   */
  createPrivateFile(name: string): number;
  /**
   * Removes one child of THIS exact root by name, only while it is still the
   * exact object `expected` denotes (#921 review pass 5 F3). Nothing outside the
   * artifact is ever touched, and a name that denotes anything else is refused.
   */
  removeFile(name: string, expected: NativeMcpObjectIdentity): void;
}

/**
 * The identity-bound artifact proofs of `permissions`, or `undefined` when that
 * policy has either one missing — including one whose member lookup itself
 * fails, which is the same closed "no proof" answer rather than an escaped
 * exception. Never throws and touches no filesystem.
 */
function windowsArtifactProtection(
  permissions: PeerStatePermissionPolicy,
): {
  readonly createRoot: (prefix: string) => WindowsArtifactRootReceipt;
  readonly directory: (path: string, expected: NativeMcpObjectIdentity) => void;
  readonly file: (path: string, expected: NativeMcpObjectIdentity) => void;
} | undefined {
  try {
    const policy = permissions as WindowsArtifactProofs;
    const createRoot = policy.createPrivateArtifactDirectory;
    const directory = policy.protectCreatedArtifactDirectory;
    const file = policy.protectCreatedArtifactFile;
    if (typeof createRoot !== "function" || typeof directory !== "function" || typeof file !== "function") return undefined;
    return {
      createRoot: (prefix): WindowsArtifactRootReceipt => createRoot.call(permissions, prefix),
      directory: (path, expected): void => directory.call(permissions, path, expected),
      file: (path, expected): void => file.call(permissions, path, expected),
    };
  } catch {
    return undefined;
  }
}

/** The identity-bound artifact proofs a Windows launch needs. */
type WindowsArtifactProtection = NonNullable<ReturnType<typeof windowsArtifactProtection>>;

/**
 * The path the policy names when it created an object, could not verify it, and
 * could not confirm its own identity-bound cleanup: that one path is reported, and
 * nothing else — no parent listing, no prefix match, no guess, and never a removal
 * of an object whose identity is unproven (#921 review pass 1 F2).
 */
function createdButUnverifiedPath(error: unknown): string | undefined {
  return error instanceof WindowsArtifactCreatedButUnverifiedError ? error.artifactPath : undefined;
}

class OwnedMcpArtifacts {
  readonly root: string;
  readonly #rootEntry: OwnedEntry;
  readonly #files: OwnedEntry[] = [];
  /** Created paths whose identity could never be read: never removed, always reported. */
  readonly #unverifiedFiles: string[] = [];
  /** Owned files already rolled back individually ({@link discardFile}); reported as removed at cleanup. */
  readonly #discarded: string[] = [];
  /** The Windows protection proof; `undefined` on POSIX. */
  readonly #windows: PeerStatePermissionPolicy | undefined;
  /** The identity-bound proofs of the objects this lease creates. */
  readonly #protection: WindowsArtifactProtection | undefined;
  /** Removes the root this lease created: identity-bound on Windows, `rmdir` on POSIX. */
  readonly #removeRoot: () => void;
  /** The Windows root receipt whose handle every child creation is bound to; `undefined` on POSIX. */
  readonly #windowsRoot: WindowsArtifactRootReceipt | undefined;
  #result: NativeMcpArtifactCleanup | undefined;

  private constructor(
    root: string,
    rootEntry: OwnedEntry,
    windows: PeerStatePermissionPolicy | undefined,
    protection: WindowsArtifactProtection | undefined,
    removeRoot: () => void,
    windowsRoot: WindowsArtifactRootReceipt | undefined,
  ) {
    this.root = root;
    this.#rootEntry = rootEntry;
    this.#windows = windows;
    this.#protection = protection;
    this.#removeRoot = removeRoot;
    this.#windowsRoot = windowsRoot;
  }

  /**
   * Creates the root inside an already canonical, already validated parent.
   * `mkdtemp` creates the directory (mode 0700 on POSIX itself); it is then
   * pinned by a no-follow directory descriptor before anything else can fail,
   * and only then made private: `fchmod 0700` on POSIX, the existing policy's
   * artifact-directory proof on Windows (after which the path must still name
   * the pinned directory) — that proof covers this created directory alone, and
   * no directory above it is read or changed. On Windows the root is created by
   * the policy itself, which returns the identity taken from its creation handle
   * and the only removal that may ever be used for it, so a replacement sitting
   * at the pathname before this call ever looked at it can neither be protected
   * nor deleted (#921 review F1). A created path that cannot be pinned as this
   * user's real directory is removed only when it is still the directory this
   * call created.
   */
  static create(
    canonicalParent: string,
    probe: (stage: NativeMcpStagingStage) => void,
    windows: PeerStatePermissionPolicy | undefined,
    /** Required whenever `windows` is: the identity-bound artifact proofs. */
    protection?: WindowsArtifactProtection,
  ): OwnedMcpArtifacts {
    const prefix = join(canonicalParent, NATIVE_MCP_ARTIFACT_ROOT_PREFIX);
    if (windows !== undefined && protection === undefined) {
      throw new Error("the Windows policy supplies no identity-bound artifact proofs");
    }
    // Windows: the policy creates the root exclusively and privately and reports
    // the identity it captured from the creation handle, together with the
    // identity-bound removal of that exact object. POSIX keeps `mkdtempSync` and
    // the unchanged post-pin proof.
    let receipt: WindowsArtifactRootReceipt | undefined;
    let created: string | undefined;
    try {
      receipt = protection === undefined ? undefined : protection.createRoot(prefix);
      created = receipt === undefined ? mkdtempSync(prefix) : receipt.path;
    } catch (error) {
      // The policy names the object it created and kept when it could not verify
      // it; that path alone is reported, and it is never removed — with no
      // receipt there is no identity to bind a removal to, and nothing else in
      // the parent is enumerated or guessed (#921 review pass 1 F2).
      const kept = created === undefined ? createdButUnverifiedPath(error) : undefined;
      if (kept === undefined) throw error;
      throw new StagingRollbackError({ removed: [], absent: [], preserved: [kept] }, error);
    }
    const removeRoot = (): void => (receipt === undefined ? rmdirSync(created!) : receipt.removeEmpty());
    const uid = typeof process.getuid === "function" ? BigInt(process.getuid()) : undefined;
    // Windows has no numeric owner: ownership is part of the policy's DACL
    // proof below, never inferred from `stats.uid`.
    const ownedByThisUser = (stats: BigIntStats): boolean =>
      windows !== undefined || (uid !== undefined && stats.uid === uid);
    // Creation and pinning are separate steps: the new directory's identity is
    // recorded first, so a failure before any descriptor exists (EMFILE, a
    // lookup error) still rolls back exactly this directory.
    let createdStats: BigIntStats | undefined;
    let fd: number | undefined;
    let pinned = false;
    let rootRollback: NativeMcpArtifactCleanup | undefined;
    try {
      if (windows !== undefined && typeof receipt?.createPrivateFile !== "function") {
        throw new Error("the Windows receipt cannot create an identity-bound private child");
      }
      createdStats = lstatSync(created, { bigint: true });
      if (!createdStats.isDirectory() || createdStats.isSymbolicLink() || !ownedByThisUser(createdStats)
        || (receipt !== undefined && (createdStats.dev !== receipt.dev || createdStats.ino !== receipt.ino))) {
        throw new Error("not an owned directory");
      }
      probe("root-before-open");
      fd = openSync(created, fsConstants.O_RDONLY | (fsConstants.O_DIRECTORY ?? 0) | (fsConstants.O_NOFOLLOW ?? 0));
      const stats = fstatSync(fd, { bigint: true });
      if (!stats.isDirectory() || !ownedByThisUser(stats) || stats.dev !== createdStats.dev || stats.ino !== createdStats.ino) {
        throw new Error("artifact root changed before it could be pinned");
      }
      const artifacts = new OwnedMcpArtifacts(
        created,
        { path: created, kind: "directory", dev: stats.dev, ino: stats.ino, fd },
        windows,
        protection,
        removeRoot,
        receipt,
      );
      pinned = true;
      fd = undefined;
      try {
        probe("root-created");
        if (windows === undefined) {
          // Explicit, not left to umask; through the pinned descriptor.
          fchmodSync(artifacts.#rootEntry.fd!, 0o700);
        } else {
          // The existing policy, artifact-only and identity-bound: a private
          // DACL installed on the exact empty directory pinned above — the
          // identity read from its own descriptor and matched to the creation
          // receipt, never re-resolved from the name — and re-read as proof. The
          // path must still name the pinned directory afterwards. Nothing above
          // it is inspected or rewritten, so an operator-managed parent of any
          // descriptor stages the same way, and a name that no longer denotes
          // this object protects nothing (#921 review F1).
          if (protection === undefined) throw new Error("the Windows policy supplies no identity-bound artifact proofs");
          protection.directory(created, nativeMcpObjectIdentity(stats));
          if (!artifacts.#rootIntact()) throw new Error("artifact root changed during protection");
        }
        // The parent was canonical, so the created path must already be.
        if (realpathSync(created) !== created) throw new Error("root is not canonical");
      } catch (error) {
        throw new StagingRollbackError(artifacts.cleanup(), error);
      }
      return artifacts;
    } catch (error) {
      if (!pinned) {
        try {
          // Non-recursive, and only the directory this call created. On Windows
          // the receipt's removal is bound to the creation-handle identity, so a
          // replacement at the name is never deleted; POSIX re-checks the
          // recorded owner and identity through the name it just created.
          const mayRemove = receipt !== undefined || (() => {
            const current = lstatSync(created, { bigint: true });
            return createdStats !== undefined && current.isDirectory() && !current.isSymbolicLink()
              && ownedByThisUser(current) && current.dev === createdStats.dev && current.ino === createdStats.ino;
          })();
          if (mayRemove) {
            closeQuietly(fd);
            fd = undefined;
            removeRoot();
            rootRollback = { removed: [created], absent: [], preserved: [] };
          }
        } catch {
          // Left for its owner and reported below; nothing was written into it.
        } finally {
          closeQuietly(fd);
        }
        throw new StagingRollbackError(rootRollback ?? { removed: [], absent: [], preserved: [created] }, error);
      }
      throw error;
    }
  }

  /**
   * Creates one file exclusively, without following links, records it from its
   * own descriptor BEFORE changing its protection or writing, proves its
   * protection, and only then writes it fully. On Windows the descriptor is
   * closed once the file is complete (see the module notes), except for the
   * non-consuming startup catalog (#911), which keeps it for withdrawal.
   */
  writeFile(
    name: string,
    contents: string,
    probe: (stage: NativeMcpStagingStage) => void,
    stages: readonly [NativeMcpStagingStage, NativeMcpStagingStage, NativeMcpStagingStage],
  ): string {
    const path = join(this.root, name);
    // Windows creates every child through the root receipt's own handle, bound to
    // the identity of the directory that was just proven: a name that no longer
    // denotes that root cannot receive a file at all (#921 review pass 4 F1). A
    // pathname check immediately before the open would not close that gap. POSIX
    // keeps the unchanged exclusive, no-follow pathname open. A child the policy
    // created but could not hand back is named by its error and reported, never
    // removed (#921 review pass 1 F2).
    let fd: number;
    try {
      fd = this.#windowsRoot === undefined
        ? openSync(
          path,
          fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0),
          0o600,
        )
        : this.#windowsRoot.createPrivateFile(name);
    } catch (error) {
      const kept = createdButUnverifiedPath(error);
      if (kept !== undefined) this.#unverifiedFiles.push(kept);
      throw error;
    }
    let stats: BigIntStats;
    try {
      stats = fstatSync(fd, { bigint: true });
    } catch (error) {
      // No credential byte was written yet. Without the descriptor's identity
      // the path may already name a replacement, so it is never removed: it is
      // recorded as unverified and always reported as preserved.
      this.#unverifiedFiles.push(path);
      closeQuietly(fd);
      throw error;
    }
    const entry: OwnedEntry = { path, kind: "file", dev: stats.dev, ino: stats.ino, fd };
    this.#files.push(entry);
    probe(stages[0]);
    this.#proveFileProtected(entry, fd);
    probe(stages[1]);
    const bytes = Buffer.from(contents, "utf8");
    let offset = 0;
    while (offset < bytes.length) offset += writeSync(fd, bytes, offset, bytes.length - offset);
    if (this.#windows !== undefined && name !== STARTUP_CATALOG_FILE_NAME) {
      // A held handle would defer the relay's consumption into a pending
      // delete; the identity stays recorded for cleanup.
      entry.fd = undefined;
      closeSync(fd);
    }
    probe(stages[2]);
    return path;
  }

  /**
   * Establishes and PROVES protection on one empty, just-created file before
   * any byte is written; throws (and so rolls back) otherwise.
   */
  #proveFileProtected(entry: OwnedEntry, fd: number): void {
    if (this.#windows === undefined) {
      fchmodSync(fd, 0o600);
      // Read back from the same descriptor: this user's, exactly 0600, empty.
      const uid = typeof process.getuid === "function" ? BigInt(process.getuid()) : undefined;
      const after = fstatSync(fd, { bigint: true });
      if (uid === undefined || after.uid !== uid || (after.mode & 0o7777n) !== 0o600n || after.size !== 0n || !sameIdentity(entry, after)) {
        throw new Error("artifact file protection could not be proven");
      }
      return;
    }
    // The existing policy: a private DACL installed on the exact empty created
    // file this lease holds open and re-read as proof (#921 review F1: the
    // identity comes from this descriptor, so a replacement at the same name can
    // never be the object that is protected). A descriptor chmod proves nothing
    // on Windows (and a write-only handle cannot change attributes).
    const protection = this.#protection;
    if (protection === undefined) throw new Error("the Windows policy supplies no identity-bound artifact proof");
    protection.file(entry.path, nativeMcpObjectIdentity(entry));
    const after = lstatSync(entry.path, { bigint: true });
    if (after.isSymbolicLink() || !after.isFile() || !sameIdentity(entry, after) || after.size !== 0n) {
      throw new Error("artifact file changed during protection");
    }
  }

  /** True while the root path still names the pinned directory this lease created (#911). */
  get hasOwnedRoot(): boolean {
    return this.#rootIntact();
  }

  /** True once cleanup ran; nothing may be staged afterwards. */
  get cleanedUp(): boolean {
    return this.#result !== undefined;
  }

  /**
   * Rolls back one recorded file of this root before cleanup (#911): removes
   * it only while the root is still the pinned directory and the path still
   * names the recorded regular file; otherwise it stays recorded, so cleanup
   * preserves and reports it. Returns true when the file is gone.
   */
  discardFile(path: string): boolean {
    const index = this.#files.findIndex((entry) => entry.path === path);
    if (index === -1 || this.#result !== undefined) return false;
    const entry = this.#files[index]!;
    if (this.#windows !== undefined) {
      // Windows defers deleting a file with an open handle.
      closeQuietly(entry.fd);
      entry.fd = undefined;
    }
    try {
      if (!this.#rootIntact()) return false;
      const stats = lstatSync(path, { bigint: true });
      if (!stats.isFile() || stats.isSymbolicLink() || !sameIdentity(entry, stats)) return false;
      if (!this.#removeChild({ path, dev: entry.dev, ino: entry.ino })) return false;
    } catch {
      return false;
    }
    closeQuietly(entry.fd);
    entry.fd = undefined;
    this.#files.splice(index, 1);
    this.#discarded.push(path);
    return true;
  }

  /**
   * #911: empties one recorded file through the descriptor this lease still
   * holds for it (every POSIX file; on Windows only the startup catalog), so
   * the very inode that was staged can no longer pass a reader's non-empty rule even
   * when its name could not be removed. A replacement at that name is never
   * touched. The entry stays recorded for cleanup. Returns true when emptied.
   */
  invalidateRecordedFile(path: string): boolean {
    const entry = this.#files.find((file) => file.path === path);
    const fd = entry?.fd;
    if (entry === undefined || fd === undefined || this.#result !== undefined) return false;
    try {
      const stats = fstatSync(fd, { bigint: true });
      if (!stats.isFile() || !sameIdentity(entry, stats)) return false;
      ftruncateSync(fd, 0);
      return true;
    } catch {
      return false;
    }
  }

  cleanup(): NativeMcpArtifactCleanup {
    if (this.#result !== undefined) return this.#result;
    const removed: string[] = [...this.#discarded];
    const absent: string[] = [];
    const preserved: string[] = [...this.#unverifiedFiles];
    const windows = this.#windows !== undefined;
    try {
      const rootIntact = this.#rootIntact();
      // Windows: a relay interrupted inside its exclusive consumption claim
      // leaves the launch directory's fixed claim (the same path for every
      // spelling of the bootstrap name). Remove it only while it is still a
      // link to the recorded bootstrap inode; anything else at that name is
      // preserved (and so, non-recursively, is the root).
      const bootstrap = windows && rootIntact
        ? this.#files.find((entry) => entry.path === join(this.root, BOOTSTRAP_FILE_NAME))
        : undefined;
      if (bootstrap !== undefined) {
        const claim = windowsNativeMcpClaimPath(bootstrap.path);
        try {
          const stats = lstatSync(claim, { bigint: true, throwIfNoEntry: false });
          if (stats !== undefined) {
            if (!stats.isFile() || stats.isSymbolicLink() || !sameIdentity(bootstrap, stats)) {
              preserved.push(claim);
            } else if (this.#removeChild({ path: claim, dev: stats.dev, ino: stats.ino })) {
              removed.push(claim);
            } else {
              preserved.push(claim);
            }
          }
        } catch {
          preserved.push(claim);
        }
      }
      for (const entry of [...this.#files].reverse()) {
        try {
          // Through a root that is no longer the pinned one nothing can be said.
          if (!rootIntact) {
            preserved.push(entry.path);
            continue;
          }
          let stats: BigIntStats | undefined;
          try {
            stats = lstatSync(entry.path, { bigint: true, throwIfNoEntry: false });
          } catch {
            // A lookup that failed for any other reason (EACCES, EIO, …) proves
            // nothing: the file may still be on disk, so it is preserved.
            preserved.push(entry.path);
            continue;
          }
          if (stats === undefined) {
            // Confirmed missing through the pinned root: consumed or removed.
            absent.push(entry.path);
            continue;
          }
          // A pinned descriptor keeps the original inode allocated, so a
          // replacement can never carry its identity.
          if (!stats.isFile() || stats.isSymbolicLink() || !sameIdentity(entry, stats)) {
            preserved.push(entry.path);
            continue;
          }
          try {
            // Windows: a still-held handle (the startup catalog's, or a staging
            // rollback's) is released first, so the removal is never deferred.
            if (windows) {
              closeQuietly(entry.fd);
              entry.fd = undefined;
            }
            if (this.#removeChild(entry)) {
              removed.push(entry.path);
            } else {
              preserved.push(entry.path);
            }
          } catch {
            preserved.push(entry.path);
          }
        } finally {
          // Windows: a file still held open (a staging rollback) is only
          // marked for deletion until its last handle closes; close it now so
          // the non-recursive root removal below can succeed.
          if (windows) {
            closeQuietly(entry.fd);
            entry.fd = undefined;
          }
        }
      }
      if (rootIntact) {
        try {
          if (windows) {
            // Windows defers removing a directory with an open handle: release
            // the pin, then re-check that the path still names the recorded
            // root before the non-recursive removal.
            closeQuietly(this.#rootEntry.fd);
            this.#rootEntry.fd = undefined;
            if (!this.#rootIntact()) throw new Error("artifact root changed before removal");
          }
          // Non-recursive: a root that now holds a foreign entry survives.
          this.#removeRoot();
          removed.push(this.root);
        } catch {
          preserved.push(this.root);
        }
      } else {
        try {
          const stats = lstatSync(this.root, { throwIfNoEntry: false });
          (stats === undefined ? absent : preserved).push(this.root);
        } catch {
          preserved.push(this.root);
        }
      }
    } finally {
      for (const entry of [...this.#files, this.#rootEntry]) {
        closeQuietly(entry.fd);
        entry.fd = undefined;
      }
    }
    this.#result = { removed, absent, preserved };
    return this.#result;
  }

  #rootIntact(): boolean {
    try {
      const stats = lstatSync(this.root, { bigint: true, throwIfNoEntry: false });
      if (stats === undefined) return false;
      return stats.isDirectory() && !stats.isSymbolicLink() && sameIdentity(this.#rootEntry, stats);
    } catch {
      return false;
    }
  }

  /**
   * Removes one recorded child of this root, and only that object. On Windows
   * the removal is the root receipt's own operation, bound to the identity of
   * the proven root and of the exact file inside it (#921 review pass 5 F3): a
   * policy that does not expose it removes nothing, because a pathname unlink
   * after the descriptor was closed could delete whatever that name denotes by
   * then. POSIX keeps its unchanged identity-checked pathname unlink. Nothing
   * here reaches outside the artifact this lease created.
   */
  #removeChild(entry: { readonly path: string; readonly dev: bigint; readonly ino: bigint }): boolean {
    if (this.#windows === undefined) {
      unlinkSync(entry.path);
      return true;
    }
    const root = this.#windowsRoot;
    const removeFile = root?.removeFile;
    if (root === undefined || typeof removeFile !== "function") return false;
    try {
      removeFile.call(root, basename(entry.path), { dev: entry.dev, ino: entry.ino });
      return true;
    } catch {
      return false;
    }
  }
}

/**
 * True when the relay's own protected-path walk would accept a bootstrap file
 * at `bootstrapFile`. The walk is reused rather than re-implemented: entries
 * that do not exist yet are described to it (the leaf as this user's entry and,
 * before the root is created, the root as this user's private directory),
 * while every other directory from `/` down is read from the real filesystem
 * without following links.
 */
function relayWouldAcceptBootstrapPath(bootstrapFile: string, plannedRoot?: string): boolean {
  if (typeof process.getuid !== "function") return false;
  const uid = BigInt(process.getuid());
  if (!isAbsolute(bootstrapFile) || resolvePath(bootstrapFile) !== bootstrapFile) return false;
  const leaf: NativeMcpPathStats = { uid, mode: 0o100600n, isDirectory: () => false, isSocket: () => true };
  const root: NativeMcpPathStats = { uid, mode: 0o040700n, isDirectory: () => true, isSocket: () => false };
  return isProtectedNativeMcpSocketPath(bootstrapFile, {
    uid,
    lstat: (path) => {
      if (path === bootstrapFile) return leaf;
      if (plannedRoot !== undefined && path === plannedRoot) return root;
      return lstatSync(path, { bigint: true });
    },
  });
}

/**
 * Canonicalizes the artifact parent and proves, BEFORE anything is created,
 * that a private root created directly inside it would satisfy the relay's
 * protected-path rule. Returns the canonical parent, or undefined.
 */
function protectedArtifactParent(parent: string): string | undefined {
  if (typeof parent !== "string" || !isAbsolute(parent) || containsControlCharacter(parent)) return undefined;
  let canonical: string;
  try {
    canonical = realpathSync(parent);
    if (!lstatSync(canonical).isDirectory()) return undefined;
  } catch {
    return undefined;
  }
  const plannedRoot = join(canonical, `${NATIVE_MCP_ARTIFACT_ROOT_PREFIX}XXXXXX`);
  const plannedBootstrap = join(plannedRoot, BOOTSTRAP_FILE_NAME);
  if (dirname(plannedRoot) !== canonical || containsControlCharacter(plannedBootstrap)) return undefined;
  return relayWouldAcceptBootstrapPath(plannedBootstrap, plannedRoot) ? canonical : undefined;
}

/**
 * Windows counterpart of {@link protectedArtifactParent}: canonicalizes the
 * parent and proves, BEFORE anything is created, only what is provable about an
 * operator-managed directory without reading its access control — it is a real
 * directory (no symlink, junction, or other reparse point), `realpath`-canonical
 * under this account, and spelled in the one unambiguous canonical local form
 * both Node and the policy address identically. Its DACL, and the DACL of every
 * directory above it, is operator-managed state and is never inspected,
 * classified, or rewritten (#921): a temporary directory that grants Modify to
 * other principals is a usable parent, and nothing here changes it. What is
 * created inside it is private by its own descriptor, proven before any byte is
 * written. Returns the canonical parent, or undefined.
 */
function windowsArtifactParent(parent: string): string | undefined {
  if (typeof parent !== "string" || !isAbsolute(parent) || containsControlCharacter(parent)) return undefined;
  let canonical: string;
  try {
    canonical = realpathSync(parent);
    const stats = lstatSync(canonical);
    if (stats.isSymbolicLink() || !stats.isDirectory()) return undefined;
  } catch {
    return undefined;
  }
  const plannedBootstrap = join(canonical, `${NATIVE_MCP_ARTIFACT_ROOT_PREFIX}XXXXXX`, BOOTSTRAP_FILE_NAME);
  if (!isCanonicalLocalNativeMcpPath(canonical) || !isCanonicalLocalNativeMcpPath(plannedBootstrap)) return undefined;
  return canonical;
}

/** The one host variable the Windows default artifact-parent fallback reads. */
const WINDOWS_LOCAL_APP_DATA_NAME = "LOCALAPPDATA";

/**
 * The Windows DEFAULT artifact parent: the system temporary directory when
 * {@link windowsArtifactParent} accepts it, otherwise the trusted host's own
 * existing `LOCALAPPDATA` directory under exactly the same lexical and identity
 * rules. Neither candidate's access control — nor any ancestor's — is read or
 * classified: a default `%LOCALAPPDATA%\Temp` that grants Modify to other
 * principals (a sandbox-style group) is an acceptable parent, and this module
 * never changes it. `LOCALAPPDATA` is read only here, only from the
 * trusted host environment ({@link trustedWindowsHostValue}; never the child
 * environment or a configured overlay); it is never created, changed, or
 * persisted, and nothing is created in it unless it names a real canonical
 * directory. An absent, empty, or ambiguous (conflicting case variants) value is
 * no candidate: `undefined`, the existing closed decline. An explicit
 * `artifactParent` never reaches this function.
 */
function windowsDefaultArtifactParent(
  hostEnvironment: NodeJS.ProcessEnv,
): string | undefined {
  const temporary = windowsArtifactParent(tmpdir());
  if (temporary !== undefined) return temporary;
  let localAppData: unknown;
  try {
    localAppData = trustedWindowsHostValue(hostEnvironment, WINDOWS_LOCAL_APP_DATA_NAME);
  } catch {
    return undefined;
  }
  if (typeof localAppData !== "string" || localAppData.length === 0) return undefined;
  return windowsArtifactParent(localAppData);
}

/**
 * Prepare one launch's native MCP relay instruction.
 *
 * Contract, in order:
 *
 * 1. Unsupported platforms and non-native backends are refusals; the bootstrap
 *    is re-validated strictly and must be registered for the requested backend
 *    (a hook observer bootstrap, a foreign record, or a cross-backend record is
 *    a refusal, never a partial arming), and the supplied stable host server
 *    name must match {@link isValidNativeMcpServerName}.
 * 2. A genuine worker-role authorization in the launch environment is rejected
 *    BEFORE any filesystem effect.
 * 3. A non-owned Codex launch and an operator argv MCP conflict (including
 *    one that names the selected server, and a Claude strict scope or
 *    malformed `--mcp-config`) are declined with no filesystem effect. A
 *    plain operator Claude `--mcp-config` is joined, not declined. No
 *    provider-wide inventory is required.
 * 4. The entry points are checked and the canonical artifact parent is proved
 *    acceptable to the relay before anything is created (on Windows: real,
 *    canonical, canonically spelled — never by reading its access control);
 *    every created entry is recorded from its
 *    own descriptor immediately, each artifact's protection is proven before any
 *    byte is written, and a failure at any later step rolls back exactly what
 *    this call created.
 *
 * Windows staging is shared support, not a capability switch: whether a
 * Windows host ever arms a native MCP launch is decided by the owning host
 * lane, which keeps Windows unavailable until transport and real-client
 * evidence exist (./native-managed-host-lane).
 */
export async function prepareNativeMcpLaunch(
  input: NativeMcpLaunchPreparationInput,
): Promise<NativeMcpLaunchOutcome> {
  const { backend, platform } = input;
  if (platform !== "darwin" && platform !== "linux" && platform !== "win32") {
    throw refuse(`native MCP launch preparation supports macOS/Linux and Windows descriptors only; ${platform} is unsupported`);
  }
  if (!isNativeCliBackend(backend)) {
    throw refuse(`"${String(backend)}" is not a native interactive CLI backend`);
  }
  const bootstrap = parseNativeMcpBootstrap(input.bootstrap);
  if (bootstrap === undefined) throw refuse("the native MCP bootstrap is missing, malformed, or carries an unexpected field");
  if (bootstrap.backend !== backend) {
    throw refuse(`the native MCP bootstrap is registered for ${bootstrap.backend} and cannot arm a ${backend} launch`);
  }
  if (typeof input.ownedCodexBackend !== "boolean") {
    throw refuse("the owned Codex backend fact must be a boolean");
  }
  const serverName: unknown = input.serverName;
  if (!isValidNativeMcpServerName(serverName)) {
    throw refuse(`the stable host MCP server name must be "${NATIVE_MCP_SERVER_NAME_PREFIX}" followed by ${NATIVE_MCP_SERVER_NAME_SUFFIX_LENGTH} lowercase hexadecimal digits`);
  }

  const roleProbe = snapshotNativeEnvironment(input.env ?? {}, platform);
  rejectAndStripInheritedHostCapabilities(roleProbe);
  // #912: a marked durable route is carried in the generated server definition's
  // own argv, which the provider reproduces verbatim in the child it starts,
  // because a hosted Windows provider child does not inherit this host's
  // per-launch environment marker. Resolved before any filesystem effect, and a
  // refusal declines the lane rather than staging an unmarked definition.
  const carrier = resolveNativeClaudeAttachRouteCarrier({
    platform,
    attachRouteSeedPath: input.claudeAttachRouteSeedPath,
  });
  // A locator carrying `${…}` is refused for this lane only, and refused before
  // anything is staged: Claude expands environment expressions inside an MCP
  // server's `args`, and JSON quoting does not make one literal. So a staged
  // definition could hand the child a DIFFERENT pointer than the one validated
  // here, or no pointer at all when the expression is unset. The other exec-form
  // lanes spawn their relay directly and keep accepting a literal `$`.
  if (carrier.carrier === "refused"
    || (carrier.carrier === "ready" && (backend === "codex" || carrier.seedPath.includes("${")))) {
    return unavailable(backend, "attach-route-locator-unusable");
  }
  const routeArgv = nativeClaudeAttachRouteArgv(carrier);
  // Windows only, before any filesystem effect: the trusted host's one
  // `PSModulePath`, never the child environment or a configured overlay. The
  // host environment is resolved once, and never on POSIX.
  const hostEnvironment = platform === "win32" ? (input.hostEnvironment ?? process.env) : undefined;
  const relayEnvironment = hostEnvironment === undefined
    ? undefined
    : trustedWindowsRelayEnvironment(hostEnvironment);

  if (backend === "codex") {
    if (!input.ownedCodexBackend) return unavailable(backend, "codex-backend-not-owned");
    if (codexMcpOverrideConflict(input.scan, serverName)) return unavailable(backend, "operator-mcp-override");
  } else if (claudeMcpOverrideConflict(input.scan, serverName)) {
    return unavailable(backend, "operator-mcp-override");
  }

  const entrypoints = resolveRelayEntrypoints(input.entrypoints);
  if (entrypoints === null) return unavailable(backend, "relay-entry-unavailable");

  // Claude expands `${…}` expressions inside a stdio server's `command` and
  // `args` after reading the JSON, so the staged configuration BYTES would not
  // name the executable paths Claude actually resolves. A route-marked launch
  // has no inline fallback to the relay it stages, so an entry point spelling
  // one is refused here, before any artifact exists. An unmarked launch is
  // unchanged.
  if (carrier.carrier === "ready"
    && (entrypoints.nodeExecutable.includes("${") || entrypoints.relayEntry.includes("${"))) {
    return unavailable(backend, "relay-entry-unavailable");
  }

  // Windows: the existing platform permission policy (trusted DACL helper) is
  // the only protection proof, and it is asked only about the artifacts this
  // module creates (#921); POSIX never consults it. Only the Windows
  // default parent may fall back (to the host's LOCALAPPDATA); an
  // explicit parent is accepted as given or declined.
  const windows = platform === "win32" ? (input.permissions ?? createPeerStatePermissionPolicy({ platform })) : undefined;
  // Fail closed before any filesystem effect: a policy without the artifact-only
  // proof could protect this root only by reading an existing operator-managed
  // directory, which this lane no longer does. The lane declines; nothing is
  // created and no fallback proof is attempted.
  const protection = windows === undefined ? undefined : windowsArtifactProtection(windows);
  if (windows !== undefined && protection === undefined) return unavailable(backend, "artifact-path-unprotected");
  if (windows === undefined && input.posixClaudeStateRoot !== undefined
    && !isPrivatePosixClaudeAttachStateRoot(input.posixClaudeStateRoot)) {
    return unavailable(backend, "artifact-path-unprotected");
  }
  const parent = windows === undefined
    ? protectedArtifactParent(input.posixClaudeStateRoot ?? input.artifactParent ?? tmpdir())
    : input.artifactParent !== undefined
      ? windowsArtifactParent(input.artifactParent)
      // Always resolved on Windows; an empty stand-in could only decline.
      : windowsDefaultArtifactParent(hostEnvironment ?? {});
  if (parent === undefined) return unavailable(backend, "artifact-path-unprotected");

  let encodedBootstrap: string;
  try {
    encodedBootstrap = encodeNativeMcpBootstrap(bootstrap);
  } catch {
    throw refuse("the native MCP bootstrap cannot be encoded canonically");
  }

  const probe = input.stagingProbe ?? ((): void => undefined);
  // #912: a marked launch is staged ROUTE-ONLY. No bootstrap record is created
  // at all, so the only credential this preparation leaves anywhere is the
  // private route store's own record — which it never writes and never reads.
  // The relay authenticates from the route read the locator points at.
  const routeOnlySeedPath = carrier.carrier === "ready" ? carrier.seedPath : undefined;
  let artifacts: OwnedMcpArtifacts | undefined;
  try {
    artifacts = OwnedMcpArtifacts.create(parent, probe, windows, protection);
    let bootstrapFile: string | undefined;
    if (routeOnlySeedPath === undefined) {
      bootstrapFile = join(artifacts.root, BOOTSTRAP_FILE_NAME);
      // Re-proved against the real root before the token is written. On Windows
      // the root's private DACL was just proven by the existing policy, and the
      // file's own protection is proven inside writeFile before any byte.
      if (containsControlCharacter(bootstrapFile)
        || (windows === undefined ? !relayWouldAcceptBootstrapPath(bootstrapFile) : !isCanonicalLocalNativeMcpPath(bootstrapFile))) {
        return withRollback(unavailable(backend, "artifact-path-unprotected"), artifacts.cleanup());
      }
      artifacts.writeFile(BOOTSTRAP_FILE_NAME, encodedBootstrap, probe, ["bootstrap-opened", "bootstrap-protected", "bootstrap-written"]);
    }
    // The relay's own argv: the bootstrap-file pair only when this launch has a
    // bootstrap file, then the closed route locator when it has a route.
    const serverArgs = bootstrapFile === undefined
      ? [entrypoints.relayEntry, ...routeArgv]
      : [...relayArgs(entrypoints, bootstrapFile), ...routeArgv];
    let args: string[];
    let route: NativeMcpLaunchRoute;
    let placement: NativeMcpLaunchPlacement;
    if (backend === "claude") {
      // Exactly one stdio server under the host name: no tool settings, no
      // approval or loading hints, so the operator's permission prompts apply,
      // and no env except the one trusted Windows `PSModulePath`.
      const configFile = artifacts.writeFile(
        CLAUDE_CONFIG_FILE_NAME,
        claudeMcpConfigText(serverName, entrypoints, serverArgs, relayEnvironment),
        probe,
        ["config-opened", "config-protected", "config-written"],
      );
      args = [`${CLAUDE_MCP_CONFIG_OPTION}=${configFile}`];
      route = "claude-mcp-config";
      placement = "claude-tui";
    } else {
      // Only `command` and `args` (plus, on Windows, the inline `env` table with
      // the one trusted `PSModulePath`): no enabled/required/approval/timeout
      // keys, so nothing about the operator's other servers or approval posture
      // moves. The bare key is a fixed identifier; the value is one TOML string.
      const env = relayEnvironment === undefined
        ? ""
        : `,env={${WINDOWS_RELAY_MODULE_PATH_NAME}=${tomlBasicString(relayEnvironment.PSModulePath)}}`;
      const value = `{command=${tomlBasicString(entrypoints.nodeExecutable)},args=[${serverArgs.map(tomlBasicString).join(",")}]${env}}`;
      args = ["-c", `${CODEX_MCP_SERVERS_KEY}.${serverName}=${value}`];
      route = "codex-owned-backend-config";
      placement = "codex-owned-backend";
    }
    const staged = artifacts;
    return {
      mcp: "prepared",
      backend,
      route,
      placement,
      serverName,
      args,
      lease: {
        root: staged.root,
        // Absent on a route-only launch: there is no credential record to report.
        ...(bootstrapFile === undefined ? {} : { bootstrapFile }),
        cleanup: async () => staged.cleanup(),
        ...(backend === "codex" && isNativeMcpCodexContinuityBootstrap(bootstrap)
          ? startupCatalogStager(staged, bootstrap, windows, probe)
          : {}),
      },
    };
  } catch (error) {
    // A rollback that already ran (inside root creation) is reported as is;
    // otherwise the recorded artifacts are rolled back here.
    const rollback = error instanceof StagingRollbackError ? error.rollback : artifacts?.cleanup();
    return withRollback(unavailable(backend, "artifact-staging-failed"), rollback);
  }
}

/**
 * #911: the one-shot startup catalog staging of one Codex continuity lease.
 * The record is encoded (and so strictly validated and bounded) before any
 * filesystem effect; the file path is re-proved the way the bootstrap's was;
 * the file is then written through the same owned-root writer as the
 * bootstrap. A failure after creation rolls back exactly that file.
 */
function startupCatalogStager(
  artifacts: OwnedMcpArtifacts,
  bootstrap: NativeMcpBootstrap,
  windows: PeerStatePermissionPolicy | undefined,
  probe: (stage: NativeMcpStagingStage) => void,
): Required<Pick<NativeMcpArtifactLease, "stageStartupCatalog" | "withdrawStartupCatalog">> {
  let attempted = false;
  let staged = false;
  const path = join(artifacts.root, STARTUP_CATALOG_FILE_NAME);
  // Removes the recorded catalog; if its name cannot be removed, the exact staged
  // inode is emptied through the lease's descriptor instead. Windows empties it
  // first, because its discard closes that handle before trying to unlink.
  const discardCatalog = (): boolean => {
    if (windows !== undefined) artifacts.invalidateRecordedFile(path);
    if (artifacts.discardFile(path)) return true;
    if (windows === undefined) artifacts.invalidateRecordedFile(path);
    return false;
  };
  const withdrawStartupCatalog = (): boolean => {
    attempted = true;
    if (!staged) return true;
    // A name that cannot be removed (for example, a launch directory that is no
    // longer writable) leaves an emptied inode the relay's re-verification
    // refuses; the name stays for cleanup to report.
    if (artifacts.cleanedUp || discardCatalog()) {
      staged = false;
      return true;
    }
    return false;
  };
  const stageStartupCatalog = (tools: readonly NativeMcpToolDescriptor[]): NativeMcpStartupCatalogStaging => {
    if (attempted || artifacts.cleanedUp) return "refused";
    attempted = true;
    let encoded: string;
    try {
      encoded = encodeNativeMcpStartupCatalog({
        version: 1,
        type: "native_mcp_startup_catalog",
        backend: "codex",
        instanceId: bootstrap.instanceId,
        generation: bootstrap.generation,
        tools: tools as NativeMcpToolDescriptor[],
      });
    } catch {
      return "refused";
    }
    // A protected path is not proof that it still names THIS lease's root: the
    // pinned directory must still be there, unreplaced, right before creation.
    if (containsControlCharacter(path)
      || (windows === undefined ? !relayWouldAcceptBootstrapPath(path) : !isCanonicalLocalNativeMcpPath(path))
      || !artifacts.hasOwnedRoot) {
      return "refused";
    }
    try {
      artifacts.writeFile(STARTUP_CATALOG_FILE_NAME, encoded, probe, ["catalog-opened", "catalog-protected", "catalog-written"]);
      staged = true;
      return "staged";
    } catch {
      // A file that could not be rolled back still counts as present, so a later
      // withdrawal reports it rather than claiming nothing remains.
      if (!discardCatalog()) {
        try {
          staged = lstatSync(path, { throwIfNoEntry: false }) !== undefined;
        } catch {
          staged = true;
        }
      }
      return "failed";
    }
  };
  return { stageStartupCatalog, withdrawStartupCatalog };
}

/** Attach a rollback result only when it left something the caller must know about. */
function withRollback(
  outcome: NativeMcpLaunchUnavailable,
  rollback: NativeMcpArtifactCleanup | undefined,
): NativeMcpLaunchUnavailable {
  return rollback !== undefined && rollback.preserved.length > 0 ? { ...outcome, rollback } : outcome;
}
