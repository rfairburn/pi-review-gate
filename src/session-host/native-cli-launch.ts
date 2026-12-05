import { constants as fsConstants, lstatSync, realpathSync, statSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { open, readlink, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, win32 as windowsPath } from "node:path";
import { types as utilTypes } from "node:util";
import {
  assertSingleExecutableName,
  containsControlCharacter,
  isWindowsBatchFile,
  loadLauncherHelpers as loadSharedLauncherHelpers,
  locateCliExecutable,
  renderCliInvocation,
} from "../cli-launch-preparation";
import {
  externalAgentCatalog,
  type ExternalAgentAdapter,
  type ReviewGateConfig,
} from "../config";
import {
  rejectAndStripInheritedHostCapabilities,
  snapshotNativeEnvironment,
  type NativeLaunchDescriptor,
} from "./launch";
import {
  CLAUDE_INBOX_DARWIN_PLATFORM, CLAUDE_INBOX_PROVABLE_PLATFORMS, CLAUDE_WINDOWS_BORROWED_INBOX_MIN_CLI_VERSION,
  isClaudeInboxSupportedCliVersion,
} from "./native-claude-inbox-delivery";
import { isStableCliVersionAtLeast } from "./native-cli-version-floor";
import { resolveNativeClaudeAttachRouteCarrier } from "./native-claude-attach-route-carrier";
import type { PeerStatePermissionPolicy } from "./network/peer-state-permission-policy";
import { createPeerStatePermissionPolicy } from "./network/peer-state-permissions";
import type { NativeClaudeHostedRoute } from "./instances";
import { buildNativeClaudeAttachInvocation, resolveNativeClaudeDaemonAttach } from "./native-claude-daemon-attach";
import {
  createNativeClaudeAttachSeed, isNativeClaudeAttachLaunchId, isNativeClaudeAttachRouteForSeed, isNativeClaudeAttachRouteForTarget,
  nativeClaudeAttachProtectionSupport, nativeClaudeAttachSeedPath, readNativeClaudeAttachRouteForLaunch, readNativeClaudeAttachSeed,
  rearmNativeClaudeAttachRoutePreservingWindowsDaemonInbox, writeNativeClaudeAttachRoute,
  writeNativeClaudeAttachRouteWithPublicationFence,
  type NativeClaudeAttachPublicationFence,
  type NativeClaudeAttachRoute, type NativeClaudeAttachRouteReadResult, type NativeClaudeAttachRouteRearmResult,
  type NativeClaudeAttachSeed, type NativeClaudeAttachRouteInput, type NativeClaudeAttachRouteWriteResult,
  type NativeClaudeAttachSeedCreateResult, type NativeClaudeAttachSeedReadResult, type NativeClaudeAttachStorageOptions,
  type NativeClaudeAttachWindowsDaemonInbox,
} from "./native-claude-attach-routing-store";
import { CLAUDE_SHORT_JOB_ID } from "./native-claude-agents-inventory-rows";
import { readWindowsClaudeAgentJob } from "./native-windows-claude-daemon-inventory";
import {
  declineClaudeInboxCompatibility,
  probeClaudeInboxCompatibility,
  type NativeClaudeInboxCompatibilityOutcome,
  type NativeVersionCommandRunner,
} from "./native-claude-version-probe";
import {
  classifyDarwinNativeExecutable,
  probeDarwinClaudeInboxCompatibility,
  type DarwinClaudeVersionProbe,
} from "./native-darwin-claude-version-probe";
import {
  WINDOWS_CLAUDE_CALLBACK_PLATFORM,
  createWindowsClaudeVersionRunnerForHost,
  proveWindowsClaudeTargetTrust,
} from "./native-windows-claude-host-composition";
import {
  probeWindowsClaudeInboxCompatibility,
  type WindowsClaudeInboxCompatibilityResult,
  type WindowsClaudeVersionProbe,
  type WindowsExactImageVersionRunner,
  type WindowsExecutableIdentityReader,
} from "./native-windows-claude-version-probe";
import {
  CODEX_CALLBACK_SUPPORTED_PLATFORMS,
  declineCodexCallbackCompatibility,
  declineCodexCallbackCompatibilityForPlatformOnly,
  probeCodexCallbackCompatibility,
  readCodexCallbackCompatibilityVersion,
  type NativeCodexCallbackCompatibilityDeclineReason,
  type NativeCodexCallbackCompatibilityOutcome,
} from "./native-codex-version-probe";
import { isNativeConversationId } from "./native-conversation";
import { NATIVE_HOOK_BOOTSTRAP_ENV, parseNativeHookBootstrap, parseNativeHookBootstrapEnv, type NativeHookBootstrap } from "./native-hook-protocol";
import {
  prepareNativeHookLaunch,
  type NativeHookLaunchOutcome,
} from "./native-hook-launch-prep";
import { parseNativeMcpBootstrap, type NativeMcpBootstrap } from "./native-mcp-protocol";
import type { NativeMcpToolDescriptor } from "./native-mcp-stdio";
import {
  NATIVE_REVIEW_HOOK_BOOTSTRAP_ENV,
  parseNativeReviewBootstrap,
  type NativeReviewBootstrap,
} from "./native-review-hook-protocol";
import {
  prepareNativeReviewHookLaunch,
  type NativeReviewHookLaunchOutcome,
} from "./native-review-hook-launch-prep";
import {
  CLAUDE_MCP_CONFIG_OPTION,
  NATIVE_MCP_SERVER_NAME_PREFIX,
  NATIVE_MCP_SERVER_NAME_SUFFIX_LENGTH,
  isValidNativeMcpServerName,
  prepareNativeMcpLaunch,
  type NativeMcpLaunchOutcome,
} from "./native-mcp-launch-prep";
import {
  MAX_NATIVE_CLI_ARGS,
  NATIVE_CLI_DEFAULT_TARGET_IDS,
  NATIVE_CLI_EXTERNAL_TARGET_PREFIX,
  projectNativeCliNewSessionTargets,
  type NativeCliBackend,
} from "./session-backend";
import { isValidRenameName, MAX_SESSION_SPAWN_TITLE_BYTES } from "./protocol";
import { isValidRosterWorkspace } from "./roster-store";
import {
  WINDOWS_LAUNCH_ARTIFACT_LEASE_PREFIX,
  releaseWindowsLaunchArtifactProofLease,
  verifyWindowsLaunchArtifactProof,
  type WindowsLaunchArtifactLane,
  type WindowsLaunchArtifactLease,
  type WindowsLaunchArtifactProof,
} from "./native-windows-launch-artifact-lease";

/**
 * Native interactive CLI launch descriptors (issue #277, launch-adapter slice).
 *
 * This module prepares the exact `{file, args, env, cwd}` descriptor for one
 * real, full-screen interactive Claude Code or Codex PTY session. It prepares
 * only: it never spawns, never bootstraps the session-host protocol, never
 * installs provider configuration or telemetry, and never reads live provider
 * credentials. The host manager that owns the PTY consumes the descriptor.
 *
 * The one opt-in exception is a status-hook preparation the OWNER explicitly
 * arms for a single launch (`NativeCliLaunchRequest.nativeHook`): the adapter
 * then adds that provider's own documented per-launch hook flags and one fresh
 * child-environment marker, and nothing else. With no such option — every
 * existing call site — the descriptor is exactly what this module composed
 * before hook support existed. See ./native-hook-launch-prep for what arming
 * does, what it refuses, and what it can never guarantee.
 *
 * The second opt-in exception is the native MCP relay instruction an owner may
 * arm for a single launch (`NativeCliLaunchRequest.nativeMcp`, #682): a Claude
 * launch gains one `--mcp-config=<private file>` defining only the relay server
 * under the owner-supplied stable host name (joined to any operator
 * `--mcp-config` inputs, which Claude concatenates into one option value, and
 * declined under `--strict-mcp-config`), and an OWNED Codex launch gains
 * one `-c mcp_servers.<host name>=…`
 * on its app-server backend render only — never on the TUI and never on a
 * non-owned Codex launch. Only a private bootstrap file path reaches the
 * provider; no token enters argv or the environment. With no such option the
 * descriptor and every owned render are exactly what they were. Nothing in
 * production arms it yet. See ./native-mcp-launch-prep.
 *
 * Contract:
 *
 * - **Bare native startup.** The child is the operator's own native CLI with
 *   its own configured permissions, model, sandbox, resume, and config
 *   discovery. No headless/SDK/app-server/print path, no added approval flags,
 *   no provider flag translation. The one deliberate added argument is Codex
 *   `--no-daemon`, which keeps this hosted TUI inside its own process instead
 *   of connecting to or starting the shared default server; nothing else is
 *   added (notably not `--no-alt-screen`). A Codex build old enough to lack
 *   `--no-daemon` fails at startup with its own argument error and is NOT
 *   retried without the flag: silently dropping it would attach this session
 *   to the shared daemon, which is exactly what the flag exists to prevent.
 * - **One discovery path.** The configured command is located with the shared
 *   `resolveApplicationCommand` resolver the settings availability probe uses —
 *   one filesystem/PATH/PATHEXT/case detector, not two — then canonicalized to
 *   one absolute file. That shared algorithm does not make this agree with the
 *   probe's answer: the probe resolves against its own process and the
 *   environment the settings layer assembles, while this resolves against the
 *   workspace below and the composed child environment. Relative command
 *   spellings (`./wrapper`) and relative PATH entries are anchored to the
 *   selected workspace, because that is the directory the host spawns the child
 *   in — never the host process cwd.
 *   Wrappers and explicit paths are honored faithfully; a command string
 *   (whitespace or shell metacharacters in a bare name) is refused — argv
 *   arrays only, no shell is ever involved. The name check, the discovery, and
 *   the Windows batch rendering are the shared Claude/Codex launch preparation
 *   (src/cli-launch-preparation.ts) the guided external reviewer adapters use
 *   too; on Windows a bare name selects only native PATHEXT candidates, never
 *   the extensionless npm POSIX shell shim installed beside `codex.cmd`.
 * - **Shared configuration only.** A configured target reuses the shared
 *   external-agent `command`, `args`, and `env`. Role overlays (reviewer or
 *   executor args/env/model/reasoning) are never consulted: a hosted
 *   interactive session is not a delegated role. Shared args that name a
 *   provider-native headless/service mode, an approval or sandbox bypass, a
 *   startup session/resume/worktree/remote switch, or a hook-trust bypass are
 *   refused rather than silently dropped or translated. Arguments that select
 *   the operator's own settings, MCP servers, plugins, agents, or appended
 *   prompt are configuration the operator explicitly chose for this target, so
 *   they are forwarded unchanged. Every option spelling is checked, including
 *   the compact attached forms (`-anever`, `-sdanger-full-access`,
 *   `-capproval_policy="never"`, `--flag=value`); a documented value-taking
 *   option's operand is data and is never read as a subcommand; and past a `--`
 *   terminator every remaining token is the provider's own prompt data,
 *   forwarded exactly and never read as an option or subcommand.
 * - **One Codex clipboard compatibility marker.** A Codex child environment —
 *   built-in or explicitly configured target — carries `HERDR_ENV=1` so the
 *   provider additionally emits a terminal OSC 52 copy request on its own row
 *   (see `applyCodexTerminalClipboardMode` for the exact upstream branch, its
 *   child-only scope, and what it never changes). Claude and native Pi get no
 *   marker, and no multiplexer or SSH marker is ever faked.
 * - **Preparation only in owned Codex backend mode.** A launcher constructed
 *   with `NativeCliLauncherOptions.ownedCodexBackend` attaches one extra
 *   read-only plan to a Codex descriptor so the future owning host can start
 *   one private app-server child and its TUI client from the same resolved
 *   target. This module still spawns nothing, selects no endpoint, generates no
 *   token, and owns no lease: the plan re-renders complete literal argv from the
 *   facts of this one launch through the same trusted Windows authority, and
 *   stages no new artifact on any render. With the option absent or false —
 *   every existing call site, production included — no descriptor carries a
 *   plan and nothing about a launch changes.
 * - **Owned Codex launches carry no owner-supplied status hook of ours.** The same
 *   construction-time mode is also the only launch for which this module declines its
 *   OWN hook preparation, even when the request armed it: the owning host already holds
 *   a private backend whose approved relay and read-only RPC supply this row's session
 *   metadata, so a hook instruction this host injected into the interactive child would
 *   be a second, competing channel whose only effect is to change the real argv and
 *   environment. Such a launch therefore stages no artifact, keeps `nativeHook` absent,
 *   and gains no generated flag or marker anywhere. Every operator-configured hook,
 *   configuration override, and CLI flag — including the operator's own
 *   `hooks.SessionStart` spelling — is still composed verbatim by the one scanner: what
 *   is declined is only this host's own instruction, never the operator's.
 * - **Exact restoration only by private owner intent.** A request's
 *   `resumeConversationId` (one exact UUID, explicit target) is the only resume
 *   authority: Claude gains `--resume <uuid>` in real option position, an owned
 *   Codex TUI renders `resume --remote … --remote-auth-token-env … <uuid>`, and
 *   a non-owned Codex restore is refused. Configured args that would replay
 *   startup input are refused for a restore, never stripped; a fresh launch is
 *   composed exactly as before.
 * - **A named Codex startup is a create-then-resume, never an unnamed fresh
 *   launch.** A fresh startup request that carries a title is the owner's intent
 *   to name its conversation. Claude names it with its native `--name=<title>`
 *   option. Codex has no title option, so the title never becomes an argument of
 *   either child: the owner creates and names one new native thread on this
 *   launch's own backend, and the plan's TUI render then resumes exactly that
 *   receipt id with this request's own single generated startup instruction —
 *   `resume --remote … --remote-auth-token-env … <uuid> -- <instruction>`. The
 *   render refuses a missing or malformed receipt instead of starting the launch
 *   unnamed, refuses a receipt on any render that requested no named startup, and
 *   refuses a titled startup on the non-owned route, so there is no path that
 *   answers a named request with an unnamed session, a replay, or the provider's
 *   own "most recent" conversation.
 * - **No inherited host capability.** The environment is a clone sanitized by
 *   the same provider-neutral sanitizer the native Pi launch uses: worker role
 *   authorization is rejected fail-closed, and stale session-host bootstrap,
 *   startup-request, title, NODE_OPTIONS-restore, and settlement/quiescence
 *   markers are stripped (including from a configured overlay). The user's
 *   original `NODE_OPTIONS` survives exactly as-is — no preload is staged —
 *   and native `HOME`, `CODEX_HOME`, `CLAUDE_CONFIG_DIR`, and provider
 *   authentication inheritance stay untouched. No Pi configuration is
 *   initialized.
 *
 * Validation coverage is source-level plus in-process fixtures. On Windows the
 * batch delivery above is what the real pinned ConPTY acceptance in the native
 * Windows CI jobs exercises with synthetic Node programs, and only that native
 * run can report what cmd.exe actually delivers; no real provider CLI is
 * launched by any of it.
 */

/**
 * The provider backends this host can launch as a real interactive TUI. The
 * closed set is owned by `session-backend.ts`; this module only re-exports that
 * identity type so its own import path keeps working. The re-export is
 * type-only: it adds no runtime dependency and no behavior here.
 */
export type { NativeCliBackend };

/** One selectable native interactive CLI launch target. */
export interface NativeCliTarget {
  /**
   * Stable host-side identity. The built-in defaults are `claude` and `codex`;
   * an explicit configured shared external-agent CLI entry is `external:<id>`,
   * so a configured id that happens to read `claude` can never collide with
   * the default target.
   */
  id: string;
  backend: NativeCliBackend;
  /** Operator-facing label: a target name only, never a path, command, or argument value. */
  label: string;
}

/**
 * The reserved default target ids, one per backend. Owned by
 * `session-backend.ts`; re-exported so this module's import path keeps working.
 */
export { NATIVE_CLI_DEFAULT_TARGET_IDS };

/**
 * Every configured target identity this launcher can resolve: the two defaults
 * plus configured shared Claude/Codex CLI entries (`external:<id>`).
 *
 * This is NOT the app's native session choice list (#493): NEW sessions offer,
 * and remembered rows restore with, only the backend defaults —
 * {@linkcode listNativeCliNewSessionTargets} and `nativeCliRestoreTargetId`.
 */
export function listNativeCliTargets(config: ReviewGateConfig): NativeCliTarget[] {
  return nativeCliTargetRecords(config).map((record) => record.target);
}

/**
 * The native session choices among {@linkcode listNativeCliTargets}: exactly
 * the Claude and Codex default targets, never a named external worker profile
 * (#493). This is what a host offers for NEW sessions and the only targets its
 * restoration launches. Derived from the same canonical records through
 * `projectNativeCliNewSessionTargets`; no second registry.
 */
export function listNativeCliNewSessionTargets(config: ReviewGateConfig): readonly NativeCliTarget[] {
  return projectNativeCliNewSessionTargets(listNativeCliTargets(config));
}

/** Request for one native interactive launch descriptor. */
export interface NativeCliLaunchRequest {
  /** Absolute existing workspace directory the native TUI runs in. */
  workspace: string;
  /** Environment to clone for the child; the caller's object is never mutated. */
  env: NodeJS.ProcessEnv;
  /** Exact target id; absence selects that backend's default target. */
  targetId?: string;
  /**
   * OPTIONAL owner-supplied native status hook arming for this one launch.
   * Absence — the existing behavior — composes exactly the descriptor this
   * adapter composed before hook support existed: no added argument, no added
   * environment entry, no artifact. Presence carries only the fresh bootstrap
   * the broker's native-only registration issued for this row; the adapter
   * derives everything else and never mutates the caller's option object.
   */
  nativeHook?: NativeCliNativeHookOption;
  /**
   * OPTIONAL owner-supplied native MCP relay arming for this one launch (#682).
   * Absence — every existing call site — composes exactly the descriptor and
   * owned renders this adapter composed before: no argument, no environment
   * entry, no artifact. Presence carries only the fresh bootstrap the broker's
   * `registerNativeMcpSource` issued for this row; its backend must be the
   * requested backend. It is independent of `nativeHook` and never shares its
   * credentials.
   */
  nativeMcp?: NativeCliNativeMcpOption;
  /**
   * OPTIONAL owner-supplied automatic review-lane arming for this one launch (#736).
   * Absence — every existing call site — composes exactly the descriptor this adapter
   * composed before: no added argument, no added environment entry, no artifact.
   * Presence carries only the fresh bootstrap the broker's SEPARATE
   * `registerNativeReviewSource` issued for this row; its backend must be the
   * requested backend. It is independent of `nativeHook` and of `nativeMcp` and never
   * shares either family's credentials — an observer token can never be mistaken for
   * verdict authority, and vice versa.
   */
  nativeReview?: NativeCliNativeReviewOption;
  /**
   * OPTIONAL owner-private restart restoration intent: one exact admitted
   * provider conversation UUID. This is the ONLY resume authority a native
   * launch has; configured resume/continue/fork spellings stay refused exactly
   * as before, with or without it.
   *
   * Absence composes exactly the fresh descriptor. Presence requires an exact
   * UUID and an explicit `targetId` (a restore never falls back to a default
   * target), and refuses any configured argument list that would replay startup
   * input — a positional prompt, prompt data after `--`, or an input-bearing
   * option such as an initial image or file — rather than stripping it. Claude
   * resumes with its documented `--resume <uuid>` in real option position; Codex
   * resumes only through the owned backend plan's `renderTui`, whose argv
   * becomes `… resume --remote <relay> --remote-auth-token-env <ENV> <uuid>`.
   * A non-owned Codex restore is refused, never started fresh. The value is
   * never logged, echoed in a refusal, or exposed on the descriptor.
   */
  resumeConversationId?: string;
  readonly claudeAttachRouting?: { readonly stateRoot: string; readonly slotId: string; readonly launchId?: string };
  /**
   * OPTIONAL fresh SessionSpawn startup request (issue #493): the owner's short
   * generated instruction pointing at its own staged prompt file, never the
   * prompt itself, plus the exact title. Claude names its session with its
   * native `--name=<title>` option. Codex has no native title option, so a
   * titled Codex request is accepted only as a fresh default-target launch of an
   * OWNED Codex launcher, where the title is the owner's naming intent and never
   * becomes a launch argument of either child: the owner creates and names one
   * new native thread on this launch's own backend, and the TUI render resumes
   * exactly that id with this same instruction (see
   * {@linkcode NativeCodexOwnedTuiConnection.namedStartupConversationId}). A
   * titled Codex request on any other route is refused, and a titled launch is
   * never started unnamed.
   *
   * The instruction is appended as the single prompt operand after a `--`
   * terminator — after every operator and generated option — so it can never be
   * parsed as an option or subcommand.
   *
   * Only the backend's default target accepts it (the one native kind a
   * SessionSpawn selects), never a configured external worker profile, and it is
   * never combined with a restoration. Absence composes exactly the descriptor
   * this module composed before.
   */
  initialPrompt?: NativeCliInitialPromptOption;
  /**
   * OPTIONAL trusted-owner request for Claude inbox callback compatibility
   * evidence on this one launch (#682). Absent or `false` — every existing call
   * site — composes exactly the descriptor this module composed before: no
   * probe, no outcome field. `true` asks for one bounded `--version` probe of
   * the exact canonical executable this launch spawns, and the descriptor then
   * always carries `claudeInboxCompatibility`.
   *
   * The probe runs ONLY for a Linux launch of the default Claude target whose
   * owner-armed status hooks were actually prepared; every other request is
   * declined without running anything (no probe for configured commands,
   * external targets, Codex, or launches whose hooks were not prepared). The
   * request never changes argv, environment, or any other descriptor field,
   * and an unavailable or unsupported result never fails the launch. It is a
   * host-owned field, never a user setting or something a peer can claim.
   */
  claudeInboxCompatibility?: boolean;
  /**
   * OPTIONAL trusted-owner scope of `claudeInboxCompatibility` (#682): `true`
   * declines the request (`native-mcp-not-prepared`) without running anything
   * unless this same launch's native MCP option was prepared. Absent or `false`
   * keeps the standalone request exactly as before; it is meaningless without
   * `claudeInboxCompatibility: true`.
   */
  claudeInboxRequiresNativeMcp?: boolean;
  /**
   * OPTIONAL trusted-owner request (#682) for Codex callback compatibility
   * evidence about THIS launch's owned app-server backend. When `true`, the
   * descriptor always carries `codexCallbackCompatibility`: `verified` only
   * for an owned default-target Codex launch whose managed MCP relay was
   * prepared on the owned backend and whose exact canonical executable reports
   * a supported version through the bounded `--version` probe. Absent or
   * `false` runs nothing and changes no descriptor. Like the Claude request, a
   * host-owned field, never a user setting or something a peer can claim.
   */
  codexCallbackCompatibility?: boolean;
}

/** The provider-facing half of one SessionSpawn startup request; never the prompt text. */
export interface NativeCliInitialPromptOption {
  /** One printable plain-word line generated by the owner's prompt staging. */
  instruction: string;
  /**
   * Exact requested title, admitted unchanged (no trimming, no clipping, no
   * re-encoding) as one printable nonblank line. Claude gets it verbatim as its
   * attached `--name=<title>` option. Codex has no native title option, so for an
   * owned default-target Codex launch the title is held by the owner alone: it
   * never enters argv, the child environment, or the app-server backend, and this
   * module never names a thread. Because that route hands the exact text to the
   * provider's own naming protocol, it is refused whole — never repaired — unless
   * it also satisfies the host's existing title bound
   * ({@linkcode MAX_SESSION_SPAWN_TITLE_BYTES} UTF-8 bytes) and round-trips as
   * well-formed UTF-8 with no lone surrogate. A titled Codex request on any other
   * route is refused rather than answered with an unnamed launch.
   */
  title?: string;
}

/** Claude's documented native session-name option, always attached so a title is never read as an option. */
const CLAUDE_NAME_OPTION = "--name";

/** What one validated startup request contributes to a launch's argv. */
interface NativeInitialPromptArgTokens {
  /** Generated tokens in real option position; empty for a Codex named startup. */
  readonly optionArgs: readonly string[];
  /** The `-- <instruction>` prompt operand of a fresh startup. */
  readonly operandArgs: readonly string[];
  /**
   * True only for a titled owned Codex startup: this launch's conversation is
   * created and named by the owner, so its TUI render is the exact resume of
   * that one id plus this same instruction, never an unnamed fresh launch.
   */
  readonly named: boolean;
}

/**
 * Validate one startup request and return its generated option tokens (in real
 * option position) and trailing prompt-operand tokens. Refusals never echo the
 * instruction or the title.
 *
 * A title becomes an argv token only for Claude. For Codex it is accepted only
 * where `ownedCodex` says this launch has the private backend that can own a
 * named thread, and it then contributes NO token anywhere: the owner creates and
 * names the native conversation through the provider's own protocol and hands
 * the resulting id back to the TUI render, which resumes exactly it.
 */
function nativeInitialPromptArgs(
  backend: NativeCliBackend,
  option: unknown,
  targetId: string,
  defaultTarget: boolean,
  ownedCodex: boolean,
): NativeInitialPromptArgTokens {
  if (option === null || typeof option !== "object" || Array.isArray(option)) {
    throw refuse("a native startup request must carry its generated instruction");
  }
  const { instruction, title } = option as { instruction?: unknown; title?: unknown };
  if (typeof instruction !== "string" || instruction.length === 0 || containsControlCharacter(instruction)
    || /[\u0080-\u009f\u2028\u2029]/u.test(instruction) || !/^[A-Za-z]/u.test(instruction)) {
    throw refuse("a native startup instruction must be one printable line that starts with a plain word");
  }
  if (!defaultTarget) {
    throw refuse(`target "${targetId}" is not its backend's default target, so it cannot take a SessionSpawn startup request`);
  }
  const optionArgs: string[] = [];
  let named = false;
  if (title !== undefined) {
    if (typeof title !== "string" || title.trim().length === 0 || containsControlCharacter(title)
      || /[\u0080-\u009f\u2028\u2029]/u.test(title)) {
      throw refuse("a native startup title must be one printable nonblank line");
    }
    if (backend === "claude") {
      optionArgs.push(`${CLAUDE_NAME_OPTION}=${title}`);
    } else if (!ownedCodex) {
      throw refuse("this native CLI has no native title option, and a named startup is available only on its owned backend route");
    } else {
      // A named Codex startup hands this exact title to the provider's own naming
      // protocol, so it must survive as the text it already is: the host's
      // existing spawn/rename title bound (refused whole, never clipped or
      // trimmed here) and well-formed UTF-8 — a lone surrogate would be replaced
      // on the way out, so the host would name a thread the caller never asked
      // for. Claude's `--name` operand and Pi keep their existing admission.
      if (!isValidRenameName(title) || Buffer.byteLength(title, "utf8") > MAX_SESSION_SPAWN_TITLE_BYTES
        || Buffer.from(title, "utf8").toString("utf8") !== title) {
        throw refuse("a named startup title must be one well-formed UTF-8 title within the host's existing title bound");
      }
      named = true;
    }
  }
  return { optionArgs, operandArgs: ["--", instruction], named };
}

/** Owner-supplied per-launch hook option. */
export interface NativeCliNativeHookOption {
  /**
   * `createStatusBroker().registerNativeHookSource(instanceId, backend, …)`
   * bootstrap for THIS launch, registered before the provider child exists.
   * Its backend must be the requested backend, and the marker name it is
   * carried in is stripped from every inherited environment, so only this
   * launch's child can ever authenticate a relay.
   */
  bootstrap: NativeHookBootstrap;
  /** Request the display-only Claude statusLine command where safely supported. */
  claudeStatusLine?: boolean;
}

/** The whole owner-supplied MCP option: the registration bootstrap and the stable host server name. */
export interface NativeCliNativeMcpOption {
  /**
   * `createStatusBroker().registerNativeMcpSource(instanceId, backend, endpoint)`
   * bootstrap for THIS launch, registered before the provider child exists. It
   * is written once to a private file the relay consumes; it never enters the
   * child environment or any argv.
   */
  bootstrap: NativeMcpBootstrap;
  /**
   * The trusted owning host's stable, host-wide MCP server name: the fixed
   * `pi_review_gate_` prefix plus 32 lowercase hex digits generated randomly
   * ONCE per host and persisted by the host. Never a model name and never
   * generated per launch; this adapter only validates it. Absent or invalid is
   * a refusal before any environment, discovery, hook, or artifact work. Both
   * providers' instructions use exactly this name; an operator argv entry that
   * visibly names it (or an operator Claude `--strict-mcp-config`, or a whole
   * Codex `mcp_servers` table) declines preparation, while a plain operator
   * Claude `--mcp-config` is joined. No provider-wide inventory is
   * required or read: a same-name server configured only in another provider
   * layer is accepted residual risk (see ./native-mcp-launch-prep).
   */
  serverName: string;
  /**
   * #911: OPTIONAL Codex startup catalog, honored ONLY for an owned Codex launch
   * whose bootstrap carries `codexContinuity: true` and whose relay was
   * prepared on the owned backend; ignored (never staged) everywhere else, so
   * Claude and legacy launches are unchanged. See
   * {@link NativeCliNativeMcpStartupCatalog}.
   */
  startupCatalog?: NativeCliNativeMcpStartupCatalog;
}

/**
 * #911: copies of the trusted owner's fixed metadata-only discovery catalogs
 * for one Codex continuity launch. The adapter stages `baseline` — followed by
 * `delivery` ONLY when this same launch's `codexCallbackCompatibility`
 * outcome is `verified` — as the launch's private startup catalog, before the
 * spawn (see ./native-mcp-launch-prep `stageStartupCatalog`). It never infers
 * a delivery receipt: a declined (handshake-only included) or absent outcome
 * stages `baseline` alone. Malformed, empty, oversized, or duplicate-named
 * input stages nothing; the launch is unaffected either way.
 */
export interface NativeCliNativeMcpStartupCatalog {
  baseline: readonly NativeMcpToolDescriptor[];
  delivery?: readonly NativeMcpToolDescriptor[];
}

/**
 * The whole owner-supplied review-lane option: the SEPARATE review-family registration
 * bootstrap, nothing else (#736).
 *
 * `createStatusBroker().registerNativeReviewSource(instanceId, backend, …)` issued this
 * bootstrap before the provider child existed. Its marker name is stripped from every
 * inherited environment exactly like the observer's, so only this launch's child can
 * ever authenticate a review relay — and the two marker names are distinct, so a row
 * that carries both never shares a secret between an observer and a verdict authority.
 */
export interface NativeCliNativeReviewOption {
  bootstrap: NativeReviewBootstrap;
  /**
   * Owned Codex only: the host's stable private review-hook directory, where the
   * one shim the trusted hook definition names is kept. Absent for Claude.
   */
  codexHookDirectory?: string;
}

/**
 * The descriptor this adapter returns: the ordinary launch descriptor the
 * session host already consumes, plus the outcome of an explicitly armed hook
 * preparation. The extra field never changes the shape of `file`, `args`,
 * `commandLine`, `env`, or `cwd`, and it is absent whenever no hook option was
 * supplied.
 */
export interface NativeCliLaunchDescriptor extends NativeLaunchDescriptor {
  readonly claudeAttachRouting?: NativeClaudeHostedRoute;
  /**
   * #912 Windows: present ONLY on a successful marked Windows fresh-launch
   * descriptor (`NativeCliLauncherOptions.windowsClaudeAttachRoute`): the
   * pre-spawn abort and the irreversible handoff of the seed and route it
   * staged. See {@link NativeCliWindowsClaudeAttachRouteStaging}; absent on every
   * POSIX, unmarked, or non-Claude descriptor.
   */
  readonly windowsClaudeAttachRouteStaging?: NativeCliWindowsClaudeAttachRouteStaging;
  /**
   * Present only when the request armed native status hooks. `prepared` means
   * the flags and the fresh marker are in this descriptor and the caller now
   * owns `lease` (release it only after the provider source and its PTY have
   * settled); `unavailable` means nothing was added and the row stays reported
   * unknown.
	 *
	 * An owned Codex launch (the field below present) never carries this outcome:
	 * this module prepares no status hook of its own for a launch whose owning
	 * host already owns the backend beside it.
   */
  readonly nativeHook?: NativeHookLaunchOutcome;
  /**
   * Present only when the request armed the native MCP relay. `prepared` means
   * the caller now owns `lease` (release it only after the provider child and
   * its broker registration have settled) and the generated flags are placed
   * per `placement`: in this descriptor's argv for Claude, or ONLY in
   * `ownedCodex.renderBackend` for an owned Codex launch (this descriptor's own
   * argv and env, and `renderTui`, stay unarmed). `unavailable` means nothing
   * was added anywhere.
   */
  readonly nativeMcp?: NativeMcpLaunchOutcome;
  /**
   * Present only when the request armed the automatic review lane (#736). `prepared`
   * means this descriptor carries this family's own marker and one additional
   * review-only `--plugin-dir`, and the caller now owns `lease` (release it only after
   * this row's own settlement). `unavailable` means nothing was added anywhere: the
   * launch, the status hook, and the MCP relay are exactly what they would have been,
   * and this row simply has no automatic review.
   */
  readonly nativeReview?: NativeReviewHookLaunchOutcome;
  /**
   * Present only for a Codex launch prepared by a launcher constructed with
   * `NativeCliLauncherOptions.ownedCodexBackend`. It is a rendering plan, not a
   * second child and not an ownership claim: the ordinary `file`, `args`,
	 * `commandLine`, `env`, and `cwd` fields above stay exactly what an unarmed
	 * launch composes. `nativeHook` is absent here by design: an owned launch
	 * stages no hook artifact of ours, so there is nothing for a caller to own,
	 * and neither rendered child receives a generated flag or marker.
   */
  readonly ownedCodex?: NativeCodexOwnedLaunchPlan;
  /**
   * Present only when the request set `claudeInboxCompatibility: true`. Only
   * `verified` is compatibility evidence: its `version` is an exact supported
   * inbox CLI version reported by this descriptor's own canonical `file`.
   * `declined` (with a fixed reason code) means callback compatibility must not
   * be enabled for this launch; the launch itself is unaffected either way.
   */
  readonly claudeInboxCompatibility?: NativeClaudeInboxCompatibilityOutcome;
  /**
   * Present only when the request set `codexCallbackCompatibility: true`. Only
   * `verified` is evidence for the owner's expected-turn steer attestation;
   * `declined` (a fixed reason code) means no callback transport may exist for
   * this launch. The launch itself is unaffected either way.
   */
  readonly codexCallbackCompatibility?: NativeCodexCallbackCompatibilityOutcome;
}

/**
 * #911: a private copy of an owner-supplied startup catalog option, or
 * undefined when its outer shape is unusable (it then stages nothing). Entry
 * shapes are validated strictly by the staging encoder.
 */
function copyNativeMcpStartupCatalogOption(value: unknown): NativeCliNativeMcpStartupCatalog | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const { baseline, delivery } = value as { baseline?: unknown; delivery?: unknown };
  if (!Array.isArray(baseline) || baseline.length === 0 || (delivery !== undefined && !Array.isArray(delivery))) return undefined;
  try {
    return structuredClone({
      baseline: baseline as NativeMcpToolDescriptor[],
      ...(delivery === undefined ? {} : { delivery: delivery as NativeMcpToolDescriptor[] }),
    });
  } catch {
    return undefined;
  }
}

