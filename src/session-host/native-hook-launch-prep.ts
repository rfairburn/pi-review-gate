/**
 * Per-launch native status hook preparation (issue #277, launch-preparation slice).
 *
 * One hosted native CLI row is observed by the existing local status broker
 * through the one-shot relay in ./native-hook-relay. For that relay to run at
 * all, the provider must be told — at startup, in its own documented
 * configuration channel — to invoke it. This module prepares exactly that
 * instruction for one launch: the provider flags to add, the one child
 * environment marker that carries the fresh per-launch bootstrap, and the
 * private artifacts those flags point at. It never spawns anything, never
 * registers a broker source, never touches provider configuration, trust,
 * permissions, or global state, and never claims that a hook actually fired.
 *
 * Acquisition is OPTIONAL and owner-supplied. With no hook option the launcher
 * composes exactly the descriptor it composed before this module existed.
 *
 * Provider channels (source-verified, no invented switches):
 *
 * - **Claude Code** merges hook layers additively, but a second `--settings`
 *   REPLACES the operator's flag-settings layer, so at most ONE `--settings`
 *   may ever be added, and only when the configured argv carries none in real
 *   option position. That file carries `hooks` and, for opted-in managed Claude
 *   launches with a renderable command, a display-only `statusLine`. When the
 *   operator already supplies `--settings`, the approved session-only fallback is one
 *   additional `--plugin-dir` holding a hooks-only plugin (a minimal manifest
 *   plus its `hooks/hooks.json`, no JavaScript, no MCP server, no commands,
 *   no skills or statusLine). `--plugin-dir` is documented as repeatable and session-scoped,
 *   and existing entries stay exactly as configured. Either route is still
 *   subject to the operator's own native policy — `disableSideloadFlags`,
 *   marketplace policy, and workspace trust can withhold hooks entirely. This
 *   module honors that: it bypasses nothing, and an armed observer whose hooks
 *   the provider declines to run simply stays unknown.
 * - **Codex** has no per-launch settings file; `-c key=value` (SessionFlags)
 *   is the only per-launch layer, same-layer paths are last-wins with arrays
 *   replaced, and file-based hooks from other layers stay additive. So the
 *   injection is exactly one `-c hooks.SessionStart=[…]` — enough to acquire
 *   the current owned transcript binding — and it is skipped entirely when the
 *   operator already writes `hooks` or `hooks.SessionStart` in real option
 *   position, because then adding ours would replace theirs. `hooks.state`
 *   (the trust record) is never written, and no trust-bypass flag is ever
 *   emitted: a new or changed hook command still needs the operator's own
 *   native `/hooks` approval.
 *
 * Command stability is deliberate. The provider's hook-trust record is keyed by
 * command content, so the generated command carries the Node executable and
 * the compiled relay entry only — never a token, instance id, socket path, or
 * generation. Those live in the child-environment marker
 * (`NATIVE_HOOK_BOOTSTRAP_ENV`), which the relay authenticates from. That is
 * what lets every row of one host share one stable, trustable command while
 * still authenticating per launch.
 *
 * Artifacts are freshly owned and private: a new `mkdtemp` root under the
 * system temporary directory (never inside a workspace), `0700` directories,
 * `0600` files, exclusive creation, and a cleanup that removes only the exact
 * inodes this call created. An entry it cannot identify as its own is
 * preserved, and the root is removed only when it is still empty — never a
 * recursive delete, never a sweep of anything else.
 *
 * #912 Windows route carriage. A hosted Windows Claude Code fork does not hand
 * its child the host's per-launch environment (the provider reproduces the
 * working directory and its own variables and drops the host's markers), so a
 * launch marked for a durable attach route carries the route's private seed
 * reference in the generated command's own argv instead — see
 * ./native-claude-attach-route-carrier for the rule and the refusal semantics.
 * The optional `claudeAttachRouteSeedPath` is that mark: with no option this
 * module composes exactly what it always did, on every platform; with one, the
 * validated closed pair is appended to the generated hook command's argv (both
 * Claude routes) and to the Windows `statusLine` command. It carries a path and
 * nothing else — no token, endpoint, or generation — and a marked launch whose
 * locator is refused declines this lane outright rather than staging the
 * unmarked command it would otherwise have staged.
 *
 * Opt-in Windows protected staging. The optional
 * `windowsProtectedArtifactStateRoot` asks for this launch's Claude artifact to
 * be staged through the existing opaque Windows launch-artifact lease
 * (./native-windows-launch-artifact-lease) instead of a fresh temporary root.
 * With no option nothing here changes. With one, it is honored only on a real
 * Windows host for a Windows Claude descriptor whose marked seed locator is
 * exactly this state root's own store seed, and only for a supported Claude
 * route; anything else — including any lease refusal — declines the lane
 * BEFORE any temporary-directory write and never falls back to the default
 * staging. The staged bytes are exactly the bytes the default route generates
 * (marked hooks and `statusLine`, no inline credential), the provider flags are
 * the lease proof's own operand, and the prepared outcome holds that lease and
 * proof. The lease deletes nothing on release, so cleanup reports every
 * retained entry as preserved, together with the lease's own redacted receipt.
 */

import { randomUUID } from "node:crypto";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep, win32 as windowsPath } from "node:path";
import { types as utilTypes } from "node:util";
import { createSessionHostStateDirectory } from "./roster-store";
import {
  rejectAndStripInheritedHostCapabilities,
  snapshotNativeEnvironment,
} from "./launch";
import {
  CLAUDE_STATUS_LINE_RELAY_ARG,
  NATIVE_HOOK_BOOTSTRAP_ENV,
  encodeNativeHookBootstrapEnv,
  parseNativeHookBootstrap,
  type NativeHookBootstrap,
  type NativeHookEventName,
} from "./native-hook-protocol";
import {
  nativeClaudeAttachRouteArgv,
  NATIVE_CLAUDE_ATTACH_ROUTE_ARG,
  resolveNativeClaudeAttachRouteCarrier,
  type NativeClaudeAttachRouteCarrier,
} from "./native-claude-attach-route-carrier";
import { NATIVE_CLAUDE_ATTACH_ROUTE_DIRNAME } from "./native-claude-attach-routing-store";
import {
  WINDOWS_LAUNCH_ARTIFACT_CLASSIFICATION,
  WINDOWS_LAUNCH_ARTIFACT_MARKER,
  isExactWindowsStateRootSpelling,
  openWindowsLaunchArtifactLease,
  validateWindowsLaunchArtifactEnvelope,
  verifyWindowsLaunchArtifactProof,
  type WindowsLaunchArtifactEnvelope,
  type WindowsLaunchArtifactLease,
  type WindowsLaunchArtifactProof,
  type WindowsLaunchArtifactReleaseReceipt,
} from "./native-windows-launch-artifact-lease";
import { isNativeCliBackend, type NativeCliBackend } from "./session-backend";
// Type-only: the launch adapter owns the one argv scanner, and this module only
// reads the facts it already computed. There is no runtime import back.
import type { NativeArgPositionScan } from "./native-cli-launch";

/**
 * How long the provider may wait for one relay attempt. The relay bounds its
 * own stdin read, connect, and acknowledgement separately, so this is only a
 * provider-side ceiling that keeps an unreachable broker from stalling a turn.
 */
