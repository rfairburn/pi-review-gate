import { constants as fsConstants, realpathSync, statSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { lstat, open, readlink, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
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
  CLAUDE_INBOX_DARWIN_PLATFORM, CLAUDE_INBOX_PROVABLE_PLATFORMS,
  isClaudeInboxSupportedCliVersion,
} from "./native-claude-inbox-delivery";
import { resolveNativeClaudeAttachRouteCarrier } from "./native-claude-attach-route-carrier";
import { createPeerStatePermissionPolicy } from "./network/peer-state-permissions";
import type { NativeClaudeHostedRoute } from "./instances";
import {
  buildNativeClaudeAttachInvocation,
  resolveNativeClaudeDaemonAttach,
} from "./native-claude-daemon-attach";
import {
  createNativeClaudeAttachSeed, isNativeClaudeAttachLaunchId, isNativeClaudeAttachRouteForSeed, isNativeClaudeAttachRouteForTarget,
  nativeClaudeAttachSeedPath, readNativeClaudeAttachRouteForLaunch, readNativeClaudeAttachSeed,
  rearmNativeClaudeAttachRoutePreservingWindowsDaemonInbox, writeNativeClaudeAttachRoute,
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
  proveWindowsClaudeTargetTrustAsync,
} from "./native-windows-claude-host-composition";
import {
  probeWindowsClaudeInboxCompatibility,
  type WindowsClaudeInboxCompatibilityResult,
  type WindowsClaudeVersionProbe,
  type WindowsExactImageVersionRunner,
  type WindowsExecutableIdentity,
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
  type NativeHookLaunchPrepared,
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
   * OPTIONAL owner-private opt-in (#953) to the bounded startup-restore wait for
   * exactly one automatic roster restoration of one exact remembered Claude
   * conversation. Absence — every deliberate start, every manual Retry, every
   * Codex or Pi row, and every Windows launch — keeps the existing behavior byte
   * for byte: an interactive session that still holds the conversation is
   * reported unavailable at once, with no wait and no new line.
   *
   * Presence carries only two things: a one-shot `onWaiting` notice this launch
   * calls when it has positively found the exact conversation still open, and the
   * row's own cancellation `signal`. It never changes argv, environment, route
   * admission, or any descriptor field, and it grants no new launch authority:
   * the resumed or attached launch that follows goes through every existing check.
   */
  readonly claudeRestoreWait?: { readonly onWaiting: () => void; readonly onConfigBackoff?: () => void; readonly signal: AbortSignal };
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
   * route per eligible request through the ordinary owned launch: a FRESH Claude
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
   * launch keep exactly their previous behavior.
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
   * #953 test seam ONLY: the bounded startup-restore wait's step interval and
   * whole-row bound (defaults `CLAUDE_RESTORE_WAIT_INTERVAL_MS` and
   * `CLAUDE_RESTORE_WAIT_DEADLINE_MS`), its monotonic clock, and the step that
   * actually waits. Production callers pass nothing, get the fixed 5s/45s
   * bounds, `Date.now`, and one real timer per step, and no test ever sleeps
   * for wall-clock 45 seconds.
   */
  claudeRestoreWaitTiming?: {
    readonly intervalMs?: number;
    readonly deadlineMs?: number;
    readonly clock?: () => number;
    readonly sleep?: ClaudeRestoreWaitSleep;
  };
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
   * {@linkcode proveWindowsClaudeTargetTrustAsync} over the existing trusted
   * DACL helper policy, awaited so the helper round trip does not stall the
   * host event loop. Sync proof functions stay accepted; `false`, a rejected
   * promise, or a throw declines callbacks before any runner, exactly alike.
   */
  windowsClaudeTargetTrust?: (file: string) => boolean | Promise<boolean>;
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
   * Test seam for the attach-route store writes a Windows managed route performs
   * (seed creation and route publication), so a portable test can
   * observe the exact records on a host whose real DACL proofs it cannot make.
   * Production callers pass nothing and get ./native-claude-attach-routing-store
   * unchanged, always with the Windows permission policy as its storage
   * opt-in. Also used (seed creation and unfenced route publication only) by the
   * fresh Windows managed route of `claudeDaemonRestore`, with the Windows
   * permission policy as its storage opt-in. Meaningless otherwise.
   */
  windowsClaudeAttachRouteStore?: NativeCliWindowsClaudeAttachRouteStore;
}

/**
 * The store operations a Windows managed route performs; see the launcher seam.
 * `seedPath` is the store's own lexical seed derivation
 * (`nativeClaudeAttachSeedPath`), so the locator is always the store's spelling,
 * never one this launcher builds.
 */
export interface NativeCliWindowsClaudeAttachRouteStore {
  seedPath(stateRoot: string, launchId: string): string | undefined;
  createSeed(stateRoot: string, storage: NativeClaudeAttachStorageOptions): Promise<NativeClaudeAttachSeedCreateResult>;
  /**
   * Publish one route through the store's own rules. `expectSlot` is passed ONLY
   * for a saved-slot resume's stored write (see
   * {@link NativeCliWindowsClaudeSlotCheck}).
   */
  writeRoute(
    stateRoot: string,
    seed: NativeClaudeAttachSeed,
    input: NativeClaudeAttachRouteInput,
    storage: NativeClaudeAttachStorageOptions,
    expectSlot?: NativeCliWindowsClaudeSlotCheck,
  ): Promise<NativeClaudeAttachRouteWriteResult>;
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
 * Production store writes: the store's own exports. Every publication is the
 * ordinary one. The only publication hook ever passed is a saved-slot restore
 * write's exact-slot check, as `beforeStaging`.
 */
const WINDOWS_CLAUDE_ATTACH_ROUTE_STORE: NativeCliWindowsClaudeAttachRouteStore = Object.freeze({
  seedPath: (stateRoot: string, launchId: string) => nativeClaudeAttachSeedPath(stateRoot, launchId),
  createSeed: (stateRoot: string, storage: NativeClaudeAttachStorageOptions) => createNativeClaudeAttachSeed(stateRoot, {}, storage),
  writeRoute: (stateRoot: string, seed: NativeClaudeAttachSeed, input: NativeClaudeAttachRouteInput,
    storage: NativeClaudeAttachStorageOptions, expectSlot?: NativeCliWindowsClaudeSlotCheck) =>
    writeNativeClaudeAttachRoute(stateRoot, seed, input,
      expectSlot === undefined ? {} : { beforeStaging: expectSlot }, storage),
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

/** The descriptor field that marks a #912 Windows marked descriptor (looked up by name only, never through a getter or a proxy trap). */
const WINDOWS_MARKED_DESCRIPTOR_FIELD = "windowsClaudeAttachRouteStaging";

/**
 * #911/#912 Windows: the closed classification of one provider answer (see
 * {@link fenceUnsupportedWindowsMarkedDescriptor}).
 *
 * - `unmarked`: no marker field anywhere on the object or its prototype chain,
 *   established without running any foreign code.
 * - `opaque`: marker presence cannot be established without consulting a proxy
 *   (the object or one of its prototypes is one).
 * - `unauthenticated`: the legacy #912 marker field is present, whatever its
 *   value and whether own or inherited, with no cleanup authority.
 */
export type NativeCliWindowsMarkedDescriptorFence =
  | { readonly fence: "unmarked" }
  | { readonly fence: "opaque" }
  | { readonly fence: "unauthenticated" };

const UNMARKED_FENCE: NativeCliWindowsMarkedDescriptorFence = Object.freeze({ fence: "unmarked" });
const OPAQUE_FENCE: NativeCliWindowsMarkedDescriptorFence = Object.freeze({ fence: "opaque" });
const UNAUTHENTICATED_FENCE: NativeCliWindowsMarkedDescriptorFence = Object.freeze({ fence: "unauthenticated" });

/**
 * #911/#912 Windows: the pre-spawn fence a host that has NO supported consumer
 * for a legacy marked Windows descriptor applies to every provider answer
 * FIRST, before it reads anything from the answer: before lease adoption, its
 * own validation, any spawn, custody, an owned backend, or a saved-route
 * association.
 *
 * It never runs foreign code: the marker is looked up as an own property
 * descriptor on the object and on each of its prototypes in turn (a descriptor
 * read, which invokes no getter on an ordinary or exotic non-proxy object),
 * stopping as `opaque` at the first proxy met, whose traps are never consulted.
 *
 * The caller decides what an `opaque` answer means on its own platform: a
 * Windows host must refuse it like `unauthenticated` (a proxy can hide a
 * marker), while the ordinary POSIX path stays unchanged. `unmarked` keeps the
 * existing path. Every other answer is a pre-spawn refusal: no process is ever
 * started from it (not even unmarked), and none of the answer's lane properties
 * is read or adopted.
 *
 * This launcher composes no marked descriptor at all, so an `unauthenticated`
 * answer can only be a foreign, copied, or rebuilt provider answer (one that
 * carries its own `abort`/`commit` look-alikes): no supplied `abort`, `commit`,
 * cleanup, or getter is ever invoked here. A copy that strips every marker
 * cannot be told apart from an unmarked descriptor.
 */
export function fenceUnsupportedWindowsMarkedDescriptor(descriptor: unknown): NativeCliWindowsMarkedDescriptorFence {
  if (descriptor === null || (typeof descriptor !== "object" && typeof descriptor !== "function")) return UNMARKED_FENCE;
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
 * principals with the existing DACL helper, awaiting the helper round trip
 * when the policy offers the async proof); and the probe's own admission
 * refuses anything but a drive-absolute direct `.exe` before its runner. A
 * `verified` result carries only the version. The runner comes from `runnerFactory` (production: the reviewed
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
  readonly targetTrust: (file: string) => boolean | Promise<boolean>;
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
    trusted = (await input.targetTrust(input.file)) === true;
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
  constructor(readonly reason: "managed-route-unavailable" | "inventory-unavailable" | "workspace-mismatch"
    | "interactive-session-open" | "inventory-cleanup-unconfirmed") {
    super("session-host: exact Claude background restore could not be established");
  }
}

/**
 * #953: the fixed bounds of the startup-restore wait. One fresh check runs at
 * most every {@link CLAUDE_RESTORE_WAIT_INTERVAL_MS}, and one affected row
 * waits at most {@link CLAUDE_RESTORE_WAIT_DEADLINE_MS} in total. They are
 * constants of the product, never settings, and only a test seam replaces them.
 */
export const CLAUDE_RESTORE_WAIT_INTERVAL_MS = 5_000;
export const CLAUDE_RESTORE_WAIT_DEADLINE_MS = 45_000;

/** How one bounded wait step resolves: the interval elapsed, or the row was cancelled. */
export type ClaudeRestoreWaitSleep = (ms: number, signal: AbortSignal) => Promise<"waited" | "aborted">;

function sleepClaudeRestoreWait(ms: number, signal: AbortSignal): Promise<"waited" | "aborted"> {
  return new Promise<"waited" | "aborted">((resolve) => {
    if (signal.aborted) {
      resolve("aborted");
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve("aborted");
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve("waited");
    }, Math.max(0, ms));
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * #953: the ONE bounded recheck loop of an automatic Claude restore whose
 * fresh, trusted inventory found the exact remembered conversation still open
 * as an interactive Claude session in the exact remembered workspace.
 *
 * It runs strictly in sequence for its own row: notify once, wait, run ONE
 * fresh probe, decide. Probes never overlap for one row, the bound is enforced
 * before anything is scheduled or started, and every probe carries the row's own
 * cancellation linked with the row's remaining bound, so a stopped row stops
 * probing at once and an in-flight probe is ended AT expiry rather than waited
 * out. Only two answers ever end the wait with something launchable:
 *
 * This loop is the WHOLE shared contract of the wait — the one-shot notice, the
 * fixed cadence, the row's own bound and cancellation, and which answers are
 * launchable — and it is deliberately platform-agnostic. `probe` is the caller's
 * ONE fresh platform read (the POSIX inventory read with its re-stat'd
 * executable identity, or the Windows same-profile job read), so nothing here
 * knows, duplicates, or weakens how either platform proves its route or its
 * ownership.
 *
 * - `no-matching-live-job` (a current, affirmative no-live answer) — the caller
 *   composes the exact `--resume`;
 * - `exact-live-job` — the caller runs the EXISTING attach admission of its own
 *   platform, so every current route, ownership, and review check still applies.
 *
 * Anything else — an unavailable or unproven inventory, a probe that could not
 * answer, another still-open answer at the deadline, or a cancellation — throws.
 * There is deliberately no path from here to a POSIX legacy `--resume` or a
 * Windows saved-slot resume on an unproven read, and nothing at or past the
 * deadline is ever handed to the launch machinery, whatever the race. Elapsed
 * time is measured on the monotonic clock the launcher is given, so a backward
 * wall-clock adjustment can neither extend the wait nor admit a late answer.
 */
async function awaitClaudeRestoreJobClosed<Answer extends { readonly outcome: string }>(deps: {
  /**
   * ONE fresh, full admission of the exact session and workspace, run with the
   * signal this probe owns: the row's cancellation linked with the row's
   * remaining bound.
   */
  readonly probe: (signal: AbortSignal) => Promise<Answer>;
  readonly signal: AbortSignal;
  readonly onWaiting: () => void;
  readonly intervalMs: number;
  readonly deadlineMs: number;
  readonly clock: () => number;
  readonly sleep: ClaudeRestoreWaitSleep;
}): Promise<Exclude<Answer, { readonly outcome: "exact-interactive-session" }>> {
  const cancelled = () => new Error("session-host: the Claude restore wait was cancelled");
  const expired = () => new NativeClaudeDaemonRestoreError("interactive-session-open");
  const unproven = (reason?: unknown): Error => new NativeClaudeDaemonRestoreError(
    reason === "workspace-mismatch" || reason === "inventory-cleanup-unconfirmed" ? reason : "inventory-unavailable",
  );
  const startedAt = deps.clock();
  // Never negative: an out-of-order clock reading is treated as the bound being
  // reached, so the wait can only ever get shorter, never longer.
  const remaining = (): number => deps.deadlineMs - Math.max(0, deps.clock() - startedAt);
  // A row that is already gone never announces that it is waiting.
  if (deps.signal.aborted) throw cancelled();
  try {
    // The row's presentation is the only consumer of this one-shot notice, and
    // a throwing presentation hook can never break or extend the wait.
    deps.onWaiting();
  } catch {
    // Contained by design.
  }
  for (;;) {
    if (deps.signal.aborted) throw cancelled();
    // The bound is enforced before anything is scheduled: no sleep ever runs
    // past it, and no probe is ever started for a row that has used it up.
    if (remaining() <= 0) throw expired();
    const slept = await deps.sleep(Math.min(deps.intervalMs, remaining()), deps.signal);
    if (slept === "aborted" || deps.signal.aborted) throw cancelled();
    if (remaining() <= 0) throw expired();
    // The probe carries the row's cancellation linked with the row's remaining
    // bound, so an in-flight read is ended AT expiry rather than waited out, and
    // its handle is always released. Ending it is only cleanup, though: the bound
    // is honored by RACING the probe against that interruption, because a probe
    // can be stuck in a route read or an executable resolution that takes no
    // signal at all. The row still settles at its bound, and a probe that was
    // interrupted can never authorize a launch or start another iteration.
    const probeController = new AbortController();
    let notifyInterrupted!: () => void;
    const interrupted = new Promise<undefined>((resolve) => {
      notifyInterrupted = () => resolve(undefined);
    });
    const abortProbe = (): void => {
      notifyInterrupted();
      try {
        probeController.abort();
      } catch {
        // An unabortable or already-settled controller changes nothing below.
      }
    };
    deps.signal.addEventListener("abort", abortProbe, { once: true });
    const expiry = setTimeout(abortProbe, Math.max(0, Math.ceil(remaining())));
    let answer: Answer;
    try {
      // The platform probe re-admits everything its own proof requires — for
      // POSIX the exact executable identity, for Windows the same-profile
      // configuration binding — so the wait never carries a cached answer,
      // route, or inventory selection forward. `Promise.race` keeps observing
      // the loser, so a probe that answers after its interruption is discarded
      // rather than left unhandled.
      const result = await Promise.race([
        interrupted,
        Promise.resolve().then(() => deps.probe(probeController.signal)),
      ]);
      if (result === undefined) throw deps.signal.aborted ? cancelled() : expired();
      answer = result;
    } catch (error) {
      // Row cancellation first, then this probe's own expiry: a read the bound
      // ended is never reported as a provider shortfall the row could retry.
      if (deps.signal.aborted) throw cancelled();
      if (probeController.signal.aborted) throw expired();
      // A probe that reached its own typed refusal — a rebinding, or an image
      // that is no longer the admitted one — keeps that exact reason.
      if (error instanceof NativeClaudeDaemonRestoreError) throw error;
      // The exact image or configuration this launch resolved can no longer be
      // observed: the answer is unproven, so nothing is launched.
      throw unproven(undefined);
    } finally {
      clearTimeout(expiry);
      deps.signal.removeEventListener("abort", abortProbe);
    }
    if (deps.signal.aborted) throw cancelled();
    // A probe that was interrupted — by the row or by the bound — or that
    // answered at or after the row's whole bound is not a launchable answer any
    // more, whatever it said.
    if (probeController.signal.aborted || remaining() <= 0) throw expired();
    if (answer.outcome === "no-matching-live-job" || answer.outcome === "exact-live-job") {
      // The caller's own platform admission runs on this exact answer.
      return answer as Exclude<Answer, { readonly outcome: "exact-interactive-session" }>;
    }
    if (answer.outcome === "exact-interactive-session") continue;
    throw unproven((answer as { readonly reason?: unknown }).reason);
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

/**
 * Whether a resolved launch record is the backend's built-in default target,
 * running the bare backend command with no configured args or environment.
 */
function isPlainDefaultTarget(
  backend: NativeCliBackend,
  target: NativeCliTarget,
  command: string,
  args: readonly string[],
  sharedEnv: Readonly<Record<string, string>>,
): boolean {
  return target.id === NATIVE_CLI_DEFAULT_TARGET_IDS[backend]
    && command === backend
    && args.length === 0
    && Object.keys(sharedEnv).length === 0;
}

/**
 * Make a fresh environment for a native --version probe. Remove both bootstrap
 * names first, then every entry supplied by the prepared hook and review
 * outcomes, without modifying the source environment.
 */
function nativeVersionProbeEnvironment(
  env: NodeJS.ProcessEnv,
  nativeHook: NativeHookLaunchPrepared,
  nativeReview: NativeReviewHookLaunchOutcome | undefined,
): NodeJS.ProcessEnv {
  const probeEnv: NodeJS.ProcessEnv = { ...env };
  delete probeEnv[NATIVE_HOOK_BOOTSTRAP_ENV];
  delete probeEnv[NATIVE_REVIEW_HOOK_BOOTSTRAP_ENV];
  for (const name of Object.keys(nativeHook.environment)) delete probeEnv[name];
  if (nativeReview !== undefined && nativeReview.review === "prepared") {
    for (const name of Object.keys(nativeReview.environment)) delete probeEnv[name];
  }
  return probeEnv;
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
  const windowsClaudeTargetTrust = options.windowsClaudeTargetTrust
    ?? ((file: string): Promise<boolean> => proveWindowsClaudeTargetTrustAsync(file));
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
  // #953: the wait's bounds are fixed product constants. Only the test seam may
  // replace them, and a malformed seam falls back to the production bounds
  // rather than becoming an unbounded or zero-interval wait.
  const waitTiming = options.claudeRestoreWaitTiming;
  const positiveBound = (value: unknown, fallback: number): number =>
    typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : fallback;
  const claudeRestoreWaitIntervalMs = positiveBound(waitTiming?.intervalMs, CLAUDE_RESTORE_WAIT_INTERVAL_MS);
  const claudeRestoreWaitDeadlineMs = positiveBound(waitTiming?.deadlineMs, CLAUDE_RESTORE_WAIT_DEADLINE_MS);
  const claudeRestoreWaitClock = typeof waitTiming?.clock === "function" ? waitTiming.clock : (): number => performance.now();
  const claudeRestoreWaitSleep: ClaudeRestoreWaitSleep
    = typeof waitTiming?.sleep === "function" ? waitTiming.sleep : sleepClaudeRestoreWait;
  if (options.windowsClaudeAgentJob !== undefined && typeof options.windowsClaudeAgentJob !== "function") {
    throw refuse("the Windows Claude agent job reader launcher option must be a function or absent");
  }
  const readWindowsAgentJob = options.windowsClaudeAgentJob ?? readWindowsClaudeAgentJob;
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
  const launchAttempt = async (
    backend: NativeCliBackend,
    request: NativeCliLaunchRequest,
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
    // #953: a delayed restoration answer must be attributed to the executable
    // this launch admitted, so every delayed observation re-resolves the
    // configured command through this same environment, workspace, and platform
    // before it runs. Ordinary starts and a deliberate Retry never call this.
    const stillResolvesRestoreExecutable = async (): Promise<boolean> => {
      try {
        return await realpath(await locateCliExecutable({ command, env, platform, cwd, refuse,
          subject: `target "${target.id}"` })) === file;
      } catch {
        return false;
      }
    };
    /**
     * #953: the observed identity of the resolved image, read asynchronously and
     * never on a delayed restoration's critical path outside the probe that owns
     * it. A restoration compares this against the identity it admitted, so a
     * same-path replacement or a vanished image is never mistaken for the target
     * this launch resolved, and a filesystem read that stalls can only ever stall
     * the probe that is already raced against the row's bound.
     */
    const restoreExecutableImage = async (): Promise<{ readonly dev: bigint; readonly ino: bigint } | undefined> => {
      try {
        const current = await stat(file, { bigint: true });
        return { dev: current.dev, ino: current.ino };
      } catch {
        return undefined;
      }
    };
    /**
     * #953: the ordered delayed target check. The configured command is
     * re-resolved FIRST and the identity observation is the LAST awaited proof
     * about the target, so an image replaced at the same canonical pathname while
     * the lookup was in flight is described by this observation rather than by an
     * earlier one. The comparison is always against the identity this launch
     * admitted, never against a freshly cached image.
     */
    const stillAdmitsRestoreImage = async (
      signal: AbortSignal | undefined,
      expected: { readonly dev: bigint; readonly ino: bigint },
    ): Promise<boolean> => {
      const aborted = (): boolean => signal?.aborted === true;
      if (aborted() || !await stillResolvesRestoreExecutable()) return false;
      const observed = await restoreExecutableImage();
      return observed !== undefined && !aborted()
        && observed.dev === expected.dev && observed.ino === expected.ino;
    };
    /**
     * #953: the Windows delayed-admission fingerprint of the resolved image, in
     * the shape the Windows target proof already verifies (`dev`, `ino`, `size`,
     * `mtimeNs`, `ctimeNs`, no-follow). An in-place rewrite of `claude.exe`
     * preserves the device and file index, so the length and change times are
     * what show that the bytes behind the path are not the ones this launch
     * admitted; a path that is no longer a plain file is never admitted.
     */
    const restoreWindowsIdentity = async (): Promise<WindowsExecutableIdentity | undefined> => {
      try {
        const current = await lstat(file, { bigint: true });
        if (!current.isFile()) return undefined;
        return Object.freeze({
          dev: current.dev, ino: current.ino, size: current.size,
          mtimeNs: current.mtimeNs, ctimeNs: current.ctimeNs,
        });
      } catch {
        return undefined;
      }
    };
    const sameWindowsRestoreIdentity = (a: WindowsExecutableIdentity, b: WindowsExecutableIdentity): boolean =>
      a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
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
    // #953: the exact saved binding a delayed restoration is about to reuse, read
    // fresh and required to be UNCHANGED. Both records come from the same
    // protected reader, so any difference — another UUID, owner, inbox, lane, or
    // revision — is a rebinding, and a row whose wait was cancelled confirms
    // nothing. This is run inside the store's serialized publication (see
    // `makeClaudeRoute`'s `beforeFirstPublish`), so a publication queued behind a
    // competing one is fenced against the state that publication actually replaces.
    const confirmSavedPosixSlot = previousRoute === undefined || attachRouting?.launchId === undefined
      ? undefined : async (): Promise<NativeClaudeAttachRoute> => {
        const read = await readNativeClaudeAttachRouteForLaunch(attachRouting.stateRoot, previousRoute.launchId);
        if (read.status !== "loaded" || JSON.stringify(read.route) !== JSON.stringify(previousRoute)
          || request.claudeRestoreWait?.signal.aborted === true) {
          throw new NativeClaudeDaemonRestoreError("managed-route-unavailable");
        }
        return read.route;
      };
    // Only a restoration that actually waited carries these confirmations; every
    // other launch keeps its existing single read of the saved route.
    let confirmDelayedPosixSlot: typeof confirmSavedPosixSlot = undefined;
    function makeClaudeRoute(
      routing: NonNullable<NativeCliLaunchRequest["claudeAttachRouting"]>, seed: NativeClaudeAttachSeed,
      initial: Pick<NativeClaudeAttachRouteInput, "providerConversationId" | "mcpBootstrap" | "statusBootstrap" | "reviewBootstrap">,
      attached: boolean, facts?: Pick<NativeClaudeHostedRoute, "transcriptPath" | "inbox" | "ownerConversationId">,
      /**
       * #953: the executable identity admitted for THIS route. A restoration that
       * waited hands the identity it re-observed after the wait, so the hosted
       * route's later refreshes are bound to the image this launch actually
       * settled on, never to a pre-wait observation.
       */
      image?: { readonly dev: bigint; readonly ino: bigint },
      /**
       * #953: run inside the store's serialized publication of this route — after
       * it has read the prior state, before it stages anything — so a competing
       * publication that committed while this launch was deciding is seen here
       * rather than replaced. It is consumed by the first publication only.
       */
      beforeFirstPublish?: () => Promise<void>,
    ): NativeClaudeHostedRoute {
      const admittedImage = image ?? attachImage;
      let beforeStagingHook = beforeFirstPublish;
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
          if (admittedImage === undefined) return undefined;
          const current = await readClaudeDaemon({ file, cwd, identity: { dev: admittedImage.dev, ino: admittedImage.ino },
            env: cleanEnv, workspace: cwd, sessionId, signal });
          return current.outcome === "exact-live-job" ? current.providerStatus : undefined;
        },
        publish: async (providerConversationId: string, transcriptPath?: string,
          inbox?: { readonly socketPath: string; readonly hookToken: string }, ownerConversationId?: string) => {
          const beforeStaging = beforeStagingHook;
          beforeStagingHook = undefined;
          const result = await writeNativeClaudeAttachRoute(routing.stateRoot, seed, {
            ...initial, workspace: cwd, slotId: routing.slotId, providerConversationId,
            ...(transcriptPath === undefined ? {} : { transcriptPath }),
            ...(inbox === undefined ? {} : { inbox: { ...inbox, sessionId: providerConversationId } }),
            ...(ownerConversationId === undefined ? {} : { ownerConversationId }),
          }, beforeStaging === undefined ? {} : { beforeStaging });
          return result.status === "published";
        },
      });
    }
    // The executable identity every route this launch hands on is bound to. It
    // starts as this launch's admitted image, and a restoration that waited
    // replaces it only with the SAME image re-observed after the wait.
    let admittedImage: { readonly dev: bigint; readonly ino: bigint } | undefined = attachImage;
    if (options.claudeDaemonRestore === true && attachImage !== undefined && backend === "claude" && resumeConversationId !== undefined
      && CLAUDE_INBOX_PROVABLE_PLATFORMS.includes(platform)) {
      const startupWait = request.claudeRestoreWait;
      let job = await readClaudeDaemon({ file, cwd, identity: { dev: attachImage.dev, ino: attachImage.ino },
        env, workspace: cwd, sessionId: resumeConversationId,
        ...(startupWait === undefined ? {} : { signal: startupWait.signal, onConfigBackoff: startupWait.onConfigBackoff }),
      });
      // #953: the exact remembered conversation is still open in an interactive
      // Claude session in its own remembered workspace. Only an automatic roster
      // restoration (the owner's `claudeRestoreWait`) waits for it to close;
      // every other launch keeps its existing immediate refusal, and a POSIX
      // legacy `--resume` is never composed while that session is unproven.
      let waitedForInteractive = false;
      if (job.outcome === "exact-interactive-session") {
        const restoreWait = request.claudeRestoreWait;
        // Only an opted-in automatic restoration waits. Every other launch keeps
        // the answer this shape always produced: an unattachable live session,
        // refused or fallen through to exactly as before, never a new refusal.
        if (restoreWait === undefined) {
          job = { outcome: "unavailable", reason: "session-not-attachable" };
        } else {
          waitedForInteractive = true;
          confirmDelayedPosixSlot = confirmSavedPosixSlot;
          job = await awaitClaudeRestoreJobClosed({
            probe: async (probeSignal: AbortSignal) => {
              // Every delayed check is attributed to what it actually observed:
              // the saved binding is confirmed, the configured target must still
              // resolve to this launch's executable, the probe's own cancellation
              // is honored, and the inventory runs only against the ORIGINAL
              // admitted inode. An image that appears and disappears inside one
              // probe can therefore never authorize anything.
              if (confirmDelayedPosixSlot !== undefined) await confirmDelayedPosixSlot();
              const unprovenImage = (): Error => new NativeClaudeDaemonRestoreError("inventory-unavailable");
              // Re-resolve, then observe the identity last: the answer is bound
              // to the image that exists AFTER the lookup completed.
              if (!await stillAdmitsRestoreImage(probeSignal, attachImage)) throw unprovenImage();
              const answer = await readClaudeDaemon({
                file, cwd, identity: { dev: attachImage.dev, ino: attachImage.ino },
                env, workspace: cwd, sessionId: resumeConversationId, signal: probeSignal,
              });
              // An image change cannot establish settlement of the old probe.
              if (answer.outcome === "unavailable" && answer.reason === "inventory-cleanup-unconfirmed") return answer;
              // #953: the read's own attribution is verified HERE, inside the
              // probe the row raced, and never after the wait returned: a target
              // that was replaced, retargeted, or is still being looked at when
              // the bound arrives can neither extend that row's wait nor authorize
              // a late spawn. The lookup runs first and the identity observation
              // lands last, so a replacement that happened during the lookup is
              // seen here; on equality the probe keeps answering against the SAME
              // identity this launch admitted, and nothing is re-read later.
              if (!await stillAdmitsRestoreImage(probeSignal, attachImage)) throw unprovenImage();
              return answer;
            },
            signal: restoreWait.signal,
            onWaiting: restoreWait.onWaiting,
            intervalMs: claudeRestoreWaitIntervalMs,
            deadlineMs: claudeRestoreWaitDeadlineMs,
            clock: claudeRestoreWaitClock,
            sleep: claudeRestoreWaitSleep,
          });
        }
      }
      // An unconfirmed inventory cleanup refuses with or without a saved route.
      if (job.outcome === "unavailable" && job.reason === "inventory-cleanup-unconfirmed") throw new NativeClaudeDaemonRestoreError(job.reason);
      if (job.outcome === "unavailable" && (previousRoute !== undefined || job.reason === "workspace-mismatch" || job.reason === "ambiguous-session"
        || job.reason === "ambiguous-selector" || job.reason === "session-not-attachable")) {
        throw new NativeClaudeDaemonRestoreError(job.reason === "workspace-mismatch" ? job.reason : "inventory-unavailable");
      }
      // #953: on the delayed path the exact executable was already re-admitted
      // on both sides of the read that produced this answer, INSIDE the probe the
      // owner raced, and `admittedImage` is still that same admitted identity —
      // which is what the composed route, attach, or exact `--resume` is bound
      // to. Nothing is re-read here: a verification outside the race could
      // outlive the row's bound and still decide a launch.
      if (waitedForInteractive && (job.outcome === "exact-live-job" || job.outcome === "no-matching-live-job")) {
        if (admittedImage === undefined || admittedImage.dev !== attachImage.dev || admittedImage.ino !== attachImage.ino) {
          throw new NativeClaudeDaemonRestoreError("inventory-unavailable");
        }
      }
      if (job.outcome === "exact-live-job") {
        const refuseRoute = () => new NativeClaudeDaemonRestoreError("managed-route-unavailable");
        const hook = parseNativeHookBootstrap(request.nativeHook?.bootstrap);
        if (attachRouting?.launchId === undefined || hook === undefined || mcpBootstrap?.claudeContinuity !== true) throw refuseRoute();
        if (previousRoute === undefined || (previousRoute.reviewBootstrap === undefined) !== (reviewBootstrap === undefined)) throw refuseRoute();
        // #953: a delayed attach reuses the EXACT saved binding, confirmed now
        // and confirmed again inside the store's serialized publication, so a
        // competing publication that committed after this launch's own read is
        // refused there rather than overwritten.
        const confirm = confirmDelayedPosixSlot;
        const current = confirm === undefined ? previousRoute : await confirm();
        const seed = await readNativeClaudeAttachSeed(attachRouting.stateRoot, attachRouting.launchId);
        if (seed.status !== "loaded") throw refuseRoute();
        if (buildNativeClaudeAttachInvocation(job).status !== "ready") throw refuseRoute();
        const route = makeClaudeRoute(attachRouting, seed.seed, {
          providerConversationId: resumeConversationId, mcpBootstrap,
          statusBootstrap: current.statusBootstrap.claudeStatusLineOrdering === true ? { ...hook, claudeStatusLineOrdering: true } : hook,
          ...(reviewBootstrap === undefined ? {} : { reviewBootstrap }),
        }, true, { transcriptPath: current.transcriptPath, inbox: current.inbox,
          ownerConversationId: current.ownerConversationId }, admittedImage,
        confirm === undefined ? undefined : async () => { await confirm(); });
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
    if (options.claudeDaemonRestore === true && backend === "claude"
      && platform === "win32" && request.claudeAttachRouting !== undefined
      && isPlainDefaultTarget("claude", target, command, args, sharedEnv) && WINDOWS_DIRECT_NATIVE_IMAGE.test(file)) {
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
          let waitedForInteractive = false;
          // #953: an opted-in restoration records the WINDOWS FINGERPRINT of the
          // executable it admitted — device, file index, length, and change times,
          // in the shape the Windows target proof already uses — BEFORE its first
          // job read, so every delayed observation is compared against that image
          // and not merely against the path. An in-place rewrite of `claude.exe`
          // keeps the device and file index, so the length and change times are
          // what refuse it; a same-path replacement changes the index, and a
          // restoration whose fingerprint could not be recorded is never trusted
          // later. Any other Windows restore — ordinary startup without the
          // opt-in, a deliberate Retry — records and checks nothing here.
          let admittedWindowsIdentity: WindowsExecutableIdentity | undefined;
          const windowsImageAdmissionAttempted = request.claudeRestoreWait !== undefined;
          if (windowsImageAdmissionAttempted) admittedWindowsIdentity = await restoreWindowsIdentity();
          // #953: everything a delayed restoration observes must be attributed to
          // the executable this launch admitted and to a row that is still there.
          // A pre-read check alone cannot catch a retarget or a rewrite that
          // happens DURING a read, so this runs on both sides of every delayed
          // read, and again in the store's serialized in-turn fence — always
          // re-resolving first and taking the fingerprint observation last.
          // Ordinary starts and a deliberate Retry never reach it.
          const requireDelayedWindowsTarget = async (signal?: AbortSignal): Promise<void> => {
            const aborted = (): boolean => signal?.aborted === true || request.claudeRestoreWait?.signal.aborted === true;
            if (aborted() || !await stillResolvesRestoreExecutable()) throw unavailable("inventory-unavailable");
            const current = await restoreWindowsIdentity();
            if (aborted() || current === undefined || !windowsImageAdmissionAttempted
              || admittedWindowsIdentity === undefined
              || !sameWindowsRestoreIdentity(current, admittedWindowsIdentity)) {
              throw unavailable("inventory-unavailable");
            }
          };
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
            // A delayed restoration's write is fenced against the target too, in
            // the same serialized turn the store already gives this slot.
            if (waitedForInteractive) await requireDelayedWindowsTarget();
          };
          // The bounded same-profile job read, in a copy of the child environment
          // that carries no bootstrap or route marker.
          const inventoryEnv: NodeJS.ProcessEnv = { ...env };
          delete inventoryEnv[NATIVE_HOOK_BOOTSTRAP_ENV];
          delete inventoryEnv[NATIVE_REVIEW_HOOK_BOOTSTRAP_ENV];
          delete inventoryEnv.PI_REVIEW_GATE_CLAUDE_ATTACH_ROUTE;
          const readJob = async (signal?: AbortSignal) => {
            try {
              // A recovery confirmation that names no signal of its own still
              // belongs to this row: Quit ends it instead of leaving a late
              // affirmative answer to authorize a route write.
              const readSignal = signal ?? (waitedForInteractive ? request.claudeRestoreWait?.signal : undefined);
              // #953: every read made after the wait started is re-attributed to
              // what it observes: the exact saved slot is required again, and the
              // configured target must still resolve to this launch's image both
              // before the query and after it returned.
              if (waitedForInteractive) {
                if (original !== undefined) await requireExactSlot();
                await requireDelayedWindowsTarget(readSignal);
              }
              const answer = await readWindowsAgentJob({ file, workspace: cwd, sessionId: savedSlot, env: { ...inventoryEnv },
                ...(readSignal === undefined ? {} : { signal: readSignal }) });
              if (waitedForInteractive) await requireDelayedWindowsTarget(readSignal);
              return answer;
            } catch {
              return undefined;
            }
          };
          const exactJob = (job: Awaited<ReturnType<typeof readJob>>) => job !== undefined && job !== null
            && job.outcome === "exact-live-job" && job.sessionId === savedSlot && job.workspace === cwd
            && job.selector?.kind === "short-id" && typeof job.selector.value === "string"
            && CLAUDE_SHORT_JOB_ID.test(job.selector.value) && Number.isSafeInteger(job.pid) && job.pid > 0 ? job : undefined;
          let job = await readJob();
          // #953: the exact remembered conversation is still open in an
          // interactive Claude session in its own remembered workspace. Only an
          // automatic roster restoration (the owner's `claudeRestoreWait`) waits,
          // and it runs the SAME shared bounded wait as a POSIX restore — one
          // notice, one cadence, one bound, one cancellation. The only Windows
          // part is the probe: this same-profile job read. Every Windows route,
          // seed, ownership, and review proof below still runs, unchanged, on the
          // answer the wait hands back. Without the opt-in the row keeps the
          // answer this shape always produced: `session-not-attachable`.
          if (job?.outcome === "exact-interactive-session") {
            const restoreWait = request.claudeRestoreWait;
            if (restoreWait === undefined) {
              job = { outcome: "unavailable", reason: "session-not-attachable" };
            } else {
              waitedForInteractive = true;
              job = await awaitClaudeRestoreJobClosed({
                probe: async (probeSignal: AbortSignal): Promise<Awaited<ReturnType<typeof readWindowsAgentJob>>> => {
                  const answer = await readJob(probeSignal);
                  // A read that could not answer at all is unproven, never "closed".
                  return answer ?? { outcome: "unavailable", reason: "inventory-output-failed" };
                },
                signal: restoreWait.signal,
                onWaiting: restoreWait.onWaiting,
                intervalMs: claudeRestoreWaitIntervalMs,
                deadlineMs: claudeRestoreWaitDeadlineMs,
                clock: claudeRestoreWaitClock,
                sleep: claudeRestoreWaitSleep,
              });
            }
          }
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
              // The version probe is another observation of this launch's image:
              // a delayed restoration re-attributes it before running it.
              if (waitedForInteractive) await requireDelayedWindowsTarget();
              const probed = await composeWindowsClaudeInboxCompatibility({
                file,
                rowId: status.instanceId,
                env: { ...inventoryEnv },
                runnerFactory: windowsClaudeVersionRunner,
                targetTrust: windowsClaudeTargetTrust,
                ...(windowsClaudeVersionProbe === undefined ? {} : { probe: windowsClaudeVersionProbe }),
              });
              // An unsettled probe child is unknown settlement: typed, never an attach.
              if (probed.compatibility === "unsettled") throw unavailable("inventory-cleanup-unconfirmed");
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
            if (original === undefined) {
              // Even a slot this launch is arming fresh keeps its in-turn delayed
              // target fence, so a recovery never writes from a stale image.
              return waitedForInteractive ? { expectSlot: () => requireDelayedWindowsTarget() } : undefined;
            }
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
              : await windowsAttachRouteStore.writeRoute(target.stateRoot, target.seed, input, target.storage, expectSlot);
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

    // The artifact parent a routed POSIX Claude launch offers its preparations
    // (exactly as before).
    const routeArtifactParent = attachRouting?.stateRoot;
    // A fresh Windows managed route hands its lanes only the exact locator: each
    // keeps its ordinary private staging (no protected root, no artifact parent).
    const routeLaneStaging = freshWindowsRoute === undefined
      ? {}
      : { claudeAttachRouteSeedPath: freshWindowsRoute.seedPath };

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
    let nativeReview: NativeReviewHookLaunchOutcome | undefined;
    let nativeMcp: NativeMcpLaunchOutcome | undefined;
    // The prepared hook bootstrap's own row id; the Windows version probe names its row by it.
    let nativeHookInstanceId: unknown;
    if (request.nativeHook !== undefined) {
      const bootstrap = (request.nativeHook as { bootstrap?: unknown }).bootstrap;
      if (bootstrap === null || typeof bootstrap !== "object") {
        throw refuse("the native hook launch option must carry the broker's native hook bootstrap object");
      }
      if (ownedFacts === undefined) {
        const scan = scanNativeArgPositions(backend, args, target.id);
        nativeHook = await nativeHookPreparation({
          backend,
          bootstrap: bootstrap as NativeHookBootstrap,
          platform,
          args,
          scan,
          env,
          ...(routeArtifactParent === undefined ? {} : { claudeArtifactParent: routeArtifactParent }),
          ...routeLaneStaging,
          ...(backend === "claude" && request.nativeHook.claudeStatusLine === true ? { claudeStatusLine: true } : {}),
          ...(platform === "win32"
            ? { windowsCommandQuoter: (token: string): string => loadLauncherHelpers().cmdQuote(token) }
            : {}),
        });
        if (nativeHook.observation === "prepared") {
          // A fresh Windows managed route never applies a lane environment: its
          // route-only outcome must be empty, which is checked (and refused
          // otherwise) before the descriptor is composed.
          if (freshWindowsRoute === undefined) applyNativeHookBootstrapEnvironment(env, nativeHook.environment, platform);
          nativeHookInstanceId = (bootstrap as { instanceId?: unknown }).instanceId;
        }
      }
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
            env,
            ...(routeArtifactParent === undefined ? {} : { claudeArtifactParent: routeArtifactParent }),
            ...routeLaneStaging,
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
      if (nativeReview.review === "prepared" && nativeReview.route === "claude-plugin-dir" && freshWindowsRoute === undefined) {
        // The same single-spelling, Windows-safe helper the observer marker uses:
        // any other casing of this name is dropped first, so the child resolves
        // exactly one canonical entry — this launch's own. An owned Codex marker is
        // NOT applied here: it belongs to the backend render alone (below), never to
        // the descriptor or the TUI, whose environments share this object's base.
        applyNativeHookBootstrapEnvironment(env, nativeReview.environment, platform);
      }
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
          scan: ownedFacts?.scan ?? scanNativeArgPositions(backend, args, target.id),
          env,
          ownedCodexBackend: ownedFacts !== undefined,
          serverName: mcpServerName,
          // #1045: on POSIX the routed state root is product-owned and must itself be
          // private; Windows keeps its existing artifact-parent handling unchanged.
          ...(routeArtifactParent === undefined ? {}
            : platform === "win32" ? { artifactParent: routeArtifactParent } : { posixClaudeStateRoot: routeArtifactParent }),
          ...routeLaneStaging,
        });
      } catch (error) {
        if (nativeHook !== undefined && nativeHook.observation === "prepared") {
          await nativeHook.lease.cleanup().catch(() => undefined);
        }
        // #736: a review plugin directory this launch already staged is this module's
        // ownership to roll back, never an orphan the caller inherits with a refusal.
        if (nativeReview !== undefined && nativeReview.review === "prepared") {
          await nativeReview.lease.cleanup().catch(() => undefined);
        }
        throw error;
      }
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
      } else if (!isPlainDefaultTarget("claude", target, command, args, sharedEnv)) {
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
        const probeEnv = nativeVersionProbeEnvironment(env, nativeHook, nativeReview);
        const windows = await composeWindowsClaudeInboxCompatibility({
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
        const probeEnv = nativeVersionProbeEnvironment(env, nativeHook, nativeReview);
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
        !isPlainDefaultTarget("codex", target, command, args, sharedEnv)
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
        if (freshWindowsRoute?.resumeConversationId !== undefined) throw new NativeClaudeDaemonRestoreError("inventory-cleanup-unconfirmed");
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
      // #953: a delayed restoration confirms the saved binding before its saved
      // owner is carried into a newly armed route.
      const resumeRoute = confirmDelayedPosixSlot === undefined ? previousRoute : await confirmDelayedPosixSlot();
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
            }, false, { ownerConversationId: resumeRoute?.ownerConversationId }, admittedImage);
            if (markerPath !== undefined && await route.publish(uuid, undefined, undefined, route.ownerConversationId)) {
              env.PI_REVIEW_GATE_CLAUDE_ATTACH_ROUTE = markerPath;
              claudeHostedRoute = route;
              if (resumeConversationId === undefined) restoreArgs = ["--session-id", uuid];
            }
          }
        }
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
          args,
          target.id,
          [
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
      if (nativeReview !== undefined && nativeReview.review === "prepared"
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
        if (nativeReview === undefined || nativeReview.review !== "prepared") throw error;
        await dropPreparedReview("artifact-staging-failed");
        invocation = render(composeArgv(false));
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
      // #1055: the awaited stager is preferred, so a Windows host keeps its
      // event loop running across the create and protect helper round trips.
      // The descriptor is not returned, so nothing is spawned, until it has
      // settled. The sync member stays only for a lease without it.
      const stageCatalogAsync = preparedMcp?.lease.stageStartupCatalogAsync;
      const stageCatalog = preparedMcp?.lease.stageStartupCatalog;
      if (mcpStartupCatalog !== undefined && preparedMcp !== undefined && preparedMcp.backend === "codex"
        && preparedMcp.placement === "codex-owned-backend" && ownedCodex !== undefined
        && (typeof stageCatalogAsync === "function" || typeof stageCatalog === "function")) {
        // The same floor-checked reader the owner applies to this receipt.
        const delivery = readCodexCallbackCompatibilityVersion({ codexCallbackCompatibility }) !== undefined
          ? mcpStartupCatalog.delivery : undefined;
        const tools = delivery === undefined
          ? mcpStartupCatalog.baseline
          : [...mcpStartupCatalog.baseline, ...delivery];
        try {
          if (typeof stageCatalogAsync === "function") await stageCatalogAsync.call(preparedMcp.lease, tools);
          else stageCatalog?.call(preparedMcp.lease, tools);
        } catch {
          // Optional metadata only: the launch proceeds without a startup catalog.
        }
      }
      const descriptor: NativeCliLaunchDescriptor = {
        ...invocation,
        cwd,
        ...(nativeHook === undefined ? {} : { nativeHook }),
        ...(nativeMcp === undefined ? {} : { nativeMcp }),
        ...(nativeReview === undefined ? {} : { nativeReview }),
        ...(ownedCodex === undefined ? {} : { ownedCodex }),
        ...(claudeInboxCompatibility === undefined ? {} : { claudeInboxCompatibility }),
        ...(claudeHostedRoute === undefined ? {} : { claudeAttachRouting: claudeHostedRoute }),
        ...(codexCallbackCompatibility === undefined ? {} : { codexCallbackCompatibility }),
      };
      return descriptor;
    } catch (error) {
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
      throw error;
    }
  };
  return launchAttempt;
}