/** Prepared descriptor producer for one normalized configuration. */
export type NativeCliLauncher = (
  backend: NativeCliBackend,
  request: NativeCliLaunchRequest,
) => Promise<NativeCliLaunchDescriptor>;

export interface NativeCliLauncherOptions {

  /**
   * The production sidebar checks for an already-live exact daemon job before exact restore.
   *
   * #911/#912 Windows: on a `win32` launcher this also admits ONE fresh managed
   * route per eligible request through the ordinary owned launch (no marked
   * staging lifecycle, no protected launch-artifact leases): a FRESH Claude
   * request (no `resumeConversationId`, no saved `launchId`) that carries the
   * manager's `claudeAttachRouting`, on the plain default Claude target whose
   * canonical file is a direct native `.exe`. Before any lane is staged, one seed
   * is created through the attach-route store's Windows rules and its exact seed
   * path is handed to the observer, MCP relay, and (when requested) review
   * preparations as `claudeAttachRouteSeedPath`, so each stages its ordinary
   * private artifact with the route locator and NO inline bootstrap marker. The
   * initial route (fresh `--session-id` UUID, canonical workspace, exact slot,
   * the exact bootstraps of one broker endpoint and generation) is published
   * after the argv is rendered and before the descriptor is returned; the
   * returned `claudeAttachRouting` republishes later successors for the same
   * seed, workspace, and slot. Any shortfall refuses the launch with one fixed
   * redacted reason and releases the lane leases it acquired; it never falls back
   * to inline bootstraps, and it never deletes a created seed or published route
   * by pathname (they stay under the store's own protection). A wrapper, a
   * `.cmd`/`.bat` shim, any resume, a saved `launchId`, and every Codex or POSIX
   * launch keep exactly their previous behavior. Ignored whenever
   * `windowsClaudeAttachRoute` (the separate marked lane) is supplied.
   *
   * #911/#912 Windows saved slot: the same eligible target with the manager's
   * attach routing and an exact `resumeConversationId` reopens that exact slot.
   * Shape problems and saved-route problems refuse first. A saved `launchId`
   * must name a stored seed and a seed-bound route for exactly this workspace,
   * slot, and UUID. Then an initial bounded same-profile `agents --json --all`
   * read (`readWindowsClaudeAgentJob`) decides:
   * - an exact live job (with that saved route): the route is rearmed with the
   *   request's current same-generation bootstraps through the store's
   *   candidate-preserving rearm, the inventory is read again for the same UUID,
   *   selector, and PID, and the descriptor is the ordinary direct
   *   `claude attach <short id>`. No lane is staged and nothing else is started.
   *   The route is `attached`, and its refresh is bound to that daemon PID.
   * - positively no live job (`no-entry`, or the exact job ended): the ordinary
   *   exact `--resume <UUID>` with freshly generated route-only lanes, under
   *   the saved seed when there is one (a new seed otherwise). Its initial route
   *   carries only this host's current bootstraps and never an old candidate.
   *   After the lanes (and any requested version probe) are prepared, the
   *   inventory must positively answer "no live job" AGAIN before that route is
   *   written; a live or inconclusive answer refuses typed (leases released),
   *   never switching to attach.
   * - anything else (a live job with no saved binding, a review lane that
   *   differs from the saved one, an inventory that fails, is ambiguous, or
   *   mismatches, a refused rearm, a changed selector or PID): a typed
   *   {@link NativeClaudeDaemonRestoreError}. There is no fallback, resume, or
   *   retry; the owner's explicit Retry is a new launch.
   */
  claudeDaemonRestore?: boolean;
  /** Test seam past the real launcher resolution. */
  claudeDaemonInventory?: typeof resolveNativeClaudeDaemonAttach;
  /**
   * Test seam for the bounded Windows same-profile job read of the saved-slot
   * reopen (see `claudeDaemonRestore`). Production callers pass nothing and get
   * `readWindowsClaudeAgentJob`.
   */
  windowsClaudeAgentJob?: typeof readWindowsClaudeAgentJob;
  /**
   * Platform injection keeps discovery, `PATHEXT`, and the `.cmd`/`.bat`
   * adaptation hermetic in tests; production callers pass nothing.
   */
  platform?: NodeJS.Platform;
  /**
   * The PARENT environment the trusted Windows `cmd.exe` is resolved from
   * (defaults to `process.env`), handed unchanged to the shipped launcher's one
   * trusted resolver. Only this parent environment's validated `SystemRoot` is
   * consulted — never the child environment, `ComSpec`, or PATH.
   */
  parentEnvironment?: NodeJS.ProcessEnv;
  /**
   * Attach the optional owned Codex backend plan to Codex launches (default
   * false). This is a construction-time property of one launcher instance, set
   * by the future owning host for itself: it is never a user setting, never a
   * per-request field, and never something a peer, wire message, or provider
   * can claim. Absent or false — every existing call site — no launch carries a
   * plan and every descriptor is byte-identical to the one this module composed
   * before the mode existed.
   *
   * True also means this launcher prepares no owner-supplied status hook of ours
   * for the Codex launches it plans, whether or not the request armed one: the
   * approved relay and its read-only RPC are the metadata channel of an owned
   * row, so the interactive child's real argv and environment gain no hook
   * instruction, no marker, and no staged artifact from us. Operator-authored
   * hook configuration is untouched either way.
   */
  ownedCodexBackend?: boolean;
  /**
   * Test seam for the bounded Claude `--version` runner used only when a
   * request sets `claudeInboxCompatibility`; production callers pass nothing
   * and get the shell-free bounded runner of ./native-claude-version-probe.
   */
  claudeVersionCommandRunner?: NativeVersionCommandRunner;
  /**
   * Test seam for the Darwin Claude version probe of
   * ./native-darwin-claude-version-probe, used only when a macOS request sets
   * `claudeInboxCompatibility` and is otherwise eligible; production callers
   * pass nothing. The Linux runner seam above is never used on macOS.
   */
  darwinClaudeVersionProbe?: DarwinClaudeVersionProbe;
  /**
   * Test seam for the Windows Claude version probe of
   * ./native-windows-claude-version-probe, used only when a Windows request
   * sets `claudeInboxCompatibility` and is otherwise eligible; production
   * callers pass nothing. Neither the Linux runner nor the Darwin probe is
   * ever used on Windows.
   */
  windowsClaudeVersionProbe?: WindowsClaudeVersionProbe;
  /**
   * Test seam for the factory of the exact-image Windows version runner,
   * called once per eligible Windows probe; production callers pass nothing
   * and get the reviewed runner over the trusted System32 Windows PowerShell
   * 5.1 resolver (./native-windows-claude-host-composition). A factory that
   * answers `undefined` (no trusted PowerShell) starts nothing.
   */
  windowsClaudeVersionRunner?: () => WindowsExactImageVersionRunner | undefined;
  /**
   * Test seam for the Windows Claude target trust proof, consulted only for an
   * otherwise eligible Windows probe; production callers pass nothing and get
   * {@linkcode proveWindowsClaudeTargetTrust} over the existing trusted DACL
   * helper policy. `false` (or a throw) declines callbacks before any runner.
   */
  windowsClaudeTargetTrust?: (file: string) => boolean;
  /**
   * Test seams for the owner-supplied hook and MCP relay preparation, so a test
   * can hand this launcher controlled prepared leases on a host whose real
   * Windows artifact protections cannot be proved; production callers pass
   * nothing and get ./native-hook-launch-prep and ./native-mcp-launch-prep
   * unchanged. Each is called exactly where, and with exactly what, the real one is.
   */
  nativeHookPreparation?: typeof prepareNativeHookLaunch;
  nativeMcpPreparation?: typeof prepareNativeMcpLaunch;
  /**
   * Test seam for the owner-supplied review-lane preparation (#736), so a test can
   * hand this launcher a controlled prepared review lease on a host whose real
   * artifact protections cannot be proved; production callers pass nothing and get
   * ./native-review-hook-launch-prep unchanged. Called exactly where, and with exactly
   * what, the real one is.
   */
  nativeReviewPreparation?: typeof prepareNativeReviewHookLaunch;
  /**
   * Test seam for the same bounded `--version` runner, used only when a
   * request sets `codexCallbackCompatibility`; production passes nothing.
   */
  codexVersionCommandRunner?: NativeVersionCommandRunner;
  /**
   * #912 Windows: the explicit, construction-time, Windows-ONLY opt-in that lets
   * one genuinely owned FRESH Claude launch stage a durable attach route and mark
   * every enabled relay lane with its one exact locator (see
   * {@link NativeCliWindowsClaudeAttachRouteOption}). Absent — every existing
   * call site, the production host included — and every launch, on every
   * platform, composes exactly what it composed before: a Windows request's
   * `claudeAttachRouting` stays ignored and the existing direct custody of an
   * unmarked launch is untouched. Supplying it for any platform other than
   * `win32`, or without a usable permission policy, refuses the launcher at
   * construction rather than silently doing nothing.
   */
  windowsClaudeAttachRoute?: NativeCliWindowsClaudeAttachRouteOption;
  /**
   * Test seam for the two attach-route store writes the Windows option above
   * performs (seed creation and route publication), so a portable test can
   * observe the exact records on a host whose real DACL proofs it cannot make.
   * Production callers pass nothing and get ./native-claude-attach-routing-store
   * unchanged, always with the option's own `windowsPermissions` storage opt-in.
   * Also used (seed creation and unfenced route publication only) by the fresh
   * Windows managed route of `claudeDaemonRestore`, with the Windows permission
   * policy as its storage opt-in. Meaningless otherwise.
   */
  windowsClaudeAttachRouteStore?: NativeCliWindowsClaudeAttachRouteStore;
}

/**
 * #912 Windows: the one explicit opt-in for staging a marked durable Claude
 * attach route on a Windows FRESH launch.
 *
 * With it, a Windows Claude request that ALSO carries `claudeAttachRouting`
 * (exact protected state root + roster slot), a status bootstrap
 * (`nativeHook`), and a Claude MCP CONTINUITY bootstrap (`nativeMcp` whose
 * bootstrap has `claudeContinuity: true`) is staged as ONE marked launch:
 *
 * 1. The target must be the plain default Claude target (no configured command,
 *    args, or environment) whose canonical file is a direct native `.exe` (never
 *    a `.cmd`/`.bat` shim) that passes the existing DACL target-trust proof and
 *    the existing exact-image Windows version probe at or above the 2.1.336
 *    build the Windows route carrier was observed on. Nothing is staged before
 *    this proof.
 * 2. One seed is created under the caller's state root through the store's own
 *    Windows rules (`windowsPermissions`: no repair, no re-ACL, no fallback
 *    location), and its exact seed path becomes the launch's one locator.
 * 3. The status/observer hooks, the review lane when its bootstrap was supplied,
 *    and the MCP relay definition are prepared with exactly that locator through
 *    the landed carrier seams, so none of them carries an inline credential and
 *    no bootstrap marker enters the child environment. Each of these marked
 *    lanes — and only these: no unmarked or POSIX launch — is also handed the
 *    caller's state root as its explicit `windowsProtectedArtifactStateRoot`
 *    (and no artifact parent), so it stages its one artifact through the
 *    opaque Windows launch-artifact lease. Each must hand back that lease and
 *    its opaque proof (`windowsProtectedArtifact: { lease, proof }`, own data
 *    properties only), and the proof must verify through
 *    `verifyWindowsLaunchArtifactProof` for the lane's own lease lane, that
 *    exact state root, and the validated argv snapshot the descriptor is
 *    composed from; the lease root captured with the lane's cleanup at
 *    acquisition must be exactly that lease's directory, directly under the
 *    state root, holding the proved operand. No string a lane reports stands
 *    in for the proof. Cleanup authority is bound to that verified lease: its
 *    own `release` runs in the rollback and in the handed-off cleanup, and a
 *    lane cleanup result is handed back only when it matches that lease's
 *    receipt. Marked lanes are handed a private frozen empty base argv, and
 *    the descriptor is composed only from it and the proved operands.
 * 4. Once the argv is rendered, and only while the executable still matches
 *    the probe's no-follow fingerprint and every captured lane proof verifies
 *    again, the initial route — exact fresh provider UUID, canonical
 *    workspace, slot, and the exact bootstraps the prepared lanes will read —
 *    is published; that same UUID is the launch's `--session-id`. That proof
 *    pass and then the fingerprint (the initial write's fence) run before the
 *    store call and again INSIDE the store's serialized write: after its queue
 *    turn and immediately before each storage mutation it makes (store
 *    directory, staging entry, the credential-bearing body write after the
 *    staging permission helpers, commit), each verdict followed by the
 *    store's callback-free identity recheck, so a proof revoked or an image
 *    changed during the store's own asynchronous steps or permission helpers
 *    refuses before that mutation.
 *    Every lane proof and then the fingerprint are rechecked again,
 *    synchronously, immediately before return. At every one of these
 *    boundaries the image fence runs LAST, after the proof pass. Each pass is
 *    sequential per boundary, not one jointly held fence (see the final
 *    dispatch prerequisite below); later hosted republications are unfenced.
 *
 * Any shortfall — a missing or malformed bootstrap, a split broker generation,
 * an ineligible or unprovable target, an unsettled probe, a refused seed, a
 * lane that declines, returns a malformed outcome, carries an inline marker
 * (the marked lanes' environments are validated empty and NEVER applied to the
 * child, not even ahead of validation), or lacks a lease proof that verifies
 * as above (a reported string, a forged, swapped, rebound, released, or
 * expired proof, or an accessor in its place), an MCP relay that is not the
 * route-only `claude-mcp-config` / `claude-tui` definition (a lease reporting
 * a `bootstrapFile` is an inline credential), a lane proof that stops
 * verifying before publication or before return, a
 * changed executable, a refused publication, or an exception inside any of
 * these checks — refuses the WHOLE attempt through ONE closed rollback: every
 * lease the attempt acquired is released once (a proved lane through its exact
 * proof/lease registry entry, any other through the cleanup callable captured
 * at acquisition), exactly one store-owned abort is requested for the seed and
 * any initial route still bound to it, and the unmarked launch is never
 * started in its place. That abort's answer is the store's: when it cannot
 * release them (`"retained"`), a route already committed before a later
 * refusal (for example the pre-return proof pass) stays under the store's own
 * protection; nothing here deletes it by pathname. A saved-route resume
 * (`launchId` or `resumeConversationId`) is refused, not attempted: this option
 * creates and attaches nothing.
 *
 * A successful marked descriptor carries its staging lifecycle
 * (`NativeCliLaunchDescriptor.windowsClaudeAttachRouteStaging`): a store-owned
 * pre-spawn abort of exactly the saved seed, and the irreversible handoff that
 * disarms it once the child owns the route.
 *
 * Prerequisites deliberately NOT supplied by this module:
 *
 * - The attach-route store's owned abort
 *   (`NativeCliWindowsClaudeAttachRouteStore.abortLaunch`). Without it the
 *   launcher is refused at construction, so no unreleasable seed is ever
 *   created; the production store does not provide it yet.
 * - A FINAL DISPATCH VERIFIER in the host that spawns the descriptor. This
 *   module's last proof check runs synchronously right before the descriptor
 *   is returned; it cannot see the asynchronous gap between that return and
 *   the caller's spawn, in which a lease can expire (its own TTL), be
 *   released, or lose its protection. A marked descriptor therefore never
 *   claims its lane artifacts still prove at spawn: it carries each lane's
 *   lease and proof (`windowsProtectedArtifact`) so the spawning host can, and
 *   must, call `verifyWindowsLaunchArtifactProof` for each enabled lane
 *   (lanes `native-hook-observer`, `native-review-hook`, `native-mcp-config`;
 *   the request's state root; that lane's `args`) immediately before spawning,
 *   together with its own final pre-spawn image check, and treat any failure
 *   as a confirmed pre-spawn refusal (`abort()`, then release the lane leases).
 *   These proofs are sequential, not one joint held fence: a later helper
 *   can invalidate or outlast a prior lane verdict even within a pass. Host
 *   activation needs to close that gap as well as the return-to-spawn gap.
 *
 * - A MEASURED COST before the option is enabled anywhere. Each lane proof is
 *   verified up to seven times by the launcher (lane check, before the
 *   publication call, at each of the production store's four fenced storage
 *   edges, before return), and each production verification re-proves the state
 *   root's ancestry and every lease entry synchronously through the Windows
 *   permission helper. Those checks are fail-closed (a concurrent change under
 *   the same state root can refuse an attempt), and their blocking time has
 *   not been measured.
 *
 * Lane lease release is retention, not deletion: the lease deletes nothing,
 * so a lane's cleanup releases the lease (revoking its proof) and reports
 * every retained entry as preserved. The pre-spawn abort releases only the
 * seed and its route through the store; neither removes a native artifact.
 */
export interface NativeCliWindowsClaudeAttachRouteOption {
  /**
   * The repository's Windows permission policy
   * (`createPeerStatePermissionPolicy({ platform: "win32" })`), handed to the
   * attach-route store as its explicit `windowsPermissions` opt-in.
   */
  readonly windowsPermissions: PeerStatePermissionPolicy;
}

/**
 * The store operations the Windows attach-route option performs; see the
 * launcher seam. `seedPath` is the store's own lexical seed derivation
 * (`nativeClaudeAttachSeedPath`), so the locator is always the store's spelling,
 * never one this launcher builds.
 */
export interface NativeCliWindowsClaudeAttachRouteStore {
  seedPath(stateRoot: string, launchId: string): string | undefined;
  createSeed(stateRoot: string, storage: NativeClaudeAttachStorageOptions): Promise<NativeClaudeAttachSeedCreateResult>;
  /**
   * Publish one route. `fence` is passed ONLY for a marked attempt's initial
   * publication (every later hosted republication omits it). A store handed a
   * fence must evaluate it inside its serialized write, immediately before each
   * storage mutation (the store directory, the staging entry, the body write,
   * and the commit), must not mutate after any verdict other than `true`, and
   * must recheck what it verified without running caller code after each
   * verdict; the production store does so through
   * `writeNativeClaudeAttachRouteWithPublicationFence`, which honors the fence
   * only by claiming this launcher's private registration of exactly this
   * initial write (see {@link claimInitialWindowsRouteFence}).
   * The launcher still checks the same fence before calling and refuses the
   * attempt whenever any evaluation refused, whatever the store answers.
   * `expectSlot` is passed ONLY for a saved-slot resume's stored write (see
   * {@link NativeCliWindowsClaudeSlotCheck}).
   */
  writeRoute(
    stateRoot: string,
    seed: NativeClaudeAttachSeed,
    input: NativeClaudeAttachRouteInput,
    storage: NativeClaudeAttachStorageOptions,
    fence?: NativeClaudeAttachPublicationFence,
    expectSlot?: NativeCliWindowsClaudeSlotCheck,
  ): Promise<NativeClaudeAttachRouteWriteResult>;
  /**
   * PREREQUISITE (store-owned abort): release ONE refused (or, through the
   * descriptor's staging lifecycle, pre-spawn aborted) attempt's durable
   * records — exactly this seed, and the route at its sibling path only while it
   * is still verified as bound to this very seed — under the store's own
   * identity fences, never by a derived pathname unlink. Resolves `"released"`
   * only when nothing of this attempt remains. The attach-route store does not
   * export such an operation yet, so the production store below leaves it
   * absent and a launcher with the Windows option is refused at construction
   * until the store provides it (a seed this launcher could not release is never
   * created).
   */
  abortLaunch?(
    stateRoot: string,
    seed: NativeClaudeAttachSeed,
    storage: NativeClaudeAttachStorageOptions,
  ): Promise<"released" | "retained">;
  /**
   * The saved Windows slot of a daemon-restore launcher (see
   * `NativeCliLauncherOptions.claudeDaemonRestore`): the store's own typed seed
   * and seed-bound route reads for one exact saved `launchId`, with the Windows
   * permission policy as the storage opt-in. A seam without them refuses every
   * saved-slot reopen (typed unavailable) instead of trusting anything else.
   */
  readSeed?(stateRoot: string, launchId: string, storage: NativeClaudeAttachStorageOptions): Promise<NativeClaudeAttachSeedReadResult>;
  readRoute?(stateRoot: string, launchId: string, storage: NativeClaudeAttachStorageOptions): Promise<NativeClaudeAttachRouteReadResult>;
  /**
   * The store's candidate-preserving republication
   * (`rearmNativeClaudeAttachRoutePreservingWindowsDaemonInbox`): the attached
   * saved-slot rearm and every later republication of a daemon-restore Windows
   * route that carries no new candidate. A seam without it refuses the attached
   * rearm and republishes candidate-free through `writeRoute`. `expectSlot` is
   * passed ONLY for the attached saved-slot rearm.
   */
  rearmRoute?(
    stateRoot: string,
    seed: NativeClaudeAttachSeed,
    input: NativeClaudeAttachRouteInput,
    storage: NativeClaudeAttachStorageOptions,
    expectSlot?: NativeCliWindowsClaudeSlotCheck,
  ): Promise<NativeClaudeAttachRouteRearmResult>;
}

/**
 * A saved-slot restore write's in-turn identity check. The store runs it inside
 * its serialized publication, after it has loaded the prior route and before it
 * stages anything (the production store passes it as the publication's
 * `beforeStaging` step, whose loaded target the commit then requires unchanged).
 * It re-reads the exact workspace, slot, and UUID under the original seed and
 * throws on any mismatch, or when route metadata the prepared write relied on
 * (such as the logical owner) has changed since, so a route an earlier queued
 * publication rebound to another UUID or updated for the same UUID is never
 * replaced: the write refuses and nothing is staged.
 */
export type NativeCliWindowsClaudeSlotCheck = () => Promise<void>;

/** A saved launch id's final stopped-slot confirmation: the slot's latest owner and its write's in-turn check. */
interface WindowsSavedSlotConfirmation {
  readonly ownerConversationId?: string;
  readonly expectSlot: NativeCliWindowsClaudeSlotCheck;
}

/**
 * #912 Windows: the marked launcher's private registrations of each initial
 * route write's fence, keyed by that exact fence and bound to the exact state
 * root, seed object, and route input object of that one write. Only the marked
 * hosted route registers here (right before its initial store call, removed
 * again when the call settles); nothing else can add an entry.
 */
const initialWindowsRouteFences = new WeakMap<NativeClaudeAttachPublicationFence, {
  readonly stateRoot: string;
  readonly seed: NativeClaudeAttachSeed;
  readonly input: NativeClaudeAttachRouteInput;
}>();

/**
 * #912 Windows: claim, ONCE, the fence this launcher registered for exactly
 * this initial write. Answers the fence only when `fence` is that registered
 * callable and `stateRoot`, `seed`, and `input` are the very values it was
 * registered with, and then consumes that registration.
 * Anything else answers `undefined` without invoking `fence`. The attach-route
 * store calls this from its fenced write, so a caller-chosen callback can never
 * be activated inside the store.
 */
export function claimInitialWindowsRouteFence(
  fence: unknown, stateRoot: string, seed: NativeClaudeAttachSeed, input: NativeClaudeAttachRouteInput,
): NativeClaudeAttachPublicationFence | undefined {
  if (typeof fence !== "function") return undefined;
  const callable = fence as NativeClaudeAttachPublicationFence;
  const write = initialWindowsRouteFences.get(callable);
  if (write === undefined || write.stateRoot !== stateRoot || write.seed !== seed || write.input !== input) return undefined;
  initialWindowsRouteFences.delete(callable);
  return callable;
}

/**
 * Production store writes: the store's own exports. Only the initial marked
 * publication carries a fence, and it goes through the store's fenced write;
 * every other publication is the ordinary one. The only publication hook ever
 * passed is a saved-slot restore write's exact-slot check, as `beforeStaging`.
 */
const WINDOWS_CLAUDE_ATTACH_ROUTE_STORE: NativeCliWindowsClaudeAttachRouteStore = Object.freeze({
  seedPath: (stateRoot: string, launchId: string) => nativeClaudeAttachSeedPath(stateRoot, launchId),
  createSeed: (stateRoot: string, storage: NativeClaudeAttachStorageOptions) => createNativeClaudeAttachSeed(stateRoot, {}, storage),
  writeRoute: (stateRoot: string, seed: NativeClaudeAttachSeed, input: NativeClaudeAttachRouteInput,
    storage: NativeClaudeAttachStorageOptions, fence?: NativeClaudeAttachPublicationFence,
    expectSlot?: NativeCliWindowsClaudeSlotCheck) => {
    const hooks = expectSlot === undefined ? {} : { beforeStaging: expectSlot };
    return fence === undefined
      ? writeNativeClaudeAttachRoute(stateRoot, seed, input, hooks, storage)
      : writeNativeClaudeAttachRouteWithPublicationFence(stateRoot, seed, input, fence, hooks, storage);
  },
  readSeed: (stateRoot: string, launchId: string, storage: NativeClaudeAttachStorageOptions) =>
    readNativeClaudeAttachSeed(stateRoot, launchId, {}, storage),
  readRoute: (stateRoot: string, launchId: string, storage: NativeClaudeAttachStorageOptions) =>
    readNativeClaudeAttachRouteForLaunch(stateRoot, launchId, {}, storage),
  rearmRoute: (stateRoot: string, seed: NativeClaudeAttachSeed, input: NativeClaudeAttachRouteInput,
    storage: NativeClaudeAttachStorageOptions, expectSlot?: NativeCliWindowsClaudeSlotCheck) =>
    rearmNativeClaudeAttachRoutePreservingWindowsDaemonInbox(stateRoot, seed, input,
      expectSlot === undefined ? {} : { beforeStaging: expectSlot }, storage),
});

/**
 * #911/#912 Windows: the hosted route every daemon-restore Windows route answers
 * (fresh, attached saved slot, and resumed saved slot). `windowsManaged` lets the
 * manager tell an ordinary owned Windows route from every other route;
 * `windowsDaemonInbox` is the exact stored candidate of an ATTACHED saved slot
 * for its own provider UUID (lexical only: never a process, peer, or readiness
 * proof); `publish` accepts the manager's freshly authenticated candidate as its
 * optional fifth argument. Structural, so it stays assignable to
 * {@link NativeClaudeHostedRoute} with or without those shared typings.
 */
type WindowsManagedHostedRoute = NativeClaudeHostedRoute & {
  readonly windowsManaged: true;
  readonly windowsDaemonInbox?: NativeClaudeAttachWindowsDaemonInbox;
  readonly publish: (conversationId: string, transcriptPath?: string,
    inbox?: { readonly socketPath: string; readonly hookToken: string }, ownerConversationId?: string,
    windowsDaemonInbox?: NativeClaudeAttachWindowsDaemonInbox) => Promise<boolean>;
};

/** An own-data copy of exactly the three candidate fields, or `undefined` for anything else. */
function copyWindowsDaemonInboxCandidate(value: unknown): NativeClaudeAttachWindowsDaemonInbox | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const read = (key: string): unknown => {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return descriptor !== undefined && "value" in descriptor ? descriptor.value : undefined;
  };
  const sessionId = read("sessionId");
  const endpoint = read("endpoint");
  const hookToken = read("hookToken");
  if (typeof sessionId !== "string" || typeof endpoint !== "string" || typeof hookToken !== "string") return undefined;
  return { sessionId, endpoint, hookToken };
}

/**
 * The Windows build floor of a marked launch: the 2.1.336 build on which a
 * hosted Windows provider was observed to reproduce generated command argv (the
 * route carrier's channel) into the child it forks. It is the same observed
 * floor the Windows borrowed inbox and daemon inventory already pin.
 */
const WINDOWS_CLAUDE_ATTACH_ROUTE_MIN_CLI_VERSION = CLAUDE_WINDOWS_BORROWED_INBOX_MIN_CLI_VERSION;

/**
 * #912 Windows: the private, frozen base argv of every marked launch (the plain
 * default Claude target carries no configured args). Marked preparations are
 * handed it, and the descriptor is composed from it, so no array a preparation
 * could retain and mutate ever reaches the descriptor.
 */
const MARKED_WINDOWS_BASE_ARGV: readonly string[] = Object.freeze([]);

/** One fixed refusal of a marked Windows attempt; it never carries a path, id, or credential. */
function refuseWindowsAttachRoute(reason: string): Error {
  return refuse(`the marked Windows Claude attach-route launch is refused rather than started unmarked: ${reason}`);
}

/**
 * One fixed refusal of a fresh Windows managed route (`claudeDaemonRestore`);
 * `reason` is always a fixed phrase, never a path, id, or credential.
 */
function refuseFreshWindowsClaudeRoute(reason: string): Error {
  return refuse(`the managed Windows Claude attach route could not be established, so this fresh launch is refused rather than started without it: ${reason}`);
}

/**
 * The one refusal of a daemon-restore Windows managed route: a FRESH launch keeps
 * its fixed redacted diagnostic; an exact saved-slot resume (validation, lane
 * checks, initial publication) reaches the owner as the typed
 * `managed-route-unavailable` restore failure, never a generic error.
 */
function refuseWindowsManagedClaudeRoute(resumeConversationId: string | undefined, reason: string): Error {
  return resumeConversationId === undefined
    ? refuseFreshWindowsClaudeRoute(reason)
    : new NativeClaudeDaemonRestoreError("managed-route-unavailable");
}

/** The canonical file of a direct native Windows Claude image (never a `.cmd`/`.bat` shim). */
const WINDOWS_DIRECT_NATIVE_IMAGE = /\.exe$/iu;

/**
 * #912 Windows: the staging lifecycle a SUCCESSFUL marked descriptor carries
 * (and only a marked one). The launcher has published the initial route for
 * the saved seed; who releases it next depends on whether a child ever comes
 * to own it. The lane leases (`nativeHook`, `nativeReview`, `nativeMcp`) are NOT
 * part of this lifecycle: their release stays the caller's separate obligation,
 * exactly as for every other descriptor.
 *
 * - `abort()` is the PRE-SPAWN abort: the same internal rollback a refused
 *   attempt runs, one store-owned abort (`abortLaunch`) of exactly the saved
 *   seed and the route still bound to it. It is idempotent: concurrent and
 *   repeated calls share one store call and its one answer (`"released"` only
 *   when the store reports nothing of the attempt remains; `"retained"`
 *   otherwise, never retried here). The store is called only after every route
 *   write the hosted route accepted before the abort has settled; none is
 *   accepted afterwards. After `commit()` it resolves `"committed"`
 *   without any store call. Once an abort has started the descriptor is dead:
 *   it must not be spawned, `commit()` returns false, and the hosted route
 *   publishes nothing more.
 * - `commit()` is the irreversible handoff once the child owns the route: it
 *   disarms `abort()` for good and returns true (also when repeated). It
 *   returns false — and the descriptor must not be used — when an abort has
 *   already started.
 *
 * FUTURE HOST OBLIGATION (documented at this boundary only; no production host
 * constructs the Windows option today, and the default store's missing owned
 * abort keeps it refused at construction): a host that discards a marked
 * descriptor without spawning it, receives it late (after the request it
 * answered was cancelled or superseded), or fails its own final pre-spawn
 * image check or final dispatch verification of the lane proofs (see
 * NativeCliWindowsClaudeAttachRouteOption) with the child CONFIRMED never
 * created must call `abort()` and,
 * separately, release the lane leases. A spawn that was attempted but whose
 * outcome is unconfirmed is NOT a pre-spawn state: the child may already own
 * the route, so `abort()` is not a safe rollback there. A confirmed child
 * calls for `commit()`.
 *
 * A host with no supported marked consumer (every host today, the session-host
 * instance manager included) discharges the discard obligation only through
 * {@link fenceUnsupportedWindowsMarkedDescriptor}, which classifies the answer
 * before any use and requests this `abort()` only for the exact genuine
 * descriptor of the exact request it sent.
 */
export interface NativeCliWindowsClaudeAttachRouteStaging {
  abort(): Promise<"released" | "retained" | "committed">;
  commit(): boolean;
}

/** The descriptor field that marks a #912 Windows marked descriptor (looked up by name only, never through a getter or a proxy trap). */
const WINDOWS_MARKED_DESCRIPTOR_FIELD = "windowsClaudeAttachRouteStaging";

/**
 * #912 Windows: the lane outcomes a genuine marked descriptor was composed
 * with, captured by the launcher itself at return (frozen objects it built,
 * each with its frozen handed-off lease), never read back from the descriptor.
 */
export interface NativeCliWindowsMarkedLaneOutcomes {
  readonly nativeHook?: NativeHookLaunchOutcome;
  readonly nativeMcp?: NativeMcpLaunchOutcome;
  readonly nativeReview?: NativeReviewHookLaunchOutcome;
}

/**
 * #912 Windows: the private brand of every descriptor the GENUINE marked
 * launcher returned, keyed by that exact descriptor object and bound to the
 * exact original request object it answered, the pre-spawn abort captured
 * from its own staging lifecycle, and its captured lane outcomes (never a
 * property read back from the descriptor). Only the marked return path below
 * adds an entry; nothing else can, and nothing outside this module can read
 * one.
 */
const genuineWindowsMarkedDescriptors = new WeakMap<object, {
  readonly request: object;
  readonly abort: () => Promise<"released" | "retained" | "committed">;
  /** The launch attempt's private handoff state, read synchronously: true once `commit()` recorded that a child owns the route. */
  readonly isCommitted: () => boolean;
  readonly lanes: NativeCliWindowsMarkedLaneOutcomes;
  /** Latched by the first authenticated fence: the brand stays (a later fence still refuses), nothing is handed out or requested again. */
  requested: boolean;
}>();

/**
 * The closed classification of one provider answer (see
 * {@link fenceUnsupportedWindowsMarkedDescriptor}).
 *
 * - `unmarked`: no genuine brand, and no marker field anywhere on the object or
 *   its prototype chain, established without running any foreign code.
 * - `opaque`: no genuine brand, and marker presence cannot be established
 *   without consulting a proxy (the object or one of its prototypes is one).
 * - `unauthenticated`: a marker is present (or the genuine object is answered
 *   for another request, was already fenced, or was already committed to a
 *   child by its staging handoff), with no abort or cleanup authority.
 * - `authentic`: exactly the genuine object, for exactly the request object it
 *   answered, uncommitted and fenced for the first time. Its one pre-spawn abort has been
 *   requested, and `lanes` are the launcher's own captured lane outcomes.
 */
export type NativeCliWindowsMarkedDescriptorFence =
  | { readonly fence: "unmarked" }
  | { readonly fence: "opaque" }
  | { readonly fence: "unauthenticated" }
  | { readonly fence: "authentic"; readonly lanes: NativeCliWindowsMarkedLaneOutcomes };

const UNMARKED_FENCE: NativeCliWindowsMarkedDescriptorFence = Object.freeze({ fence: "unmarked" });
const OPAQUE_FENCE: NativeCliWindowsMarkedDescriptorFence = Object.freeze({ fence: "opaque" });
const UNAUTHENTICATED_FENCE: NativeCliWindowsMarkedDescriptorFence = Object.freeze({ fence: "unauthenticated" });