export const NATIVE_HOOK_TIMEOUT_SECONDS = 5;

/**
 * The Claude events this host observes: exactly the events the closed relay
 * protocol admits for Claude. Tool payloads are never relayed; the events carry
 * status edges, the closed PreCompact trigger, and the validated Stop-family
 * background snapshot only.
 */
export const CLAUDE_NATIVE_HOOK_EVENTS: readonly NativeHookEventName[] = Object.freeze([
  "SessionStart",
  "SessionEnd",
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "PostToolUseFailure",
  "PreCompact",
  "Stop",
  "StopFailure",
  "SubagentStart",
  "SubagentStop",
]);

/**
 * The Codex events this host observes: `SessionStart` only. It is the one event
 * that yields the current owned transcript binding, and Codex lacks two of the
 * admitted names (`PostToolUseFailure`, `StopFailure`), so a wider set would
 * either be rejected or would mean guessing at a provider surface this slice
 * did not establish.
 */
export const CODEX_NATIVE_HOOK_EVENTS: readonly NativeHookEventName[] = Object.freeze([
  "SessionStart",
]);

/** Which provider channel armed the observer for this launch. */
export type NativeHookAcquisitionRoute =
  | "claude-settings-file"
  | "claude-plugin-dir"
  | "codex-session-start";

/**
 * Closed reasons why observation was NOT armed. Every one of them means the
 * caller keeps reporting that row's native status as unknown; none of them is a
 * launch failure, and none of them changed the operator's launch.
 */
export type NativeHookAcquisitionUnavailableReason =
  /** The operator already writes the same-layer hook configuration we would need. */
  | "operator-hook-override"
  /** The generated command cannot be delivered faithfully by this provider on this platform. */
  | "unsafe-command-quoting"
  /** The Node host or the compiled relay entry this launch would invoke is not usable. */
  | "hook-entry-unavailable"
  /** The private artifact could not be staged (or was staged and then rolled back). */
  | "artifact-staging-failed"
  /** The bootstrap cannot be carried in the bounded child-environment marker. */
  | "bootstrap-unusable"
  /**
   * This launch is marked for a durable Claude attach route, but its route
   * locator is not carriable: it is not a Windows descriptor, this is not a
   * Claude launch, or the supplied pointer is not exactly the store's own seed
   * path. Nothing is staged and no unmarked hook command is emitted in its
   * place, because the only thing an unmarked command could authenticate with is
   * the previous host generation's bootstrap.
   */
  | "attach-route-locator-unusable"
  /**
   * Windows protected staging was explicitly requested but cannot be honored:
   * not a real Windows host with a Windows Claude descriptor, no marked seed
   * locator that is exactly the requested state root's own store seed, a state
   * root that is not an exact canonical spelling, an option that is not an own
   * string data property, an unsupported route, content outside the lease's
   * closed schema, or a lease refusal. Nothing is staged anywhere else instead.
   */
  | "protected-artifact-unavailable";

/** Exact kernel identity of one owned artifact entry, observed at creation. */
interface OwnedIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
}

interface OwnedEntry extends OwnedIdentity {
  readonly path: string;
  readonly kind: "file" | "directory";
}

/** What one lease cleanup actually did. Paths are this module's own artifacts. */
export interface NativeHookArtifactCleanup {
  readonly removed: readonly string[];
  /**
   * Owned paths left in place because their identity or contents changed — or,
   * for a Windows protected lease, every recorded entry the lease still
   * retains, because its release deletes nothing.
   */
  readonly preserved: readonly string[];
  /**
   * Windows protected staging only: the lease's own redacted release receipt
   * (`complete: false` with its fixed blocker), exactly as the lease issued it.
   */
  readonly windowsProtectedArtifactReceipt?: WindowsLaunchArtifactReleaseReceipt;
}

/**
 * The held lease and its opaque proof for one Windows protected launch
 * artifact: exactly the objects the lease module issued. The prepared outcome's
 * `args` are that proof's own operand.
 */
export interface NativeWindowsProtectedArtifact {
  readonly lease: WindowsLaunchArtifactLease;
  readonly proof: WindowsLaunchArtifactProof;
}

/**
 * The caller's handle on the artifacts this preparation staged. The manager
 * releases it only AFTER the provider source and its PTY have settled; nothing
 * here observes a process or guesses when settlement happened. Cleanup is
 * idempotent and reports exactly what it removed and what it refused to touch.
 */
export interface NativeHookArtifactLease {
  /** Canonical root of the freshly owned artifact directory, or null when this route stages no files. */
  readonly root: string | null;
  cleanup(): Promise<NativeHookArtifactCleanup>;
}

/**
 * Observation armed for this launch. `prepared` is a statement about THIS
 * launch's configuration only: the provider was given its own documented
 * instruction to invoke the relay. It is never a claim that the hook will run —
 * the operator's native policy (Claude workspace trust, `disableSideloadFlags`,
 * marketplace policy, `disableAllHooks`; Codex `/hooks` trust approval) can
 * still withhold it, and this module neither bypasses those gates nor inspects
 * them. Events simply never arrive, and the row stays unknown.
 */
export interface NativeHookLaunchPrepared {
  readonly observation: "prepared";
  readonly backend: NativeCliBackend;
  readonly route: NativeHookAcquisitionRoute;
  /**
   * The generated provider flags, in the order they were composed. They carry
   * no secret: the token travels only in `environment`.
   */
  readonly args: readonly string[];
  /** The single fresh child-environment entry, keyed by the canonical marker name. */
  readonly environment: Readonly<Record<string, string>>;
  /** This particular settings artifact contains the Claude statusLine producer. */
  readonly claudeStatusLinePrepared?: true;
  readonly lease: NativeHookArtifactLease;
  /** Present only when Windows protected staging was requested and honored. */
  readonly windowsProtectedArtifact?: NativeWindowsProtectedArtifact;
}

/** Observation deliberately not armed; the launch proceeds unchanged. */
export interface NativeHookLaunchUnavailable {
  readonly observation: "unavailable";
  readonly backend: NativeCliBackend;
  readonly reason: NativeHookAcquisitionUnavailableReason;
  /**
   * Present only when a refused Windows protected staging attempt left entries
   * behind (the lease deletes nothing): what remains, with the lease's receipt.
   */
  readonly rollback?: NativeHookArtifactCleanup;
}

export type NativeHookLaunchOutcome = NativeHookLaunchPrepared | NativeHookLaunchUnavailable;

/** Absolute existing files the generated hook command invokes. */
export interface NativeHookEntrypoints {
  readonly nodeExecutable: string;
  readonly relayEntry: string;
}

