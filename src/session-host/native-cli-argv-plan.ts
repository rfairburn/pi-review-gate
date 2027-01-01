import { containsControlCharacter } from "../cli-launch-preparation";
import type { NativeCliBackend } from "./session-backend";

/**
 * The native CLI launcher's argument policy: which configured shared arguments
 * a native interactive launch refuses, the ONE scan of their real option
 * positions, the composition of the final argv from that scan, and the proof
 * that a configured list can be restored without replaying startup input.
 *
 * This module touches no filesystem, environment, or process, and it never
 * imports the launcher (./native-cli-launch), which owns all of those and
 * re-exports the scan as its own public surface.
 */

/** A refusal that never carries environment values, argument values, or searched paths. */
export function refuse(reason: string): Error {
  return new Error(`pi-review-gate: refusing to prepare a native interactive CLI launch; ${reason}`);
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
export const CODEX_NO_DAEMON_ARG = "--no-daemon";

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
export function composeNativeArgs(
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
export const DIRECT_PROVIDER_COMMAND: Readonly<Record<NativeCliBackend, RegExp>> = {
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
export function nativeProgramArgvStart(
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

/** A refusal of one restoration; fixed text that never carries the id, a value, or a path. */
export function refuseRestore(targetId: string, reason: string): Error {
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
 *
 * The file check is the one filesystem read of this proof, so the launcher
 * supplies it as `isExistingScriptFile`. It is called at most once, only for a
 * `node` command with exactly one leading positional, and before the remaining
 * positionals are checked.
 */
export function assertRestorableNativeArgs(
  backend: NativeCliBackend,
  args: readonly string[],
  targetId: string,
  command: string,
  scan: NativeArgPositionScan,
  isExistingScriptFile: (prefix: string) => boolean,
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
    if (!isExistingScriptFile(prefix)) {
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