/**
 * #911/#912 Windows: the fence a host that has NO supported consumer for a
 * marked Windows descriptor applies to every provider answer FIRST, before it
 * reads anything from the answer: before lease adoption, its own validation,
 * any spawn, custody, an owned backend, or a saved-route association.
 *
 * It never runs foreign code. The genuine brand is an identity lookup; the
 * marker is then looked up as an own property on the object and each of its
 * prototypes in turn (a property descriptor read, which invokes no getter on
 * an ordinary or exotic non-proxy object), stopping as `opaque` at the first
 * proxy met, whose traps are never consulted.
 *
 * The caller decides what an `opaque` answer means on its own platform: a
 * Windows host must refuse it like `unauthenticated` (a proxy can hide a
 * marker), while the ordinary POSIX path stays unchanged. `unmarked` keeps the
 * existing path. Every other answer is a pre-spawn refusal: no process is ever
 * started from it (not even unmarked).
 *
 * Calling this is the caller's confirmation that, on any refusal, NO child was
 * or will be created from `descriptor`. On that confirmation, and only for the
 * `authentic` answer, it has requested the genuine descriptor's one pre-spawn
 * abort (the documented confirmed-never-created obligation of
 * {@link NativeCliWindowsClaudeAttachRouteStaging}): once, through the abort
 * captured at return, never retried, and its settlement contained so nothing
 * waits on it. Only that answer carries lane outcomes, and they are the
 * launcher's own captured ones: an unauthenticated or opaque answer's lane
 * properties must not be read or adopted. A genuine descriptor whose staging
 * handoff already committed (its launch attempt's private state, read
 * synchronously) is `unauthenticated` too: a child may own its route and read
 * its lane artifacts, so neither an abort nor its leases are handed out. A
 * copied or structurally rebuilt
 * descriptor, a genuine descriptor answered for a different or reissued
 * request object, a proxy, or a marker supplied through an accessor gets no
 * abort and no lanes; no supplied `abort`, `commit`, cleanup, or getter is
 * ever invoked here. A copy that strips every marker cannot be told apart from
 * an unmarked descriptor; only the genuine object's identity is recognized
 * after its marker was removed.
 */
export function fenceUnsupportedWindowsMarkedDescriptor(descriptor: unknown, request: unknown): NativeCliWindowsMarkedDescriptorFence {
  if (descriptor === null || (typeof descriptor !== "object" && typeof descriptor !== "function")) return UNMARKED_FENCE;
  const genuine = genuineWindowsMarkedDescriptors.get(descriptor);
  if (genuine !== undefined) {
    if (genuine.requested || request === null || typeof request !== "object" || genuine.request !== request
      || genuine.isCommitted()) {
      return UNAUTHENTICATED_FENCE;
    }
    // One authenticated answer per genuine descriptor. The brand itself is kept,
    // so the same object stays refused even after its marker is stripped.
    genuine.requested = true;
    try {
      void genuine.abort().catch(() => undefined);
    } catch {
      // The captured abort never throws; a refusal stays a refusal regardless.
    }
    return Object.freeze({ fence: "authentic" as const, lanes: genuine.lanes });
  }
  try {
    for (let current: object | null = descriptor; current !== null; current = Reflect.getPrototypeOf(current)) {
      if (utilTypes.isProxy(current)) return OPAQUE_FENCE;
      if (Reflect.getOwnPropertyDescriptor(current, WINDOWS_MARKED_DESCRIPTOR_FIELD) !== undefined) return UNAUTHENTICATED_FENCE;
    }
  } catch {
    return UNAUTHENTICATED_FENCE;
  }
  return UNMARKED_FENCE;
}

/**
 * #912 Windows: one lease a marked attempt acquired, with the cleanup callable
 * captured ONCE at acquisition for rollback of an unproved lane. A proved lane
 * is released only through its authenticated lease record.
 */
interface WindowsMarkedLease {
  readonly lease: object;
  readonly cleanup: (this: object) => unknown;
  /**
   * The lease's artifact root, read once at acquisition: a string or null, or
   * `undefined` when it was neither (or its read threw). An `undefined` root
   * makes the lane unmarked; the captured cleanup still releases it.
   */
  readonly root: string | null | undefined;
}

/**
 * #912 Windows: the lease a successful marked descriptor hands its caller in
 * place of the preparation's live lease: the exact proved root and a cleanup
 * operation that releases the registered lease and reports its retention.
 */
type NativeHookArtifactCleanupResult = Awaited<ReturnType<Extract<NativeHookLaunchOutcome, { observation: "prepared" }>["lease"]["cleanup"]>>;
type NativeReviewHookArtifactCleanupResult = Awaited<ReturnType<Extract<NativeReviewHookLaunchOutcome, { review: "prepared" }>["lease"]["cleanup"]>>;
type NativeMcpArtifactCleanupResult = Awaited<ReturnType<Extract<NativeMcpLaunchOutcome, { mcp: "prepared" }>["lease"]["cleanup"]>>;

function handOffWindowsMarkedLease<Result>(
  proved: WindowsMarkedProof,
): { readonly root: string; cleanup(): Promise<Result> } {
  return Object.freeze({
    root: proved.root,
    cleanup: async (): Promise<Result> => windowsMarkedCleanupFromReceipt(proved, releaseVerifiedWindowsLease(proved)) as Result,
  });
}

/** The exact registered lease's release receipt; never invokes an untrusted callback or method. */
function releaseVerifiedWindowsLease(proved: WindowsMarkedProof): object | undefined {
  try {
    const receipt = releaseWindowsLaunchArtifactProofLease(proved.proof, proved.lease);
    return plainObject(receipt);
  } catch {
    return undefined;
  }
}

/** A dense frozen copy of an own-data string array (no proxy, no accessor), or `undefined`. Never throws. */
function ownStringArray(value: unknown): readonly string[] | undefined {
  return snapshotLaneArgv(value);
}

/**
 * The cleanup result one verified lease's release receipt implies, in the
 * lane's own shape (the shape its producer reports): the observer and review
 * lanes report `removed` and every not-absent entry as `preserved`, with the
 * receipt itself; the relay reports nothing `removed`, confirmed-missing
 * entries as `absent`, and everything else as `preserved`. Without a usable
 * receipt the whole lease directory is preserved. Never throws.
 */
function windowsMarkedCleanupFromReceipt(proved: WindowsMarkedProof, receipt: object | undefined): object {
  const root = proved.root;
  const absolute = (entry: string): string => (entry === "." ? root : windowsPath.join(root, entry));
  const entries: { readonly entry: string; readonly absent: boolean }[] = [];
  let removed: readonly string[] = [];
  let usable = receipt !== undefined;
  try {
    const listed: unknown = ownDataValue(receipt, "entries");
    const named = ownStringArray(ownDataValue(receipt, "removed"));
    if (!Array.isArray(listed) || utilTypes.isProxy(listed) || named === undefined) usable = false;
    else {
      removed = named;
      for (let index = 0; index < listed.length && usable; index += 1) {
        const item = ownDataValue(listed, String(index));
        const entry = ownDataValue(item, "entry");
        const state = ownDataValue(item, "state");
        if (typeof entry !== "string" || typeof state !== "string") usable = false;
        else entries.push({ entry, absent: state === "absent" });
      }
    }
  } catch {
    usable = false;
  }
  if (proved.lane === "native-mcp-config") {
    if (!usable) return Object.freeze({ removed: Object.freeze([]), absent: Object.freeze([]), preserved: Object.freeze([root]) });
    return Object.freeze({
      removed: Object.freeze([]),
      absent: Object.freeze(entries.filter((item) => item.absent).map((item) => absolute(item.entry))),
      preserved: Object.freeze(entries.filter((item) => !item.absent).map((item) => absolute(item.entry))),
    });
  }
  if (!usable) return Object.freeze({ removed: Object.freeze([]), preserved: Object.freeze([root]) });
  return Object.freeze({
    removed: Object.freeze(removed.map(absolute)),
    preserved: Object.freeze(entries.filter((item) => !item.absent).map((item) => absolute(item.entry))),
    windowsProtectedArtifactReceipt: receipt,
  });
}

/**
 * #912 Windows: the private rollback record of ONE launch attempt. It only ever
 * fills for a marked attempt; for every other launch it stays empty and its
 * rollback is a no-op.
 */
interface WindowsMarkedAttempt {
  /** The durable seed this attempt created; recorded once, never cleared. */
  seed?: { readonly stateRoot: string; readonly seed: NativeClaudeAttachSeed };
  /** Every lane lease this marked attempt acquired, in acquisition order, deduplicated by identity. */
  readonly leases: WindowsMarkedLease[];
  /** Leases already released by the rollback, so each is released once. */
  readonly released: WeakSet<object>;
  /**
   * The VERIFIED opaque lane leases (one per proved lane), so the rollback
   * releases each exact lease itself, not only through the lane cleanup.
   */
  readonly verified: WindowsMarkedProof[];
  /** The one store-owned abort of `seed`, latched before the store is called (shared by every caller). */
  abort?: Promise<"released" | "retained">;
  /** Set by the staging handoff: the child owns the route, so no abort may run. */
  committed: boolean;
  /** Route writes accepted before any abort latch; the store abort waits for all of them. */
  readonly pendingRouteWrites: Set<Promise<boolean>>;
}

function newWindowsMarkedAttempt(): WindowsMarkedAttempt {
  return { leases: [], released: new WeakSet<object>(), verified: [], committed: false, pendingRouteWrites: new Set<Promise<boolean>>() };
}

/**
 * The environment ONE marked Windows preparation is handed: a fresh shallow copy
 * of the child environment's string entries, so nothing a lane writes into it —
 * during preparation or later through a retained reference — ever reaches the
 * child or another lane. The marked route is the lanes' only credential source;
 * their own environment outcome is validated separately and never applied.
 */
function isolatedMarkedPreparationEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
}

/**
 * Capture the lease of an untrusted lane outcome and its callable cleanup, each
 * read exactly once; `undefined` when there is no object lease with a callable
 * cleanup (or a read throws). Never throws.
 */
function captureWindowsMarkedLease(outcome: unknown): WindowsMarkedLease | undefined {
  try {
    if (outcome === null || typeof outcome !== "object") return undefined;
    const lease: unknown = (outcome as { lease?: unknown }).lease;
    if (lease === null || typeof lease !== "object") return undefined;
    const cleanup: unknown = (lease as { cleanup?: unknown }).cleanup;
    if (typeof cleanup !== "function") return undefined;
    // The root is read after the cleanup, in its own guard, so a root that cannot
    // be read never costs the attempt the callable it needs for rollback.
    let root: string | null | undefined;
    try {
      const value = ownDataValue(lease, "root");
      root = typeof value === "string" || value === null ? value : undefined;
    } catch {
      root = undefined;
    }
    return Object.freeze({ lease, cleanup: cleanup as (this: object) => unknown, root });
  } catch {
    return undefined;
  }
}

/**
 * Release one captured marked lease at most once per attempt, through the
 * callable captured at acquisition. A cleanup that throws or rejects is
 * contained: it cannot stop the rest of a rollback.
 */
async function releaseWindowsMarkedLease(released: WeakSet<object>, owned: WindowsMarkedLease): Promise<void> {
  if (released.has(owned.lease)) return;
  released.add(owned.lease);
  try {
    await Reflect.apply(owned.cleanup, owned.lease, []);
  } catch {
    // Best effort: the lease keeps whatever it could not remove under its own protection.
  }
}

/**
 * An EMPTY plain environment record: a non-array object whose prototype is
 * exactly `Object.prototype` or `null` (never a `Map`, a class instance, or an
 * object inheriting marker properties) and that has no own property at all,
 * symbols included. Never throws.
 */
function isEmptyLaneEnvironment(value: unknown): boolean {
  try {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
    const prototype: unknown = Object.getPrototypeOf(value);
    return (prototype === Object.prototype || prototype === null) && Reflect.ownKeys(value).length === 0;
  } catch {
    return false;
  }
}

/**
 * A dense, frozen snapshot of an untrusted argv fragment: a real, non-proxy
 * array whose every index is an own DATA property holding a string, each read
 * exactly once through its descriptor (an accessor is never invoked).
 * `undefined` for a proxy, a sparse array, an accessor or non-string entry, or
 * a read that throws. Never throws.
 */
function snapshotLaneArgv(value: unknown): readonly string[] | undefined {
  try {
    if (!Array.isArray(value) || utilTypes.isProxy(value)) return undefined;
    const length = value.length;
    const copy: string[] = [];
    for (let index = 0; index < length; index += 1) {
      const descriptor = Object.getOwnPropertyDescriptor(value, index);
      if (descriptor === undefined || !Object.hasOwn(descriptor, "value")) return undefined;
      const entry: unknown = descriptor.value;
      if (typeof entry !== "string") return undefined;
      copy.push(entry);
    }
    return Object.freeze(copy);
  } catch {
    return undefined;
  }
}

/** A non-empty option operand with no control character. */
function isLaneOperand(value: string): boolean {
  return value.length > 0 && !containsControlCharacter(value);
}

/**
 * The one argv shape each marked Claude lane route stages: `--settings <file>`
 * or `--plugin-dir <dir>` (a separate non-empty operand), or the MCP relay's
 * single `--mcp-config=<file>` token (a non-empty attached operand).
 */
function isMarkedWindowsLaneArgv(route: string, argv: readonly string[]): boolean {
  if (route === "claude-settings-file" || route === "claude-plugin-dir") {
    return argv.length === 2 && argv[0] === (route === "claude-settings-file" ? "--settings" : "--plugin-dir")
      && isLaneOperand(argv[1]!);
  }
  if (route === "claude-mcp-config") {
    const prefix = `${CLAUDE_MCP_CONFIG_OPTION}=`;
    return argv.length === 1 && argv[0]!.startsWith(prefix) && isLaneOperand(argv[0]!.slice(prefix.length));
  }
  return false;
}

/**
 * #912 Windows: ONE marked lane's proved Windows launch artifact, recorded
 * once at its lane check and frozen: the exact lease object and opaque proof
 * the preparation handed back, the lease lane, and the validated argv
 * snapshot the proof verified for (and the descriptor is composed from).
 * Every later check re-verifies from this record; nothing is re-read from the
 * outcome, and no earlier verdict is reused.
 */
interface WindowsMarkedProof {
  readonly lane: WindowsLaunchArtifactLane;
  readonly lease: WindowsLaunchArtifactLease;
  readonly proof: WindowsLaunchArtifactProof;
  readonly operand: readonly string[];
  /** The lease directory (directly under the state root) holding the proved artifact. */
  readonly root: string;
  /** The acquisition record whose own-data root matched the proved operand. */
  readonly owned: WindowsMarkedLease;
}

/**
 * The value of one OWN DATA property of a non-proxy object: `undefined` for a
 * proxy, a missing or inherited property, or an accessor (which is never
 * invoked). Never throws.
 */
function ownDataValue(holder: unknown, key: string): unknown {
  try {
    if (holder === null || typeof holder !== "object" || utilTypes.isProxy(holder)) return undefined;
    const descriptor = Object.getOwnPropertyDescriptor(holder, key);
    return descriptor !== undefined && Object.hasOwn(descriptor, "value") ? descriptor.value : undefined;
  } catch {
    return undefined;
  }
}

/** A non-proxy object, or `undefined`. Never throws. */
function plainObject(value: unknown): object | undefined {
  return value !== null && typeof value === "object" && !utilTypes.isProxy(value) ? value : undefined;
}

/**
 * Verify one marked lane proof, freshly, for exactly `lane`, `stateRoot`, and
 * `operand`, through the lease module's own `verifyWindowsLaunchArtifactProof`
 * (always that verifier; there is no substitute). The expectation is a frozen
 * object with a fresh frozen copy of the operand, so nothing can alter what a
 * later check compares. Only an answer whose own data `ok` is exactly `true`
 * proves. Never throws.
 */
function verifyWindowsMarkedProof(
  record: Pick<WindowsMarkedProof, "lane" | "operand"> & { readonly lease: object; readonly proof: object },
  stateRoot: string,
): boolean {
  try {
    const answer: unknown = verifyWindowsLaunchArtifactProof(record.proof, Object.freeze({
      lease: record.lease as WindowsLaunchArtifactLease,
      lane: record.lane,
      stateRoot,
      operand: Object.freeze([...record.operand]),
    }));
    return ownDataValue(answer, "ok") === true;
  } catch {
    return false;
  }
}

/** The one artifact path a marked lane's validated argv names (its separate or attached operand). */
function markedWindowsLaneArtifactPath(operand: readonly string[]): string | undefined {
  if (operand.length === 2) return operand[1];
  const prefix = `${CLAUDE_MCP_CONFIG_OPTION}=`;
  return operand.length === 1 && operand[0]!.startsWith(prefix) ? operand[0]!.slice(prefix.length) : undefined;
}

/**
 * Prove one marked lane's protected artifact: the outcome's own data
 * `windowsProtectedArtifact` must hold own data `lease` and `proof` objects
 * (no proxy, no accessor is ever invoked), and the proof must verify for the
 * lane, `stateRoot`, and the validated argv snapshot `operand`. The captured
 * cleanup lease's root (read once at acquisition) must then correspond
 * exactly: it is the directory directly under `stateRoot`, named as a lease
 * directory, that directly holds the proved artifact path. Returns the frozen
 * record every later re-verification uses, or `undefined`. Never throws.
 *
 * Cleanup authority is bound to the exact proof/lease pair, not the root
 * string or any callable supplied by the lane. Outcomes refused before proof
 * admission retain their existing captured cleanup where available.
 */
function proveWindowsMarkedArtifact(
  outcome: object,
  lane: WindowsLaunchArtifactLane,
  stateRoot: string,
  operand: readonly string[],
  owned: WindowsMarkedLease,
): WindowsMarkedProof | undefined {
  try {
    const held = plainObject(ownDataValue(outcome, "windowsProtectedArtifact"));
    const lease = plainObject(ownDataValue(held, "lease"));
    const proof = plainObject(ownDataValue(held, "proof"));
    if (lease === undefined || proof === undefined) return undefined;
    const frozenOperand = Object.freeze([...operand]);
    if (!verifyWindowsMarkedProof({ lane, lease, proof, operand: frozenOperand }, stateRoot)) return undefined;
    // The proved operand is the lease's own (the verifier compared it), so its
    // artifact path names the lease directory the captured cleanup must own.
    const artifactPath = markedWindowsLaneArtifactPath(frozenOperand);
    const root = owned.root;
    if (artifactPath === undefined || typeof root !== "string" || windowsPath.dirname(artifactPath) !== root
      || windowsPath.dirname(root) !== stateRoot || !windowsPath.basename(root).startsWith(WINDOWS_LAUNCH_ARTIFACT_LEASE_PREFIX)
      || windowsPath.join(stateRoot, windowsPath.basename(root)) !== root) {
      return undefined;
    }
    return Object.freeze({
      lane,
      lease: lease as WindowsLaunchArtifactLease,
      proof: proof as WindowsLaunchArtifactProof,
      operand: frozenOperand,
      root,
      owned,
    });
  } catch {
    return undefined;
  }
}

/**
 * The marked observer's or review lane's outcome checks, run BEFORE anything of
 * the outcome reaches the child: a prepared Claude outcome on an allowed route,
 * with that route's exact argv shape, an acquired lease (`lease`, captured at
 * acquisition), and an EMPTY environment (the route is the lane's only
 * credential source). Returns the validated dense argv SNAPSHOT the launch
 * composes from, with the lane's frozen proof record; `"unmarked"` on any
 * shortfall; or `"unproved"` for an otherwise marked outcome whose Windows
 * launch-artifact lease proof does not verify for `lane`, `stateRoot`, and
 * that snapshot (see {@link proveWindowsMarkedArtifact}). Never throws.
 */
function checkMarkedWindowsLane(
  outcome: unknown,
  kind: "observation" | "review",
  routes: readonly string[],
  lane: WindowsLaunchArtifactLane,
  stateRoot: string,
  lease: WindowsMarkedLease | undefined,
): {
  readonly args: readonly string[]; readonly route: string; readonly claudeStatusLinePrepared: boolean;
  readonly proof: WindowsMarkedProof;
} | "unmarked" | "unproved" {
  try {
    if (outcome === null || typeof outcome !== "object" || lease === undefined || lease.root === undefined) return "unmarked";
    const fields = outcome as {
      observation?: unknown; review?: unknown; backend?: unknown; route?: unknown; args?: unknown;
      environment?: unknown; claudeStatusLinePrepared?: unknown;
    };
    if (fields[kind] !== "prepared" || fields.backend !== "claude") return "unmarked";
    const route: unknown = fields.route;
    if (typeof route !== "string" || !routes.includes(route)) return "unmarked";
    // Own data only: an accessor-backed `args` is never invoked.
    const args = snapshotLaneArgv(ownDataValue(outcome, "args"));
    if (args === undefined || !isMarkedWindowsLaneArgv(route, args) || !isEmptyLaneEnvironment(fields.environment)) {
      return "unmarked";
    }
    const claudeStatusLinePrepared = kind === "observation" && fields.claudeStatusLinePrepared === true;
    const proof = proveWindowsMarkedArtifact(outcome, lane, stateRoot, args, lease);
    if (proof === undefined) return "unproved";
    return { args: proof.operand, route, claudeStatusLinePrepared, proof };
  } catch {
    return "unmarked";
  }
}

/**
 * The marked MCP relay's outcome check: exactly the route-only Claude TUI
 * definition (`claude-mcp-config` placed `claude-tui`) under the requested
 * server name, with its one `--mcp-config=<file>` token and an acquired lease
 * (`lease`, captured at acquisition) that reports NO `bootstrapFile` (a
 * route-only preparation writes no inline credential record). Returns the
 * validated dense argv SNAPSHOT the launch composes from, with the lane's
 * frozen proof record; `undefined` on any shortfall; or `"unproved"` when the
 * `native-mcp-config` lease proof does not verify for `stateRoot` and that
 * snapshot (see {@link proveWindowsMarkedArtifact}). Never throws.
 */
function checkMarkedWindowsMcp(
  outcome: unknown,
  serverName: string,
  stateRoot: string,
  lease: WindowsMarkedLease | undefined,
): { readonly args: readonly string[]; readonly proof: WindowsMarkedProof } | "unproved" | undefined {
  try {
    // A relay lease always owns a root directory: its root must be a string.
    if (outcome === null || typeof outcome !== "object" || lease === undefined || typeof lease.root !== "string") return undefined;
    const fields = outcome as { mcp?: unknown; backend?: unknown; route?: unknown; placement?: unknown; serverName?: unknown; args?: unknown };
    if (fields.mcp !== "prepared" || fields.backend !== "claude" || fields.route !== "claude-mcp-config"
      || fields.placement !== "claude-tui" || fields.serverName !== serverName) {
      return undefined;
    }
    if (Object.prototype.hasOwnProperty.call(lease.lease, "bootstrapFile")
      || (lease.lease as { bootstrapFile?: unknown }).bootstrapFile !== undefined) {
      return undefined;
    }
    // Own data only: an accessor-backed `args` is never invoked.
    const args = snapshotLaneArgv(ownDataValue(outcome, "args"));
    if (args === undefined || !isMarkedWindowsLaneArgv("claude-mcp-config", args)) return undefined;
    const proof = proveWindowsMarkedArtifact(outcome, "native-mcp-config", stateRoot, args, lease);
    return proof === undefined ? "unproved" : { args: proof.operand, proof };
  } catch {
    return undefined;
  }
}

/**
 * The store-derived seed path of `launchId` under `stateRoot`, but only when the
 * closed Windows carrier accepts it byte for byte; otherwise `undefined`.
 */
function carriedWindowsClaudeAttachSeedPath(
  store: NativeCliWindowsClaudeAttachRouteStore,
  stateRoot: string,
  launchId: string,
): string | undefined {
  let seedPath: unknown;
  try {
    seedPath = store.seedPath(stateRoot, launchId);
  } catch {
    return undefined;
  }
  if (typeof seedPath !== "string") return undefined;
  const carrier = resolveNativeClaudeAttachRouteCarrier({ platform: "win32", attachRouteSeedPath: seedPath });
  return carrier.carrier === "ready" && carrier.seedPath === seedPath ? seedPath : undefined;
}

/**
 * #682: the Windows step of an explicitly requested, otherwise eligible Claude
 * inbox compatibility probe (the launcher already required the default target,
 * the prepared root hook, and the prepared managed MCP relay). `file` is the
 * exact canonical file the descriptor spawns: a `.cmd`/`.bat` shim — which the
 * shared rendering (`renderCliInvocation`) routes through cmd.exe instead of
 * spawning it directly — is declined before anything runs; the file and every
 * ancestor must pass `targetTrust` (the caller's prior verification the probe
 * relies on: production proves them replacement-protected against untrusted
 * principals with the existing DACL helper); and the probe's own admission
 * refuses anything but a drive-absolute direct `.exe` before its runner. A
 * `verified` result carries the exact probed image (`windowsImage`). The runner comes from `runnerFactory` (production: the reviewed
 * exact-image runner over the trusted System32 PowerShell; a factory that
 * throws or answers `undefined` leaves no runner, so nothing is started).
 * `unsettled` is returned as such: the caller must not start a competing launch
 * for that attempt. Never throws.
 */
export async function composeWindowsClaudeInboxCompatibility(input: {
  readonly file: string;
  readonly rowId: string;
  /** A copy of the child environment with this launch's hook marker removed. */
  readonly env: NodeJS.ProcessEnv;
  readonly runnerFactory: () => WindowsExactImageVersionRunner | undefined;
  /** The caller's prior target verification (production: the DACL trust proof). */
  readonly targetTrust: (file: string) => boolean;
  readonly probe?: WindowsClaudeVersionProbe;
  /** Test seam only: the file's verification-time fingerprint reader. */
  readonly identity?: WindowsExecutableIdentityReader;
}): Promise<WindowsClaudeInboxCompatibilityResult> {
  if (isWindowsBatchFile(input.file, WINDOWS_CLAUDE_CALLBACK_PLATFORM)) {
    return declineClaudeInboxCompatibility("version-unavailable");
  }
  // The probe re-proves no ownership or ACL: the exact file and its whole path
  // must first be proved replacement-protected against every untrusted
  // principal. An unprovable target is declined before any runner exists.
  let trusted = false;
  try {
    trusted = input.targetTrust(input.file) === true;
  } catch {
    trusted = false;
  }
  if (!trusted) return declineClaudeInboxCompatibility("version-unavailable");
  let runner: WindowsExactImageVersionRunner | undefined;
  try {
    runner = input.runnerFactory();
  } catch {
    runner = undefined;
  }
  return probeWindowsClaudeInboxCompatibility({
    file: input.file,
    rowId: input.rowId,
    env: input.env,
    runner,
    ...(input.probe === undefined ? {} : { probe: input.probe }),
    ...(input.identity === undefined ? {} : { identity: input.identity }),
  });
}

/** Fixed, public-safe code of the one owned-mode named-profile refusal. */
export const NATIVE_CODEX_OWNED_PROFILE_UNSUPPORTED_CODE = "owned-codex-named-profile-unsupported";

/**
 * Why an owned Codex backend launch was refused for a target that chooses one
 * of the operator's named provider profiles.
 *
 * A named profile re-scopes the provider's own configuration, and this host
 * does not route profile-scoped configuration into a separate owned backend
 * process; dropping the selection would run the operator's default profile
 * while they asked for another one, which is exactly the silent loss this
 * refusal exists to prevent. The ordinary non-owned Codex launch keeps accepting
 * every profile spelling unchanged.
 *
 * The type is closed: its constructor takes no user content, so the message and
 * code can never carry a profile name, path, argument, or environment value.
 */
export class NativeCodexOwnedProfileUnsupportedError extends Error {
  readonly code = NATIVE_CODEX_OWNED_PROFILE_UNSUPPORTED_CODE;

  constructor() {
    super("pi-review-gate: refusing to prepare an owned Codex backend launch because the selected target's configured arguments choose a named provider profile");
    this.name = "NativeCodexOwnedProfileUnsupportedError";
  }
}

/** Safe launch outcomes the owning row may disclose without raw provider output. */
export class NativeClaudeDaemonRestoreError extends Error {
  constructor(readonly reason: "managed-route-unavailable" | "inventory-unavailable" | "workspace-mismatch") {
    super("session-host: exact Claude background restore could not be established");
  }
}

/**
 * The lease's private TUI connection material, as returned by the owned backend
 * readiness accessor: the native remote-connection arguments plus the fresh
 * child-only environment that carries the bearer. Both are sensitive and are
 * never logged, stored, or reported by this module.
 */
export interface NativeCodexOwnedTuiConnection {
  readonly args: readonly string[];
  readonly env: NodeJS.ProcessEnv;
  /**
   * OWNER-PRIVATE receipt of the one native conversation this launch's NAMED
   * STARTUP created and named on its own backend, as one exact provider
   * conversation UUID. It is meaningful only on the render of a launch whose
   * startup request carried a title, where it is REQUIRED: the render resumes
   * exactly that id with this launch's own startup instruction. On every other
   * render its presence is a misplaced receipt and is refused, so an id proved
   * for one launch can never be attached to another. Sensitive: never logged,
   * stored, or reported by this module, and never echoed in a refusal.
   */
  readonly namedStartupConversationId?: string;
}

/**
 * The prepared rendering plan of one owned Codex backend launch.
 *
 * It renders the two children of one launch from the facts resolved once by
 * this module — the canonical executable, the canonical workspace, the
 * validated operator argv and its real-option-position scan, and the outcome of
 * this launch's single hook preparation — and it does nothing else: no spawn,
 * no endpoint choice, no token, no RPC, no lease, no artifact, and no provider
 * configuration read or write. Rendering is pure and repeatable, so re-rendering
 * restages nothing and never mutates any input.
 */
export interface NativeCodexOwnedLaunchPlan {
  /**
   * The backend child's base environment: the same sanitized operator
   * environment the TUI child starts from — same `CODEX_HOME`, same native
   * inheritance, same canonical `PWD` — without the host-imposed clipboard
   * marker (which belongs to the interactive TUI only) and without the hook
   * bootstrap marker (which only the backend's own hook channel needs, and which
   * `renderBackend` applies). It carries no bearer and is never mutated.
   */
  readonly backendEnv: NodeJS.ProcessEnv;
  /**
   * Render the backend descriptor from the lease's CLOSED control argv: the
   * `app-server` subcommand, its loopback `--listen` URL, its
   * `capability-token` authentication mode, and the token's SHA-256 digest. Any
   * other list is refused. The digest is the only secret material that reaches
   * the backend, and it arrives in the owner-generated arguments only.
   *
   * The operator's own global configuration and feature options — `-c`/`--config`
   * and `--enable`/`--disable`, each with its exact configured spelling and
   * value, in configured order — are re-emitted in valid native global option
   * position ahead of the subcommand, followed by this launch's prepared
   * SessionStart hook override, so the core that executes hooks and MCP servers
   * sees the configuration the operator chose. Runtime-only options (`-m` and
   * friends) are not app-server arguments and stay on the TUI, whose native
   * protocol projects them.
   *
   * The rendered command line always starts with the same program the TUI
   * launches, and with that program's own configured argv ahead of the
   * provider's options — the script of a `node wrapper.js <provider args>`
   * target included — so the backend is the operator's own launch command put
   * into app-server mode, never a bare interpreter invocation that lost its
   * wrapper. A command that spells the provider's own executable has no such
   * prefix, and its prompt data stays on the TUI alone.
   */
  renderBackend(controlArgs: readonly string[], environment: NodeJS.ProcessEnv): NativeLaunchDescriptor;
  /**
   * Render the interactive TUI descriptor from one fulfilled lease connection:
   * every allowed operator argument, unchanged and in order, with the private
   * connection arguments inserted in real option position. Only the
   * host-added `--no-daemon` disappears on this branch, because this TUI now
   * attaches to the one owned backend instead of a shared daemon; an operator
   * who configured the flag themselves keeps it. The connection environment is
   * preserved exactly, plus the existing clipboard marker the hosted TUI has
   * always carried and, on Windows, the batch percent carrier.
   *
   * For a launch that carried a private `resumeConversationId`, the same
   * position instead receives the provider's exact resume subcommand with its
   * own remote options — `resume --remote <relay> --remote-auth-token-env <ENV>
   * <uuid>` — so the TUI attaches to the owned backend and opens exactly that
   * conversation. The connection must then be exactly those two remote options;
   * anything else is refused rather than shifting the conversation operand.
   *
   * A fresh NAMED startup render (`namedStartupConversationId` present) renders
   * the SAME exact resume subcommand for the one conversation the owner created
   * and named on this launch's backend, and only then does the provider's
   * optional resume prompt positional carry this launch's own generated startup
   * instruction after a `--` terminator. A named startup whose connection
   * carries no such receipt, or one that is not one exact provider conversation
   * UUID, is refused: this render never falls back to an unnamed fresh launch,
   * never replays startup input, and never lets the provider pick its own
   * "most recent" conversation.
   */
  renderTui(connection: NativeCodexOwnedTuiConnection): NativeLaunchDescriptor;
}

/** A target resolved to the exact shared configuration it launches from. */
interface NativeCliTargetRecord {
  target: NativeCliTarget;
  command: string;
  args: readonly string[];
  env: Readonly<Record<string, string>>;
}

const BACKEND_LABEL: Readonly<Record<NativeCliBackend, string>> = {
  claude: "Claude Code",
  codex: "Codex CLI",
};

/** Only the Claude and Codex CLI adapters describe a native interactive TUI. */
function nativeBackendForAdapter(adapter: ExternalAgentAdapter): NativeCliBackend | undefined {
  if (adapter === "claude-cli") return "claude";
  if (adapter === "codex-cli") return "codex";
  return undefined;
}

/**
 * Derive every selectable target from the already-normalized configuration
 * (no second loader or parser): the two defaults first, then the keyed
 * external-agent catalog in its derived alphabetical order.
 */
function nativeCliTargetRecords(config: ReviewGateConfig): NativeCliTargetRecord[] {
  const records: NativeCliTargetRecord[] = (["claude", "codex"] as const).map((backend) => ({
    target: {
      id: NATIVE_CLI_DEFAULT_TARGET_IDS[backend],
      backend,
      label: `${BACKEND_LABEL[backend]} (default)`,
    },
    command: backend,
    args: [],
    env: {},
  }));
  for (const agent of externalAgentCatalog(config)) {
    const backend = nativeBackendForAdapter(agent.adapter);
    if (!backend) continue;
    // Keys are data, never property names: the prefixed id is a lookup value
    // held in a list, and the default ids above stay reserved.
    const id = `${NATIVE_CLI_EXTERNAL_TARGET_PREFIX}${agent.id}`;
    if (records.some((record) => record.target.id === id)) continue;
    records.push({
      target: { id, backend, label: `${agent.id} (${BACKEND_LABEL[backend]})` },
      command: agent.command ?? backend,
      // Shared command/base args/base env only: `review`/`execution` overlays,
      // their models, and their reasoning settings are never consulted here.
      args: agent.args ?? [],
      env: agent.env ?? {},
    });
  }
  return records;
}

/** A refusal that never carries environment values, argument values, or searched paths. */
function refuse(reason: string): Error {
  return new Error(`pi-review-gate: refusing to prepare a native interactive CLI launch; ${reason}`);
}

function assertSupportedPlatform(platform: NodeJS.Platform): void {
  if (platform !== "darwin" && platform !== "linux" && platform !== "win32") {
    throw refuse(`${BACKEND_LABEL.claude} and ${BACKEND_LABEL.codex} hosting supports macOS/Linux and Windows descriptors only; ${platform} is unsupported`);
  }
}