/** Input for one preparation. The caller owns every field; none is mutated. */
export interface NativeHookLaunchPreparationInput {
  readonly backend: NativeCliBackend;
  /** Fresh bootstrap issued by the broker's native-only registration for this launch. */
  readonly bootstrap: NativeHookBootstrap;
  readonly platform: NodeJS.Platform;
  readonly claudeStatusLine?: boolean;
  /** Private host state parent for reusable hosted Claude launch configuration. */
  readonly claudeArtifactParent?: string;
  /**
   * #912: the EXACT path of this launch's private durable attach-route seed,
   * supplied only for a hosted Claude launch the caller has marked for a
   * durable route. Supplying it is the mark: the validated closed locator pair
   * is then appended to the argv of every generated Claude hook command and to
   * the Windows `statusLine` command, because a hosted Windows provider child
   * does not inherit this host's per-launch environment marker
   * (./native-claude-attach-route-carrier). Absent keeps every command exactly
   * as it was; a supplied locator that cannot be carried declines this lane
   * instead of staging a command whose only usable credential would be a dead
   * generation's.
   */
  readonly claudeAttachRouteSeedPath?: string;
  /**
   * Explicit opt-in: the exact canonical spelling of an existing, already
   * protected host state root under which this launch's Claude artifact is
   * staged through the Windows launch-artifact lease. Honored only as an own
   * string data property, on a real Windows host, for a Windows Claude
   * descriptor whose `claudeAttachRouteSeedPath` is exactly this root's own
   * store seed, on a supported route; otherwise the lane declines with
   * `protected-artifact-unavailable` before any temporary-directory write.
   * Absent keeps every existing behavior unchanged.
   */
  readonly windowsProtectedArtifactStateRoot?: string;
  /** The configured argv tokens the launch composes from. */
  readonly args: readonly string[];
  /**
   * Real-option-position facts from the launch adapter's ONE argv scanner.
   * Detection and insertion share that scan rather than re-reading argv here.
   */
  readonly scan: NativeArgPositionScan;
  /**
   * The environment this launch will hand the child. Only read, never mutated:
   * a genuine worker-role authorization in it is rejected before any artifact
   * exists.
   */
  readonly env: NodeJS.ProcessEnv;
  /**
   * Windows only: the shipped launcher's single `cmdQuote` authority. Codex
   * runs a hook command through the platform shell, so a Windows command
   * string is built with the same quoting the product already trusts; without
   * it a Windows Codex observer is declined rather than quoted by a second rule.
   */
  readonly windowsCommandQuoter?: (token: string) => string;
  /**
   * Test seam for literal-path coverage only: production passes nothing and the
   * launch adapter never sets it. Both values still have to be absolute
   * regular files.
   */
  readonly entrypoints?: NativeHookEntrypoints;
}

/** A refusal for a request that violates this module's contract. */
function refuse(reason: string): Error {
  return new Error(`pi-review-gate: refusing to prepare native status hooks; ${reason}`);
}

/** The same printable-text rule the launch adapter applies to argv and env. */
function containsControlCharacter(value: string): boolean {
  return /[\u0000-\u001f\u007f]/.test(value);
}

function unavailable(
  backend: NativeCliBackend,
  reason: NativeHookAcquisitionUnavailableReason,
): NativeHookLaunchUnavailable {
  return { observation: "unavailable", backend, reason };
}

/** The empty child-environment overlay of a launch whose only credential source is its durable route. */
const NO_ENVIRONMENT: Readonly<Record<string, string>> = Object.freeze({});

/**
 * The compiled relay entry sits beside this module in every shipped and test
 * layout, so its own directory is the only place it is looked for.
 */
function defaultRelayEntry(): string {
  return join(__dirname, "native-hook-relay.js");
}

function isUsableRegularFile(candidate: string): boolean {
  try {
    return statSync(candidate).isFile();
  } catch {
    return false;
  }
}

/**
 * The two absolute files the generated hook command names. A missing entry is a
 * broken installation, not an operator error: the operator's launch stays
 * exactly as configured and this row simply stays unknown.
 */
function resolveHookEntrypoints(
  entrypoints: NativeHookEntrypoints | undefined,
): NativeHookEntrypoints | null {
  const nodeExecutable = entrypoints?.nodeExecutable ?? process.execPath;
  const relayEntry = entrypoints?.relayEntry ?? defaultRelayEntry();
  for (const candidate of [nodeExecutable, relayEntry]) {
    if (typeof candidate !== "string" || candidate.length === 0
      || !isAbsolute(candidate) || containsControlCharacter(candidate)) return null;
    if (!isUsableRegularFile(candidate)) return null;
  }
  return { nodeExecutable, relayEntry };
}

/**
 * POSIX shell quoting for one token. Codex hands its hook command to
 * `$SHELL -lc`, so single quotes with the `'\''` idiom are the only form that
 * survives every printable character literally — including spaces, quotes,
 * percent signs, and cmd metacharacters, which are ordinary bytes here.
 */
export function posixQuotedToken(token: string): string {
  return `'${token.replace(/'/gu, `'\\''`)}'`;
}

/**
 * Render the Windows statusLine candidate from already resolved files. Claude
 * uses Git Bash or PowerShell on Windows. A drive-prefixed command token with
 * a double-quoted suffix invokes Node directly in both command grammars. Keep
 * stdin on the native process; a PowerShell text pipeline can re-encode UTF-8.
 * No escaping, path lookup, or alternate shell invocation on refusal.
 *
 * #912: with a validated route seed path supplied, the closed locator pair is
 * appended in the same literal form (one rule, one renderer, no second quoting
 * authority) — and the locator is the caller's validated byte string, quoted and
 * otherwise untouched, because the store's seed-bound reader resolves only that
 * exact spelling. A marked route whose path cannot be rendered literally refuses
 * the whole command, so a marked launch never gets an unmarked `statusLine` whose
 * only credential would be a dead generation's; the caller leaves the
 * `statusLine` unprepared exactly as it does for any other refused command.
 */
export function renderWindowsClaudeStatusLineCommand(
  entrypoints: NativeHookEntrypoints,
  attachRouteSeedPath?: string,
): string | undefined {
  const node = windowsClaudeLiteralPath(entrypoints.nodeExecutable);
  const relay = windowsClaudeLiteralPath(entrypoints.relayEntry);
  if (node === undefined || relay === undefined) return undefined;
  const route = attachRouteSeedPath === undefined
    ? undefined
    : windowsClaudeQuotedPathToken(attachRouteSeedPath);
  if (attachRouteSeedPath !== undefined && route === undefined) return undefined;
  // The command position keeps its drive-prefixed quoted suffix; every argument
  // position is one fully quoted path. One rule per position, shared by the relay
  // and the route locator.
  const command = `${node.slice(0, 3)}"${node.slice(3)}" "${relay}" ${CLAUDE_STATUS_LINE_RELAY_ARG}`;
  return route === undefined ? command : `${command} ${NATIVE_CLAUDE_ATTACH_ROUTE_ARG} ${route}`;
}

/**
 * One path as the literal suffix form a Windows `statusLine` token may use, or
 * undefined when this command grammar cannot carry it literally. Only
 * drive-rooted paths. Check for a disallowed character anywhere in the suffix,
 * including at end of input. In double quotes, ASCII apostrophe, ampersand and
 * parentheses are literal in both shells; quote variants, expansion syntax,
 * control characters and non-ASCII spaces are not admitted. Reject components
 * that would require path normalization or Win32 trimming.
 */
function windowsClaudeLiteralPath(candidate: string): string | undefined {
  const path = candidate.replace(/\\/gu, "/");
  if (!/^[A-Za-z]:\//u.test(path) || path.slice(3).split("/").some((part) =>
    part.length === 0 || /[^\p{L}\p{M}\p{N}_. &()'-]/u.test(part)
    || part.endsWith(".") || part.endsWith(" "))) return undefined;
  return path;
}

/**
 * One path as a double-quoted argument token of a Windows `statusLine` command,
 * in its ORIGINAL spelling, or undefined when this command grammar cannot carry
 * it literally. The same character and component rule as the command position
 * decides (a separator is not a character inside a component), but nothing here
 * rewrites the value: the route locator must reach the child byte for byte,
 * because that is the only spelling the store's seed-bound reader resolves.
 */
function windowsClaudeQuotedPathToken(candidate: string): string | undefined {
  if (!/^[A-Za-z]:[\\/]/u.test(candidate)) return undefined;
  const components = candidate.split(/[\\/]/u);
  if (components.slice(1).some((part) =>
    part.length === 0 || /[^\p{L}\p{M}\p{N}_. &()'-]/u.test(part)
    || part.endsWith(".") || part.endsWith(" "))) return undefined;
  return `"${candidate}"`;
}

/** One TOML basic string, exactly as Codex's `-c` value parser expects it. */
export function tomlBasicString(value: string): string {
  let out = '"';
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (character === "\\") out += "\\\\";
    else if (character === '"') out += '\\"';
    else if (character === "\b") out += "\\b";
    else if (character === "\t") out += "\\t";
    else if (character === "\f") out += "\\f";
    else if (character === "\r") out += "\\r";
    else if (code < 0x20 || code === 0x7f) out += `\\u${code.toString(16).padStart(4, "0")}`;
    else out += character;
  }
  return `${out}"`;
}

/**
 * The Codex hook command strings. Only Codex needs them: its handler schema has
 * no exec form, so the provider hands this one string to the platform shell,
 * while Claude's exec form carries the same paths as data with no shell at all.
 * POSIX is always faithful. On Windows the provider invokes the command through
 * `cmd.exe /C`, where percent expansion happens while the line is READ and
 * cannot be escaped, and a machine-wide delayed-expansion setting makes `!`
 * expand too — and unlike our own batch launch there is no `/v:off` we control.
 * A path carrying either character is therefore declined, never approximated.
 */
function buildHookCommands(
  entrypoints: NativeHookEntrypoints,
  platform: NodeJS.Platform,
  windowsCommandQuoter: ((token: string) => string) | undefined,
): { readonly posix: string; readonly windows?: string } | null {
  const posix = `${posixQuotedToken(entrypoints.nodeExecutable)} ${posixQuotedToken(entrypoints.relayEntry)}`;
  if (platform !== "win32") return { posix };
  const tokens = [entrypoints.nodeExecutable, entrypoints.relayEntry];
  if (tokens.some((token) => /[%!]/u.test(token))) return null;
  if (typeof windowsCommandQuoter !== "function") return null;
  const windows = tokens.map((token) => windowsCommandQuoter(token)).join(" ");
  if (containsControlCharacter(windows)) return null;
  return { posix, windows };
}

/** The closed hook-entry shape one provider accepts, in its own schema. */
function claudeHookEventMap(
  entrypoints: NativeHookEntrypoints,
  routeArgv: readonly string[],
): Record<string, readonly unknown[]> {
  const entry = {
    type: "command",
    command: entrypoints.nodeExecutable,
    // The provider spawns this exec form with no shell, so the route locator
    // travels as data like the relay path beside it.
    args: [entrypoints.relayEntry, ...routeArgv],
    timeout: NATIVE_HOOK_TIMEOUT_SECONDS,
    onFailure: "continue",
  };
  const map: Record<string, readonly unknown[]> = {};
  // No `matcher` and no `if`: the observer watches every event of these kinds,
  // and `if` is only evaluated on tool events, so filtering here would silently
  // withhold the status edges this host depends on.
  for (const event of CLAUDE_NATIVE_HOOK_EVENTS) map[event] = [{ hooks: [entry] }];
  return map;
}

/**
 * Codex's inline TOML value for one event path. The path's value is an array
 * of MATCHER GROUPS, and each group's `hooks` array holds the handlers
 * (`[[SessionStart]] matcher = … / [[SessionStart.hooks]] type = "command" …`);
 * a handler spelled directly in the outer array would deserialize as a group
 * with no handlers, so the observer would load as a silent no-op.
 */
function codexSessionStartValue(commands: { readonly posix: string; readonly windows?: string }): string {
  const handler = [
    "type=\"command\"",
    `command=${tomlBasicString(commands.posix)}`,
    ...(commands.windows === undefined ? [] : [`commandWindows=${tomlBasicString(commands.windows)}`]),
    `timeout=${NATIVE_HOOK_TIMEOUT_SECONDS}`,
  ].join(",");
  return `hooks.${CODEX_NATIVE_HOOK_EVENTS[0]}=[{hooks=[{${handler}}]}]`;
}

/** True when the operator already writes the Codex hook configuration we would add. */
function codexHookOverrideConflict(scan: NativeArgPositionScan): boolean {
  return scan.options.some((option) => {
    if (option.name !== "-c" && option.name !== "--config") return false;
    const assignment = option.attached ?? option.operand;
    if (typeof assignment !== "string") return false;
    // Codex splits the override at the first `=`, trims both halves, and then
    // walks the key on `.`. The same reading decides what would collide.
    const segments = assignment.split("=")[0].split(".").map((segment) => segment.trim());
    if (segments[0] !== "hooks") return false;
    // `hooks = {…}` replaces the whole table, and `hooks.SessionStart…` is the
    // exact last-wins path — including the Rust field spelling, which a
    // differently-written override could still mean. Anything under
    // `hooks.<other event>` is a different path and stays untouched.
    if (segments.length === 1) return true;
    return segments[1] === "SessionStart" || segments[1] === "session_start";
  });
}

/** True when the operator already supplies Claude's `--settings` in real option position. */
function claudeSettingsAlreadyConfigured(scan: NativeArgPositionScan): boolean {
  return scan.options.some((option) => option.name === "--settings");
}

/**
 * A freshly owned artifact namespace. Every entry is recorded with the kernel
 * identity it was created with, and removal is only ever attempted for that
 * identity AND for every ancestor directory that is still the one this call
 * recorded — so a replaced file, an unexpected extra entry, a replaced
 * intermediate directory, or a root that is no longer the directory this call
 * made (including a symlink standing in for it) is preserved rather than
 * deleted. Nothing is ever reached through a path whose ownership changed.
 *
 * Exported for the sibling native review lane (./native-review-hook-launch-prep),
 * which stages its own review-only plugin directory with the same ownership,
 * identity, and cleanup discipline — and with its own root prefix, so a review
 * artifact is always distinguishable from an observer artifact.
 */
export class OwnedArtifactNamespace {
  readonly root: string;
  readonly #entries: OwnedEntry[] = [];
  #result: NativeHookArtifactCleanup | undefined;

  constructor(root: string) {
    this.root = root;
  }