/**
 * The exact workspace a native session runs in: absolute, existing, and
 * canonical, so the descriptor is independent of the host process cwd.
 */
function canonicalNativeWorkspace(workspace: string): string {
  if (typeof workspace !== "string" || !isAbsolute(workspace)) {
    throw refuse("the native CLI workspace must be an absolute path");
  }
  let canonical: string;
  try {
    canonical = realpathSync(workspace);
  } catch {
    throw refuse("the native CLI workspace does not exist as a readable directory");
  }
  if (!statSync(canonical).isDirectory()) throw refuse("the native CLI workspace is not a directory");
  return canonical;
}

/**
 * Why one shared argument cannot appear in a native interactive launch. Each
 * entry is a documented native option (observed in the installed CLIs' help
 * output), never an invented wrapper policy: a shared argument exists to make
 * a bounded non-interactive reviewer/executor invocation work, and forwarding
 * it into a full-screen TUI would either launch something else entirely or
 * change the operator's own approval, session, or configuration posture.
 *
 * The categories are deliberately narrow. Choosing a settings file, an MCP
 * configuration, a plugin directory, or an agent definition is the operator
 * configuring the very target they selected, so those arguments are forwarded
 * untouched; only a documented headless/service path, an approval, sandbox, or
 * hook-trust bypass, an existing-session attach, or a workspace-scope switch is
 * refused.
 */
type RejectionCategory = "headless or service mode"
  | "approval or sandbox bypass"
  | "startup session/resume selection"
  | "workspace scope switch";

interface NativeArgumentPolicy {
  /** Documented option names refused in any `--flag` or `--flag=value` spelling. */
  options: Readonly<Record<RejectionCategory, readonly string[]>>;
  /**
   * Documented options that consume a following operand. Their operand is a
   * value, never a subcommand: `--profile review` stays a profile selection
   * while a bare `review` still replaces the TUI.
   */
  valueOptions: readonly string[];
  /** Documented subcommand words: each replaces the interactive TUI entirely. */
  subcommands: readonly string[];
  /**
   * Option names whose VALUE is a configuration assignment: refused only when
   * the assigned key itself names an approval or sandbox policy.
   */
  configOverrides?: readonly string[];
  /**
   * Documented value-taking options the provider's parser treats as VARIADIC:
   * after the operand, every following token that does not look like an option
   * (length > 1 and a leading `-`, which includes `--`) is another value of the
   * same option. Only the attached `--flag=value` spelling carries exactly one
   * value. The scan records those continuation values and classifies them as
   * operands: data, never a subcommand, still validated as printable strings.
   */
  variadicOptions?: readonly string[];
  /**
   * True when the provider's parser hands a required value the next token
   * UNCONDITIONALLY, `--` included (Claude: `--name -- --strict-mcp-config`
   * names the session `--` and still parses the strict flag). Such a `--` is
   * that option's operand, not the option boundary, and scanning continues.
   * Absent: a `--` where an operand is expected is the boundary (Codex).
   */
  requiredOperandTakesTerminator?: boolean;
  /**
   * Further options the installed provider parser accepts with a REQUIRED value
   * although `--help` does not document them. The scan consumes their operand
   * exactly like a `valueOptions` operand, so a flag-like value (`--prefill
   * --strict-mcp-config`) is never read as an option and a real option after
   * the value is never mistaken for it. Restoration does NOT count these
   * operands as proven configuration (they still refuse a restore as before).
   */
  undocumentedValueOptions?: readonly string[];
}

const CLAUDE_ARGUMENT_POLICY: NativeArgumentPolicy = {
  options: {
    // Print/stream-json/SDK plumbing and the background-session supervisor.
    "headless or service mode": [
      "-p", "--print", "--output-format", "--input-format", "--include-partial-messages",
      "--include-hook-events", "--replay-user-messages", "--json-schema",
      "--permission-prompt-tool", "--bg", "--background",
    ],
    // Every documented way to silence or override the native approval posture.
    "approval or sandbox bypass": [
      "--dangerously-skip-permissions", "--allow-dangerously-skip-permissions",
      "--permission-mode", "--permission-prompts", "--tools",
      // Both documented spellings of each tool allow/deny list.
      "--allowedTools", "--allowed-tools", "--disallowedTools", "--disallowed-tools",
    ],
    // Parent startup must never attach a hosted session to another conversation.
    "startup session/resume selection": [
      "-c", "--continue", "-r", "--resume", "--session-id", "--fork-session",
      "--no-session-persistence",
    ],
    "workspace scope switch": ["-w", "--worktree", "--tmux", "--add-dir"],
  },
  // Observed Claude Code options that take a value (their operand is data).
  // Claude's parser hands a required value the next token unconditionally, so
  // an option-like token there (`--system-prompt --mcp-config`) is that
  // option's data, never an option of its own.
  valueOptions: [
    "-m", "--model", "--fallback-model", "-n", "--name", "--effort",
    "--permission-mode", "--permission-prompts", "--permission-prompt-tool",
    "--session-id", "-r", "--resume", "--output-format", "--input-format",
    "--settings", "--setting-sources", "--mcp-config", "--plugin-dir",
    "--tools", "--allowedTools", "--disallowedTools", "--append-system-prompt",
    "--add-dir", "-w", "--worktree", "--agents",
    // Further documented value-taking options (Claude Code 2.1 `--help`).
    "--agent", "--autocompact", "--betas", "--debug-file", "--environment",
    "--file", "--json-schema", "--max-budget-usd", "--plugin-url",
    "--remote-control-session-name-prefix", "--system-prompt", "--system-prompt-file",
    "--append-system-prompt-file", "--system-prompt-snapshot",
    "--allowed-tools", "--disallowed-tools",
  ],
  // Every other required-value option of the installed Claude Code 2.1 root
  // command (read from its option table), so their operands are data too.
  undocumentedValueOptions: [
    "--thinking", "--thinking-display", "--max-thinking-tokens", "--max-turns", "--task-budget",
    "--append-subagent-system-prompt", "--append-subagent-system-prompt-file",
    "--plan-mode-instructions", "--inherit-permission-mode", "--watch-artifact",
    "--watch-artifact-no-autoreact", "--prefill", "--prefill-b64", "--deep-link-repo",
    "--deep-link-last-fetch", "--deep-link-cwd-b64", "--resume-session-at", "--resume-drops-turn",
    "--rewind-files", "--fast-mode", "--workload", "--client-data-url", "--managed-settings",
    "--project-config-root", "--plugin-dir-no-mcp", "--advisor", "--proactivity",
    "--messaging-socket-path", "--channels", "--dangerously-load-development-channels",
    "--agent-id", "--agent-name", "--team-name", "--agent-color", "--parent-session-id",
    "--lead-verify-key", "--teammate-mode", "--agent-type", "--sdk-url", "--runner-declares",
    "--session-began-as-copy", "--initialize-fields", "--forward-home-settings", "--attach-serve",
    "--pool", "--correlation-id", "--metadata", "--ref", "--on-branch",
  ],
  // `--mcp-config <configs...>`: observed in the installed parser, separated
  // values continue until an option-like token, and repeated occurrences
  // concatenate into the one option value in argv order.
  variadicOptions: ["--mcp-config"],
  // Observed in the installed parser: a required value takes the next token
  // unconditionally, before the `--` check ever sees it.
  requiredOperandTakesTerminator: true,
  // Observed Claude Code subcommand surface; none of these is the interactive TUI.
  subcommands: ["agents", "attach", "plugin", "mcp", "doctor", "auth", "install", "gateway", "ultrareview"],
};

const CODEX_ARGUMENT_POLICY: NativeArgumentPolicy = {
  options: {
    // app-server / exec-server / daemon / proxy / remote-control transports,
    // the `exec` headless form's own options, and remote attachment.
    "headless or service mode": [
      "--listen", "--json", "--output-last-message", "--output-schema",
      "--skip-git-repo-check", "--ephemeral", "--ignore-user-config", "--ignore-rules",
      "--remote", "--remote-auth-token-env",
    ],
    "approval or sandbox bypass": [
      "--yolo", "--dangerously-bypass-approvals-and-sandbox", "--dangerously-bypass-hook-trust",
      "-s", "--sandbox", "-a", "--ask-for-approval", "--approve-for-me", "--not-so-yolo",
    ],
    "startup session/resume selection": [],
    "workspace scope switch": ["-C", "--cd", "--worktree", "--add-dir"],
  },
  // Observed Codex options that take a value (their operand is data).
  valueOptions: [
    "-C", "--cd", "--add-dir", "-m", "--model", "-p", "--profile", "-c", "--config",
    "-s", "--sandbox", "-a", "--ask-for-approval", "-i", "--image",
    "--enable", "--disable", "--remote", "--remote-auth-token-env", "--listen",
    "--output-last-message", "--output-schema", "--worktree",
  ],
  // Observed Codex 0.167 subcommand surface; none of these is the interactive TUI.
  subcommands: [
    "agents", "exec", "review", "login", "logout", "mcp", "mcp-server", "plugin",
    "app-server", "app", "remote-control", "sandbox", "resume", "queue", "archive",
    "delete", "unarchive", "fork", "cloud", "exec-server", "features", "doctor",
    "debug", "apply", "completion", "update",
  ],
  // `-c key=value` is Codex's configuration channel; only a key that names
  // the operator's approval or sandbox policy is refused.
  configOverrides: ["-c", "--config"],
};

const CODEX_CONFIG_BYPASS_KEYS: readonly string[] = ["approval_policy", "sandbox_mode"];

/** Each backend's argument policy, by backend. */
const NATIVE_ARGUMENT_POLICIES: Readonly<Record<NativeCliBackend, NativeArgumentPolicy>> = {
  claude: CLAUDE_ARGUMENT_POLICY,
  codex: CODEX_ARGUMENT_POLICY,
};

/**
 * The one deliberate added argument: keep this TUI's backend in its own
 * process instead of attaching to (or starting) the shared default server. It
 * goes into a real option position — last, so a wrapper prefix
 * (`node wrapper.js`) stays exactly as configured, but before a `--`
 * terminator (past which the provider reads prompt text rather than an option)
 * and before a value-taking option that is still missing its operand, which
 * would otherwise read the flag as its value. Only an option in real option
 * position counts as an already-configured `--no-daemon`, so it is honored once
 * and never duplicated or mistaken for a positional. There is deliberately no
 * fallback if an older Codex build rejects it.
 */
const CODEX_NO_DAEMON_ARG = "--no-daemon";

/**
 * The option a shared argument spells, plus the value spelled inside the same
 * token. Both CLIs' option parsers accept the compact forms, so `-anever`,
 * `-sdanger-full-access`, `-capproval_policy="never"`, `-c=approval_policy="never"`, and
 * `--ask-for-approval=never` all name the same option as their split spellings;
 * only the option NAME is ever reported in a refusal.
 */
interface ParsedOption {
  name: string;
  attached?: string;
}

function parseOption(arg: string): ParsedOption | undefined {
  if (!arg.startsWith("-") || arg === "-" || arg === "--") return undefined;
  if (!arg.startsWith("--")) {
    // Single dash: both `-xVALUE` and `-x=VALUE` attach a value. The optional
    // separator is removed for the check only; the forwarded argv token stays
    // exactly as configured.
    return arg.length === 2
      ? { name: arg }
      : { name: arg.slice(0, 2), attached: arg.slice(2).replace(/^=/, "") };
  }
  const equals = arg.indexOf("=");
  return equals === -1 ? { name: arg } : { name: arg.slice(0, equals), attached: arg.slice(equals + 1) };
}

/** One option spelled in real option position, plus whatever value it carries. */
export interface NativeArgOptionOccurrence {
  readonly tokenIndex: number;
  readonly name: string;
  /** The value spelled inside the same token (`--flag=value`, `-cvalue`, `-c=value`). */
  readonly attached?: string;
  /** The following token this option consumed as its operand, when it is value-taking. */
  readonly operand?: string;
  /**
   * For a separated VARIADIC option (Claude `--mcp-config`) whose operand was
   * read: the further tokens the provider's parser also assigns to it, in
   * order — every following token up to the first option-like one (length > 1
   * with a leading `-`, which includes `--`). The scan classifies them as
   * operands. Absent for every other option and for the attached spelling,
   * which carries exactly one value.
   */
  readonly variadicValues?: readonly string[];
}

/**
 * What the ONE argv walk of this module knows about a configured argument list.
 * Exported so the per-launch hook preparation reads the same real-option
 * position facts the argv composition uses, instead of inventing a second
 * parser that could drift from the terminator and operand rules above.
 */
export interface NativeArgPositionScan {
  /** Index of the first `--` terminator, or -1 when the list carries none. */
  readonly terminatorIndex: number;
  /**
   * The index a generated source flag belongs at: before the terminator,
   * before a value-taking option still missing its operand, otherwise last.
   */
  readonly insertionIndex: number;
  /** Every option in real option position, in argv order. */
  readonly options: readonly NativeArgOptionOccurrence[];
}

/** Validate the shared args once, and report the positions the provider gives them. */
export function scanNativeArgPositions(
  backend: NativeCliBackend,
  args: readonly string[],
  targetId: string,
): NativeArgPositionScan {
  const policy = backend === "claude" ? CLAUDE_ARGUMENT_POLICY : CODEX_ARGUMENT_POLICY;
  const rejected = (category: RejectionCategory, option: string): never => {
    throw refuse(`target "${targetId}" cannot start a native interactive session because its shared args include the ${category} option ${option}`);
  };
  const occurrences: {
    tokenIndex: number;
    name: string;
    attached?: string;
    operand?: string;
    variadicValues?: string[];
  }[] = [];
  // The provider's own option boundary. Everything after a `--` is prompt data
  // for the provider, so it is forwarded exactly and never read as an option,
  // a subcommand, or a reason to refuse; our own option has to precede it.
  let terminatorIndex = -1;
  // True while the next token is the operand of a documented value-taking option.
  let pendingOperand = false;
  // The index of that pending option, or -1. The isolation flag must never land
  // where the provider would read it as another option's operand.
  let pendingOperandIndex = -1;
  // Set once the terminator is seen: the terminator position, or the pending
  // option a bare `--` would have served as the operand of.
  let terminatorInsertionIndex = -1;
  // Exclusive end of the current variadic value run (Claude `--mcp-config a b`):
  // tokens before it are that option's values, never options or subcommands.
  let variadicRunEnd = -1;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (typeof arg !== "string" || containsControlCharacter(arg)) {
      throw refuse(`target "${targetId}" has a shared argument that is not a printable string`);
    }
    // An empty token is data exactly where the provider reads data: as the
    // operand of a documented value-taking option (`--setting-sources ""`
    // selects no settings layer, just like the attached `--setting-sources=`)
    // or past the `--` terminator. Anywhere else it names neither an option nor
    // a prompt, so it stays refused. Control characters stay refused anywhere.
    const inVariadicRun = index < variadicRunEnd;
    if (arg.length === 0 && terminatorIndex === -1 && !pendingOperand && !inVariadicRun) {
      throw refuse(`target "${targetId}" has a shared argument that is not a printable non-empty string`);
    }
    // Past the terminator the provider never parses options, so a token that
    // merely spells an option or a subcommand is literal prompt text: refusing
    // it would drop the operator's own prompt, and re-reading it as an option
    // would be a second, invented parser. Only the first `--` is the boundary.
    if (terminatorIndex !== -1) continue;
    // A variadic value run never holds an option-like token (that ends it), so
    // each of its tokens is the option's data: never a subcommand.
    if (inVariadicRun) continue;
    if (arg === "--" && !(pendingOperand && policy.requiredOperandTakesTerminator === true)) {
      terminatorIndex = index;
      // A `--` that is still expected as an option's operand is data, so the
      // flag goes before the option that would otherwise swallow it.
      terminatorInsertionIndex = pendingOperandIndex >= 0 ? pendingOperandIndex : index;
      pendingOperand = false;
      continue;
    }
    if (pendingOperand) {
      // A documented option's operand is data: never a subcommand.
      const pending = occurrences[occurrences.length - 1];
      if (pending !== undefined && pending.tokenIndex === pendingOperandIndex) {
        pending.operand = arg;
        // The provider continues a variadic option's values up to the next
        // option-like token: record them, and classify them as operands below
        // (printable-string validation still applies to each).
        if (policy.variadicOptions?.includes(pending.name)) {
          const values: string[] = [];
          let next = index + 1;
          for (; next < args.length && !looksLikeProviderOption(args[next]); next += 1) {
            values.push(args[next]);
          }
          if (values.length > 0) pending.variadicValues = values;
          variadicRunEnd = next;
        }
      }
      pendingOperand = false;
      pendingOperandIndex = -1;
      continue;
    }
    const option = parseOption(arg);
    if (option === undefined) {
      // A bare positional that exactly spells a documented subcommand replaces
      // the interactive TUI with that subcommand's own behavior.
      if (policy.subcommands.includes(arg)) rejected("headless or service mode", arg);
      continue;
    }
    for (const [category, names] of Object.entries(policy.options) as [RejectionCategory, readonly string[]][]) {
      if (names.includes(option.name)) rejected(category, option.name);
    }
    if (policy.configOverrides?.includes(option.name)) {
      const assignment = option.attached ?? args[index + 1];
      const key = typeof assignment === "string" ? assignment.split("=")[0].trim() : undefined;
      if (key !== undefined && CODEX_CONFIG_BYPASS_KEYS.includes(key)) {
        rejected("approval or sandbox bypass", option.name);
      }
    }
    if (option.attached === undefined && (policy.valueOptions.includes(option.name)
      || policy.undocumentedValueOptions?.includes(option.name) === true)) {
      pendingOperand = true;
      pendingOperandIndex = index;
    }
    occurrences.push({
      tokenIndex: index,
      name: option.name,
      ...(option.attached === undefined ? {} : { attached: option.attached }),
    });
  }
  return {
    terminatorIndex,
    insertionIndex: terminatorIndex !== -1
      ? terminatorInsertionIndex
      : (pendingOperandIndex >= 0 ? pendingOperandIndex : args.length),
    options: occurrences.map((occurrence) => ({
      ...occurrence,
      ...(occurrence.variadicValues === undefined ? {} : { variadicValues: [...occurrence.variadicValues] }),
    })),
  };
}

/**
 * The provider parser's own "is this an option" test for a variadic value run:
 * any token longer than one character with a leading `-` (so `--` too) ends the
 * run, while a lone `-` is a value.
 */
function looksLikeProviderOption(arg: unknown): boolean {
  return typeof arg !== "string" || (arg.length > 1 && arg.startsWith("-"));
}

/**
 * Compose the exact interactive argv from that one scan. `sourceFlags` are the
 * generated provider flags of an explicitly armed hook preparation; they land
 * in the same real option position as the daemon isolation flag, before any
 * terminator or pending operand, and never move or drop an operator token. An
 * empty list — every launch with no hook option — composes exactly what this
 * function composed before hook support existed. `restoreArgs` are the
 * validated restoration tokens of a launch that carried a private resume id;
 * they follow every other generated token in that same position, and an empty
 * list — every fresh launch — changes nothing.
 */
function composeNativeArgs(
  backend: NativeCliBackend,
  args: readonly string[],
  targetId: string,
  sourceFlags: readonly string[] = [],
  restoreArgs: readonly string[] = [],
): string[] {
  const scan = scanNativeArgPositions(backend, args, targetId);
  const argv = [...args];
  // Only an option spelled in real option position isolates the daemon.
  const daemonIsolationActive = scan.options.some(
    (option) => option.attached === undefined && option.name === CODEX_NO_DAEMON_ARG,
  );
  const generated: string[] = [];
  if (backend === "codex" && !daemonIsolationActive) generated.push(CODEX_NO_DAEMON_ARG);
  generated.push(...sourceFlags);
  generated.push(...restoreArgs);
  if (generated.length === 0) return argv;
  argv.splice(scan.insertionIndex, 0, ...generated);
  return argv;
}

/**
 * The one environment variable a hosted Codex child is given for terminal text
 * copy: `HERDR_ENV` with the exact value `1`.
 *
 * Upstream Codex (`codex-rs/tui/src/clipboard_copy.rs`, inspected at the pinned
 * `rust-v0.167.2` tag) always attempts its native OS clipboard write, and when
 * this variable is exactly `1` it ADDITIONALLY writes one terminal OSC 52 copy
 * request (`\x1b]52;c;<base64>`, direct — not tmux/screen-wrapped unless the
 * child really is inside an inherited multiplexer) to its own controlling
 * terminal, which under this host is the row's PTY. That emitted request is
 * what lets text be copied OUT of a hosted Codex row, including into a network
 * viewer; the provider's own native write keeps happening exactly as it does
 * for a locally-run Codex. Nothing else in the inspected source reads this
 * variable.
 *
 * This is a narrow compatibility use of an existing upstream branch, not an
 * integration: `HERDR_ENV` is undocumented in Codex, its semantics belong to
 * upstream and can widen in a future release, and no HERDR repository, code,
 * dependency, or attribution is involved here. No provider version probe, no
 * added CLI argument, and no other environment marker: `SSH_TTY`,
 * `SSH_CONNECTION`, `TMUX`, `TMUX_PANE`, and `STY` stay exactly as inherited,
 * In particular, pretending to be an SSH session would switch off Codex's own
 * clipboard-text read, its right-click paste, and its local image links — behavior
 * the operator keeps. Multiplexer markers have their own unrelated effects.
 */
const CODEX_TERMINAL_CLIPBOARD_ENV = "HERDR_ENV";

/** The only value the upstream branch recognizes. */
const CODEX_TERMINAL_CLIPBOARD_VALUE = "1";

/**
 * Set the Codex clipboard compatibility marker on one composed CHILD
 * environment, in place, after every environment source has merged.
 *
 * Scope is exactly this one variable on this one child:
 *
 * - It is called for a Codex target only, and only on the descriptor's own
 *   cloned environment, so the caller's request object, the launcher options,
 *   and the host process environment are never mutated.
 * - Because it runs after the configured shared overlay merged, the host-owned
 *   mode intentionally wins for this single key: a preexisting `HERDR_ENV` of
 *   any value — inherited or configured — is replaced. Every other composed
 *   entry (inheritance, the configured overlay, `PWD`, and the Windows batch
 *   percent carrier) keeps the value the ordinary composition gave it.
 * - Windows environment names are case-insensitive, so the child must resolve
 *   one spelling. The shared snapshot already uppercases every name it
 *   composes; dropping any other spelling of this key first keeps that
 *   invariant, so the assignment replaces the single canonical entry instead of
 *   adding an alias the child could pick either way. POSIX names stay
 *   case-sensitive, so an unrelated differently-cased variable is the
 *   operator's own and is never touched.
 *
 * The value is a parameter only so the owned backend plan can hand this same
 * key back its operator's own value (`readCodexTerminalClipboardMode`), which
 * is a preserved inherited setting rather than the host-imposed mode. Every
 * existing caller passes no value and gets the host-owned `1`.
 */
function applyCodexTerminalClipboardMode(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  value: string = CODEX_TERMINAL_CLIPBOARD_VALUE,
): void {
  if (platform === "win32") {
    for (const name of Object.keys(env)) {
      if (name !== CODEX_TERMINAL_CLIPBOARD_ENV && name.toUpperCase() === CODEX_TERMINAL_CLIPBOARD_ENV) {
        delete env[name];
      }
    }
  }
  env[CODEX_TERMINAL_CLIPBOARD_ENV] = value;
}

/**
 * The value one environment already carries for the clipboard marker key, read
 * with the same spelling rule `applyCodexTerminalClipboardMode` writes with, or
 * `undefined` when it carries no spelling of the key at all. Only the
 * `undefined` case means a later `1` is a host-imposed addition: an existing
 * value is the operator's own setting, and a child that must not gain the host
 * mode still keeps it verbatim.
 */
function readCodexTerminalClipboardMode(
  environment: Readonly<NodeJS.ProcessEnv>,
  platform: NodeJS.Platform,
): string | undefined {
  const canonical = environment[CODEX_TERMINAL_CLIPBOARD_ENV];
  if (canonical !== undefined) return canonical;
  if (platform !== "win32") return undefined;
  for (const name of Object.keys(environment)) {
    if (name.toUpperCase() === CODEX_TERMINAL_CLIPBOARD_ENV) return environment[name];
  }
  return undefined;
}

/**
 * Drop every spelling of the clipboard marker key a composed environment now
 * holds, leaving every other entry exactly as it was. Windows resolves one name
 * case-insensitively, so every alias goes too; POSIX names are case-sensitive,
 * so an operator's differently-cased variable of the same letters survives.
 */
function deleteCodexTerminalClipboardMode(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): void {
  for (const name of Object.keys(env)) {
    const matches = platform === "win32"
      ? name.toUpperCase() === CODEX_TERMINAL_CLIPBOARD_ENV
      : name === CODEX_TERMINAL_CLIPBOARD_ENV;
    if (matches) delete env[name];
  }
}

/**
 * Apply one fresh native hook bootstrap marker to a composed CHILD
 * environment, in place, after the shared sanitizer and after the configured
 * target overlay merged.
 *
 * Ordering is the whole point. The sanitizer strips the marker from the
 * inherited environment and from the overlay, so the only spelling that can
 * exist here is one this host owns; writing the fresh value last means a stale
 * marker from an older launch, or a configured alias, can never authenticate a
 * relay. Windows environment names are case-insensitive, so any other spelling
 * is dropped first and the child resolves exactly one canonical entry — the
 * same single-spelling invariant the clipboard marker above keeps.
 *
 * Scope is exactly the names the preparation handed back (today: the one
 * marker). Nothing else in the composed environment is read or changed, and
 * the caller's request object, the launcher options, and the host process
 * environment are never touched.
 */
function applyNativeHookBootstrapEnvironment(
  env: NodeJS.ProcessEnv,
  entries: Readonly<Record<string, string>>,
  platform: NodeJS.Platform,
): void {
  for (const [name, value] of Object.entries(entries)) {
    if (typeof value !== "string" || containsControlCharacter(name) || containsControlCharacter(value)) {
      throw refuse("a native hook environment entry is not a printable string");
    }
    if (platform === "win32") {
      for (const existing of Object.keys(env)) {
        if (existing !== name && existing.toUpperCase() === name.toUpperCase()) delete env[existing];
      }
    }
    env[name] = value;
  }
}

/**
 * Compose the child environment: a clone of the caller's environment through
 * the shared provider-neutral sanitizer, then the selected target's SHARED
 * env overlay (the caller adds the canonical `PWD` once the workspace is
 * resolved). Native provider configuration and
 * authentication variables are inherited untouched; nothing Pi-specific is
 * initialized, and no capability the child did not already own survives —
 * including through the overlay, which is sanitized a second time so a
 * configured value can never reintroduce one.
 */