  /**
   * `prefix` is this feature's own artifact-root prefix; the default is the
   * observer lane's. Every root is created fresh under the system temporary
   * directory, never inside a workspace.
   *
   * `preferPrivate` is the review lane's opt-in, and it changes nothing
   * anywhere else. It asks for a private root on a best-effort basis only, the
   * way Pi creates its own `auth.json`: on Windows, where `chmod` does not make
   * a directory private, the root is first attempted through the host's
   * protected-directory creator (a DACL for this account, LocalSystem, and
   * built-in Administrators set at creation), and when that creator is
   * unavailable or cannot verify its result the root is still created as an
   * ordinary directory. Whatever the temp directory or its ancestors grant to
   * other principals (a Codex sandbox users group on `%LOCALAPPDATA%\Temp`, for
   * example) is never a reason to refuse: this is an advisory review's hook
   * configuration, and the same principals can already edit Pi's own settings.
   * Only a real creation failure throws, which is the caller's existing
   * `unavailable` answer, reached before any plugin file is written.
   */
  static create(prefix = "prg-native-hook-", preferPrivate = false, artifactParent = tmpdir()): OwnedArtifactNamespace {
    if (preferPrivate && process.platform === "win32") {
      const root = join(tmpdir(), `${prefix}${randomUUID()}`);
      const { outcome } = createSessionHostStateDirectory(root);
      if (outcome === "existing") throw new Error("native hook artifact root already exists");
      // `failed` means the protected creator made nothing; an ordinary directory
      // stands in, created exclusively so nothing pre-existing is ever adopted.
      if (outcome === "failed") mkdirSync(root);
      const namespace = new OwnedArtifactNamespace(root);
      namespace.#record(root, "directory");
      return namespace;
    }
    const created = mkdtempSync(join(artifactParent, prefix));
    // The mode is set explicitly, not left to the process umask.
    chmodSync(created, 0o700);
    // Canonicalize once so the paths handed to the provider are the paths the
    // provider reads (macOS `/var` is itself a symlinked directory).
    const root = realpathSync(created);
    const namespace = new OwnedArtifactNamespace(root);
    namespace.#record(root, "directory");
    return namespace;
  }

  #record(path: string, kind: "file" | "directory"): void {
    if (this.#entries.some((entry) => entry.path === path)) return;
    const stats = lstatSync(path, { bigint: true });
    this.#entries.push({ path, kind, dev: stats.dev, ino: stats.ino });
  }

  /**
   * Creates one directory level at a time and records every directory this
   * call actually created — the leaf included, because a leaf that is not
   * recorded can never be removed and its whole subtree leaks. A level that
   * already exists is not ours to record or delete, so creation fails into the
   * caller's rollback path instead of silently adopting a foreign entry.
   */
  makeDirectory(relativePath: string): string {
    let path = this.root;
    for (const component of relativePath.split("/")) {
      if (component.length === 0) continue;
      path = join(path, component);
      if (this.#entries.some((entry) => entry.path === path)) continue;
      mkdirSync(path, { mode: 0o700 });
      chmodSync(path, 0o700);
      this.#record(path, "directory");
    }
    return path;
  }

  writeFile(relativePath: string, contents: string): string {
    const path = join(this.root, relativePath);
    // Exclusive creation: an entry that already exists is never overwritten.
    writeFileSync(path, contents, { mode: 0o600, flag: "wx" });
    chmodSync(path, 0o600);
    this.#record(path, "file");
    return path;
  }

  /**
   * Removes only what this namespace created, deepest first. A directory is
   * removed with a plain rmdir, so a root that now holds anything else survives
   * with its foreign entries intact. An entry whose ancestry changed is left
   * alone even when its own inode still matches: the path it is reached through
   * is no longer provably ours.
   */
  cleanup(): NativeHookArtifactCleanup {
    if (this.#result !== undefined) return this.#result;
    const removed: string[] = [];
    const preserved: string[] = [];
    for (const entry of [...this.#entries].reverse()) {
      if (!this.#stillOwns(entry) || !this.#ancestryIntact(entry)) {
        preserved.push(entry.path);
        continue;
      }
      try {
        // `rmdirSync` is already non-recursive: it refuses a directory that now
        // holds an entry this namespace never created, which is exactly the
        // conservative outcome — the foreign entry survives.
        if (entry.kind === "file") unlinkSync(entry.path);
        else rmdirSync(entry.path);
      } catch {
        preserved.push(entry.path);
        continue;
      }
      removed.push(entry.path);
    }
    this.#result = { removed, preserved };
    return this.#result;
  }

  /**
   * The entry itself, checked without following any link: still the same kernel
   * object of the expected kind, or nothing this call made. `lstat` is what
   * makes a symlink at a recorded path a different object rather than a route
   * to the old one.
   */
  #stillOwns(entry: OwnedEntry): boolean {
    let stats;
    try {
      stats = lstatSync(entry.path, { bigint: true });
    } catch {
      // Already gone counts as nothing to preserve and nothing to remove.
      return false;
    }
    if (stats.dev !== entry.dev || stats.ino !== entry.ino) return false;
    return entry.kind === "file" ? stats.isFile() : stats.isDirectory();
  }

  /**
   * True while the recorded root and every recorded directory between it and
   * this entry still carry the identities they were created with. An unrecorded
   * ancestor is never assumed: it cannot be proved, so it fails closed.
   */
  #ancestryIntact(entry: OwnedEntry): boolean {
    const root = this.#entries[0];
    // The root is the only entry with no ancestor above it, and it is always
    // recorded first.
    if (root === undefined || !this.#directoryMatches(root)) return false;
    if (entry.path === root.path) return true;
    const below = relative(this.root, entry.path).split(sep).slice(0, -1);
    let path = this.root;
    for (const component of below) {
      path = join(path, component);
      const recorded = this.#entries.find((candidate) => candidate.kind === "directory" && candidate.path === path);
      if (recorded === undefined || !this.#directoryMatches(recorded)) return false;
    }
    return true;
  }

  /** True only when the path is still a real directory with the recorded identity. */
  #directoryMatches(entry: OwnedEntry): boolean {
    let stats;
    try {
      stats = lstatSync(entry.path, { bigint: true });
    } catch {
      return false;
    }
    // A symlink standing where a recorded directory used to be is a different
    // object, however it resolves: nothing below it is removed through it.
    return stats.isDirectory() && !stats.isSymbolicLink()
      && stats.dev === entry.dev && stats.ino === entry.ino;
  }
}

/** Stage the Claude artifacts for one route, and report the flags that point at them. */
function stageClaudeArtifacts(
  namespace: OwnedArtifactNamespace,
  route: "claude-settings-file" | "claude-plugin-dir",
  entrypoints: NativeHookEntrypoints,
  statusLineCommand: string | undefined,
  routeArgv: readonly string[],
): string[] {
  const artifact = renderClaudeObserverArtifact(route, entrypoints, statusLineCommand, routeArgv);
  if (artifact.kind === "settings") {
    const settingsPath = namespace.writeFile(artifact.name, artifact.text);
    return ["--settings", settingsPath];
  }
  const pluginRoot = namespace.makeDirectory(artifact.name);
  namespace.makeDirectory(`${artifact.name}/.claude-plugin`);
  namespace.makeDirectory(`${artifact.name}/hooks`);
  namespace.writeFile(`${artifact.name}/.claude-plugin/plugin.json`, artifact.manifest);
  namespace.writeFile(`${artifact.name}/hooks/hooks.json`, artifact.hooks);
  return ["--plugin-dir", pluginRoot];
}

/** The settings file's own leaf name, on both staging routes. */
const CLAUDE_SETTINGS_FILE_NAME = "claude-hook-settings.json";
/** The observer plugin directory's own name, on both staging routes. */
const CLAUDE_OBSERVER_PLUGIN_DIR_NAME = "claude-observer-plugin";

/** One rendered Claude observer artifact: the exact bytes, independent of where they are staged. */
type ClaudeObserverArtifact =
  | { readonly kind: "settings"; readonly name: string; readonly text: string }
  | { readonly kind: "plugin"; readonly name: string; readonly manifest: string; readonly hooks: string };

/**
 * The ONE renderer of the observer's Claude artifact bytes. The default
 * temporary staging and the Windows protected lease both stage exactly this.
 */
function renderClaudeObserverArtifact(
  route: "claude-settings-file" | "claude-plugin-dir",
  entrypoints: NativeHookEntrypoints,
  statusLineCommand: string | undefined,
  routeArgv: readonly string[],
): ClaudeObserverArtifact {
  const hooks = claudeHookEventMap(entrypoints, routeArgv);
  if (route === "claude-settings-file") {
    // statusLine is a shell command, not the hooks' exec form. The ephemeral
    // settings may replace the effective status line, but do not edit any settings layer.
    const statusLine = statusLineCommand === undefined ? undefined : { type: "command", command: statusLineCommand };
    return { kind: "settings", name: CLAUDE_SETTINGS_FILE_NAME, text: `${JSON.stringify({ hooks, statusLine })}\n` };
  }
  // The approved session-only fallback: a hooks-only plugin. The manifest is
  // optional for the provider but keeps the plugin name stable and the
  // validator quiet; every other component directory stays absent, so nothing
  // but these hooks is loaded.
  return {
    kind: "plugin",
    name: CLAUDE_OBSERVER_PLUGIN_DIR_NAME,
    manifest: `${JSON.stringify({
      name: "pi-review-gate-native-observer",
      version: "1.0.0",
      description: "pi-review-gate read-only native session status hooks (no commands, agents, skills, or MCP servers)",
    })}\n`,
    // A plugin hooks file carries the event map inside a top-level `hooks` key;
    // the bare event map would fail to load.
    hooks: `${JSON.stringify({ hooks })}\n`,
  };
}

/** The marked lease envelope of one rendered observer artifact. Exported for focused structural tests. */
export function claudeObserverLaunchArtifactEnvelope(
  route: "claude-settings-file" | "claude-plugin-dir",
  entrypoints: NativeHookEntrypoints,
  statusLineCommand: string | undefined,
  routeArgv: readonly string[],
): WindowsLaunchArtifactEnvelope {
  const artifact = renderClaudeObserverArtifact(route, entrypoints, statusLineCommand, routeArgv);
  return artifact.kind === "settings"
    ? windowsLaunchArtifactFileEnvelope(artifact.name, artifact.text)
    : windowsLaunchArtifactPluginEnvelope(artifact.name, artifact.manifest, artifact.hooks);
}

/** A marked `claude-settings` envelope around exactly these bytes. */
function windowsLaunchArtifactFileEnvelope(name: string, text: string): WindowsLaunchArtifactEnvelope {
  return {
    marker: WINDOWS_LAUNCH_ARTIFACT_MARKER,
    classification: WINDOWS_LAUNCH_ARTIFACT_CLASSIFICATION,
    kind: "claude-settings",
    name,
    text,
  };
}

/**
 * A marked `claude-plugin` envelope around exactly these bytes. Exported for
 * the sibling review lane, which stages its own plugin through the same lease.
 */
export function windowsLaunchArtifactPluginEnvelope(name: string, manifest: string, hooks: string): WindowsLaunchArtifactEnvelope {
  return {
    marker: WINDOWS_LAUNCH_ARTIFACT_MARKER,
    classification: WINDOWS_LAUNCH_ARTIFACT_CLASSIFICATION,
    kind: "claude-plugin",
    name,
    manifest,
    hooks,
  };
}

/* ------------------------------------------------ Windows protected staging */

const WINDOWS_PROTECTED_ARTIFACT_OPTION = "windowsProtectedArtifactStateRoot";

/**
 * The explicit Windows protected-staging opt-in, read once from the caller's
 * input. `absent` keeps every existing behavior. Any other shape is a request:
 * honored only as an own string data property of an ordinary object; an
 * inherited, accessor, or non-string option is a request this lane refuses
 * (`stateRoot` undefined), never one it silently ignores. An input with a
 * proxy anywhere in its prototype chain cannot prove the option absent (a
 * trap could conceal it), so it is always a refused request.
 */
export type WindowsProtectedArtifactRequest =
  | { readonly requested: false }
  | { readonly requested: true; readonly stateRoot: string | undefined };

const UNHONORABLE_PROTECTED_REQUEST: WindowsProtectedArtifactRequest = Object.freeze({ requested: true, stateRoot: undefined });

/**
 * Shared by the observer and review lanes. Exported for their focused tests.
 * No caller trap ever runs: a proxy is detected before any reflective call on
 * it, and only ordinary objects are inspected, through own property descriptors.
 */
export function readWindowsProtectedArtifactRequest(input: object): WindowsProtectedArtifactRequest {
  if (utilTypes.isProxy(input)) return UNHONORABLE_PROTECTED_REQUEST;
  const descriptor = Object.getOwnPropertyDescriptor(input, WINDOWS_PROTECTED_ARTIFACT_OPTION);
  // A proxy ancestor can neither establish absence nor supply a trusted launch
  // field (such as the seed mark) beside an own option, so it is checked on
  // every path; anything inherited is not the caller's own value.
  for (let link: object | null = Object.getPrototypeOf(input) as object | null; link !== null;) {
    if (utilTypes.isProxy(link)) return UNHONORABLE_PROTECTED_REQUEST;
    if (descriptor === undefined && Object.getOwnPropertyDescriptor(link, WINDOWS_PROTECTED_ARTIFACT_OPTION) !== undefined) {
      return UNHONORABLE_PROTECTED_REQUEST;
    }
    link = Object.getPrototypeOf(link) as object | null;
  }
  if (descriptor === undefined) return { requested: false };
  if (!Object.hasOwn(descriptor, "value")) return UNHONORABLE_PROTECTED_REQUEST;
  const value: unknown = descriptor.value;
  if (value === undefined) return { requested: false };
  return typeof value === "string" ? { requested: true, stateRoot: value } : UNHONORABLE_PROTECTED_REQUEST;
}

/**
 * The seed mark of a protected request, captured at entry right after the
 * request itself and before any other caller field (or getter) can change it:
 * only an own data property counts, and nothing inherited is ever consulted.
 * Undefined for a request that is absent or already unhonorable. Shared by the
 * observer and review lanes; legacy calls keep their existing seed read.
 */
export function readWindowsProtectedArtifactSeed(input: object, request: WindowsProtectedArtifactRequest): unknown {
  // A usable root snapshot already established that neither the input nor any
  // object up its prototype chain is a proxy, so no trap runs here.
  if (!request.requested || request.stateRoot === undefined) return undefined;
  const seed = Object.getOwnPropertyDescriptor(input, "claudeAttachRouteSeedPath");
  return seed !== undefined && Object.hasOwn(seed, "value") ? seed.value : undefined;
}

/**
 * The state root a protected request may stage under, or undefined when the
 * request cannot be honored. Pure apart from reading the host platform; it
 * performs no IO, so a refusal here precedes every filesystem effect.
 */
export function acceptWindowsProtectedArtifactRoot(
  request: WindowsProtectedArtifactRequest,
  platform: NodeJS.Platform,
  backend: NativeCliBackend,
  carrier: NativeClaudeAttachRouteCarrier,
): string | undefined {
  if (!request.requested) return undefined;
  const stateRoot = request.stateRoot;
  if (stateRoot === undefined || platform !== "win32" || process.platform !== "win32" || backend !== "claude") return undefined;
  if (carrier.carrier !== "ready" || !isExactWindowsStateRootSpelling(stateRoot)) return undefined;
  // The marked seed must be exactly this root's own store seed
  // (`<state root>\native-claude-attach-route\<launch>.seed.json`); the carrier
  // already proved the seed's own canonical store spelling.
  const storeDirectory = windowsPath.dirname(carrier.seedPath);
  if (windowsPath.basename(storeDirectory) !== NATIVE_CLAUDE_ATTACH_ROUTE_DIRNAME) return undefined;
  return windowsPath.dirname(storeDirectory) === stateRoot ? stateRoot : undefined;
}

/** The lease lanes this module and its review sibling stage through. */
export type NativeHookProtectedArtifactLane = "native-hook-observer" | "native-review-hook";

export type WindowsProtectedStageResult =
  | {
    readonly ok: true;
    /** The proof's own operand, exactly as the lease issued it. */
    readonly args: readonly string[];
    readonly artifact: NativeWindowsProtectedArtifact;
    readonly lease: NativeHookArtifactLease;
  }
  | { readonly ok: false; readonly rollback?: NativeHookArtifactCleanup };

/**
 * The existing cleanup shape for one lease receipt. The lease deletes nothing,
 * so every entry that is not confirmed absent is reported as preserved, and the
 * receipt itself travels unchanged.
 */
function protectedArtifactCleanup(stateRoot: string, receipt: WindowsLaunchArtifactReleaseReceipt): NativeHookArtifactCleanup {
  const leaseRoot = windowsPath.join(stateRoot, receipt.leaseName);
  const absolute = (entry: string): string => (entry === "." ? leaseRoot : windowsPath.join(leaseRoot, entry));
  return Object.freeze({
    removed: Object.freeze(receipt.removed.map(absolute)),
    preserved: Object.freeze(receipt.entries.filter((entry) => entry.state !== "absent").map((entry) => absolute(entry.entry))),
    windowsProtectedArtifactReceipt: receipt,
  });
}

function refusedWithReceipt(stateRoot: string, receipt: WindowsLaunchArtifactReleaseReceipt | undefined): WindowsProtectedStageResult {
  if (receipt === undefined) return { ok: false };
  const rollback = protectedArtifactCleanup(stateRoot, receipt);
  return rollback.preserved.length > 0 ? { ok: false, rollback } : { ok: false };
}

/**
 * Stage one marked artifact through one freshly opened Windows lease: validate
 * the envelope against the lane's closed schema BEFORE opening anything, open
 * the lease for the exact root, stage, and verify the issued proof against the
 * held lease and the exact operand that becomes the provider flags. Any refusal
 * releases the lease and reports what it retained; nothing falls back.
 */
export function stageWindowsProtectedLaunchArtifact(
  stateRoot: string,
  lane: NativeHookProtectedArtifactLane,
  envelope: WindowsLaunchArtifactEnvelope,
): WindowsProtectedStageResult {
  if (!validateWindowsLaunchArtifactEnvelope(lane, envelope).ok) return { ok: false };
  let lease: WindowsLaunchArtifactLease | undefined;
  try {
    const opened = openWindowsLaunchArtifactLease({ stateRoot, lane });
    if (!opened.ok) return refusedWithReceipt(stateRoot, opened.receipt);
    const held = opened.lease;
    lease = held;
    const staged = held.stage(envelope);
    if (!staged.ok) return refusedWithReceipt(stateRoot, held.release());
    const operand = staged.operand;
    const verified = verifyWindowsLaunchArtifactProof(staged.proof, { lease: held, lane, stateRoot, operand });
    if (!verified.ok) return refusedWithReceipt(stateRoot, held.release());
    let cleanup: NativeHookArtifactCleanup | undefined;
    return {
      ok: true,
      args: operand,
      artifact: Object.freeze({ lease: held, proof: staged.proof }),
      lease: Object.freeze({
        root: windowsPath.join(stateRoot, held.leaseName),
        cleanup: async (): Promise<NativeHookArtifactCleanup> => {
          cleanup ??= protectedArtifactCleanup(stateRoot, held.release());
          return cleanup;
        },
      }),
    };
  } catch {
    // Not expected: the lease answers with typed refusals. Release whatever it
    // holds so its handles close, and still report what it retained.
    let receipt: WindowsLaunchArtifactReleaseReceipt | undefined;
    try {
      receipt = lease?.release();
    } catch {
      receipt = undefined;
    }
    return refusedWithReceipt(stateRoot, receipt);
  }
}

/**
 * Prepare one launch's native status hooks.
 *
 * Contract, in order:
 *
 * 1. The bootstrap is re-validated strictly and its backend must be the
 *    requested backend; a foreign, half-built, or cross-backend bootstrap is a
 *    refusal, never a partial arming.
 * 2. A genuine worker-role authorization in the launch environment is rejected
 *    BEFORE any filesystem effect. The caller's environment object is never
 *    mutated, and no other value is read out of it.
 * 3. Conflicts are decided from the launch adapter's scan facts, so an
 *    option-like operand and everything past a `--` terminator are data, never
 *    a conflict, and never moved.
 * 4. A durable-route mark is honored or refused before any filesystem effect:
 *    honored means the closed locator pair joins the generated command's argv,
 *    refused means this lane declines.
 * 5. Artifacts are staged last, in a freshly owned private root, and a failure
 *    partway through rolls back exactly what this call created.
 * 6. An explicit Windows protected-staging request replaces step 5 only when it
 *    is honored (see the module notes); a request that cannot be honored
 *    declines the lane before any filesystem effect, with no fallback.
 */
export async function prepareNativeHookLaunch(
  input: NativeHookLaunchPreparationInput,
): Promise<NativeHookLaunchOutcome> {
  // The Windows protected-staging opt-in is snapshotted FIRST, before any other
  // caller field (a getter among them could otherwise erase it) is read. It is
  // only acted on below, in the existing validation order.
  const protectedRequest = readWindowsProtectedArtifactRequest(input);
  const protectedSeed = readWindowsProtectedArtifactSeed(input, protectedRequest);
  const { backend, platform } = input;
  if (platform !== "darwin" && platform !== "linux" && platform !== "win32") {
    throw refuse(`native status hooks are prepared for macOS/Linux and Windows descriptors only; ${platform} is unsupported`);
  }
  if (!isNativeCliBackend(backend)) {
    throw refuse(`"${String(backend)}" is not a native interactive CLI backend`);
  }
  const bootstrap = parseNativeHookBootstrap(input.bootstrap);
  if (bootstrap === undefined) throw refuse("the native hook bootstrap is missing, malformed, or carries an unexpected field");
  if (bootstrap.backend !== backend) {
    throw refuse(`the native hook bootstrap is registered for ${bootstrap.backend} and cannot arm a ${backend} launch`);
  }

  // Fail closed on worker authorization before any artifact exists. This is a
  // second reading of the same provider-neutral rule the launch adapter
  // applies, so a direct caller of this module cannot stage files either.
  const roleProbe = snapshotNativeEnvironment(input.env ?? {}, platform);
  rejectAndStripInheritedHostCapabilities(roleProbe);

  // #912: a launch marked for a durable Claude attach route carries that route's
  // private seed reference in the argv of the command this host generates, not
  // in the child environment a hosted Windows provider child does not inherit.
  // Resolved before any filesystem effect, and a refusal declines the lane: the
  // unmarked command this module would otherwise stage could only authenticate
  // with the previous host generation's bootstrap, which is the traffic the
  // route exists to stop.
  const carrier = resolveNativeClaudeAttachRouteCarrier({
    platform,
    // A protected request uses only its entry-time own seed; legacy calls keep
    // the existing read, so their marked-argv diagnostics do not change.
    attachRouteSeedPath: protectedRequest.requested ? protectedSeed : input.claudeAttachRouteSeedPath,
  });
  if (carrier.carrier === "refused" || (carrier.carrier === "ready" && backend !== "claude")) {
    return unavailable(backend, "attach-route-locator-unusable");
  }
  const routeArgv = nativeClaudeAttachRouteArgv(carrier);

  // Explicit Windows protected staging: decided here, before any filesystem
  // effect, and a request that cannot be honored declines the lane instead of
  // falling back to the default temporary staging. The request is the
  // entry-time snapshot, never a fresh read.
  const protectedStateRoot = acceptWindowsProtectedArtifactRoot(protectedRequest, platform, backend, carrier);
  if (protectedRequest.requested && protectedStateRoot === undefined) {
    return unavailable(backend, "protected-artifact-unavailable");
  }

  const route = backend === "claude" && claudeSettingsAlreadyConfigured(input.scan)
    ? "claude-plugin-dir" : "claude-settings-file";
  const entrypoints = resolveHookEntrypoints(input.entrypoints);

  // A refused Windows statusLine command leaves the exec-form hooks intact.
  // Only a command actually included in the settings arms title ordering.
  let statusLineCommand: string | undefined;
  if (entrypoints !== null && backend === "claude" && route === "claude-settings-file" && input.claudeStatusLine === true) {
    statusLineCommand = platform === "win32"
      ? renderWindowsClaudeStatusLineCommand(entrypoints, carrier.carrier === "ready" ? carrier.seedPath : undefined)
      : [entrypoints.nodeExecutable, entrypoints.relayEntry, CLAUDE_STATUS_LINE_RELAY_ARG].map(posixQuotedToken).join(" ");
  }
  // Every launch's bootstrap is encoded — and so strictly validated and bounded
  // — before anything is staged, including a marked launch that never carries it:
  // an unusable credential is refused here on every route rather than surfacing
  // later as a launch that can only half-work.
  let encodedBootstrap: string;
  try {
    const { claudeStatusLineOrdering: _ordering, ...registration } = bootstrap;
    encodedBootstrap = encodeNativeHookBootstrapEnv(statusLineCommand === undefined
      ? registration : { ...registration, claudeStatusLineOrdering: true });
  } catch {
    return unavailable(backend, "bootstrap-unusable");
  }
  if (entrypoints === null) return unavailable(backend, "hook-entry-unavailable");

  // The fresh marker is the same single entry for both backends and both
  // Claude routes; the secret never enters provider command text or an artifact.
  // A launch MARKED for a durable route gets no inline marker at all: the route
  // is its only credential source, so a token is never serialized into a child
  // environment for a launch that must not authenticate with it. The staged
  // `statusLine` ordering bit then travels only in the route's own status
  // bootstrap, which the host publishes with this outcome's
  // `claudeStatusLinePrepared` fact; nothing here re-derives it.
  const environment: Readonly<Record<string, string>> = carrier.carrier === "ready"
    ? NO_ENVIRONMENT
    : { [NATIVE_HOOK_BOOTSTRAP_ENV]: encodedBootstrap };

  if (backend === "codex") {
    if (codexHookOverrideConflict(input.scan)) {
      // Injecting here would replace the operator's own same-layer hooks. The
      // launch stays exactly as configured and this row is reported unknown.
      return unavailable(backend, "operator-hook-override");
    }
    // Of the ordinary hooks, only Codex needs a shell-delivered command and
    // can be declined for a path the platform shell cannot deliver literally.
    const commands = buildHookCommands(entrypoints, platform, input.windowsCommandQuoter);
    if (commands === null) return unavailable(backend, "unsafe-command-quoting");
    // This route stages no file at all, so there is nothing to own or clean.
    return {
      observation: "prepared",
      backend,
      route: "codex-session-start",
      args: ["-c", codexSessionStartValue(commands)],
      environment,
      lease: { root: null, cleanup: async () => ({ removed: [], preserved: [] }) },
    };
  }

  // Claude's exec form (`command` plus `args`) is spawned directly by the
  // provider with no shell involved, so the two paths travel as data and no
  // platform quoting rule can distort them.
  if (protectedStateRoot !== undefined) {
    // The same rendered bytes, staged only under one exact lease proof. The
    // provider flags are the proof's own operand, never a recomposed path.
    const staged = stageWindowsProtectedLaunchArtifact(
      protectedStateRoot,
      "native-hook-observer",
      claudeObserverLaunchArtifactEnvelope(route, entrypoints, statusLineCommand, routeArgv),
    );
    if (!staged.ok) {
      return {
        ...unavailable(backend, "protected-artifact-unavailable"),
        ...(staged.rollback === undefined ? {} : { rollback: staged.rollback }),
      };
    }
    return {
      observation: "prepared",
      backend,
      route,
      args: staged.args,
      environment,
      ...(statusLineCommand === undefined ? {} : { claudeStatusLinePrepared: true }),
      lease: staged.lease,
      windowsProtectedArtifact: staged.artifact,
    };
  }
  let namespace: OwnedArtifactNamespace | undefined;
  try {
    namespace = OwnedArtifactNamespace.create(undefined, false,
      input.backend === "claude" && input.platform !== "win32" ? input.claudeArtifactParent : undefined);
    // No second --settings and no statusLine in the hook plugin.
    const args = stageClaudeArtifacts(namespace, route, entrypoints, statusLineCommand, routeArgv);
    const staged = namespace;
    return {
      observation: "prepared",
      backend,
      route,
      args,
      environment,
      ...(statusLineCommand === undefined ? {} : { claudeStatusLinePrepared: true }),
      lease: {
        root: staged.root,
        cleanup: async () => staged.cleanup(),
      },
    };
  } catch {
    namespace?.cleanup();
    return unavailable(backend, "artifact-staging-failed");
  }
}