function composeNativeEnvironment(
  requestEnv: NodeJS.ProcessEnv | undefined,
  sharedEnv: Readonly<Record<string, string>>,
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv {
  const env = snapshotNativeEnvironment(requestEnv ?? process.env, platform);
  rejectAndStripInheritedHostCapabilities(env);
  // The overlay is a second environment source, so it gets the same
  // case-normalizing snapshot and the same fail-closed role rejection BEFORE it
  // merges. Without that, a Windows pair such as
  // `{ PI_REVIEW_GATE_RUNTIME_ROLE: "executor", pi_review_gate_runtime_role: "" }`
  // would uppercase sequentially and overwrite the nonempty authorization
  // marker with the empty alias before any check could see it.
  const overlay = snapshotNativeEnvironment(sharedEnv, platform);
  rejectAndStripInheritedHostCapabilities(overlay);
  for (const [name, value] of Object.entries(overlay)) {
    if (typeof value !== "string" || containsControlCharacter(name) || containsControlCharacter(value)) {
      throw refuse("a configured shared environment entry is not a printable string");
    }
    // The snapshot already carries exactly one canonical spelling per name, so
    // the overlay targets the entry the child resolves instead of adding a
    // second variant it could pick either way.
    env[name] = value;
  }
  // Belt and braces: no capability survives the merge in any spelling.
  rejectAndStripInheritedHostCapabilities(env);
  return env;
}

function isUsableRegularFile(candidate: string): boolean {
  try {
    return statSync(candidate).isFile();
  } catch {
    return false;
  }
}

/**
 * The shipped launcher's own cmd quoting and trusted `cmd.exe` resolution,
 * loaded through the shared launch preparation (src/cli-launch-preparation.ts)
 * so this module keeps no second copy of either rule.
 */
function loadLauncherHelpers(): ReturnType<typeof loadSharedLauncherHelpers> {
  return loadSharedLauncherHelpers(refuse);
}

/**
 * Render one located file and its complete literal argv as a launch
 * descriptor. A Windows `.cmd`/`.bat` shim is the shared trusted batch
 * rendering (`/d /s /v:off /c "…"` through the parent's trusted cmd.exe, the
 * launcher's single `cmdQuote` authority, and the one percent carrier — see
 * `renderWindowsBatchInvocation`); POSIX and a Windows native executable are a
 * direct argv descriptor of the file itself.
 */
function renderNativeInvocation(
  file: string,
  argv: readonly string[],
  platform: NodeJS.Platform,
  parentEnvironment: NodeJS.ProcessEnv,
  env: NodeJS.ProcessEnv,
): { file: string; args: string[]; commandLine?: string; env: NodeJS.ProcessEnv } {
  const prepared = renderCliInvocation({ file, args: argv, env, platform, parentEnvironment, refuse });
  return prepared.kind === "windows-batch"
    ? { file: prepared.file, args: prepared.args, commandLine: prepared.commandLine, env: prepared.env }
    : { file: prepared.file, args: prepared.args, env: prepared.env };
}

/**
 * The closed Codex global options whose configuration semantics the owned
 * backend process must receive. These are the provider's own configuration and
 * feature channels: `-c`/`--config` writes a configuration override and
 * `--enable`/`--disable` selects a feature flag, and both are read by the core
 * — which under an owned launch is the app-server child, not the TUI client.
 * Every other allowed operator option is either runtime UI state the native
 * protocol projects (a model choice, an attached image) or already refused by
 * the shared argv policy, so nothing here is a new permission or a new drop.
 */
const CODEX_BACKEND_CONFIG_OPTIONS: readonly string[] = ["-c", "--config", "--enable", "--disable"];

/**
 * The closed Codex spellings that select one of the operator's named provider
 * profiles. They are matched only as canonical option names from the ONE argv
 * scan — never as a substring of a value — so `-c profile=x` stays an ordinary
 * configuration override and a `--profile` past the `--` terminator stays
 * literal prompt data.
 */
const CODEX_NAMED_PROFILE_OPTIONS: readonly string[] = ["-p", "--profile"];

/**
 * The fixed prefix of the owned backend's control argv. It mirrors the closed
 * list the owned backend lease generates in `native-codex-backend.ts`: the
 * `app-server` subcommand, its ephemeral loopback listen URL, and its
 * capability-token authentication mode. This launcher renders that list rather
 * than generating it, so it validates it against these literals instead of
 * splicing whatever it is handed.
 */
const OWNED_BACKEND_CONTROL_PREFIX: readonly string[] = [
  "app-server",
  "--listen",
  "ws://127.0.0.1:0",
  "--ws-auth",
  "capability-token",
  "--ws-token-sha256",
];

/** The control argv's trailing operand: a lowercase SHA-256 digest, and nothing else. */
const OWNED_BACKEND_TOKEN_DIGEST = /^[0-9a-f]{64}$/u;

/**
 * Whether a configured command spells the provider's OWN executable — a direct
 * native invocation — rather than some other program that carries its own argv
 * ahead of the provider's (the documented `node wrapper.js <provider args>`
 * shape). The test is on the operator's own declared command: its final path
 * component is the backend's command word, with or without a native executable
 * extension.
 *
 * This is the whole distinction, and it is deliberately not an interpreter
 * allowlist: `node`, `bun`, `python`, or any custom launcher is simply "not the
 * provider's own executable", and gets its configured leading argv preserved on
 * both children. What it settles is the one question the owned split cannot ask
 * the argv itself — whether a bare positional is the provider's prompt (which
 * belongs to the interactive TUI alone) or an argument of the program being
 * launched (which both children need).
 */
const DIRECT_PROVIDER_COMMAND: Readonly<Record<NativeCliBackend, RegExp>> = {
  claude: /(?:^|[/\\])claude(?:\.(?:exe|cmd|bat))?$/iu,
  codex: /(?:^|[/\\])codex(?:\.(?:exe|cmd|bat))?$/iu,
};

/**
 * Where the provider's own argv begins inside a configured argument list: the
 * one program-prefix rule shared by the owned backend split and restoration.
 *
 * A direct provider executable owns no argv of its own, so nothing ahead of
 * its first option is a program prefix: those tokens are its prompt. Any other
 * program keeps the configured tokens ahead of the provider's option parsing,
 * exactly as the TUI receives them.
 */
function nativeProgramArgvStart(
  backend: NativeCliBackend,
  command: string,
  scan: NativeArgPositionScan,
  argsLength: number,
): number {
  return DIRECT_PROVIDER_COMMAND[backend].test(command)
    ? 0
    : (scan.options.length > 0
      ? scan.options[0].tokenIndex
      : (scan.terminatorIndex !== -1 ? scan.terminatorIndex : argsLength));
}

/** Bound on symlink hops followed while recognizing a Claude alias (the kernel's own ELOOP bound). */
const MAX_CLAUDE_ALIAS_LINK_HOPS = 40;

/**
 * #912: recognize the selected Claude image without requiring a matching PATH
 * entry. True when the canonical `file` is itself named as Claude, or when the
 * configured alias's own symlink chain (starting at the `located` path the
 * spawn would use) passes through an entry named as Claude that resolves to
 * exactly that same canonical `file`. Relative link targets stay literal, since
 * lexically normalizing `..` can name a different file. Any read failure or an
 * over-long chain is simply "not recognized"; nothing is executed.
 */
async function namesResolvedClaudeLink(located: string, file: string): Promise<boolean> {
  if (DIRECT_PROVIDER_COMMAND.claude.test(file)) return true;
  let current = located;
  for (let hops = 0; hops < MAX_CLAUDE_ALIAS_LINK_HOPS; hops += 1) {
    try {
      const target = await readlink(current);
      current = isAbsolute(target) ? target : `${dirname(current)}/${target}`;
      if (DIRECT_PROVIDER_COMMAND.claude.test(current)) return await realpath(current) === file;
    } catch {
      return false;
    }
  }
  return false;
}

/** The ELF magic: the only native image the Linux daemon inventory ever enters. */
const LINUX_NATIVE_IMAGE_MAGIC: readonly number[] = [0x7f, 0x45, 0x4c, 0x46];

/**
 * #912: a non-spawning read of the canonical executable's head that answers one
 * question only — is this image POSITIVELY known not to be a native executable
 * the daemon inventory could ever enter? `non-native` is returned only for a
 * readable regular file whose head is not the host's native image (a `#!`
 * POSIX shell or JavaScript shim, any other text, a foreign format), which the
 * inventory's own pre-spawn assessment refuses before it spawns. Everything
 * else — an unreadable, non-regular, or vanished file, a read error — is
 * `unproven`: the caller keeps every existing fail-closed route and inventory
 * check rather than treating a failed observation as permission to skip them.
 * Nothing is executed, and the file is opened without following a link.
 */
async function classifyClaudeInventoryImage(
  file: string,
  platform: NodeJS.Platform,
): Promise<"native" | "non-native" | "unproven"> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(file, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
    const opened = handle;
    const stats = await opened.stat({ bigint: true });
    if (!stats.isFile()) return "unproven";
    const read = async (position: number, length: number): Promise<Uint8Array> => {
      const buffer = Buffer.alloc(length);
      let offset = 0;
      while (offset < length) {
        const { bytesRead } = await opened.read(buffer, offset, length - offset, position + offset);
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
      return buffer.subarray(0, offset);
    };
    if (platform === CLAUDE_INBOX_DARWIN_PLATFORM) {
      return (await classifyDarwinNativeExecutable(read, stats.size)) === null ? "non-native" : "native";
    }
    const head = await read(0, LINUX_NATIVE_IMAGE_MAGIC.length);
    return head.byteLength === LINUX_NATIVE_IMAGE_MAGIC.length
      && LINUX_NATIVE_IMAGE_MAGIC.every((byte, index) => head[index] === byte) ? "native" : "non-native";
  } catch {
    return "unproven";
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/**
 * Configured options that can carry startup INPUT into the first turn, which a
 * restored conversation must never receive again. Restoration refuses them in
 * real option position (any spelling) rather than proving they do not submit,
 * and a fresh launch never consults this list. Claude `--file` downloads file
 * resources into the startup; Codex `-i`/`--image` attaches images to the
 * initial prompt.
 */
const NATIVE_RESTORE_INPUT_OPTIONS: Readonly<Record<NativeCliBackend, readonly string[]>> = {
  claude: ["--file"],
  codex: ["-i", "--image"],
};

/**
 * Configured options that would let the provider pick a DIFFERENT conversation
 * than the exact restored one. Claude `--from-pr` resumes a pull-request-linked
 * session or opens a picker; combined with `--resume <uuid>` the outcome would
 * no longer be one proven conversation. Restoration only; a fresh launch never
 * consults this list.
 */
const NATIVE_RESTORE_SELECTION_OPTIONS: Readonly<Record<NativeCliBackend, readonly string[]>> = {
  claude: ["--from-pr"],
  codex: [],
};

/** The exact Codex subcommand word of a native resume. */
const CODEX_RESUME_SUBCOMMAND = "resume";

/** Claude's documented exact-resume option. */
const CLAUDE_RESUME_OPTION = "--resume";

/** The two remote options a Codex `resume` subcommand receives from the owned lease, in order. */
const CODEX_REMOTE_CONNECTION_OPTIONS: readonly string[] = ["--remote", "--remote-auth-token-env"];

/** A refusal of one restoration; fixed text that never carries the id, a value, or a path. */
function refuseRestore(targetId: string, reason: string): Error {
  return refuse(`target "${targetId}" cannot restore a native conversation because ${reason}`);
}

/**
 * Claude options whose split operand is system-prompt CONFIGURATION that the
 * shared scanner does not list as value-taking. Restoration alone reads the
 * token after one of these as that option's operand (never as a positional
 * prompt); the fresh scanner, its insertion position, and every fresh launch
 * stay exactly as they were. An occurrence with no usable operand — last in
 * the option area, or followed by an option spelling or `--` — is ambiguous and
 * refuses the restore instead of letting the restoration tokens become its value.
 */
/**
 * The one supported script-consuming interpreter command shape a restore
 * accepts a program prefix for: `node`, optionally `.exe`, by its final path
 * component. Restoration only; fresh composition never consults it.
 */
const NODE_INTERPRETER_COMMAND = /(?:^|[/\\])node(?:\.exe)?$/iu;

const NATIVE_RESTORE_CONFIG_VALUE_OPTIONS: Readonly<Record<NativeCliBackend, readonly string[]>> = {
  claude: ["--system-prompt"],
  codex: [],
};

/**
 * Prove that a configured argument list carries no startup input before a
 * restoration composes it, using the ONE scan's real option positions.
 *
 * Restoration refuses — never strips or rewrites — every token the provider
 * would read as user input: every token past a `--` terminator, every
 * input-bearing or conversation-selecting option above, and every positional
 * that is not a proven program-prefix token or an option operand. Option
 * operands (`--model x`, `--append-system-prompt …`, `--system-prompt …`,
 * `-c key=value`) are configuration, not input. A bare trailing `--` carries
 * nothing and stays, because the restoration tokens are inserted before it.
 * Configured resume/continue/fork/permission/workspace spellings were already
 * refused by the scan itself and stay refused.
 *
 * The program prefix is PROVED here, not assumed. The fresh owned split treats
 * every positional ahead of a wrapper's first option as the wrapper's own argv,
 * which is a permissive heuristic: a wrapper that forwards its arguments would
 * replay `wrapper.js "initial prompt" --model x`'s prompt, and a passthrough
 * wrapper (`exec claude "$@"`) would forward even a lone existing filename as a
 * prompt. File existence alone therefore proves nothing about how a command
 * consumes its first positional. A restore accepts a program prefix only for
 * the one supported script-consuming interpreter shape, the documented
 * `node wrapper.js <provider args>`: the command is `node` (or `node.exe`), the
 * prefix is exactly ONE leading positional, and it names an existing regular
 * file (absolute, or relative to the workspace the child is spawned in).
 * Anything else — any other wrapper command with a leading positional, a
 * second leading positional, a prefix token that is not an existing file, or
 * any positional after it — is ambiguous and refuses the restore. A direct
 * provider executable has no program prefix at all. All of this is
 * restore-only: fresh composition keeps its existing prefix behavior.
 */
function assertRestorableNativeArgs(
  backend: NativeCliBackend,
  args: readonly string[],
  targetId: string,
  command: string,
  scan: NativeArgPositionScan,
  cwd: string,
): void {
  if (scan.terminatorIndex !== -1 && scan.terminatorIndex < args.length - 1) {
    throw refuseRestore(targetId, "its shared args carry prompt data after the -- terminator, which would be replayed into the restored conversation");
  }
  const optionAreaEnd = scan.terminatorIndex === -1 ? args.length : scan.terminatorIndex;
  const operandIndices = new Set<number>();
  for (const option of scan.options) {
    if (option.operand !== undefined) {
      // The scan knows an undocumented option's split operand is data even when
      // it spells another option (`--prefill --file`), and such a value can never
      // be proved not to be startup input: refuse it directly rather than leave
      // it to the raw positional check below, which accepts option-shaped tokens.
      if (NATIVE_ARGUMENT_POLICIES[backend].undocumentedValueOptions?.includes(option.name) === true) {
        throw refuseRestore(targetId, `its shared args include an unproven startup value for ${option.name}`);
      }
      // A well-formed variadic run's continuation values (Claude
      // `--mcp-config a.json b.json`) are scanner-proven operands too; a
      // malformed run whose operand is `--` proves nothing past it.
      const operandCount = 1 + (option.operand === "--" ? 0 : (option.variadicValues?.length ?? 0));
      for (let offset = 1; offset <= operandCount; offset += 1) operandIndices.add(option.tokenIndex + offset);
    }
    if (NATIVE_RESTORE_INPUT_OPTIONS[backend].includes(option.name)) {
      throw refuseRestore(targetId, `its shared args include the startup input option ${option.name}, which cannot be proved not to submit input into the restored conversation`);
    }
    if (NATIVE_RESTORE_SELECTION_OPTIONS[backend].includes(option.name)) {
      throw refuseRestore(targetId, `its shared args include the conversation selection option ${option.name}`);
    }
    if (option.attached === undefined && NATIVE_RESTORE_CONFIG_VALUE_OPTIONS[backend].includes(option.name)) {
      const operandIndex = option.tokenIndex + 1;
      // A literal `--` value (which Claude hands to a required option) proves
      // nothing either: the restore stays refused exactly as before.
      if (operandIndex >= optionAreaEnd || args[operandIndex] === "--" || parseOption(args[operandIndex]) !== undefined) {
        throw refuseRestore(targetId, `its shared args spell ${option.name} without a value it can be proved to carry`);
      }
      operandIndices.add(operandIndex);
    }
  }
  const programStart = nativeProgramArgvStart(backend, command, scan, args.length);
  if (programStart > 1) {
    throw refuseRestore(targetId, "its wrapper command carries more than one leading positional, which cannot be proved not to be a forwarded initial prompt");
  }
  if (programStart === 1) {
    // Only the supported Node interpreter shape establishes that the first
    // positional selects a script instead of being forwarded provider input.
    if (!NODE_INTERPRETER_COMMAND.test(command)) {
      throw refuseRestore(targetId, "its wrapper command has no proven script-consuming interpreter prefix");
    }
    const prefix = args[0];
    if (!isUsableRegularFile(isAbsolute(prefix) ? prefix : join(cwd, prefix))) {
      throw refuseRestore(targetId, "its wrapper command's leading positional is not an existing script file, so it cannot be proved not to be a forwarded initial prompt");
    }
  }
  for (let index = programStart; index < optionAreaEnd; index += 1) {
    if (operandIndices.has(index)) continue;
    if (parseOption(args[index]) === undefined) {
      throw refuseRestore(targetId, "its shared args include a positional initial prompt, which would be replayed into the restored conversation");
    }
  }
}

/**
 * Validate the owned lease's connection for a restoration: exactly the Codex
 * `resume` subcommand's two remote options, each with one non-option value.
 * Anything else could consume or shift the conversation operand that follows,
 * so it is refused with fixed text; nothing of it is echoed.
 */
function assertOwnedResumeConnectionArgs(connectionArgs: readonly string[]): void {
  const shaped = connectionArgs.length === CODEX_REMOTE_CONNECTION_OPTIONS.length * 2
    && CODEX_REMOTE_CONNECTION_OPTIONS.every((name, position) => {
      const value = connectionArgs[position * 2 + 1];
      return connectionArgs[position * 2] === name
        && typeof value === "string" && value.length > 0 && !value.startsWith("-");
    });
  if (!shaped) {
    throw refuse("the owned Codex TUI connection is not exactly the resume subcommand's --remote and --remote-auth-token-env options");
  }
}

/**
 * Validate the CLOSED control argv the lease generated. Every message is fixed
 * text: a rejected list is never echoed, because its final operand is the
 * token digest.
 */
function assertOwnedBackendControlArgs(controlArgs: readonly string[]): string[] {
  const malformed = (): never => {
    throw refuse("the owned Codex backend control arguments are not the closed app-server capability-token argv");
  };
  if (!Array.isArray(controlArgs) || controlArgs.length !== OWNED_BACKEND_CONTROL_PREFIX.length + 1) malformed();
  for (let index = 0; index < OWNED_BACKEND_CONTROL_PREFIX.length; index += 1) {
    if (controlArgs[index] !== OWNED_BACKEND_CONTROL_PREFIX[index]) malformed();
  }
  const digest = controlArgs[OWNED_BACKEND_CONTROL_PREFIX.length];
  if (typeof digest !== "string" || !OWNED_BACKEND_TOKEN_DIGEST.test(digest)) {
    throw refuse("the owned Codex backend control arguments do not end in a lowercase SHA-256 token digest");
  }
  return [...controlArgs];
}

/**
 * Validate the lease's private TUI connection material and copy it. The
 * connection arguments are the provider's own remote-attachment options: they
 * are inserted literally, they are never inspected for meaning, and neither
 * they nor the environment is ever logged or reported. A connection with no
 * argument would silently start a TUI attached to nothing, so it is refused.
 *
 * `namedStartup` is one of this plan's own construction-time facts, never a
 * caller claim, and it decides the single rule about the connection's optional
 * named-startup receipt. A named startup render REQUIRES one exact provider
 * conversation UUID — the receipt of the one thread the owner created and named
 * for this launch — because starting this launch unnamed, or letting the
 * provider resolve a conversation itself, is exactly what that render exists to
 * prevent. Every other render REFUSES a receipt, so an id proved for one launch
 * can never be spliced into another launch's argv. No refusal echoes any part of
 * the connection or the receipt.
 */
function assertOwnedTuiConnection(
  connection: NativeCodexOwnedTuiConnection,
  namedStartup: boolean,
): {
  readonly args: string[];
  readonly env: NodeJS.ProcessEnv;
  readonly namedStartupConversationId?: string;
} {
  if (connection === null || typeof connection !== "object" || Array.isArray(connection)) {
    throw refuse("an owned Codex TUI connection object is required");
  }
  const args = (connection as { args?: unknown }).args;
  if (!Array.isArray(args) || args.length === 0
    || args.some((token) => typeof token !== "string" || containsControlCharacter(token))) {
    throw refuse("the owned Codex TUI connection carries no printable connection arguments");
  }
  const env = (connection as { env?: unknown }).env;
  if (env === null || typeof env !== "object" || Array.isArray(env)) {
    throw refuse("the owned Codex TUI connection carries no environment");
  }
  const receipt = (connection as { namedStartupConversationId?: unknown }).namedStartupConversationId;
  if (receipt === undefined) {
    if (namedStartup) {
      throw refuse("the owned Codex named startup render requires the receipt of the one conversation this launch created and named");
    }
    return { args: [...args] as string[], env: { ...(env as NodeJS.ProcessEnv) } };
  }
  if (!namedStartup) {
    throw refuse("the owned Codex TUI connection carries a named startup conversation receipt on a launch that requested no named startup");
  }
  if (!isNativeConversationId(receipt)) {
    throw refuse("the owned Codex named startup conversation receipt is not one exact provider conversation UUID");
  }
  return { args: [...args] as string[], env: { ...(env as NodeJS.ProcessEnv) }, namedStartupConversationId: receipt };
}

/** What one owned Codex launch resolved once, before any environment or artifact work. */
interface OwnedCodexLaunchFacts {
  /** The ONE argv scan the plan's TUI renderer inserts the connection into. */
  readonly scan: NativeArgPositionScan;
  /**
   * The configured tokens that sit ahead of the provider's own option parsing:
   * the launch command's own argv, such as the script of a documented
   * `node wrapper.js <provider args>` target. The backend runs the SAME resolved
   * program as the TUI, so it receives this prefix unchanged and in order;
   * without it a wrapper target would exec the interpreter with bare provider
   * arguments and never start the intended backend.
   *
   * Empty for a command that spells the provider's own executable: a direct
   * native invocation has no argv of its own to carry, so every positional in
   * its configured args is the provider's prompt and stays on the TUI alone.
   */
  readonly programPrefixArgs: readonly string[];
  /** The operator's global configuration and feature tokens, in configured order. */
  readonly backendConfigArgs: readonly string[];
}

/**
 * Read the configured argv once for an owned Codex launch, refusing before the
 * environment clone, the hook preparation, any artifact, and any process.
 *
 * A named profile is refused outright rather than forwarded or dropped: this
 * host does not route profile-scoped provider configuration into a separate
 * owned backend, so forwarding it would leave the TUI's core on one profile and
 * the backend that actually executes hooks and MCP servers on another, and
 * dropping it would run the operator's default profile while they asked for a
 * named one. The refusal is the typed, code-carrying, content-free
 * `NativeCodexOwnedProfileUnsupportedError`, so the owner maps it through its
 * existing sanitizing error lanes; every other failure keeps its existing
 * sanitization.
 *
 * The same scan yields the backend's global configuration block. A value-taking
 * option that carries no value cannot be placed ahead of the backend
 * subcommand — the subcommand word would become its operand — so that
 * malformed spelling refuses clearly instead of rendering a shifted command.
 *
 * The same scan also fixes the launch command's own prefix: the configured
 * tokens before the first real option, which is exactly where the documented
 * wrapper shape puts its own argv (`node wrapper.js -c key=value`). Positionals
 * at or after that first option, and everything past a `--` terminator, are the
 * provider's own prompt data and stay on the TUI alone, so no prompt ever
 * reaches the backend. A command that spells the provider's own executable
 * (`codex`, `/usr/local/bin/codex`, `codex.cmd`) has no program prefix at all,
 * so its leading positional — the provider's prompt, whether or not configuration
 * options follow it — is TUI-only data and the backend stays the closed
 * app-server invocation.
 *
 * What remains genuinely ambiguous is reported rather than guessed: a custom
 * program whose final path component happens to spell the provider's word while
 * actually being a wrapper, or an interpreter whose leading argv mixes its own
 * arguments with forwarded prompt text. This launcher never refuses for either
 * shape and never inspects the program beyond the operator's declared command.
 */
function prepareOwnedCodexLaunchFacts(
  backend: NativeCliBackend,
  args: readonly string[],
  targetId: string,
  command: string,
): OwnedCodexLaunchFacts {
  const scan = scanNativeArgPositions(backend, args, targetId);
  if (scan.options.some((option) => CODEX_NAMED_PROFILE_OPTIONS.includes(option.name))) {
    throw new NativeCodexOwnedProfileUnsupportedError();
  }
  const programArgvStart = nativeProgramArgvStart(backend, command, scan, args.length);
  const backendConfigArgs: string[] = [];
  for (const option of scan.options) {
    if (!CODEX_BACKEND_CONFIG_OPTIONS.includes(option.name)) continue;
    const token = args[option.tokenIndex];
    if (typeof token !== "string") {
      throw refuse("an owned Codex backend configuration option has no configured token");
    }
    backendConfigArgs.push(token);
    if (option.attached !== undefined) continue;
    if (option.operand === undefined || args[option.tokenIndex + 1] !== option.operand) {
      throw refuse("an owned Codex backend configuration or feature option is configured without a value");
    }
    backendConfigArgs.push(option.operand);
  }
  return { scan, programPrefixArgs: args.slice(0, programArgvStart), backendConfigArgs };
}

/**
 * The base environment of one owned backend child: the same sanitized operator
 * environment the TUI child starts from, so `CODEX_HOME` and every other native
 * setting resolve identically in both processes, minus the clipboard marker the
 * host imposes on the interactive TUI alone. An operator's own value for that
 * key is not a host imposition and is preserved exactly.
 *
 * The clone is taken before this launch's hook bootstrap marker is written to
 * the TUI environment: the marker belongs where the hook command runs, and
 * `renderBackend` applies it to the environment the lease hands back.
 */
function ownedCodexBackendEnvironment(
  composed: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  operatorClipboardValue: string | undefined,
): NodeJS.ProcessEnv {
  const backendEnv = { ...composed };
  if (operatorClipboardValue === undefined) deleteCodexTerminalClipboardMode(backendEnv, platform);
  else applyCodexTerminalClipboardMode(backendEnv, platform, operatorClipboardValue);
  return backendEnv;
}

/** Everything one owned Codex plan needs; the caller owns every field. */
interface OwnedCodexLaunchPlanInput {
  readonly file: string;
  readonly cwd: string;
  readonly args: readonly string[];
  readonly facts: OwnedCodexLaunchFacts;
  readonly platform: NodeJS.Platform;
  readonly parentEnvironment: NodeJS.ProcessEnv;
  readonly backendEnv: NodeJS.ProcessEnv;
  /** The hook flags this launch's ONE preparation produced, empty when it armed nothing. */
  readonly hookArgs: readonly string[];
  /** The hook marker entries of that same preparation, empty when it armed nothing. */
  readonly hookEnvironment: Readonly<Record<string, string>>;
  /**
   * The native MCP relay flags this launch's ONE preparation produced for the
   * owned backend, empty when it armed nothing. They carry no secret.
   */
  readonly mcpArgs?: readonly string[];
  /**
   * The validated private restoration id of this launch, absent for a fresh
   * launch. Held in the TUI renderer's closure only: never a plan field, never
   * part of the backend render.
   */
  readonly resumeConversationId?: string;
  /**
   * The trailing `-- <instruction>` of a fresh SessionSpawn startup request, empty
   * otherwise. Appended to the TUI render only: the backend never receives it.
   */
  readonly initialPromptOperandArgs?: readonly string[];
  /**
   * True only for a fresh startup request that carried a title, so this launch's
   * TUI render is the exact resume of the one conversation the owner creates and
   * names for it, followed by that request's own startup instruction. Like the
   * private resume id, it is held in the TUI renderer's closure only: never a
   * plan field, never part of the backend render, and never readable by the
   * caller that consumes the plan.
   */
  readonly namedStartup?: boolean;
}

/**
 * Build the plan of one owned Codex launch. Every fact is already resolved and
 * every artifact already staged by the ordinary preparation, so both renderers
 * are pure re-compositions of literal tokens: they stage nothing, spawn nothing,
 * mutate nothing they were given, and repeat identically.
 *
 * The Windows branch is the same trusted batch path the ordinary descriptor
 * uses, fed complete literal argv each time. It never re-quotes or appends to a
 * previously rendered `commandLine`, so `/d /s /v:off /c "…"`, the one percent
 * carrier, and the trusted parent `cmd.exe` stay exactly the established
 * convention for both children.
 */
function createOwnedCodexLaunchPlan(input: OwnedCodexLaunchPlanInput): NativeCodexOwnedLaunchPlan {
  const {
    file, cwd, args, facts, platform, parentEnvironment, backendEnv, hookArgs, hookEnvironment, resumeConversationId,
    initialPromptOperandArgs = [], mcpArgs = [], namedStartup = false,
  } = input;
  const render = (argv: readonly string[], env: NodeJS.ProcessEnv): NativeLaunchDescriptor =>
    ({ ...renderNativeInvocation(file, argv, platform, parentEnvironment, env), cwd });
  return {
    backendEnv,
    renderBackend: (controlArgs, environment) => {
      const control = assertOwnedBackendControlArgs(controlArgs);
      if (environment === null || typeof environment !== "object" || Array.isArray(environment)) {
        throw refuse("the owned Codex backend environment is required");
      }
      const env = { ...environment };
      // The hook channel and its marker belong to this child alone: the core
      // that runs the provider's hooks and MCP servers is the backend.
      applyNativeHookBootstrapEnvironment(env, hookEnvironment, platform);
      // Same program, same configured argv prefix, then the provider's global
      // configuration, then this launch's hook channel, then this launch's MCP
      // relay override (after the operator's own `-c` tokens, which it was
      // already proved not to collide with), then the app-server control argv.
      // Prompt and runtime-only arguments never cross over.
      return render([...facts.programPrefixArgs, ...facts.backendConfigArgs, ...hookArgs, ...mcpArgs, ...control], env);
    },
    renderTui: (connection) => {
      const { args: connectionArgs, env, namedStartupConversationId } = assertOwnedTuiConnection(connection, namedStartup);
      // The hosted TUI keeps the clipboard marker it has always carried; the
      // connection environment it arrives in is otherwise preserved exactly.
      applyCodexTerminalClipboardMode(env, platform);
      const insertion = facts.scan.insertionIndex;
      // A restoration renders the provider's exact resume subcommand in the same
      // real option position: every configured (already proved input-free)
      // global option ahead of it, the subcommand's own remote options, then the
      // one exact conversation operand. No prompt operand ever follows it.
      //
      // A named startup renders that same exact subcommand for the one
      // conversation the owner created and named on this launch's own backend,
      // and only then does the subcommand's optional prompt positional carry this
      // launch's generated startup instruction after the terminator (upstream
      // `codex-rs/cli/src/main.rs`, `ResumeCommand`, inspected at the
      // `rust-v0.172.0` tag: its session operand is one id and its prompt is one
      // optional trailing positional). The receipt is validated before anything is
      // composed, so a named startup never degrades into an unnamed fresh session,
      // a replayed startup input, or the provider's own "most recent" pick.
      let inserted = connectionArgs;
      if (resumeConversationId !== undefined) {
        assertOwnedResumeConnectionArgs(connectionArgs);
        inserted = [CODEX_RESUME_SUBCOMMAND, ...connectionArgs, resumeConversationId];
      } else if (namedStartupConversationId !== undefined) {
        assertOwnedResumeConnectionArgs(connectionArgs);
        inserted = [CODEX_RESUME_SUBCOMMAND, ...connectionArgs, namedStartupConversationId];
      }
      // A fresh startup request's prompt operand follows everything, after its own
      // `--` terminator, exactly as on the ordinary descriptor.
      const argv = [...args.slice(0, insertion), ...inserted, ...args.slice(insertion), ...initialPromptOperandArgs];
      return render(argv, env);
    },
  };
}

/**
 * Create the native interactive CLI launcher for one already-normalized
 * configuration (no live config, auth, or provider reads happen here).
 *
 * - With no `targetId`, the backend's default target is selected. An explicit
 *   `targetId` must match a current target whose backend is the requested
 *   backend, or the launch is refused: identity and backend never fall back to
 *   a first match or a substitution.
 * - The selected command is located by the shared application-command resolver
 *   against the child's effective environment, then canonicalized.
 * - The result is the ordinary `NativeLaunchDescriptor` the session host
 *   already consumes: canonical file, exact interactive argv, cloned sanitized
 *   environment, canonical workspace.
 * - Only a launcher constructed with `ownedCodexBackend: true` attaches a
 *   `NativeCodexOwnedLaunchPlan` to a Codex result, and it attaches nothing to
 *   any other backend. The mode changes no resolution, no guard, and no
 *   descriptor: it adds one preparation-only plan, one new refusal — a
 *   configured named profile, which this host cannot route to an owned backend —
 *   and the decline of this module's OWN status-hook preparation for exactly those
 *   planned Codex launches, so their real argv and environment carry no hook of
 *   ours while every operator-configured flag survives.
 */
export function createNativeCliLauncher(
  config: ReviewGateConfig,
  options: NativeCliLauncherOptions = {},
): NativeCliLauncher {
  if (options.ownedCodexBackend !== undefined && typeof options.ownedCodexBackend !== "boolean") {
    throw refuse("the owned Codex backend launcher option must be a boolean or absent");
  }
  const ownedCodexBackend = options.ownedCodexBackend === true;
  if (options.claudeVersionCommandRunner !== undefined && typeof options.claudeVersionCommandRunner !== "function") {
    throw refuse("the Claude version command runner launcher option must be a function or absent");
  }
  const claudeVersionCommandRunner = options.claudeVersionCommandRunner;
  if (options.darwinClaudeVersionProbe !== undefined && typeof options.darwinClaudeVersionProbe !== "function") {
    throw refuse("the Darwin Claude version probe launcher option must be a function or absent");
  }
  const darwinClaudeVersionProbe = options.darwinClaudeVersionProbe;
  if (options.windowsClaudeVersionProbe !== undefined && typeof options.windowsClaudeVersionProbe !== "function") {
    throw refuse("the Windows Claude version probe launcher option must be a function or absent");
  }
  const windowsClaudeVersionProbe = options.windowsClaudeVersionProbe;
  if (options.windowsClaudeVersionRunner !== undefined && typeof options.windowsClaudeVersionRunner !== "function") {
    throw refuse("the Windows Claude version runner launcher option must be a function or absent");
  }
  const windowsClaudeVersionRunner = options.windowsClaudeVersionRunner ?? createWindowsClaudeVersionRunnerForHost;
  if (options.windowsClaudeTargetTrust !== undefined && typeof options.windowsClaudeTargetTrust !== "function") {
    throw refuse("the Windows Claude target trust launcher option must be a function or absent");
  }
  const windowsClaudeTargetTrust = options.windowsClaudeTargetTrust ?? ((file: string): boolean => proveWindowsClaudeTargetTrust(file));
  if (options.nativeHookPreparation !== undefined && typeof options.nativeHookPreparation !== "function") {
    throw refuse("the native hook preparation launcher option must be a function or absent");
  }
  const nativeHookPreparation = options.nativeHookPreparation ?? prepareNativeHookLaunch;
  if (options.nativeMcpPreparation !== undefined && typeof options.nativeMcpPreparation !== "function") {
    throw refuse("the native MCP preparation launcher option must be a function or absent");
  }
  const nativeMcpPreparation = options.nativeMcpPreparation ?? prepareNativeMcpLaunch;
  if (options.nativeReviewPreparation !== undefined && typeof options.nativeReviewPreparation !== "function") {
    throw refuse("nativeReviewPreparation must be a function");
  }
  const nativeReviewPreparation = options.nativeReviewPreparation ?? prepareNativeReviewHookLaunch;
  if (options.codexVersionCommandRunner !== undefined && typeof options.codexVersionCommandRunner !== "function") {
    throw refuse("the Codex version command runner launcher option must be a function or absent");
  }
  const codexVersionCommandRunner = options.codexVersionCommandRunner;
  const readClaudeDaemon = options.claudeDaemonInventory ?? resolveNativeClaudeDaemonAttach;
  if (options.windowsClaudeAgentJob !== undefined && typeof options.windowsClaudeAgentJob !== "function") {
    throw refuse("the Windows Claude agent job reader launcher option must be a function or absent");
  }
  const readWindowsAgentJob = options.windowsClaudeAgentJob ?? readWindowsClaudeAgentJob;
  // #912 Windows: the marked attach-route opt-in is Windows-only and fail-closed
  // at construction. A launcher for any other platform, or one without a usable
  // permission policy, is refused here instead of quietly ignoring the option.
  let windowsAttachRouteStorage: NativeClaudeAttachStorageOptions | undefined;
  if (options.windowsClaudeAttachRoute !== undefined) {
    const option: unknown = options.windowsClaudeAttachRoute;
    const windowsPermissions = option !== null && typeof option === "object" && !Array.isArray(option)
      ? (option as { windowsPermissions?: unknown }).windowsPermissions : undefined;
    if ((options.platform ?? process.platform) !== "win32") {
      throw refuse("the Windows Claude attach-route launcher option is Windows-only");
    }
    const storage = { windowsPermissions } as NativeClaudeAttachStorageOptions;
    if (nativeClaudeAttachProtectionSupport("win32", storage) !== "verifiable") {
      throw refuse("the Windows Claude attach-route launcher option must carry the Windows permission policy");
    }
    windowsAttachRouteStorage = Object.freeze({ windowsPermissions: storage.windowsPermissions });
  }
  const storeSeam: unknown = options.windowsClaudeAttachRouteStore;
  if (storeSeam !== undefined && (storeSeam === null || typeof storeSeam !== "object"
    || typeof (storeSeam as { seedPath?: unknown }).seedPath !== "function"
    || typeof (storeSeam as { createSeed?: unknown }).createSeed !== "function"
    || typeof (storeSeam as { writeRoute?: unknown }).writeRoute !== "function")) {
    throw refuse("the Windows Claude attach-route store launcher option must provide seedPath, createSeed, and writeRoute functions or be absent");
  }
  for (const member of ["readSeed", "readRoute", "rearmRoute"]) {
    const value: unknown = storeSeam === undefined ? undefined : (storeSeam as Record<string, unknown>)[member];
    if (value !== undefined && typeof value !== "function") {
      throw refuse("the Windows Claude attach-route store saved-slot reads and rearm must be functions or absent");
    }
  }
  const windowsAttachRouteStore = options.windowsClaudeAttachRouteStore ?? WINDOWS_CLAUDE_ATTACH_ROUTE_STORE;
  // #911/#912 Windows: the storage opt-in of the fresh managed route (see
  // `claudeDaemonRestore`): the repository's Windows permission policy, created
  // once and only when such a route is actually staged.
  let freshWindowsRouteStorage: NativeClaudeAttachStorageOptions | undefined;
  const freshWindowsStorage = (): NativeClaudeAttachStorageOptions =>
    freshWindowsRouteStorage ??= Object.freeze({ windowsPermissions: createPeerStatePermissionPolicy({ platform: "win32" }) });
  const abortSeam: unknown = (windowsAttachRouteStore as { abortLaunch?: unknown }).abortLaunch;
  if (abortSeam !== undefined && typeof abortSeam !== "function") {
    throw refuse("the Windows Claude attach-route store abort must be a function or absent");
  }
  // A marked attempt must be able to release the seed it creates. Without a
  // store-owned abort the option is refused here, so no seed is ever created
  // that a refused attempt would have to leave behind (and none is unlinked by
  // a derived pathname in this module).
  if (windowsAttachRouteStorage !== undefined && typeof abortSeam !== "function") {
    throw refuse("the Windows Claude attach-route launcher option requires a store-owned launch abort, which the attach-route store does not provide yet");
  }
  // #912 Windows: the ONE store-owned abort of a marked attempt's saved seed,
  // shared by the refusal rollback and the descriptor's pre-spawn abort.
  // Memoized on the attempt, so concurrent and repeated callers share a single
  // store call; never after the handoff, and nothing without a seed. The latch
  // is set BEFORE the store is called (the call runs in a later microtask), so a
  // store that synchronously re-enters the lifecycle sees an abort in progress:
  // its `commit()` is refused and its `abort()` shares this one call.
  const abortWindowsAttempt = (attempt: WindowsMarkedAttempt): Promise<"released" | "retained"> | undefined => {
    const owned = attempt.seed;
    if (owned === undefined || attempt.committed || typeof abortSeam !== "function") return undefined;
    attempt.abort ??= Promise.resolve().then(async (): Promise<"released" | "retained"> => {
      try {
        // Route writes accepted before the latch settle first, so the store is never
        // asked to release a seed while a publication for it is still in flight
        // (no new write is accepted once the latch is set).
        await Promise.allSettled([...attempt.pendingRouteWrites]);
        // The callable verified at construction, on its original store receiver:
        // never a second lookup of `abortLaunch`.
        return await Reflect.apply(abortSeam, windowsAttachRouteStore,
          [owned.stateRoot, owned.seed, windowsAttachRouteStorage!]) === "released"
          ? "released" : "retained";
      } catch {
        // A store abort that cannot complete leaves the records under the store's
        // own protection; the attempt is still refused.
        return "retained";
      }
    });
    return attempt.abort;
  };
  // #912 Windows: the closed rollback of a refused marked attempt — every lease it
  // acquired, once each, through the proof registry (or the captured cleanup
  // for a lane that never proved), then its seed through the one store-owned abort. A no-op for every other
  // launch, whose record stays empty.
  const rollbackWindowsAttempt = async (attempt: WindowsMarkedAttempt): Promise<void> => {
    for (const owned of attempt.leases) {
      const proved = attempt.verified.find((record) => record.owned === owned);
      if (proved === undefined) await releaseWindowsMarkedLease(attempt.released, owned);
      else releaseVerifiedWindowsLease(proved);
    }
    await abortWindowsAttempt(attempt);
  };
  // The staging lifecycle a successful marked descriptor carries (see
  // NativeCliWindowsClaudeAttachRouteStaging). Both operations decide
  // synchronously, so an abort that has started always wins a later commit.
  const windowsAttachRouteStaging = (attempt: WindowsMarkedAttempt): NativeCliWindowsClaudeAttachRouteStaging => Object.freeze({
    abort: (): Promise<"released" | "retained" | "committed"> => {
      if (attempt.committed) return Promise.resolve("committed" as const);
      return abortWindowsAttempt(attempt) ?? Promise.resolve("retained" as const);
    },
    commit: (): boolean => {
      if (attempt.abort !== undefined) return false;
      attempt.committed = true;
      return true;
    },
  });
  const launchAttempt = async (
    backend: NativeCliBackend,
    request: NativeCliLaunchRequest,
    attempt: WindowsMarkedAttempt,
  ): Promise<NativeCliLaunchDescriptor> => {
    const platform = options.platform ?? process.platform;
    assertSupportedPlatform(platform);
    if (backend !== "claude" && backend !== "codex") {
      throw refuse(`"${String(backend)}" is not a native interactive CLI backend`);
    }
    if (request === null || typeof request !== "object") {
      throw refuse("a native CLI launch request with a workspace and environment is required");
    }
    const records = nativeCliTargetRecords(config);
    const targetId = request.targetId;
    const record = targetId === undefined
      ? records.find((candidate) => candidate.target.backend === backend
        && candidate.target.id === NATIVE_CLI_DEFAULT_TARGET_IDS[backend])
      : records.find((candidate) => candidate.target.id === targetId);
    if (!record) {
      throw refuse(`target ${JSON.stringify(targetId ?? NATIVE_CLI_DEFAULT_TARGET_IDS[backend])} is not a configured native interactive CLI target`);
    }
    if (record.target.backend !== backend) {
      throw refuse(`target "${record.target.id}" is a ${BACKEND_LABEL[record.target.backend]} target and cannot launch a ${BACKEND_LABEL[backend]} session`);
    }
    const { target, command, args, env: sharedEnv } = record;
    // Trusted-owner compatibility request: shape-checked before any environment,
    // discovery, hook, or artifact work so a malformed request stages nothing.
    const compatibilityRequest: unknown = request.claudeInboxCompatibility;
    if (compatibilityRequest !== undefined && typeof compatibilityRequest !== "boolean") {
      throw refuse("the Claude inbox compatibility request must be a boolean or absent");
    }
    const claudeInboxCompatibilityRequested = compatibilityRequest === true;
    const requiresMcpRequest: unknown = request.claudeInboxRequiresNativeMcp;
    if (requiresMcpRequest !== undefined && typeof requiresMcpRequest !== "boolean") {
      throw refuse("the Claude inbox native MCP scope must be a boolean or absent");
    }
    const claudeInboxRequiresNativeMcp = requiresMcpRequest === true;
    const codexCompatibilityRequest: unknown = request.codexCallbackCompatibility;
    if (codexCompatibilityRequest !== undefined && typeof codexCompatibilityRequest !== "boolean") {
      throw refuse("the Codex callback compatibility request must be a boolean or absent");
    }
    const codexCallbackCompatibilityRequested = codexCompatibilityRequest === true;

    // A bare name must be one exact filename: a whitespace- or
    // metacharacter-bearing "name" is a shell command line, and no shell is
    // ever involved in a native launch. An explicit path is a whole filename
    // and may legitimately contain spaces or quotes.
    assertSingleExecutableName(command, platform, refuse, `target "${target.id}"`);

    // Owned Codex backend mode reads the configured argv once, here, before the
    // environment clone, the hook preparation, any artifact, and any process:
    // the profile refusal must cost nothing, and the plan's renderers need the
    // same real-option-position facts this module's ONE scanner produces. A
    // Claude launch never enters this branch, so the mode attaches no plan and
    // changes nothing about it.
    const ownedFacts = ownedCodexBackend && backend === "codex"
      ? prepareOwnedCodexLaunchFacts(backend, args, target.id, command)
      : undefined;

    // Private restoration intent: validated here, still before the environment
    // clone, the hook preparation, any artifact, and any process, so a refusal
    // stages nothing and reaches the caller's ordinary launch failure path. An
    // absent id leaves every step below exactly as a fresh launch composes it.
    let restoreArgs: readonly string[] = [];
    const resumeConversationId = request.resumeConversationId;
    if (resumeConversationId !== undefined) {
      if (!isNativeConversationId(resumeConversationId)) {
        throw refuse("the native conversation restore id is not one exact provider conversation UUID");
      }
      // A restore is the remembered target or nothing: the default target is
      // never substituted for a missing identity.
      if (targetId === undefined) {
        throw refuse("a native conversation restore requires its exact remembered launch target");
      }
      if (backend === "codex" && ownedFacts === undefined) {
        // Only the owned plan's remote resume form is the proven Codex restore.
        throw refuseRestore(target.id, "an ordinary (non-owned) Codex launch has no proven exact resume form; it is refused rather than started fresh");
      }
      const scan = ownedFacts?.scan ?? scanNativeArgPositions(backend, args, target.id);
      // The restore's program-prefix proof reads the workspace the child is
      // spawned in; the same canonicalization runs again below, unchanged.
      assertRestorableNativeArgs(backend, args, target.id, command, scan, canonicalNativeWorkspace(request.workspace));
      if (backend === "codex") {
        // The owned TUI attaches to its own backend over `--remote`, which an
        // operator-configured daemon isolation flag contradicts; it is refused,
        // never silently dropped.
        if (scan.options.some((option) => option.name === CODEX_NO_DAEMON_ARG)) {
          throw refuseRestore(target.id, `its shared args include ${CODEX_NO_DAEMON_ARG}, which a remote resume of the owned backend cannot combine with`);
        }
        // The ordinary descriptor of an owned launch is never what the owner
        // spawns (it spawns `renderTui`), but it still names this exact
        // conversation so it can never describe a fresh one.
        restoreArgs = [CODEX_RESUME_SUBCOMMAND, resumeConversationId];
      } else {
        restoreArgs = [CLAUDE_RESUME_OPTION, resumeConversationId];
      }
    }

    // Fresh SessionSpawn startup request: validated here, before the environment
    // clone, the hook preparation, any artifact, and any process. It is a fresh
    // conversation by definition, so it is never combined with a restoration.
    let initialPromptArgs: NativeInitialPromptArgTokens | undefined;
    if (request.initialPrompt !== undefined) {
      if (resumeConversationId !== undefined) {
        throw refuse("a native startup request cannot be combined with a conversation restore");
      }
      initialPromptArgs = nativeInitialPromptArgs(
        backend,
        request.initialPrompt,
        target.id,
        target.id === NATIVE_CLI_DEFAULT_TARGET_IDS[backend] && args.length === 0,
        // Only a launcher in owned Codex backend mode has the private backend a
        // named thread can belong to, so only such a launch may carry a title.
        ownedFacts !== undefined,
      );
    }
    // A titled owned Codex startup is a create-then-resume, never an unnamed
    // fresh launch: the conversation its instruction belongs to does not exist
    // until the owner creates and names it on this launch's backend, and the
    // plan's TUI render refuses to compose anything without that receipt. So the
    // standalone descriptor of such a launch deliberately carries no startup
    // operand at all (see the composition below): it can never deliver this
    // request's prompt to a conversation the request never named.
    const namedStartup = initialPromptArgs?.named === true;

    // Owner-supplied native MCP relay: the option's shape and its bootstrap's
    // backend are validated here, before the environment clone, the hook
    // preparation, any artifact, and any process, so a malformed or
    // cross-backend request stages nothing at all.
    let mcpBootstrap: NativeMcpBootstrap | undefined;
    let mcpServerName: string | undefined;
    let mcpStartupCatalog: NativeCliNativeMcpStartupCatalog | undefined;
    if (request.nativeMcp !== undefined) {
      const option: unknown = request.nativeMcp;
      const record = option !== null && typeof option === "object" && !Array.isArray(option)
        ? option as { bootstrap?: unknown; serverName?: unknown }
        : undefined;
      const candidate = record?.bootstrap;
      mcpBootstrap = parseNativeMcpBootstrap(candidate);
      if (mcpBootstrap === undefined) {
        throw refuse("the native MCP launch option must carry the broker's native MCP bootstrap object");
      }
      if (mcpBootstrap.backend !== backend) {
        throw refuse(`the native MCP bootstrap is registered for ${mcpBootstrap.backend} and cannot arm a ${backend} launch`);
      }
      const serverName = record?.serverName;
      if (!isValidNativeMcpServerName(serverName)) {
        throw refuse(`the native MCP launch option must carry the stable host MCP server name ("${NATIVE_MCP_SERVER_NAME_PREFIX}" followed by ${NATIVE_MCP_SERVER_NAME_SUFFIX_LENGTH} lowercase hexadecimal digits)`);
      }
      mcpServerName = serverName;
      // #911: an optional metadata-only startup catalog, copied now and kept only
      // for a Codex continuity bootstrap. Its strict validation is the staging
      // encoder's; anything unusable simply stages nothing.
      const catalog: unknown = (record as { startupCatalog?: unknown } | undefined)?.startupCatalog;
      if (catalog !== undefined && backend === "codex" && mcpBootstrap.codexContinuity === true) {
        mcpStartupCatalog = copyNativeMcpStartupCatalogOption(catalog);
      }
    }

    // #912 Windows: a marked attach-route attempt exists only on a launcher that
    // explicitly opted in, for a Claude request that carries attach routing. Its
    // shape is decided here, before the environment clone, discovery, any
    // artifact, and any process, so a malformed or partial request stages
    // nothing and is refused whole — never launched unmarked. Without the option
    // a Windows request's `claudeAttachRouting` keeps being ignored exactly as
    // before.
    let windowsRouteRequest: {
      readonly stateRoot: string;
      readonly slotId: string;
      readonly status: NativeHookBootstrap;
      readonly mcp: NativeMcpBootstrap;
      readonly review?: NativeReviewBootstrap;
    } | undefined;
    if (windowsAttachRouteStorage !== undefined && backend === "claude" && request.claudeAttachRouting !== undefined) {
      if (platform !== "win32") throw refuseWindowsAttachRoute("the launch platform is not Windows");
      const routing: unknown = request.claudeAttachRouting;
      const fields = routing !== null && typeof routing === "object" && !Array.isArray(routing)
        ? routing as { stateRoot?: unknown; slotId?: unknown; launchId?: unknown } : undefined;
      // This option stages a FRESH owned launch only. A saved route (or any exact
      // restore) is the separate restore/attach work: refusing it here can never
      // start a duplicate of a conversation that may still be live.
      if (fields?.launchId !== undefined || resumeConversationId !== undefined) {
        throw refuseWindowsAttachRoute("a saved-route resume is not part of this fresh-launch lane");
      }
      // The slot rule mirrors the store's own route-target rule (non-empty, at most
      // 128 characters, no control or line-separator character) so a slot the
      // store would refuse at publication is refused before anything is staged;
      // the store re-applies its rule at every publication.
      if (typeof fields?.stateRoot !== "string" || typeof fields.slotId !== "string" || fields.slotId.length === 0
        || fields.slotId.length > 128 || /[\u0000-\u001f\u007f-\u009f\p{Zl}\p{Zp}]/u.test(fields.slotId)) {
        throw refuseWindowsAttachRoute("the attach routing must name one exact state root and roster slot");
      }
      // The state root must already yield a store-derived seed path the closed
      // carrier accepts (drive-rooted, canonical, no device or trimmed
      // component); probed with a placeholder reference so a bad root is refused
      // before any seed exists. That the root itself is the canonical, protected
      // directory is the store's own Windows proof at seed creation, which refuses
      // (and never repairs) anything else.
      if (carriedWindowsClaudeAttachSeedPath(windowsAttachRouteStore, fields.stateRoot, "0".repeat(32)) === undefined) {
        throw refuseWindowsAttachRoute("the state root cannot carry an exact route locator");
      }
      const status = parseNativeHookBootstrap(request.nativeHook?.bootstrap);
      if (status === undefined || status.backend !== "claude") {
        throw refuseWindowsAttachRoute("an explicit Claude status bootstrap is required");
      }
      if (mcpBootstrap === undefined || mcpBootstrap.claudeContinuity !== true || mcpServerName === undefined) {
        throw refuseWindowsAttachRoute("an explicit Claude MCP continuity bootstrap is required");
      }
      let review: NativeReviewBootstrap | undefined;
      if (request.nativeReview !== undefined) {
        review = parseNativeReviewBootstrap((request.nativeReview as { bootstrap?: unknown } | null)?.bootstrap);
        if (review === undefined || review.backend !== "claude") {
          throw refuseWindowsAttachRoute("a supplied review bootstrap must be one exact Claude review bootstrap");
        }
      }
      // One route names one broker endpoint and one host generation; a split
      // request could never be published, so it is refused before staging.
      for (const other of [mcpBootstrap, ...(review === undefined ? [] : [review])]) {
        if (other.socketPath !== status.socketPath || other.generation !== status.generation) {
          throw refuseWindowsAttachRoute("every bootstrap must belong to one broker endpoint and generation");
        }
      }
      // The registration itself, without any ordering bit the request carried: the
      // route's ordering bit comes only from what the hook preparation staged.
      const { claudeStatusLineOrdering: _ordering, ...registration } = status;
      windowsRouteRequest = Object.freeze({
        stateRoot: fields.stateRoot, slotId: fields.slotId, status: registration, mcp: mcpBootstrap,
        ...(review === undefined ? {} : { review }),
      });
    }

    // The child environment first, so a configured PATH override is the PATH
    // discovery actually searches (same rule the settings availability probe
    // applies) and the located file is the file the child would execute.
    const env = composeNativeEnvironment(request.env, sharedEnv, platform);
    if (backend === "claude") delete env.PI_REVIEW_GATE_CLAUDE_ATTACH_ROUTE;
    // Whether this environment already carries the clipboard marker is observed
    // before the host mode wins the key: only an absent key means a later `1`
    // is host-imposed. Every other launch behavior is untouched.
    const operatorClipboardValue = backend === "codex"
      ? readCodexTerminalClipboardMode(env, platform)
      : undefined;
    // The Codex clipboard compatibility marker is applied to the composed child
    // environment only, once normal target and environment resolution is done,
    // so it wins for this one variable over any configured or inherited value
    // while leaving the rest of the composition untouched (Claude and Pi
    // descriptors receive nothing).
    if (backend === "codex") applyCodexTerminalClipboardMode(env, platform);
    const cwd = canonicalNativeWorkspace(request.workspace);
    env.PWD = cwd;
    // Cloned now, so the backend base environment carries the operator's
    // composition and never this launch's hook marker, which is written to the
    // TUI environment below and to the backend only at render time.
    const ownedBackendEnv = ownedFacts === undefined
      ? undefined
      : ownedCodexBackendEnvironment(env, platform, operatorClipboardValue);
    // Discovery anchors to the workspace the child is actually spawned in, so a
    // relative command or a relative PATH entry resolves exactly as the spawn
    // would resolve it — never against the host process cwd.
    const located = await locateCliExecutable({ command, env, platform, cwd, refuse, subject: `target "${target.id}"` });
    let file: string;
    try {
      // The async canonicalization is deliberate: Node's synchronous realpath
      // collapses a `..` lexically, so a located path such as
      // `<workspace>/./link/../wrapper` (where `link` is a symlinked directory)
      // would be reported missing even though the spawn in that workspace runs
      // the file the resolver selected. This still refuses anything that cannot
      // be canonicalized at all.
      file = await realpath(located);
    } catch {
      throw refuse(`the located executable for target "${target.id}" could not be canonicalized`);
    }

    // #912: the daemon inventory and a durable attach route both speak for the
    // exact executable this launch spawns, observed in this launch's own
    // configuration. Only a target with no wrapper-owned program prefix whose
    // resolved image is the direct native Claude executable is that executable
    // (see `isClaudeInventoryTarget`). Any other target (`node wrapper.js …`, a
    // `claude`-named shell or JavaScript shim, an unrelated program) is still a
    // valid ordinary launch and exact `--resume`, but it is never the
    // inventory's subject: it arms no route, runs no inventory, reads no stored
    // route, and a persisted launch id it carries is ignored rather than allowed
    // to bar the ordinary exact resume through the same target. Claude itself
    // still refuses a live-job collision under that ordinary `--resume`. An
    // eligible target keeps every fail-closed route and inventory check.
    const claudeManagedRoutingRequested = backend === "claude" && CLAUDE_INBOX_PROVABLE_PLATFORMS.includes(platform)
      && (request.claudeAttachRouting !== undefined || options.claudeDaemonRestore === true);
    const claudeInventoryEligible = claudeManagedRoutingRequested && await isClaudeInventoryTarget();
    async function isClaudeInventoryTarget(): Promise<boolean> {
      // A wrapper-owned program prefix (`node wrapper.js …`) means the spawned
      // program is the wrapper's, whatever it resolves to.
      if (nativeProgramArgvStart("claude", command, scanNativeArgPositions("claude", args, target.id), args.length) !== 0) {
        return false;
      }
      // The resolved image must be the direct Claude executable: spelled as
      // Claude itself, or a no-prefix alias (a symlinked `work-claude`) whose
      // own link chain names Claude and resolves to exactly the selected file,
      // or — for an alias straight to a version-named image — whose canonical
      // file is exactly what `claude` resolves to in this same environment and
      // workspace. Any other program (an interpreter, a shell, an unrelated
      // binary) is never inventoried with Claude's argv.
      if (!DIRECT_PROVIDER_COMMAND.claude.test(command) && !await namesResolvedClaudeLink(located, file)) {
        let direct: string;
        try {
          direct = await realpath(await locateCliExecutable({ command: "claude", env, platform, cwd, refuse, subject: `target "${target.id}"` }));
        } catch {
          return false;
        }
        if (direct !== file) return false;
      }
      // A `claude`-named POSIX shell or JavaScript shim is a valid ordinary
      // launch, but the inventory refuses its image before spawning: positive
      // proof of a non-native image routes it to ordinary exact resume, while an
      // unproven observation keeps every fail-closed check below.
      return await classifyClaudeInventoryImage(file, platform) !== "non-native";
    }
    const attachRouting = claudeInventoryEligible ? request.claudeAttachRouting : undefined;
    const attachImage = claudeInventoryEligible
      ? statSync(file, { bigint: true }) : undefined;
    const reviewBootstrap = parseNativeReviewBootstrap(request.nativeReview?.bootstrap);
    const savedRoute = attachRouting?.launchId !== undefined && resumeConversationId !== undefined
      ? await readNativeClaudeAttachRouteForLaunch(attachRouting.stateRoot, attachRouting.launchId) : undefined;
    const previousRoute = savedRoute?.status === "loaded" && resumeConversationId !== undefined && attachRouting !== undefined
      && isNativeClaudeAttachRouteForTarget(savedRoute.route, {
        workspace: cwd, slotId: attachRouting.slotId, providerConversationId: resumeConversationId,
      }) ? savedRoute.route : undefined;
    if (attachRouting?.launchId !== undefined && resumeConversationId !== undefined && previousRoute === undefined) {
      throw new NativeClaudeDaemonRestoreError("managed-route-unavailable");
    }
    function makeClaudeRoute(
      routing: NonNullable<NativeCliLaunchRequest["claudeAttachRouting"]>, seed: NativeClaudeAttachSeed,
      initial: Pick<NativeClaudeAttachRouteInput, "providerConversationId" | "mcpBootstrap" | "statusBootstrap" | "reviewBootstrap">,
      attached: boolean, facts?: Pick<NativeClaudeHostedRoute, "transcriptPath" | "inbox" | "ownerConversationId">,
    ): NativeClaudeHostedRoute {
      const cleanEnv = { ...env };
      delete cleanEnv[NATIVE_HOOK_BOOTSTRAP_ENV];
      delete cleanEnv[NATIVE_REVIEW_HOOK_BOOTSTRAP_ENV];
      return Object.freeze({
        launchId: seed.launchId,
        conversationId: initial.providerConversationId,
        attached,
        ...(initial.reviewBootstrap === undefined ? {} : { reviewPrepared: true as const }),
        ...(initial.statusBootstrap.claudeStatusLineOrdering === true ? { statusLinePrepared: true as const } : {}),
        ...facts,
        refresh: async (sessionId: string, signal: AbortSignal) => {
          if (attachImage === undefined) return undefined;
          const current = await readClaudeDaemon({ file, cwd, identity: { dev: attachImage.dev, ino: attachImage.ino },
            env: cleanEnv, workspace: cwd, sessionId, signal });
          return current.outcome === "exact-live-job" ? current.providerStatus : undefined;
        },
        publish: async (providerConversationId: string, transcriptPath?: string,
          inbox?: { readonly socketPath: string; readonly hookToken: string }, ownerConversationId?: string) => {
          const result = await writeNativeClaudeAttachRoute(routing.stateRoot, seed, {
            ...initial, workspace: cwd, slotId: routing.slotId, providerConversationId,
            ...(transcriptPath === undefined ? {} : { transcriptPath }),
            ...(inbox === undefined ? {} : { inbox: { ...inbox, sessionId: providerConversationId } }),
            ...(ownerConversationId === undefined ? {} : { ownerConversationId }),
          });
          return result.status === "published";
        },
      });
    }
    // #912 Windows: the hosted route of one marked FRESH launch. It is never an
    // attachment (`attached: false`) and answers no daemon status of its own
    // (`refresh` is always unknown): running-daemon attachment, restore, and
    // borrowed callbacks are separate work. Every (re)publication goes through
    // the store's Windows rules with this launcher's explicit storage opt-in, for
    // exactly this seed, workspace, and slot, and never carries an inbox (a
    // Windows route has none).
    //
    // The FIRST publication alone is fenced by `checkInitialWrite` (the lane
    // proofs, then the image LAST; it answers one fixed refusal or nothing and
    // never throws by contract). That fence is evaluated once before the store
    // call and then handed to the store, which evaluates it again inside its
    // serialized write — after this write's queue turn and immediately before
    // each storage mutation (store directory, staging entry, body write after
    // the staging permission helpers, commit), with a callback-free identity
    // recheck after every verdict — so a proof revoked or an image changed
    // during the store's own asynchronous steps or permission helpers refuses
    // before that mutation instead of only at the pre-return check. Each evaluation is sequential per storage edge, not one held joint
    // fence: a later synchronous helper (a proof verification, the store's own
    // DACL checks) can still invalidate an earlier verdict of the same pass, and
    // nothing holds any verdict past the mutation it guards or up to the spawn
    // (the host's final dispatch verification). Later republications through
    // this hosted route carry no fence.
    function makeWindowsClaudeRoute(
      marked: { readonly request: NonNullable<typeof windowsRouteRequest>; readonly seed: NativeClaudeAttachSeed },
      initial: Pick<NativeClaudeAttachRouteInput, "providerConversationId" | "mcpBootstrap" | "statusBootstrap" | "reviewBootstrap">,
      checkInitialWrite: () => Error | undefined,
    ): NativeClaudeHostedRoute {
      const storage = windowsAttachRouteStorage!;
      let initialCheck: (() => Error | undefined) | undefined = checkInitialWrite;
      /**
       * The initial write's fence over the current attempt. Its first refusal is
       * sticky (every later evaluation refuses too) and is recorded as one fixed
       * launcher refusal; nothing a check might throw is ever carried onward.
       */
      const initialFence = (check: () => Error | undefined) => {
        const state: { refusal?: Error; aborted?: true } = {};
        const fence = (): boolean => {
          if (state.refusal !== undefined || state.aborted === true) return false;
          if (attempt.abort !== undefined || attempt.committed) {
            state.aborted = true;
            return false;
          }
          try {
            state.refusal = check();
          } catch {
            state.refusal = refuseWindowsAttachRoute("the initial route's publication fence could not be evaluated");
          }
          if (state.refusal !== undefined) return false;
          // A synchronous re-entry during the pass that latched the abort is still seen.
          if (attempt.abort !== undefined) {
            state.aborted = true;
            return false;
          }
          return true;
        };
        return { fence, state };
      };
      return Object.freeze({
        launchId: marked.seed.launchId,
        conversationId: initial.providerConversationId,
        attached: false,
        ...(initial.reviewBootstrap === undefined ? {} : { reviewPrepared: true as const }),
        ...(initial.statusBootstrap.claudeStatusLineOrdering === true ? { statusLinePrepared: true as const } : {}),
        refresh: async () => undefined,
        publish: async (providerConversationId: string, transcriptPath?: string,
          inbox?: { readonly socketPath: string; readonly hookToken: string }, ownerConversationId?: string) => {
          // An aborted attempt's descriptor is dead: no write is accepted once the
          // store-owned abort is latched, and the abort drains every write accepted
          // before it. Each write is registered BEFORE the store is invoked (the call
          // runs in a later microtask and rechecks the latch), so even a synchronous
          // re-entry cannot slip a write past the drain.
          if (inbox !== undefined || attempt.abort !== undefined) return false;
          const writing = Promise.resolve().then(async (): Promise<boolean> => {
            if (attempt.abort !== undefined) return false;
            // Run in the store-write microtask, not the caller's earlier turn.
            // Any refusal reaches the outer launch rollback rather than being
            // mistaken for a store publication failure.
            const check = initialCheck;
            initialCheck = undefined;
            const fenced = check === undefined ? undefined : initialFence(check);
            if (fenced !== undefined && !fenced.fence()) {
              if (fenced.state.refusal !== undefined) throw fenced.state.refusal;
              return false;
            }
            const input: NativeClaudeAttachRouteInput = {
              ...initial, workspace: cwd, slotId: marked.request.slotId, providerConversationId,
              ...(transcriptPath === undefined ? {} : { transcriptPath }),
              ...(ownerConversationId === undefined ? {} : { ownerConversationId }),
            };
            let published = false;
            // The store honors the fence only by claiming this exact registration.
            if (fenced !== undefined) {
              initialWindowsRouteFences.set(fenced.fence, { stateRoot: marked.request.stateRoot, seed: marked.seed, input });
            }
            try {
              // Only the initial write hands the store its fence; republications keep
              // the exact four-argument call.
              const result = fenced === undefined
                ? await windowsAttachRouteStore.writeRoute(marked.request.stateRoot, marked.seed, input, storage)
                : await windowsAttachRouteStore.writeRoute(marked.request.stateRoot, marked.seed, input, storage, fenced.fence);
              published = result?.status === "published";
            } catch {
              published = false;
            } finally {
              if (fenced !== undefined) initialWindowsRouteFences.delete(fenced.fence);
            }
            // A refusal at any fenced edge refuses the attempt whatever the store
            // answered: the production store has mutated nothing after it (at the
            // commit edge it removed only its own staging entry), and a store that
            // committed anyway receives an abort request; it can retain the route.
            if (fenced?.state.refusal !== undefined) throw fenced.state.refusal;
            if (fenced?.state.aborted === true) return false;
            return published;
          });
          attempt.pendingRouteWrites.add(writing);
          try {
            return await writing;
          } finally {
            attempt.pendingRouteWrites.delete(writing);
          }
        },
      });
    }
    if (options.claudeDaemonRestore === true && attachImage !== undefined && backend === "claude" && resumeConversationId !== undefined
      && CLAUDE_INBOX_PROVABLE_PLATFORMS.includes(platform)) {
      const job = await readClaudeDaemon({ file, cwd, identity: { dev: attachImage.dev, ino: attachImage.ino },
        env, workspace: cwd, sessionId: resumeConversationId });
      if (job.outcome === "unavailable" && (previousRoute !== undefined || job.reason === "workspace-mismatch" || job.reason === "ambiguous-session"
        || job.reason === "ambiguous-selector" || job.reason === "session-not-attachable")) {
        throw new NativeClaudeDaemonRestoreError(job.reason === "workspace-mismatch" ? "workspace-mismatch" : "inventory-unavailable");
      }
      if (job.outcome === "exact-live-job") {
        const refuseRoute = () => new NativeClaudeDaemonRestoreError("managed-route-unavailable");
        const hook = parseNativeHookBootstrap(request.nativeHook?.bootstrap);
        if (attachRouting?.launchId === undefined || hook === undefined || mcpBootstrap?.claudeContinuity !== true) throw refuseRoute();
        if (previousRoute === undefined || (previousRoute.reviewBootstrap === undefined) !== (reviewBootstrap === undefined)) throw refuseRoute();
        const seed = await readNativeClaudeAttachSeed(attachRouting.stateRoot, attachRouting.launchId);
        if (seed.status !== "loaded") throw refuseRoute();
        if (buildNativeClaudeAttachInvocation(job).status !== "ready") throw refuseRoute();
        const route = makeClaudeRoute(attachRouting, seed.seed, {
          providerConversationId: resumeConversationId, mcpBootstrap,
          statusBootstrap: previousRoute.statusBootstrap.claudeStatusLineOrdering === true ? { ...hook, claudeStatusLineOrdering: true } : hook,
          ...(reviewBootstrap === undefined ? {} : { reviewBootstrap }),
        }, true, { transcriptPath: previousRoute.transcriptPath, inbox: previousRoute.inbox,
          ownerConversationId: previousRoute.ownerConversationId });
        if (!await route.publish(resumeConversationId, route.transcriptPath, route.inbox, route.ownerConversationId)) throw refuseRoute();
        const invocation = buildNativeClaudeAttachInvocation(job);
        if (invocation.status !== "ready") throw refuseRoute();
        // The selector already carries the exact trusted image's verified version.
        // Do not add another provider process or age the selection with a second probe.
        const version = job.providerVersion;
        const compatibility = !claudeInboxCompatibilityRequested || version === undefined || !isClaudeInboxSupportedCliVersion(version)
          ? undefined : { compatibility: "verified" as const, version };
        return { ...invocation.invocation, args: [...invocation.invocation.args], env: { ...invocation.invocation.env }, claudeAttachRouting: route,
          ...(compatibility === undefined ? {} : { claudeInboxCompatibility: compatibility }) };
      }
      // For a verified non-live job use the exact ordinary resume. Legacy
      // rows without a stored launch route can still use exact --resume when
      // inventory is unsupported; Claude itself refuses an already-live job.
    }

    // #911/#912 Windows: the managed route of a daemon-restore launcher (see
    // `NativeCliLauncherOptions.claudeDaemonRestore`), carried by the ordinary
    // owned launch. Admitted only for a Claude request with the manager's attach
    // routing on the plain default target whose canonical file is a direct
    // native `.exe`; a wrapper, a shim, and a saved `launchId` WITHOUT an exact
    // resume keep their unchanged path. A FRESH request gets a new seed. An exact
    // resume reopens its saved slot: a live exact job is attached here, with no
    // lane staged; a job that is positively not live is resumed with freshly
    // generated route-only lanes under the saved seed (or a new seed when no
    // launch id was saved). Everything is validated and the seed settled BEFORE
    // any lane is staged, so every lane is handed the same exact locator; from
    // here on every shortfall refuses this launch (never an unrouted,
    // inline-bootstrap, attach, or resume fallback). No seed or route is ever
    // deleted here: it stays under the store's own protection.
    let freshWindowsRoute: {
      readonly stateRoot: string;
      readonly slotId: string;
      readonly seed: NativeClaudeAttachSeed;
      readonly seedPath: string;
      readonly storage: NativeClaudeAttachStorageOptions;
      /** The status registration without any ordering bit the request carried. */
      readonly status: NativeHookBootstrap;
      readonly mcp: NativeMcpBootstrap;
      /** The parsed Claude review bootstrap, published only when its lane ends up prepared. */
      readonly review?: NativeReviewBootstrap;
      /** A saved-slot resume: the exact UUID resumed with `--resume` (never a fresh `--session-id`). */
      readonly resumeConversationId?: string;
      /**
       * A saved-slot resume's post-preparation recheck: throws unless no job is
       * positively live and (with a saved launch id) the exact slot is still bound
       * to the original seed. For a saved launch id it answers that slot's latest
       * owner and the in-turn check its stored write carries.
       */
      readonly confirmNoLiveJob?: () => Promise<WindowsSavedSlotConfirmation | undefined>;
      /** The saved route's logical owner, kept across a saved-slot resume. */
      readonly ownerConversationId?: string;
    } | undefined;
    if (windowsAttachRouteStorage === undefined && options.claudeDaemonRestore === true && backend === "claude"
      && platform === "win32" && request.claudeAttachRouting !== undefined
      && target.id === NATIVE_CLI_DEFAULT_TARGET_IDS.claude && command === "claude" && args.length === 0
      && Object.keys(sharedEnv).length === 0 && WINDOWS_DIRECT_NATIVE_IMAGE.test(file)) {
      const routing: unknown = request.claudeAttachRouting;
      const fields = routing !== null && typeof routing === "object" && !Array.isArray(routing)
        ? routing as { stateRoot?: unknown; slotId?: unknown; launchId?: unknown } : undefined;
      const savedSlot = resumeConversationId;
      if (savedSlot !== undefined || fields?.launchId === undefined) {
        const refuseRoute = (reason: string): Error => refuseWindowsManagedClaudeRoute(savedSlot, reason);
        // The slot rule mirrors the store's own route-target rule, so a slot the
        // store would refuse at publication is refused before any seed exists.
        if (typeof fields?.stateRoot !== "string" || typeof fields.slotId !== "string" || fields.slotId.length === 0
          || fields.slotId.length > 128 || /[\u0000-\u001f\u007f-\u009f\p{Zl}\p{Zp}]/u.test(fields.slotId)) {
          throw refuseRoute("the attach routing must name one exact state root and roster slot");
        }
        if (fields.launchId !== undefined && !isNativeClaudeAttachLaunchId(fields.launchId)) {
          throw refuseRoute("the saved route reference is not one exact launch id");
        }
        if (carriedWindowsClaudeAttachSeedPath(windowsAttachRouteStore, fields.stateRoot, "0".repeat(32)) === undefined) {
          throw refuseRoute("the state root cannot carry an exact route locator");
        }
        if (!isValidRosterWorkspace(cwd)) throw refuseRoute("the workspace cannot be bound to a route");
        const status = parseNativeHookBootstrap(request.nativeHook?.bootstrap);
        if (status === undefined || status.backend !== "claude") {
          throw refuseRoute("an explicit Claude status bootstrap is required");
        }
        if (mcpBootstrap === undefined || mcpBootstrap.claudeContinuity !== true || mcpServerName === undefined) {
          throw refuseRoute("an explicit Claude MCP continuity bootstrap is required");
        }
        // A malformed or cross-backend review bootstrap keeps its ordinary
        // `unavailable` lane outcome below and is simply not part of the route.
        const review = reviewBootstrap?.backend === "claude" ? reviewBootstrap : undefined;
        for (const other of [mcpBootstrap, ...(review === undefined ? [] : [review])]) {
          if (other.socketPath !== status.socketPath || other.generation !== status.generation) {
            throw refuseRoute("every bootstrap must belong to one broker endpoint and generation");
          }
        }
        const { claudeStatusLineOrdering: _ordering, ...registration } = status;
        const storage = freshWindowsStorage();
        const stateRoot = fields.stateRoot;
        const slotId = fields.slotId;
        let saved: { readonly seed: NativeClaudeAttachSeed; readonly seedPath: string; readonly route: NativeClaudeAttachRoute } | undefined;
        let confirmNoLiveJob: (() => Promise<WindowsSavedSlotConfirmation | undefined>) | undefined;
        if (savedSlot !== undefined) {
          const unavailable = (reason: NativeClaudeDaemonRestoreError["reason"] = "managed-route-unavailable") =>
            new NativeClaudeDaemonRestoreError(reason);
          // (a) A saved launch id must name the stored seed and a route bound to
          // it for exactly this workspace, slot, and UUID: nothing else is trusted.
          if (typeof fields.launchId === "string") {
            saved = await readSavedWindowsSlot(stateRoot, fields.launchId, slotId, savedSlot, storage);
            if (saved === undefined) throw unavailable();
          }
          // The exact slot again: the same workspace, slot, and UUID, still bound
          // to the ORIGINAL seed (the same launch id and secret). A route the same
          // seed was rebound to for another UUID, or anything unverifiable, refuses.
          const original = saved;
          const requireExactSlot = async (): Promise<NonNullable<typeof saved>> => {
            const latest = original === undefined ? undefined
              : await readSavedWindowsSlot(stateRoot, original.route.launchId, slotId, savedSlot, storage);
            if (original === undefined || latest === undefined || latest.seed.secret !== original.seed.secret) throw unavailable();
            return latest;
          };
          // The same check inside the store's serialized restore write, after it
          // has loaded the prior route: an earlier queued publication that rebound
          // the seed after the launcher's own re-read is never replaced, and a
          // same-UUID route whose metadata the prepared write used has changed
          // since is refused too (kept for an explicit Retry, never overwritten).
          const expectSlotWith = (
            matchesPreparedRoute: (route: NativeClaudeAttachRoute) => boolean,
          ): NativeCliWindowsClaudeSlotCheck => async () => {
            const { route } = await requireExactSlot();
            if (!matchesPreparedRoute(route)) throw unavailable();
          };
          // The bounded same-profile job read, in a copy of the child environment
          // that carries no bootstrap or route marker.
          const inventoryEnv: NodeJS.ProcessEnv = { ...env };
          delete inventoryEnv[NATIVE_HOOK_BOOTSTRAP_ENV];
          delete inventoryEnv[NATIVE_REVIEW_HOOK_BOOTSTRAP_ENV];
          delete inventoryEnv.PI_REVIEW_GATE_CLAUDE_ATTACH_ROUTE;
          const readJob = async () => {
            try {
              return await readWindowsAgentJob({ file, workspace: cwd, sessionId: savedSlot, env: { ...inventoryEnv } });
            } catch {
              return undefined;
            }
          };
          const exactJob = (job: Awaited<ReturnType<typeof readJob>>) => job !== undefined && job !== null
            && job.outcome === "exact-live-job" && job.sessionId === savedSlot && job.workspace === cwd
            && job.selector?.kind === "short-id" && typeof job.selector.value === "string"
            && CLAUDE_SHORT_JOB_ID.test(job.selector.value) && Number.isSafeInteger(job.pid) && job.pid > 0 ? job : undefined;
          const job = await readJob();
          if (job?.outcome === "exact-live-job") {
            // (b) An exact live job. Only its own protected binding may be rearmed.
            const live = exactJob(job);
            if (live === undefined) throw unavailable("inventory-unavailable");
            if (saved === undefined) throw unavailable();
            // The live daemon's hooks were staged at its own launch. A review lane
            // that appeared or disappeared since cannot be rearmed: the prior
            // generation's bootstrap is never re-sent, and the job is left running.
            if ((saved.route.reviewBootstrap === undefined) !== (review === undefined)) throw unavailable();
            const rearm = windowsAttachRouteStore.rearmRoute;
            if (typeof rearm !== "function") throw unavailable();
            // An explicit compatibility request keeps the existing exact-image
            // Windows version receipt; an unsettled probe child refuses the attach.
            let compatibility: NativeClaudeInboxCompatibilityOutcome | undefined;
            if (claudeInboxCompatibilityRequested) {
              const probed = await composeWindowsClaudeInboxCompatibility({
                file,
                rowId: status.instanceId,
                env: { ...inventoryEnv },
                runnerFactory: windowsClaudeVersionRunner,
                targetTrust: windowsClaudeTargetTrust,
                ...(windowsClaudeVersionProbe === undefined ? {} : { probe: windowsClaudeVersionProbe }),
              });
              // An unsettled probe child is unknown settlement: typed, never an attach.
              if (probed.compatibility === "unsettled") throw unavailable("inventory-unavailable");
              compatibility = probed;
            }
            // The same seed may have been rebound while the inventory and probe ran.
            // Immediately before the rearm, the exact tuple is read again under the
            // ORIGINAL seed: a route now bound to another UUID refuses with no write,
            // and a same-UUID route lends its latest metadata to the rearm. The
            // rearm repeats the tuple check inside its serialized turn.
            const latest = await requireExactSlot();
            if ((latest.route.reviewBootstrap === undefined) !== (review === undefined)) throw unavailable();
            const previous = latest.route;
            const bootstraps = {
              mcpBootstrap,
              statusBootstrap: previous.statusBootstrap.claudeStatusLineOrdering === true
                ? { ...registration, claudeStatusLineOrdering: true as const } : registration,
              ...(review === undefined ? {} : { reviewBootstrap: review }),
            };
            let rearmed: NativeClaudeAttachRouteRearmResult | undefined;
            try {
              rearmed = await Reflect.apply(rearm, windowsAttachRouteStore, [stateRoot, saved.seed, {
                ...bootstraps, workspace: cwd, slotId, providerConversationId: savedSlot,
                ownerConversationId: previous.ownerConversationId,
                ...(previous.transcriptPath === undefined ? {} : { transcriptPath: previous.transcriptPath }),
              }, storage, expectSlotWith((current) =>
                current.ownerConversationId === previous.ownerConversationId
                && current.transcriptPath === previous.transcriptPath
                && (current.statusBootstrap.claudeStatusLineOrdering === true)
                  === (previous.statusBootstrap.claudeStatusLineOrdering === true)
                && (current.reviewBootstrap === undefined) === (review === undefined),
              )]) as NativeClaudeAttachRouteRearmResult;
            } catch {
              rearmed = undefined;
            }
            if (rearmed?.status !== "published") throw unavailable();
            // The same UUID, selector, and PID are read again BEFORE the committed
            // route read-back, so the read-back (with its exact revision check) is the
            // last await and a republication during this inventory query is caught.
            const again = exactJob(await readJob());
            if (again === undefined || again.selector.value !== live.selector.value || again.pid !== live.pid) {
              throw unavailable("inventory-unavailable");
            }
            // The candidate the store preserved is the one in the route this rearm
            // REPLACED, which may differ from the earlier read. So the committed
            // revision is read back (same seed, exact tuple, this rearm's revision and
            // bootstraps) and only its candidate is exposed; anything unverifiable refuses.
            const committed = await readSavedWindowsSlot(stateRoot, saved.route.launchId, slotId, savedSlot, storage);
            const committedRoute = committed?.route;
            if (committed === undefined || committedRoute === undefined || committed.seed.secret !== saved.seed.secret
              || committedRoute.revision !== rearmed.revision
              || committedRoute.mcpBootstrap.token !== mcpBootstrap.token
              || committedRoute.statusBootstrap.token !== registration.token
              || committedRoute.reviewBootstrap?.token !== review?.token) {
              throw unavailable();
            }
            let candidate: NativeClaudeAttachWindowsDaemonInbox | undefined;
            if (rearmed.windowsDaemonInbox === "preserved") {
              candidate = committedRoute.windowsDaemonInbox;
              if (candidate === undefined || candidate.sessionId !== savedSlot) throw unavailable();
            } else if (rearmed.windowsDaemonInbox !== "absent" || committedRoute.windowsDaemonInbox !== undefined) {
              throw unavailable();
            }
            const route = makeFreshWindowsClaudeRoute({ stateRoot, slotId, seed: saved.seed, storage },
              { providerConversationId: savedSlot, ...bootstraps }, {
                attached: true,
                ownerConversationId: previous.ownerConversationId,
                ...(previous.transcriptPath === undefined ? {} : { transcriptPath: previous.transcriptPath }),
                ...(candidate === undefined ? {} : { windowsDaemonInbox: candidate }),
                refresh: attachedRefresh(savedSlot, live.selector.value, live.pid, inventoryEnv),
              });
            // The ordinary direct attach client: no wrapper, lane, or hook argv.
            const invocation = renderNativeInvocation(file, ["attach", live.selector.value], platform,
              options.parentEnvironment ?? process.env, { ...inventoryEnv });
            return {
              ...invocation,
              cwd,
              claudeAttachRouting: route,
              ...(compatibility === undefined ? {} : { claudeInboxCompatibility: compatibility }),
            };
          }
          // (c) Only a positive "no live job" answer resumes; anything else is unknown.
          // This first answer authorizes preparation only; the same positive answer
          // is required again right before the resume route is written.
          const requireNoLiveJob = (answer: Awaited<ReturnType<typeof readJob>>): void => {
            if (answer?.outcome !== "no-matching-live-job" || (answer.reason !== "no-entry" && answer.reason !== "exact-job-not-live")) {
              throw unavailable(answer?.outcome === "unavailable" && answer.reason === "workspace-mismatch" ? "workspace-mismatch" : "inventory-unavailable");
            }
          };
          requireNoLiveJob(job);
          confirmNoLiveJob = async () => {
            requireNoLiveJob(await readJob());
            // After the final inventory and before the stored-resume write: the
            // exact tuple must still be bound to the ORIGINAL seed; a route rebound
            // to another UUID meanwhile refuses with no write. The latest owner of
            // the same UUID is what the descriptor and the write carry, and the
            // write repeats the tuple check inside its serialized turn.
            if (original === undefined) return undefined;
            const latest = await requireExactSlot();
            const { ownerConversationId } = latest.route;
            return {
              ownerConversationId,
              expectSlot: expectSlotWith((current) => current.ownerConversationId === ownerConversationId),
            };
          };
        }
        let seed: NativeClaudeAttachSeed;
        let seedPath: string | undefined;
        if (saved !== undefined) {
          ({ seed, seedPath } = saved);
        } else {
          let created: NativeClaudeAttachSeedCreateResult | undefined;
          try {
            created = await windowsAttachRouteStore.createSeed(stateRoot, storage);
          } catch {
            created = undefined;
          }
          if (created?.status !== "created") throw refuseRoute("the private route seed could not be created");
          seed = created.seed;
          seedPath = carriedWindowsClaudeAttachSeedPath(windowsAttachRouteStore, stateRoot, created.seed.launchId);
        }
        if (seedPath === undefined) {
          throw refuseRoute("the created seed cannot be carried as an exact route locator");
        }
        freshWindowsRoute = Object.freeze({
          stateRoot, slotId, seed, seedPath, storage,
          status: registration, mcp: mcpBootstrap, ...(review === undefined ? {} : { review }),
          ...(savedSlot === undefined ? {} : { resumeConversationId: savedSlot }),
          ...(confirmNoLiveJob === undefined ? {} : { confirmNoLiveJob }),
          ...(saved === undefined ? {} : { ownerConversationId: saved.route.ownerConversationId }),
        });
      }
    }
    // (a) of the saved-slot reopen: the store's own typed seed and seed-bound
    // route reads for exactly this launch id, accepted only for exactly this
    // workspace, slot, and UUID and the carried exact locator. Anything else is
    // `undefined` (typed unavailable at the caller).
    async function readSavedWindowsSlot(stateRoot: string, launchId: string, slotId: string, sessionId: string,
      storage: NativeClaudeAttachStorageOptions) {
      const readSeed = windowsAttachRouteStore.readSeed;
      const readRoute = windowsAttachRouteStore.readRoute;
      if (typeof readSeed !== "function" || typeof readRoute !== "function") return undefined;
      try {
        const seed = await Reflect.apply(readSeed, windowsAttachRouteStore, [stateRoot, launchId, storage]) as NativeClaudeAttachSeedReadResult;
        if (seed?.status !== "loaded" || seed.seed.launchId !== launchId) return undefined;
        const read = await Reflect.apply(readRoute, windowsAttachRouteStore, [stateRoot, launchId, storage]) as NativeClaudeAttachRouteReadResult;
        if (read?.status !== "loaded") return undefined;
        const route = read.route;
        if (route.launchId !== launchId || route.inbox !== undefined || !isNativeClaudeAttachRouteForSeed(route, seed.seed)
          || !isNativeClaudeAttachRouteForTarget(route, { workspace: cwd, slotId, providerConversationId: sessionId })) {
          return undefined;
        }
        const seedPath = carriedWindowsClaudeAttachSeedPath(windowsAttachRouteStore, stateRoot, launchId);
        return seedPath === undefined ? undefined : { seed: seed.seed, seedPath, route };
      } catch {
        return undefined;
      }
    }
    // One (re)publication of a daemon-restore Windows route, through the store's
    // Windows rules for exactly this seed, canonical workspace, and slot, unfenced,
    // never with a POSIX inbox (a Windows route has none). A freshly authenticated
    // daemon inbox candidate (the manager's fifth `publish` argument) is written
    // as given; the store refuses one announced for another UUID. Without one, a
    // republication goes through the store's candidate-preserving rearm, which
    // keeps a stored candidate only for the same workspace, slot, and UUID. The
    // INITIAL publication of a fresh or resumed launch is a plain write, so no
    // older candidate is ever carried into a new process.
    async function publishWindowsManagedRoute(
      target: { readonly stateRoot: string; readonly slotId: string; readonly seed: NativeClaudeAttachSeed;
        readonly storage: NativeClaudeAttachStorageOptions },
      initial: Pick<NativeClaudeAttachRouteInput, "mcpBootstrap" | "statusBootstrap" | "reviewBootstrap">,
      providerConversationId: string,
      facts: { readonly transcriptPath?: string; readonly ownerConversationId?: string;
        readonly inbox?: unknown; readonly candidate?: unknown },
      mode: "initial" | "republish",
      expectSlot?: NativeCliWindowsClaudeSlotCheck,
    ): Promise<boolean> {
      if (facts.inbox !== undefined) return false;
      const candidate = facts.candidate === undefined ? undefined : copyWindowsDaemonInboxCandidate(facts.candidate);
      if (facts.candidate !== undefined && candidate === undefined) return false;
      const input: NativeClaudeAttachRouteInput = {
        ...initial, workspace: cwd, slotId: target.slotId, providerConversationId,
        ...(facts.transcriptPath === undefined ? {} : { transcriptPath: facts.transcriptPath }),
        ...(facts.ownerConversationId === undefined ? {} : { ownerConversationId: facts.ownerConversationId }),
      };
      try {
        const rearm = windowsAttachRouteStore.rearmRoute;
        const result = candidate !== undefined
          ? await windowsAttachRouteStore.writeRoute(target.stateRoot, target.seed, { ...input, windowsDaemonInbox: candidate }, target.storage)
          : mode === "republish" && typeof rearm === "function"
            ? await Reflect.apply(rearm, windowsAttachRouteStore, [target.stateRoot, target.seed, input, target.storage]) as NativeClaudeAttachRouteRearmResult
            : expectSlot === undefined
              ? await windowsAttachRouteStore.writeRoute(target.stateRoot, target.seed, input, target.storage)
              : await windowsAttachRouteStore.writeRoute(target.stateRoot, target.seed, input, target.storage, undefined, expectSlot);
        return result?.status === "published";
      } catch {
        return false;
      }
    }
    // The hosted route of one daemon-restore Windows launch. A fresh or resumed
    // route is never an attachment and claims no daemon status of its own; an
    // attached saved slot reports status only for its original UUID and only from
    // the exact daemon PID it attached to (see `attachedRefresh`).
    function makeFreshWindowsClaudeRoute(
      fresh: { readonly stateRoot: string; readonly slotId: string; readonly seed: NativeClaudeAttachSeed;
        readonly storage: NativeClaudeAttachStorageOptions },
      initial: Pick<NativeClaudeAttachRouteInput, "providerConversationId" | "mcpBootstrap" | "statusBootstrap" | "reviewBootstrap">,
      facts: {
        readonly attached?: true;
        readonly ownerConversationId?: string;
        readonly transcriptPath?: string;
        readonly windowsDaemonInbox?: NativeClaudeAttachWindowsDaemonInbox;
        readonly refresh?: NativeClaudeHostedRoute["refresh"];
      } = {},
    ): WindowsManagedHostedRoute {
      const { providerConversationId: _initialConversation, ...bootstraps } = initial;
      return Object.freeze({
        launchId: fresh.seed.launchId,
        conversationId: initial.providerConversationId,
        attached: facts.attached === true,
        windowsManaged: true as const,
        ...(facts.ownerConversationId === undefined ? {} : { ownerConversationId: facts.ownerConversationId }),
        ...(facts.transcriptPath === undefined ? {} : { transcriptPath: facts.transcriptPath }),
        ...(facts.windowsDaemonInbox === undefined ? {} : { windowsDaemonInbox: Object.freeze({ ...facts.windowsDaemonInbox }) }),
        ...(initial.reviewBootstrap === undefined ? {} : { reviewPrepared: true as const }),
        ...(initial.statusBootstrap.claudeStatusLineOrdering === true ? { statusLinePrepared: true as const } : {}),
        refresh: facts.refresh ?? (async () => undefined),
        publish: (providerConversationId: string, transcriptPath?: string,
          inbox?: { readonly socketPath: string; readonly hookToken: string }, ownerConversationId?: string,
          windowsDaemonInbox?: NativeClaudeAttachWindowsDaemonInbox) => publishWindowsManagedRoute(fresh, bootstraps,
          providerConversationId, { transcriptPath, ownerConversationId, inbox, candidate: windowsDaemonInbox }, "republish"),
      });
    }
    // The attached saved slot's refresh: the ordinary inventory for the ORIGINAL
    // UUID only, answered only while it reports the same selector and daemon PID.
    function attachedRefresh(sessionId: string, selector: string, pid: number, inventoryEnv: NodeJS.ProcessEnv): NativeClaudeHostedRoute["refresh"] {
      return async (conversationId: string, signal: AbortSignal) => {
        if (conversationId !== sessionId) return undefined;
        try {
          const current = await readWindowsAgentJob({ file, workspace: cwd, sessionId, env: inventoryEnv, signal });
          return current.outcome === "exact-live-job" && current.sessionId === sessionId && current.workspace === cwd
            && current.selector.value === selector && current.pid === pid ? current.providerStatus : undefined;
        } catch {
          return undefined;
        }
      };
    }

    // #912 Windows: prove the marked lane's target, then create its one seed —
    // both BEFORE any lane stages an artifact. The target must be the plain
    // default Claude target whose canonical file is a direct native `.exe` that
    // passes the existing DACL trust proof and the existing exact-image version
    // probe at the observed carrier floor. The probe runs in a copy of the child
    // environment without any bootstrap marker, and its evidence is reused for an
    // explicit inbox compatibility request below instead of probing twice.
    let windowsRoute: {
      readonly request: NonNullable<typeof windowsRouteRequest>;
      readonly seed: NativeClaudeAttachSeed;
      readonly seedPath: string;
    } | undefined;
    let windowsRouteProbe: WindowsClaudeInboxCompatibilityResult | undefined;
    // The exact image fingerprint the version probe verified (a no-follow lstat
    // taken before any staging). A marked descriptor is published and returned
    // only while `file` is still exactly that object.
    let verifiedWindowsImage: { readonly file: string; readonly dev: string; readonly ino: string;
      readonly size: string; readonly mtimeNs: string; readonly ctimeNs: string } | undefined;
    const stillVerifiedWindowsImage = (): boolean => {
      const image = verifiedWindowsImage;
      if (image === undefined || image.file !== file) return false;
      try {
        const now = lstatSync(file, { bigint: true });
        return now.isFile() && now.dev.toString(10) === image.dev && now.ino.toString(10) === image.ino
          && now.size.toString(10) === image.size && now.mtimeNs.toString(10) === image.mtimeNs
          && now.ctimeNs.toString(10) === image.ctimeNs;
      } catch {
        return false;
      }
    };
    // A marked attempt records every lease it is handed on `attempt` the moment a
    // preparation returns — before any check reads the outcome — with its cleanup
    // callable captured once, so the closed rollback (the ONLY releaser of a
    // marked attempt's leases) can release it whatever refuses the attempt
    // afterwards, without re-reading anything. Returns the captured lease.
    const recordMarkedLease = (outcome: unknown): WindowsMarkedLease | undefined => {
      const captured = captureWindowsMarkedLease(outcome);
      if (captured === undefined) return undefined;
      const known = attempt.leases.find((owned) => owned.lease === captured.lease);
      if (known !== undefined) return known;
      attempt.leases.push(captured);
      return captured;
    };
    // The validated dense argv snapshots of a marked attempt's lanes: a marked
    // descriptor is composed from these, never from the outcomes' live arrays.
    const markedArgv: { hook?: readonly string[]; review?: readonly string[]; mcp?: readonly string[] } = {};
    // The validated observer route and status-line ordering fact, each read once.
    let markedHookFacts: { readonly route: string; readonly claudeStatusLinePrepared: boolean } | undefined;
    // The frozen lease-proof records of a marked attempt's lanes, recorded at each
    // lane check. Every later boundary re-verifies all of them afresh.
    const markedProofs: { hook?: WindowsMarkedProof; review?: WindowsMarkedProof; mcp?: WindowsMarkedProof } = {};
    if (windowsRouteRequest !== undefined) {
      if (target.id !== NATIVE_CLI_DEFAULT_TARGET_IDS.claude || command !== "claude"
        || args.length !== 0 || Object.keys(sharedEnv).length !== 0) {
        throw refuseWindowsAttachRoute("only the plain default Claude target can carry a route");
      }
      // The canonical workspace the route will bind, checked with the roster rule
      // the store applies at publication, before any probe or seed.
      if (!isValidRosterWorkspace(cwd)) throw refuseWindowsAttachRoute("the workspace cannot be bound to a route");
      const probeEnv: NodeJS.ProcessEnv = { ...env };
      delete probeEnv[NATIVE_HOOK_BOOTSTRAP_ENV];
      delete probeEnv[NATIVE_REVIEW_HOOK_BOOTSTRAP_ENV];
      const probed = await composeWindowsClaudeInboxCompatibility({
        file,
        rowId: windowsRouteRequest.status.instanceId,
        env: probeEnv,
        runnerFactory: windowsClaudeVersionRunner,
        targetTrust: windowsClaudeTargetTrust,
        ...(windowsClaudeVersionProbe === undefined ? {} : { probe: windowsClaudeVersionProbe }),
      });
      if (probed.compatibility === "unsettled") {
        // Same rule as the inbox probe: an unsettled exact child is not this
        // launch's to assume gone, so no launch is started beside it.
        throw refuseWindowsAttachRoute("the Windows Claude version probe could not settle its exact child");
      }
      if (probed.compatibility !== "verified" || probed.windowsImage === undefined || probed.windowsImage.file !== file
        || !isStableCliVersionAtLeast(probed.version, WINDOWS_CLAUDE_ATTACH_ROUTE_MIN_CLI_VERSION)) {
        throw refuseWindowsAttachRoute("the target is not a trusted direct native Claude image at the supported Windows build");
      }
      windowsRouteProbe = probed;
      verifiedWindowsImage = probed.windowsImage;
      const created = await windowsAttachRouteStore.createSeed(windowsRouteRequest.stateRoot, windowsAttachRouteStorage!);
      if (created?.status !== "created") throw refuseWindowsAttachRoute("the private route seed could not be created");
      // From here on this attempt owns a durable seed: every refusal below — and
      // any exception — requests the one store-owned abort for exactly this saved
      // seed in the closed rollback (`rollbackWindowsAttempt`); the store may
      // retain it.
      // The created seed is read ONCE: the rollback's abort, the locator, and every
      // publication refer to this one reference.
      const seed = created.seed;
      attempt.seed = Object.freeze({ stateRoot: windowsRouteRequest.stateRoot, seed });
      const seedPath = carriedWindowsClaudeAttachSeedPath(windowsAttachRouteStore, windowsRouteRequest.stateRoot, seed.launchId);
      if (seedPath === undefined) {
        throw refuseWindowsAttachRoute("the created seed cannot be carried as an exact route locator");
      }
      windowsRoute = Object.freeze({ request: windowsRouteRequest, seed, seedPath });
    }
    // The artifact parent a routed POSIX Claude launch offers its preparations
    // (exactly as before). A marked Windows launch offers none: each of its lanes
    // is handed the route's state root ONLY as the explicit
    // `windowsProtectedArtifactStateRoot`, and must hand back the lease proof
    // `checkMarkedWindowsLane` / `checkMarkedWindowsMcp` verify below.
    const routeArtifactParent = windowsRoute === undefined ? attachRouting?.stateRoot : undefined;
    // A fresh Windows managed route hands its lanes only the exact locator: each
    // keeps its ordinary private staging (no protected root, no artifact parent).
    const markedLaneStaging = windowsRoute !== undefined
      ? { claudeAttachRouteSeedPath: windowsRoute.seedPath, windowsProtectedArtifactStateRoot: windowsRoute.request.stateRoot }
      : freshWindowsRoute === undefined ? {} : { claudeAttachRouteSeedPath: freshWindowsRoute.seedPath };
    // Re-verify every captured lane proof afresh (never a cached verdict).
    const markedProofsStillVerify = (): boolean => windowsRoute !== undefined
      && [markedProofs.hook, markedProofs.review, markedProofs.mcp].every((record) => record === undefined
        || verifyWindowsMarkedProof(record, windowsRoute.request.stateRoot));

    // Owner-supplied native status hooks. This runs only when the request
    // explicitly armed them, and only after the shared sanitizer already
    // rejected a worker role, so no artifact is ever staged for a delegated
    // worker. The generated flags are composed into argv HERE — before the
    // Windows batch escaping below — so they are quoted by the one cmdQuote
    // authority like every other token, and the batch percent carrier still
    // covers them. The fresh marker is written after the sanitizer and after
    // the target overlay for the same reason.
    //
    // An OWNED Codex launch is the one launch this module declines to prepare a
    // hook for, and that is decided by this launcher's own construction
    // (`ownedCodexBackend: true`) — not by a new mode, flag, request field, or
    // provider control. The owning host already owns the app-server backend
    // beside this row's TUI, and the approved relay and its read-only RPC are
    // that row's metadata channel; a hook instruction this host injected into the
    // interactive child would be a second, competing channel whose only effect is
    // to change the real launch argv and environment. So an armed bootstrap is
    // still shape-validated here — a malformed option stays the same programming
    // error it always was, and the named-profile refusal still wins over it — but
    // nothing is acquired: no artifact, no lease, no generated flag in argv, no
    // marker in either child's environment, and `nativeHook` stays absent, which
    // the manager already reads as "this run keeps its source and observer and
    // stays unknown" rather than as a refusal. What an operator configured for
    // themselves — every `-c`/`--config` hook spelling, feature flag, and their
    // own `hooks.SessionStart` override — is composed by the ONE scanner above and
    // reaches both children exactly as before; only this host's own instruction is
    // withheld.
    let nativeHook: NativeHookLaunchOutcome | undefined;
    // Declared with the observer outcome so a marked Windows decline can release every
    // lease this launch was handed, whichever lane declined.
    let nativeReview: NativeReviewHookLaunchOutcome | undefined;
    let nativeMcp: NativeMcpLaunchOutcome | undefined;
    // #912 Windows: the leases a marked attempt captured from each lane at acquisition.
    let markedHookLease: WindowsMarkedLease | undefined;
    let markedReviewLease: WindowsMarkedLease | undefined;
    let markedMcpLease: WindowsMarkedLease | undefined;
    // The prepared hook bootstrap's own row id; the Windows version probe names its row by it.
    let nativeHookInstanceId: unknown;
    if (request.nativeHook !== undefined) {
      const bootstrap = (request.nativeHook as { bootstrap?: unknown }).bootstrap;
      if (bootstrap === null || typeof bootstrap !== "object") {
        throw refuse("the native hook launch option must carry the broker's native hook bootstrap object");
      }
      if (ownedFacts === undefined) {
        // #912 Windows: a marked observer gets the private frozen empty base argv,
        // never the configured array the launcher composes from.
        const preparationArgs = windowsRoute === undefined ? args : MARKED_WINDOWS_BASE_ARGV;
        const scan = scanNativeArgPositions(backend, preparationArgs, target.id);
        nativeHook = await nativeHookPreparation({
          backend,
          bootstrap: bootstrap as NativeHookBootstrap,
          platform,
          args: preparationArgs,
          scan,
          env: windowsRoute === undefined ? env : isolatedMarkedPreparationEnv(env),
          ...(routeArtifactParent === undefined ? {} : { claudeArtifactParent: routeArtifactParent }),
          ...markedLaneStaging,
          ...(backend === "claude" && request.nativeHook.claudeStatusLine === true ? { claudeStatusLine: true } : {}),
          ...(platform === "win32"
            ? { windowsCommandQuoter: (token: string): string => loadLauncherHelpers().cmdQuote(token) }
            : {}),
        });
        if (windowsRoute !== undefined) {
          // #912 Windows: a marked observer's lease is recorded first, and its outcome
          // is validated BEFORE (and instead of) any environment application: its
          // environment must be empty, so nothing of it ever reaches the child —
          // a marker, malformed, or newline-bearing entry refuses the attempt
          // through the closed rollback rather than escaping it.
          markedHookLease = recordMarkedLease(nativeHook);
        } else if (nativeHook.observation === "prepared") {
          // A fresh Windows managed route never applies a lane environment: its
          // route-only outcome must be empty, which is checked (and refused
          // otherwise) before the descriptor is composed.
          if (freshWindowsRoute === undefined) applyNativeHookBootstrapEnvironment(env, nativeHook.environment, platform);
          nativeHookInstanceId = (bootstrap as { instanceId?: unknown }).instanceId;
        }
      }
    }
    // Protected marked staging: the hook and review files (and the MCP relay
    // definition) of a marked Windows launch name commands Claude executes, so
    // each is staged through the opaque Windows launch-artifact lease directly
    // under the caller-proved state root. A lane proves that only with the lease
    // and opaque proof it hands back, verified here for its lane, that root, and
    // the validated argv snapshot — never with a string it reports.
    // A marked observer must be prepared, proved under the state root, and
    // carry NO inline marker: the route is its only credential source. A refusal
    // here leaves every release to the closed rollback.
    if (windowsRoute !== undefined) {
      const checked = checkMarkedWindowsLane(nativeHook, "observation", ["claude-settings-file", "claude-plugin-dir"],
        "native-hook-observer", windowsRoute.request.stateRoot, markedHookLease);
      if (checked === "unmarked") throw refuseWindowsAttachRoute("the status hooks could not be marked with the route locator");
      if (checked === "unproved") throw refuseWindowsAttachRoute("the status hooks were not staged under the protected state root");
      markedArgv.hook = checked.args;
      markedProofs.hook = checked.proof;
      attempt.verified.push(checked.proof);
      markedHookFacts = Object.freeze({ route: checked.route, claudeStatusLinePrepared: checked.claudeStatusLinePrepared });
      nativeHookInstanceId = windowsRoute.request.status.instanceId;
    }

    // Owner-supplied automatic review lane (#736). Runs only when the request armed
    // it, after the shared sanitizer already rejected a worker role and after the
    // observer lane's own preparation, so the two families never share a marker, a
    // command, or an artifact root. Claude gains one additional review-only
    // `--plugin-dir` (repeatable, joins the operator's own entries) and this family's
    // own child-environment marker; a second `--settings` is NEVER emitted here, and
    // Codex is declined without staging anything in this slice.
    //
    // THIS LANE CAN NEVER FAIL A LAUNCH. Every outcome of an optional review lane is a
    // lane outcome: a malformed or cross-backend bootstrap, a preparation that throws,
    // or an artifact that cannot be staged all become `unavailable`, and the row keeps
    // the exact launch it would have had with no review lane — its observer channel,
    // its MCP relay, and its argv untouched. Nothing here releases another family's
    // artifacts: the review preparation owns its own rollback, and this module owns the
    // review lease it is handed (see the descriptor-composition and failure rollbacks
    // below). The shared worker-role refusal is NOT one of the failures contained here:
    // `rejectAndStripInheritedHostCapabilities` already rejected it above, before any
    // lane ran, so a delegated worker is still refused a native launch whole.
    if (request.nativeReview !== undefined) {
      const option: unknown = request.nativeReview;
      const bootstrap = (option as { bootstrap?: unknown } | null)?.bootstrap;
      const parsed = parseNativeReviewBootstrap(bootstrap);
      if (nativeHook !== undefined && nativeHook.observation === "unavailable") {
        // An explicit observer decline retires this row's status run, and its
        // review registration with it, before the provider is spawned: never hand
        // the provider a blocking hook whose lane is already gone.
        nativeReview = { review: "unavailable", backend, reason: "observer-unavailable" };
      } else if (parsed === undefined) {
        nativeReview = { review: "unavailable", backend, reason: "bootstrap-unusable" };
      } else if (parsed.backend !== backend) {
        nativeReview = { review: "unavailable", backend, reason: "bootstrap-unusable" };
      } else {
        try {
          const codexHookDirectory = (option as { codexHookDirectory?: unknown } | null)?.codexHookDirectory;
          nativeReview = await nativeReviewPreparation({
            backend,
            bootstrap: parsed,
            platform,
            env: windowsRoute === undefined ? env : isolatedMarkedPreparationEnv(env),
            ...(routeArtifactParent === undefined ? {} : { claudeArtifactParent: routeArtifactParent }),
            ...markedLaneStaging,
            ...(backend === "codex"
              ? {
                ownedCodexBackend: ownedFacts !== undefined,
                scan: ownedFacts?.scan ?? scanNativeArgPositions(backend, args, target.id),
                ...(typeof codexHookDirectory === "string" ? { codexHookDirectory } : {}),
                ...(platform === "win32"
                  ? { windowsCommandQuoter: (token: string): string => loadLauncherHelpers().cmdQuote(token) }
                  : {}),
              }
              : {}),
          });
        } catch {
          // The preparation owns its own rollback; whatever it left behind is nothing
          // this module reaches for. The launch continues without a review lane.
          nativeReview = { review: "unavailable", backend, reason: "artifact-staging-failed" };
        }
      }
      if (windowsRoute !== undefined) {
        // #912 Windows: a marked review lane's lease is recorded first, and its
        // outcome is validated below BEFORE (and instead of) any environment
        // application, exactly like the marked observer's.
        markedReviewLease = recordMarkedLease(nativeReview);
      } else if (nativeReview.review === "prepared" && nativeReview.route === "claude-plugin-dir" && freshWindowsRoute === undefined) {
        // The same single-spelling, Windows-safe helper the observer marker uses:
        // any other casing of this name is dropped first, so the child resolves
        // exactly one canonical entry — this launch's own. An owned Codex marker is
        // NOT applied here: it belongs to the backend render alone (below), never to
        // the descriptor or the TUI, whose environments share this object's base.
        applyNativeHookBootstrapEnvironment(env, nativeReview.environment, platform);
      }
    }
    // #912 Windows: a review lane the request armed is part of the marked launch.
    // Unlike an ordinary launch, its decline cannot leave the rest running: the
    // route would then name a lane that does not exist, and an unmarked review
    // command is exactly what this attempt must never emit.
    // A review outcome on a marked attempt that never asked for one (unreachable:
    // the lane runs only for a requested review) is refused just the same.
    if (windowsRoute !== undefined && (windowsRoute.request.review !== undefined || nativeReview !== undefined)) {
      const checked = checkMarkedWindowsLane(nativeReview, "review", ["claude-plugin-dir"], "native-review-hook",
        windowsRoute.request.stateRoot, markedReviewLease);
      if (checked === "unmarked" || windowsRoute.request.review === undefined) {
        throw refuseWindowsAttachRoute("the review lane could not be marked with the route locator");
      }
      if (checked === "unproved") throw refuseWindowsAttachRoute("the review lane was not staged under the protected state root");
      markedArgv.review = checked.args;
      markedProofs.review = checked.proof;
      attempt.verified.push(checked.proof);
    }

    // Owner-supplied native MCP relay (#682). Runs only when the request armed
    // it, after the shared sanitizer rejected a worker role. Claude flags join
    // the descriptor argv in the same real option position as the hook flags;
    // owned Codex flags go to the backend render ONLY; a non-owned Codex launch
    // is declined without staging anything. On Windows the relay is staged only
    // where the existing DACL helper proves its artifact path. A refusal here
    // rolls back this launch's hook artifacts before it propagates.
    if (mcpBootstrap !== undefined && mcpServerName !== undefined) {
      try {
        nativeMcp = await nativeMcpPreparation({
          backend,
          bootstrap: mcpBootstrap,
          platform,
          scan: ownedFacts?.scan ?? scanNativeArgPositions(backend, windowsRoute === undefined ? args : MARKED_WINDOWS_BASE_ARGV, target.id),
          env: windowsRoute === undefined ? env : isolatedMarkedPreparationEnv(env),
          ownedCodexBackend: ownedFacts !== undefined,
          serverName: mcpServerName,
          ...(routeArtifactParent === undefined ? {} : { artifactParent: routeArtifactParent }),
          ...markedLaneStaging,
        });
      } catch (error) {
        // #912 Windows: a marked attempt's leases (and seed) are released only by
        // its closed rollback: a proved lane through its exact proof/lease registry
        // entry, any other through the cleanup callable captured at acquisition.
        if (windowsRoute === undefined) {
          if (nativeHook !== undefined && nativeHook.observation === "prepared") {
            await nativeHook.lease.cleanup().catch(() => undefined);
          }
          // #736: a review plugin directory this launch already staged is this module's
          // ownership to roll back, never an orphan the caller inherits with a refusal.
          if (nativeReview !== undefined && nativeReview.review === "prepared") {
            await nativeReview.lease.cleanup().catch(() => undefined);
          }
        }
        throw error;
      }
      if (windowsRoute !== undefined) markedMcpLease = recordMarkedLease(nativeMcp);
    }
    // #912 Windows: the marked MCP relay must be exactly the route-only Claude TUI
    // definition (`claude-mcp-config` placed `claude-tui`) whose lease reports no
    // `bootstrapFile`: an inline bootstrap record is a second credential this
    // attempt must never stage. Its `native-mcp-config` lease proof must verify
    // for the state root and its one attached token. Anything else declines the
    // whole attempt.
    if (windowsRoute !== undefined) {
      const checked = mcpServerName === undefined
        ? undefined
        : checkMarkedWindowsMcp(nativeMcp, mcpServerName, windowsRoute.request.stateRoot, markedMcpLease);
      if (checked === undefined) throw refuseWindowsAttachRoute("the MCP relay could not be marked with the route locator");
      if (checked === "unproved") throw refuseWindowsAttachRoute("the MCP relay was not staged under the protected state root");
      markedArgv.mcp = checked.args;
      markedProofs.mcp = checked.proof;
      attempt.verified.push(checked.proof);
    }
    const preparedMcp = nativeMcp !== undefined && nativeMcp.mcp === "prepared" ? nativeMcp : undefined;
    let claudeHostedRoute: NativeClaudeHostedRoute | undefined;

    // Explicitly requested Claude inbox compatibility evidence (#682). Eligibility
    // is decided from facts this launch already established — never from an
    // environment variable or the executable path — and an ineligible request is
    // declined without running anything. The probe runs the exact canonical
    // `file` this descriptor spawns with only `--version`, in a COPY of the child
    // environment from which this launch's hook bootstrap marker is removed, so
    // no token ever reaches it; the descriptor's own argv and env are untouched.
    // It never throws, so it cannot orphan the leases staged above. macOS uses
    // the Darwin probe instead (#682): identity from the exact canonical `file`,
    // trusted-path/ACL/Mach-O checks, a direct spawn, and no fallback to the
    // Linux runner; Linux keeps its runner unchanged. Windows (#682) uses only
    // the exact-image Windows probe with the reviewed runner over the trusted
    // System32 PowerShell, for the direct native `.exe` this descriptor spawns
    // directly (never a `.cmd`/`.bat` shim, which the shared rendering would
    // route through cmd.exe), beside the prepared managed MCP relay; a probe
    // whose child it could not settle refuses this launch attempt instead of
    // starting a competing one (below).
    let claudeInboxCompatibility: NativeClaudeInboxCompatibilityOutcome | undefined;
    let windowsClaudeProbeUnsettled = false;
    if (claudeInboxCompatibilityRequested) {
      if (backend !== "claude") {
        claudeInboxCompatibility = declineClaudeInboxCompatibility("not-claude-backend");
      } else if (!CLAUDE_INBOX_PROVABLE_PLATFORMS.includes(platform) && platform !== WINDOWS_CLAUDE_CALLBACK_PLATFORM) {
        claudeInboxCompatibility = declineClaudeInboxCompatibility("unsupported-platform");
      } else if (target.id !== NATIVE_CLI_DEFAULT_TARGET_IDS.claude || command !== "claude"
        || args.length !== 0 || Object.keys(sharedEnv).length !== 0) {
        claudeInboxCompatibility = declineClaudeInboxCompatibility("not-default-target");
      } else if (nativeHook === undefined || nativeHook.observation !== "prepared") {
        claudeInboxCompatibility = declineClaudeInboxCompatibility("status-hook-not-prepared");
      } else if ((claudeInboxRequiresNativeMcp || platform === CLAUDE_INBOX_DARWIN_PLATFORM
        || platform === WINDOWS_CLAUDE_CALLBACK_PLATFORM) && preparedMcp === undefined) {
        // A lane-scoped request, or any macOS or Windows request (#682: callbacks
        // there exist only for a managed run): no managed MCP relay for this
        // launch, so no probe.
        claudeInboxCompatibility = declineClaudeInboxCompatibility("native-mcp-not-prepared");
      } else if (claudeManagedRoutingRequested && !claudeInventoryEligible) {
        // #912: this managed launch already proved its target is not the native
        // Claude image (a wrapper or a `claude`-named shim), so that image is
        // never spawned for `--version` either; the decline runs nothing.
        claudeInboxCompatibility = declineClaudeInboxCompatibility("version-unavailable");
      } else if (platform === WINDOWS_CLAUDE_CALLBACK_PLATFORM) {
        const probeEnv: NodeJS.ProcessEnv = { ...env };
        delete probeEnv[NATIVE_HOOK_BOOTSTRAP_ENV];
        delete probeEnv[NATIVE_REVIEW_HOOK_BOOTSTRAP_ENV];
        for (const name of Object.keys(nativeHook.environment)) delete probeEnv[name];
        // #736: the review marker is no more ordinary probe input than the observer's.
        // A `--version` probe of this exact executable never authenticates a relay, so
        // neither family's secret ever reaches it, in any spelling this launch wrote.
        if (nativeReview !== undefined && nativeReview.review === "prepared") {
          for (const name of Object.keys(nativeReview.environment)) delete probeEnv[name];
        }
        // A marked Windows launch already proved this exact file with the same
        // probe before staging; its evidence is reused rather than spawning twice.
        const windows = windowsRouteProbe ?? await composeWindowsClaudeInboxCompatibility({
          file,
          rowId: typeof nativeHookInstanceId === "string" ? nativeHookInstanceId : "",
          env: probeEnv,
          runnerFactory: windowsClaudeVersionRunner,
          targetTrust: windowsClaudeTargetTrust,
          ...(windowsClaudeVersionProbe === undefined ? {} : { probe: windowsClaudeVersionProbe }),
        });
        if (windows.compatibility === "unsettled") {
          windowsClaudeProbeUnsettled = true;
        } else {
          claudeInboxCompatibility = windows;
        }
      } else {
        const probeEnv: NodeJS.ProcessEnv = { ...env };
        delete probeEnv[NATIVE_HOOK_BOOTSTRAP_ENV];
        delete probeEnv[NATIVE_REVIEW_HOOK_BOOTSTRAP_ENV];
        for (const name of Object.keys(nativeHook.environment)) delete probeEnv[name];
        // #736: same rule as the Windows probe above — no host capability marker of
        // either native hook family ever reaches a `--version` probe.
        if (nativeReview !== undefined && nativeReview.review === "prepared") {
          for (const name of Object.keys(nativeReview.environment)) delete probeEnv[name];
        }
        claudeInboxCompatibility = platform === CLAUDE_INBOX_DARWIN_PLATFORM
          ? await probeDarwinClaudeInboxCompatibility({
            file,
            env: probeEnv,
            cwd,
            ...(darwinClaudeVersionProbe === undefined ? {} : { probe: darwinClaudeVersionProbe }),
          })
          : await probeClaudeInboxCompatibility({
            file,
            env: probeEnv,
            cwd,
            ...(claudeVersionCommandRunner === undefined ? {} : { runner: claudeVersionCommandRunner }),
          });
      }
    }

    // Explicitly requested Codex callback compatibility evidence (#682), decided
    // only from facts this launch already established. It needs the owned
    // app-server plan (the only backend a callback may target) and the managed
    // MCP relay prepared on it (the only lane that can admit managed work), on
    // the default Codex target with no configured command, args, or env, so the
    // probed file IS the backend's executable. The probe runs that exact
    // canonical `file` with only `--version`, in a COPY of the owned backend's
    // own environment (an owned launch stages no hook marker), and never throws.
    let codexCallbackCompatibility: NativeCodexCallbackCompatibilityOutcome | undefined;
    if (codexCallbackCompatibilityRequested) {
      // The non-platform eligibility facts, decided once. Reported reasons and
      // their precedence are unchanged; on an unsupported platform they only
      // decide whether the decline carries the #682 handshake-eligible marker.
      const nonPlatformDecline: NativeCodexCallbackCompatibilityDeclineReason | undefined =
        target.id !== NATIVE_CLI_DEFAULT_TARGET_IDS.codex || command !== "codex"
          || args.length !== 0 || Object.keys(sharedEnv).length !== 0
          ? "not-default-target"
          : ownedFacts === undefined || ownedBackendEnv === undefined
            ? "not-owned-backend"
            : preparedMcp === undefined || preparedMcp.placement !== "codex-owned-backend"
              ? "native-mcp-not-prepared"
              : undefined;
      if (backend !== "codex") {
        codexCallbackCompatibility = declineCodexCallbackCompatibility("not-codex-backend");
      } else if (!CODEX_CALLBACK_SUPPORTED_PLATFORMS.includes(platform)) {
        codexCallbackCompatibility = nonPlatformDecline === undefined
          ? declineCodexCallbackCompatibilityForPlatformOnly()
          : declineCodexCallbackCompatibility("unsupported-platform");
      } else if (nonPlatformDecline !== undefined) {
        codexCallbackCompatibility = declineCodexCallbackCompatibility(nonPlatformDecline);
      } else if (ownedBackendEnv === undefined) {
        // Unreachable (decided above); kept so the probe never runs without it.
        codexCallbackCompatibility = declineCodexCallbackCompatibility("not-owned-backend");
      } else {
        codexCallbackCompatibility = await probeCodexCallbackCompatibility({
          file,
          env: { ...ownedBackendEnv },
          cwd,
          ...(codexVersionCommandRunner === undefined ? {} : { runner: codexVersionCommandRunner }),
        });
      }
    }

    // Everything after a successful preparation can still fail — a Windows
    // batch child needs a trusted cmd.exe, and descriptor construction has no
    // further authority of its own. The caller receives either the descriptor
    // (and with it ownership of the lease) or nothing, so a failure here must
    // roll the staged artifacts back instead of orphaning them.
    try {
      if (windowsClaudeProbeUnsettled) {
        // #682: the Windows version probe invoked its runner and could not settle
        // the exact child's fate. That process is not this launch's to assume gone,
        // so this attempt is refused through the ordinary failure path (the staged
        // artifacts roll back below) instead of starting a competing Claude beside it.
        // A managed saved-slot resume reports it as the typed unknown-settlement
        // restore failure; every other launch keeps its existing refusal.
        if (freshWindowsRoute?.resumeConversationId !== undefined) throw new NativeClaudeDaemonRestoreError("inventory-unavailable");
        throw refuse("the Windows Claude version probe could not settle its exact child, so this launch attempt is refused rather than started beside it");
      }
      // #911/#912 Windows fresh managed route: the observer and the MCP relay must
      // both be prepared route-only (no inline marker, no bootstrap record, the
      // relay placed on the Claude TUI), and a prepared review lane must carry no
      // inline marker either. Anything else refuses here, where the failure path
      // below releases every lease this launch was handed; the route-marked
      // argv is never launched without its route. The fresh UUID becomes the
      // launch's own `--session-id` and the initial route's conversation.
      let freshWindowsUuid: string | undefined;
      if (freshWindowsRoute !== undefined) {
        const resumeId = freshWindowsRoute.resumeConversationId;
        if (nativeHook === undefined || nativeHook.observation !== "prepared" || !isEmptyLaneEnvironment(nativeHook.environment)) {
          throw refuseWindowsManagedClaudeRoute(resumeId, "the status hooks could not be prepared with the route locator");
        }
        if (preparedMcp === undefined || preparedMcp.backend !== "claude" || preparedMcp.route !== "claude-mcp-config"
          || preparedMcp.placement !== "claude-tui" || preparedMcp.lease.bootstrapFile !== undefined) {
          throw refuseWindowsManagedClaudeRoute(resumeId, "the MCP relay could not be prepared with the route locator");
        }
        if (nativeReview !== undefined && nativeReview.review === "prepared"
          && (nativeReview.route !== "claude-plugin-dir" || !isEmptyLaneEnvironment(nativeReview.environment))) {
          throw refuseWindowsManagedClaudeRoute(resumeId, "the review lane could not be prepared with the route locator");
        }
        // A saved-slot resume keeps its exact `--resume <UUID>`; only a fresh
        // launch is given a new `--session-id`.
        if (freshWindowsRoute.resumeConversationId !== undefined) {
          freshWindowsUuid = freshWindowsRoute.resumeConversationId;
        } else {
          freshWindowsUuid = randomUUID();
          restoreArgs = ["--session-id", freshWindowsUuid];
        }
      }
      if (attachRouting !== undefined && preparedMcp !== undefined && mcpBootstrap?.claudeContinuity === true
        && nativeHook?.observation === "prepared"
        && (reviewBootstrap === undefined || nativeReview?.review === "prepared")) {
        const hook = parseNativeHookBootstrapEnv(nativeHook.environment[NATIVE_HOOK_BOOTSTRAP_ENV]);
        if (hook !== undefined) {
          const seed = await createNativeClaudeAttachSeed(attachRouting.stateRoot);
          if (seed.status === "created") {
            const markerPath = nativeClaudeAttachSeedPath(attachRouting.stateRoot, seed.seed.launchId);
            const uuid = resumeConversationId ?? randomUUID();
            const route = makeClaudeRoute(attachRouting, seed.seed, {
              providerConversationId: uuid, statusBootstrap: hook, mcpBootstrap,
              ...(reviewBootstrap === undefined ? {} : { reviewBootstrap }),
            }, false, { ownerConversationId: previousRoute?.ownerConversationId });
            if (markerPath !== undefined && await route.publish(uuid, undefined, undefined, route.ownerConversationId)) {
              env.PI_REVIEW_GATE_CLAUDE_ATTACH_ROUTE = markerPath;
              claudeHostedRoute = route;
              if (resumeConversationId === undefined) restoreArgs = ["--session-id", uuid];
            }
          }
        }
      }
      // #912 Windows: the marked launch's initial route. The exact fresh UUID is
      // chosen here and becomes the launch's own `--session-id` (the #912 POSIX
      // shape); the route binds it to the canonical workspace, the exact slot, and
      // the very bootstraps the prepared lanes will read through the one locator.
      // It is PUBLISHED only after the argv is composed, bounded, and rendered
      // (below), still before the caller can spawn anything, so only the
      // pre-return proof and image checks can refuse after it commits; such a
      // refusal requests the one store-owned abort of the seed and that route,
      // and a route the store reports `"retained"` stays committed under the
      // store's protection (never deleted by pathname here). A refused
      // publication refuses the attempt (the closed rollback releases every
      // lease); there is no unmarked or inline-credential fallback.
      let pendingWindowsRoute: { readonly route: NativeClaudeHostedRoute; readonly uuid: string } | undefined;
      if (windowsRoute !== undefined) {
        const hookLease = markedHookLease;
        const mcpLease = markedMcpLease;
        const reviewLease = markedReviewLease;
        const hookFacts = markedHookFacts;
        const hookProof = markedProofs.hook;
        const reviewProof = markedProofs.review;
        const mcpProof = markedProofs.mcp;
        if (hookFacts === undefined || hookLease === undefined || mcpLease === undefined || markedArgv.hook === undefined
          || markedArgv.mcp === undefined || mcpServerName === undefined || hookProof === undefined || mcpProof === undefined
          || (windowsRoute.request.review !== undefined
            && (reviewLease === undefined || markedArgv.review === undefined || reviewProof === undefined))
          || (windowsRoute.request.review === undefined && reviewProof !== undefined)) {
          throw refuseWindowsAttachRoute("a marked lane is no longer prepared");
        }
        // The marked descriptor's lane results are rebuilt, BEFORE the route is
        // published, from what was validated: the dense argv snapshots, the facts
        // read once, and the leases captured at acquisition (their root and cleanup
        // callable on the original receiver). The preparations' live outcomes are
        // never handed to the caller, so a lease whose accessors were consumed or
        // changed after acquisition still leaves the caller one usable release.
        // Each carries the exact lease and opaque proof its check verified, for
        // the spawning host's final dispatch verification (see
        // NativeCliWindowsClaudeAttachRouteOption); it never claims the proof
        // still holds at spawn.
        const protectedArtifact = (record: WindowsMarkedProof) => Object.freeze({ lease: record.lease, proof: record.proof });
        nativeHook = Object.freeze({
          observation: "prepared" as const,
          backend: "claude" as const,
          route: hookFacts.route as "claude-settings-file" | "claude-plugin-dir",
          args: markedArgv.hook,
          environment: Object.freeze({}),
          ...(hookFacts.claudeStatusLinePrepared ? { claudeStatusLinePrepared: true as const } : {}),
          lease: handOffWindowsMarkedLease<NativeHookArtifactCleanupResult>(hookProof),
          windowsProtectedArtifact: protectedArtifact(hookProof),
        });
        nativeReview = windowsRoute.request.review === undefined ? undefined : Object.freeze({
          review: "prepared" as const,
          backend: "claude" as const,
          route: "claude-plugin-dir" as const,
          args: markedArgv.review!,
          environment: Object.freeze({}),
          lease: handOffWindowsMarkedLease<NativeReviewHookArtifactCleanupResult>(reviewProof!),
          windowsProtectedArtifact: protectedArtifact(reviewProof!),
        });
        nativeMcp = Object.freeze({
          mcp: "prepared" as const,
          backend: "claude" as const,
          route: "claude-mcp-config" as const,
          placement: "claude-tui" as const,
          serverName: mcpServerName,
          args: markedArgv.mcp,
          lease: handOffWindowsMarkedLease<NativeMcpArtifactCleanupResult>(mcpProof),
          windowsProtectedArtifact: protectedArtifact(mcpProof),
        });
        const uuid = randomUUID();
        const route = makeWindowsClaudeRoute(windowsRoute, {
          providerConversationId: uuid,
          statusBootstrap: hookFacts.claudeStatusLinePrepared
            ? { ...windowsRoute.request.status, claudeStatusLineOrdering: true }
            : windowsRoute.request.status,
          mcpBootstrap: windowsRoute.request.mcp,
          ...(windowsRoute.request.review === undefined ? {} : { reviewBootstrap: windowsRoute.request.review }),
        }, (): Error | undefined => {
          // The initial write's fence: every lane proof, then the image LAST.
          if (!markedProofsStillVerify()) {
            return refuseWindowsAttachRoute("a protected lane artifact no longer proves before the route was published");
          }
          if (!stillVerifiedWindowsImage()) {
            return refuseWindowsAttachRoute("the verified Claude image changed before the route was published");
          }
          return undefined;
        });
        pendingWindowsRoute = { route, uuid };
        restoreArgs = ["--session-id", uuid];
      }
      // #736: the review lane's one additional `--plugin-dir` rides the same real
      // option position as every other generated token, and it is the ONLY flag this
      // lane ever adds — never a second `--settings`. Because the lane is optional, it
      // also never makes an otherwise valid launch unvalidatable: the manager accepts
      // at most MAX_NATIVE_CLI_ARGS argv tokens, so where this lane's own two tokens
      // are what would cross that bound, the lane declines itself, releases the plugin
      // directory it staged, drops its marker from the child environment, and the
      // descriptor is composed exactly as if no review lane had been armed. A launch
      // already over the bound WITHOUT this lane keeps its existing refusal: this
      // fallback never hides an operator's own over-long argv behind a declined lane.
      const composeArgv = (withReview: boolean): string[] => {
        const composed = composeNativeArgs(
          backend,
          // #912 Windows: a marked launch composes from its private frozen empty
          // base argv (the plain default target has none), never from an array a
          // preparation was ever handed.
          windowsRoute === undefined ? args : MARKED_WINDOWS_BASE_ARGV,
          target.id,
          // #912 Windows: a marked descriptor is composed ONLY from the dense argv
          // snapshots its lanes were validated with.
          windowsRoute !== undefined
            ? [...markedArgv.hook!, ...(markedArgv.review ?? []), ...markedArgv.mcp!]
            : [
              ...(nativeHook !== undefined && nativeHook.observation === "prepared" ? nativeHook.args : []),
              ...(withReview && nativeReview !== undefined && nativeReview.review === "prepared"
                && nativeReview.route === "claude-plugin-dir"
                ? nativeReview.args
                : []),
              ...(preparedMcp !== undefined && preparedMcp.placement === "claude-tui" ? preparedMcp.args : []),
            ],
          // A startup title option rides in the same real option position as every
          // other generated token; the instruction is the trailing prompt operand.
          [...restoreArgs, ...(initialPromptArgs?.optionArgs ?? [])],
        );
        // A NAMED Codex startup is the one startup whose standalone descriptor
        // carries no prompt operand: it has no title flag to add, and its
        // instruction belongs to a conversation this descriptor can never name, so
        // the operand stays with the plan's TUI render alone.
        if (initialPromptArgs !== undefined && !namedStartup) composed.push(...initialPromptArgs.operandArgs);
        return composed;
      };
      // The one way this lane ever declines itself AFTER staging: release the plugin
      // directory it handed this launch, take its marker back out of the child
      // environment, and report the decline. Nothing else in the descriptor changes, and
      // no other family's artifact is ever reached — an optional lane cleans up after
      // itself or not at all.
      const dropPreparedReview = async (reason: "argument-budget" | "artifact-staging-failed"): Promise<void> => {
        const staged = nativeReview;
        if (staged === undefined || staged.review !== "prepared") return;
        nativeReview = { review: "unavailable", backend, reason };
        for (const name of Object.keys(staged.environment)) delete env[name];
        try {
          await staged.lease.cleanup();
        } catch {
          // Best effort: a lease that cannot clean itself up is still not a launch failure.
        }
      };
      let argv = composeArgv(true);
      // #912 Windows: a marked launch's route already names its review lane, so the
      // lane never declines itself here; an over-long marked argv refuses the attempt.
      if (windowsRoute !== undefined && argv.length > MAX_NATIVE_CLI_ARGS) {
        throw refuseWindowsAttachRoute("the marked launch would exceed the native argument bound");
      }
      if (windowsRoute === undefined && nativeReview !== undefined && nativeReview.review === "prepared"
        && argv.length > MAX_NATIVE_CLI_ARGS) {
        const withoutReview = composeArgv(false);
        if (withoutReview.length <= MAX_NATIVE_CLI_ARGS) {
          await dropPreparedReview("argument-budget");
          argv = withoutReview;
        }
      }
      const ownedCodex = ownedFacts === undefined || ownedBackendEnv === undefined
        ? undefined
        : createOwnedCodexLaunchPlan({
          file,
          cwd,
          args,
          facts: ownedFacts,
          platform,
          parentEnvironment: options.parentEnvironment ?? process.env,
          backendEnv: ownedBackendEnv,
          // An owned plan is built ONLY where `ownedFacts` exists, and that is exactly
          // where this module declined its own OBSERVER hook preparation above. The
          // one hook channel this render merges is therefore the #736 review lane's:
          // its two `-c hooks.*` values (after the operator's own `-c` tokens, which
          // were proved not to touch the same paths) and its marker, applied to the
          // backend child alone. The TUI render never receives either. The operator's
          // own configuration and hook tokens are already inside
          // `facts.backendConfigArgs` and `args`, composed by the one scanner.
          hookArgs: nativeReview !== undefined && nativeReview.review === "prepared"
            && nativeReview.route === "codex-owned-backend-config" ? nativeReview.args : [],
          hookEnvironment: nativeReview !== undefined && nativeReview.review === "prepared"
            && nativeReview.route === "codex-owned-backend-config" ? nativeReview.environment : {},
          // The MCP relay override belongs to the core that starts MCP servers:
          // the owned backend, never the TUI render or the ordinary descriptor.
          mcpArgs: preparedMcp !== undefined && preparedMcp.placement === "codex-owned-backend" ? preparedMcp.args : [],
          ...(resumeConversationId === undefined ? {} : { resumeConversationId }),
          ...(namedStartup ? { namedStartup: true } : {}),
          ...(initialPromptArgs === undefined ? {} : { initialPromptOperandArgs: initialPromptArgs.operandArgs }),
        });
      // Rendering is the last thing this module does with the argv it composed, and it is
      // NOT exempt from the rule that an optional lane never fails a launch. A Windows
      // batch render inspects every token as command-line text, so a review-only plugin
      // operand that this lane generated and that no operator ever wrote can be refused
      // there — after the argument-count check above already passed. Where that happens,
      // this module drops the lane it prepared, cleans up the plugin directory and marker
      // it handed over, and renders the baseline invocation. A render failure of the
      // BASELINE — with no prepared review lane in the argv at all — is not a lane
      // outcome and propagates exactly as it always did.
      const render = (args: readonly string[]): ReturnType<typeof renderNativeInvocation> =>
        renderNativeInvocation(file, args, platform, options.parentEnvironment ?? process.env, env);
      let invocation: ReturnType<typeof renderNativeInvocation>;
      try {
        invocation = render(argv);
      } catch (error) {
        // A marked Windows launch has no unmarked baseline to fall back to.
        if (windowsRoute !== undefined || nativeReview === undefined || nativeReview.review !== "prepared") throw error;
        await dropPreparedReview("artifact-staging-failed");
        invocation = render(composeArgv(false));
      }
      // #912 Windows: the argv is final and rendered, so the initial route is
      // published now — the last fallible step before the caller can spawn.
      // Every lane's lease proof is verified afresh first, for the exact lease,
      // lane, state root, and argv snapshot the descriptor was composed from: a
      // lease released, expired, or changed during the asynchronous steps since
      // its lane check never receives a route. The executable is rechecked
      // against the probe's no-follow fingerprint LAST, after those (synchronous,
      // helper-backed) proofs: an image replaced during staging or during the
      // proof pass never receives a route. The same fence then travels into the
      // store's serialized write and runs again after its queue turn and
      // immediately before each storage mutation (store directory, staging
      // entry, body write, commit), so a revocation or image change during the
      // store's own awaits or staging permission helpers refuses before that
      // mutation (see makeWindowsClaudeRoute). These
      // are sequential per-edge verdicts only, not a held joint fence.
      if (pendingWindowsRoute !== undefined) {
        if (!await pendingWindowsRoute.route.publish(pendingWindowsRoute.uuid)) {
          throw refuseWindowsAttachRoute("the initial route could not be published");
        }
        claudeHostedRoute = pendingWindowsRoute.route;
      }
      // #911/#912 Windows fresh managed route: the argv is final and rendered, so
      // the exact initial route is published now, before the descriptor exists
      // for any caller. Its status ordering bit and review presence follow what
      // the final descriptor actually carries (a review lane dropped above for
      // the argument budget or a render refusal is not part of the route). A
      // refused publication refuses the launch; nothing is retried or unrouted.
      if (freshWindowsRoute !== undefined && freshWindowsUuid !== undefined) {
        const hook = nativeHook?.observation === "prepared" ? nativeHook : undefined;
        const review = freshWindowsRoute.review !== undefined && nativeReview !== undefined && nativeReview.review === "prepared"
          ? freshWindowsRoute.review : undefined;
        const bootstraps = {
          statusBootstrap: hook?.claudeStatusLinePrepared === true
            ? { ...freshWindowsRoute.status, claudeStatusLineOrdering: true as const }
            : freshWindowsRoute.status,
          mcpBootstrap: freshWindowsRoute.mcp,
          ...(review === undefined ? {} : { reviewBootstrap: review }),
        };
        // A saved-slot resume re-reads the inventory after all preparation: only a
        // second positive "no live job" authorizes the write and the descriptor
        // (a refusal here releases every staged lease through the failure path).
        // With a saved launch id it also re-reads the exact slot, whose latest
        // owner the descriptor and the write both carry.
        const confirmed = freshWindowsRoute.confirmNoLiveJob === undefined ? undefined : await freshWindowsRoute.confirmNoLiveJob();
        const owner = confirmed === undefined ? freshWindowsRoute.ownerConversationId : confirmed.ownerConversationId;
        const route = makeFreshWindowsClaudeRoute(freshWindowsRoute, { providerConversationId: freshWindowsUuid, ...bootstraps },
          owner === undefined ? {} : { ownerConversationId: owner });
        // A plain write: the initial route carries only this host's current
        // bootstraps, never a candidate or bootstrap of an earlier process. A
        // saved launch id's write repeats the exact-slot check inside its turn.
        if (!await publishWindowsManagedRoute(freshWindowsRoute, bootstraps, freshWindowsUuid,
          owner === undefined ? {} : { ownerConversationId: owner }, "initial", confirmed?.expectSlot)) {
          throw refuseWindowsManagedClaudeRoute(freshWindowsRoute.resumeConversationId, "the initial route could not be published");
        }
        claudeHostedRoute = route;
      }
      // #911: the Codex startup catalog, staged last, after the callback receipt
      // is known and before the caller can spawn anything: only into the lease of
      // a relay prepared on the owned backend that offers the stager (a Codex
      // continuity lease). Delivery metadata rides only on THIS launch's verified
      // receipt; a staging refusal or failure leaves the launch unchanged.
      if (mcpStartupCatalog !== undefined && preparedMcp !== undefined && preparedMcp.backend === "codex"
        && preparedMcp.placement === "codex-owned-backend" && ownedCodex !== undefined
        && typeof preparedMcp.lease.stageStartupCatalog === "function") {
        // The same floor-checked reader the owner applies to this receipt.
        const delivery = readCodexCallbackCompatibilityVersion({ codexCallbackCompatibility }) !== undefined
          ? mcpStartupCatalog.delivery : undefined;
        try {
          preparedMcp.lease.stageStartupCatalog(delivery === undefined
            ? mcpStartupCatalog.baseline
            : [...mcpStartupCatalog.baseline, ...delivery]);
        } catch {
          // Optional metadata only: the launch proceeds without a startup catalog.
        }
      }
      if (pendingWindowsRoute !== undefined) {
        // Rechecked once more immediately before the descriptor leaves this module
        // (the caller's own pre-spawn check is a separate host-integration step).
        // Past this point nothing here can refuse: the seed and route travel with
        // the descriptor's staging lifecycle (its pre-spawn abort, or the handoff).
        // The last proof pass, synchronous with the return (nothing is awaited
        // between it and the descriptor leaving): a lease released, expired, or
        // changed after the store's commit fence refuses here, and the closed
        // rollback requests the one store-owned abort of the seed and the route
        // just committed for it; a route the store reports `"retained"` stays
        // committed under its protection (nothing here deletes it). It proves
        // nothing about the caller's later spawn: that final dispatch
        // verification is the host's prerequisite (see
        // NativeCliWindowsClaudeAttachRouteOption).
        if (!markedProofsStillVerify()) {
          throw refuseWindowsAttachRoute("a protected lane artifact no longer proves before the descriptor was returned");
        }
        // The image fence is the LAST guard before return, after the proof pass.
        if (!stillVerifiedWindowsImage()) {
          throw refuseWindowsAttachRoute("the verified Claude image changed before the descriptor was returned");
        }
      }
      const staging = pendingWindowsRoute === undefined ? undefined : windowsAttachRouteStaging(attempt);
      const descriptor: NativeCliLaunchDescriptor = {
        ...invocation,
        cwd,
        ...(nativeHook === undefined ? {} : { nativeHook }),
        ...(nativeMcp === undefined ? {} : { nativeMcp }),
        ...(nativeReview === undefined ? {} : { nativeReview }),
        ...(ownedCodex === undefined ? {} : { ownedCodex }),
        ...(claudeInboxCompatibility === undefined ? {} : { claudeInboxCompatibility }),
        ...(claudeHostedRoute === undefined ? {} : { claudeAttachRouting: claudeHostedRoute }),
        ...(staging === undefined ? {} : { windowsClaudeAttachRouteStaging: staging }),
        ...(codexCallbackCompatibility === undefined ? {} : { codexCallbackCompatibility }),
      };
      // #912 Windows: brand exactly this returned object with exactly the request
      // object it answers, its own staging abort, and the frozen lane outcomes this
      // launcher composed it with, from its own locals, never read back from the
      // descriptor (see fenceUnsupportedWindowsMarkedDescriptor). Nothing can refuse
      // past here.
      if (staging !== undefined) {
        genuineWindowsMarkedDescriptors.set(descriptor, Object.seal({
          request,
          abort: staging.abort,
          isCommitted: (): boolean => attempt.committed,
          lanes: Object.freeze({
            ...(nativeHook === undefined ? {} : { nativeHook }),
            ...(nativeMcp === undefined ? {} : { nativeMcp }),
            ...(nativeReview === undefined ? {} : { nativeReview }),
          }),
          requested: false,
        }));
      }
      return descriptor;
    } catch (error) {
      // #912 Windows: a marked attempt refused here (fingerprint mismatch, refused
      // or fenced publication, render or bound refusal) is cleaned up ONLY by the
      // closed rollback below: each proved lease through its exact proof/lease
      // registry entry (any unproved one through the cleanup captured at
      // acquisition), then one store-owned abort request for its seed and any
      // initial route still bound to it, which the store may answer `"retained"`.
      if (windowsRoute === undefined) {
        if (nativeHook !== undefined && nativeHook.observation === "prepared") {
          await nativeHook.lease.cleanup().catch(() => undefined);
        }
        if (preparedMcp !== undefined) {
          await preparedMcp.lease.cleanup().catch(() => undefined);
        }
        // #736: the review plugin directory is the third owned artifact of this same
        // launch, and a failure after preparation rolls it back with the other two.
        if (nativeReview !== undefined && nativeReview.review === "prepared") {
          await nativeReview.lease.cleanup().catch(() => undefined);
        }
      }
      throw error;
    }
  };
  return async (backend, request) => {
    // #912 Windows: ONE closed rollback for a marked attempt. Whatever refuses it —
    // a guard, a lane check, or an exception inside any validation or staging step
    // — every lease it acquired is released and its seed is aborted exactly once
    // through the store-owned abort before the refusal propagates. For every other
    // launch the record stays empty and this is a no-op. A returned descriptor is
    // never rolled back here: its seed is handed over with its staging lifecycle.
    const attempt = newWindowsMarkedAttempt();
    try {
      return await launchAttempt(backend, request, attempt);
    } catch (error) {
      await rollbackWindowsAttempt(attempt);
      throw error;
    }
  };
}
