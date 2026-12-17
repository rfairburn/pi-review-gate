/**
 * #754: the one shared, bounded, read-only invocation evaluator.
 *
 * `isReadOnlyInvocation()` answers one question about a normalized, trusted tool
 * call: is it positively known to be a read? It is deterministic for the
 * platform's fixed shell — no I/O, environment or configuration lookup — and it never
 * grants, approves, or prevents anything. Callers own adapters, event storage,
 * and path extraction.
 *
 * The evaluator is closed and fails toward review. A tool name is trusted only
 * when it is listed here exactly; unknown names, MCP tools (`mcp__*`), and near
 * miss spellings are not read-only. A shell tool is read-only only when its
 * whole command string parses under a deliberately small grammar in which every
 * component is checked: lexical form, separators, redirections, the command
 * name, and every option and operand of every pipeline element. There are no
 * blanket exemptions: anything the grammar does not positively recognize
 * (substitutions, variables, redirects to disk, background `&`, subshells,
 * unknown options, abbreviated long options, unlisted commands, malformed
 * quoting, non-ASCII text) makes the whole invocation not read-only.
 *
 * Known limits (deliberate, documented): the evaluator judges the invocation
 * text only. Pre-existing configuration that a read command honours — for
 * example repository Git config such as `diff.external`, `core.fsmonitor`, or
 * textconv drivers, environment-supplied tool configuration such as
 * `RIPGREP_CONFIG_PATH`, or an altered `PATH` — is outside what a command string
 * can show.
 */
import { BACKGROUND_SHELL_TOOL_NAMES } from "./background-shell/tool-names";
import { EXECUTION_TOOL_NAMES } from "./execution/tool-names";
import { WEB_TOOL_NAMES } from "./web/tool-names";

/**
 * Exact names of tools that only read. Consolidates the review-evidence read
 * names, the native Claude read names, and this package's own inspection tools.
 * `GitRead` and `powershell` are spelled literally to keep this module free of
 * their implementation graphs.
 */
const READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  "read", "Read", "grep", "Grep", "glob", "Glob", "find", "ls", "LS",
  "NotebookRead", "TodoRead", "GitRead",
  // Built-in todo bookkeeping and resource inspection are not workspace
  // operations. A third-party MCP tool with a similar label is not a builtin.
  "TodoWrite", "ListMcpResourcesTool", "ReadMcpResourceTool",
  WEB_TOOL_NAMES.search, "web_search", WEB_TOOL_NAMES.fetch, WEB_TOOL_NAMES.browserScreenshot,
  EXECUTION_TOOL_NAMES.inspect, BACKGROUND_SHELL_TOOL_NAMES.list, BACKGROUND_SHELL_TOOL_NAMES.log,
]);

type Dialect = "posix" | "powershell";

/** ShellStart uses the same fixed platform shell as the background runner. */
const SHELL_TOOLS: Readonly<Record<string, Dialect>> = {
  bash: "posix",
  Bash: "posix",
  PowerShell: "powershell",
  powershell: "powershell",
  Shell: "posix",
  [BACKGROUND_SHELL_TOOL_NAMES.start]: process.platform === "win32" ? "powershell" : "posix",
};

/** Ordinary shell-call metadata. Any other input key is not recognized. */
const SHELL_METADATA_KEYS: ReadonlySet<string> = new Set([
  "command", "description", "timeout", "label", "wake_on", "run_in_background",
]);

const MAX_COMMAND_LENGTH = 4096;

/** True only for a normalized trusted call this module positively knows reads. */
export function isReadOnlyInvocation(toolName: string, input?: Record<string, unknown>): boolean {
  if (typeof toolName !== "string") return false;
  if (READ_ONLY_TOOLS.has(toolName)) return true;
  const dialect = Object.prototype.hasOwnProperty.call(SHELL_TOOLS, toolName) ? SHELL_TOOLS[toolName] : undefined;
  if (dialect === undefined) return false;
  if (input === null || typeof input !== "object" || Array.isArray(input)) return false;
  if (!Object.hasOwn(input, "command") || Object.keys(input).some((key) => !SHELL_METADATA_KEYS.has(key))) return false;
  const command = input.command;
  if (typeof command !== "string" || command.length > MAX_COMMAND_LENGTH) return false;
  const wrapped = dialect === "posix" ? literalShellScript(command) : undefined;
  return isReadOnlyCommand(wrapped?.script ?? command, wrapped?.dialect ?? dialect);
}

/** Codex renders the shell argv as one command line. Decode exactly one
 * wholly literal script word, never a prefix, a second wrapper, or an
 * expansion. Preserve the original command for reviewer display. */
export function literalShellScript(command: string): { script: string; dialect: "posix" | "powershell" } | undefined {
  // Codex renders the Windows executable with doubled backslashes, then
  // quotes the script as a single argv word just like the POSIX launcher.
  const windows = /^"[A-Za-z]:\\\\Program Files\\\\PowerShell\\\\7\\\\pwsh\.exe" (?:-NoProfile )?-Command /.exec(command);
  const prefix = windows ?? /^\/(?:usr\/)?bin\/(?:bash|zsh|sh)[ \t]+-l?c[ \t]+/.exec(command);
  if (!prefix) return undefined;
  const dialect = windows ? "powershell" : "posix";
  let script = "";
  let i = prefix[0].length;
  // Codex leaves a single simple word unquoted (e.g. `-lc pwd`).
  const bare = command.slice(i);
  if (/^[A-Za-z0-9_./-]+$/.test(bare)) return { script: bare, dialect };
  while (i < command.length) {
    const quote = command[i++];
    if (quote === "\\" && command[i] === "'") { script += command[i++]; continue; }
    if (quote !== "'" && quote !== '"') return undefined;
    while (i < command.length && command[i] !== quote) {
      const char = command[i++]!;
      if (quote === '"' && (char === "$" || char === "`")) return undefined;
      if (quote === '"' && char === "\\") {
        const next = command[i++];
        if (!next || !['"', "\\", "$", "`"].includes(next)) return undefined;
        script += next;
      } else script += char;
    }
    if (command[i++] !== quote) return undefined;
  }
  return { script, dialect };
}

// ---------------------------------------------------------------------------
// Lexing

interface Word {
  text: string;
  /** No quote characters anywhere in the word. */
  plain: boolean;
  /** The first character is an unquoted glob metacharacter. */
  leadingGlob: boolean;
  /** Contains an unquoted brace (POSIX only). */
  brace: boolean;
}

type Separator = ";" | "|" | "&&" | "||";

const GLOB_CHARS = "*?[";

/** Split a command into pipeline segments of words, or undefined when any
 * component falls outside the grammar. */
function lex(source: string, dialect: Dialect): Word[][] | undefined {
  const ps = dialect !== "posix";
  const posixRules = dialect !== "powershell";
  const segments: Word[][] = [[]];
  const separators: Separator[] = [];
  let word: Word | undefined;
  const ensure = (): Word => (word ??= { text: "", plain: true, leadingGlob: false, brace: false });
  const finish = (): void => {
    if (word) segments[segments.length - 1]!.push(word);
    word = undefined;
  };
  const separate = (separator: Separator): void => {
    finish();
    separators.push(separator);
    segments.push([]);
  };

  let i = 0;
  while (i < source.length) {
    const c = source[i]!;
    if (!word && source.startsWith("2>&1", i) && /^[ \t\n;|]?$/.test(source[i + 4] ?? "")) {
      i += 4;
      continue;
    }
    if (c === " " || c === "\t") { finish(); i++; continue; }
    if (c === "\n" || c === ";") { separate(";"); i++; continue; }
    if (c === "|") {
      if (source[i + 1] === "|") { separate("||"); i += 2; continue; }
      if (source[i + 1] === "&") return undefined;
      separate("|");
      i++;
      continue;
    }
    if (c === "&") {
      if (source[i + 1] !== "&") return undefined;
      separate("&&");
      i += 2;
      continue;
    }
    if ("<>()`$#".includes(c)) return undefined;
    if (c === "\\" && posixRules) return undefined;
    if (ps && "{},@".includes(c)) return undefined;
    if (c === "'" || c === "\"") {
      let close = source.indexOf(c, i + 1);
      // In a known PowerShell single-quoted string, two apostrophes
      // represent one literal apostrophe.
      if (dialect === "powershell" && c === "'") {
        while (close >= 0 && source[close + 1] === c) close = source.indexOf(c, close + 2);
      }
      if (close < 0) return undefined;
      const raw = source.slice(i + 1, close);
      const body = dialect === "powershell" && c === "'" ? raw.replaceAll("''", "'") : raw;
      // PowerShell doubles a quote to escape it; Bash concatenates. Ambiguous.
      if (ps && source[close + 1] === c) return undefined;
      if (c === "\"" && (/[$`]/.test(body) || (posixRules && body.includes("\\")))) return undefined;
      const current = ensure();
      current.text += body;
      current.plain = false;
      i = close + 1;
      continue;
    }
    const current = ensure();
    // Decided on accumulated text alone: `''*` still globs from its first character.
    if (current.text === "" && GLOB_CHARS.includes(c)) current.leadingGlob = true;
    if (c === "{" || c === "}") current.brace = true;
    current.text += c;
    i++;
  }
  finish();

  // A single trailing `;` (or newline) is fine; any other empty segment is not.
  if (segments.length > 1 && segments[segments.length - 1]!.length === 0 && separators[separators.length - 1] === ";") {
    segments.pop();
  }
  if (segments.some((segment) => segment.length === 0)) return undefined;
  return segments;
}

/** Expand one simple POSIX brace list (`src/{a,b}.ts`); anything else with an
 * unquoted brace is rejected. */
function expandBraces(word: Word): Word[] | undefined {
  if (!word.brace) return [word];
  if (!word.plain) return undefined;
  const match = /^([^{}]*)\{([^{}]*,[^{}]*)\}([^{}]*)$/.exec(word.text);
  if (!match) return undefined;
  return match[2]!.split(",").map((alternative) => {
    const text = `${match[1]}${alternative}${match[3]}`;
    return { text, plain: true, leadingGlob: GLOB_CHARS.includes(text[0] ?? ""), brace: false };
  });
}

// ---------------------------------------------------------------------------
// Command grammar

interface ArgSpec {
  /** Exact options that take no value. */
  flags?: readonly string[];
  /** Options that take a value, as `--opt value`, `--opt=value`, or `-xVALUE`. */
  values?: readonly string[];
  /** Accept `-N` (for example `head -28`, `git log -5`). */
  numericShort?: boolean;
  /** Maximum operand count. */
  maxOperands?: number;
  /** Bundled short flags such as `-in` (off for `find` and PowerShell). */
  cluster?: boolean;
  /** PowerShell parameter names are case-insensitive. */
  caseInsensitive?: boolean;
}

/** A separate option value may not look like an option, except a signed number
 * (`find -mtime -1`, `head -n -5`). */
function valueOk(value: string | undefined): boolean {
  return value !== undefined && (!value.startsWith("-") || /^[-+]?\d+[A-Za-z]?$/.test(value));
}

function argsOk(spec: ArgSpec, args: readonly string[]): boolean {
  const fold = (text: string): string => (spec.caseInsensitive ? text.toLowerCase() : text);
  const flags = new Set(spec.flags ?? []);
  const values = new Set(spec.values ?? []);
  let operands = 0;
  let endOfOptions = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (endOfOptions || !arg.startsWith("-") || arg === "-") { operands++; continue; }
    if (arg === "--") { endOfOptions = true; continue; }
    if (spec.numericShort && /^-\d+$/.test(arg)) continue;
    const key = fold(arg);
    if (flags.has(key)) continue;
    if (values.has(key)) {
      if (!valueOk(args[++i])) return false;
      continue;
    }
    const eq = key.indexOf("=");
    if (key.startsWith("--") && eq > 2) {
      if (!values.has(key.slice(0, eq))) return false;
      continue;
    }
    if (spec.cluster === false || key.startsWith("--")) return false;
    for (let j = 1; j < key.length; j++) {
      const short = `-${key[j]}`;
      if (flags.has(short)) continue;
      if (!values.has(short)) return false;
      if (j === key.length - 1 && !valueOk(args[++i])) return false;
      break;
    }
  }
  return operands <= (spec.maxOperands ?? Number.POSITIVE_INFINITY);
}

type Validator = (args: readonly string[]) => boolean;
/** Own-property lookup, so names such as `constructor` never resolve. */
function own<T>(table: Readonly<Record<string, T>>, key: string | undefined): T | undefined {
  return key !== undefined && Object.prototype.hasOwnProperty.call(table, key) ? table[key] : undefined;
}
const spec = (value: ArgSpec): Validator => (args) => argsOk(value, args);

const RG = spec({
  flags: [
    "-n", "--line-number", "-N", "--no-line-number", "-i", "--ignore-case", "-S", "--smart-case",
    "-s", "--case-sensitive", "-w", "--word-regexp", "-x", "--line-regexp", "-F", "--fixed-strings",
    "-l", "--files-with-matches", "--files-without-match", "--files", "-c", "--count", "-v", "--invert-match",
    "--hidden", "--no-ignore", "-u", "-o", "--only-matching", "-U", "--multiline", "-P", "--pcre2",
    "--heading", "--no-heading", "-H", "--with-filename", "-I", "--no-filename", "-L", "--follow",
    "--color=never", "--vimgrep", "--json", "--stats", "--trim",
  ],
  values: [
    "-g", "--glob", "--iglob", "-t", "--type", "-T", "--type-not", "-e", "--regexp", "-m", "--max-count",
    "-A", "--after-context", "-B", "--before-context", "-C", "--context", "-d", "--max-depth",
    "-M", "--max-columns", "--sort", "--sortr", "--max-filesize",
  ],
});

const GIT_DIFF_FLAGS = [
  "--stat", "--shortstat", "--numstat", "--name-only", "--name-status", "--no-ext-diff", "--no-color",
  "--color=never", "-w", "--ignore-all-space", "-b", "--ignore-space-change", "--check", "-p", "--patch",
  "--minimal",
];

const GIT_SUBCOMMANDS: Readonly<Record<string, Validator>> = {
  status: spec({
    flags: ["-s", "--short", "-b", "--branch", "--porcelain", "--porcelain=v1", "--porcelain=v2", "-uno", "-unormal", "-uall", "--ignored"],
    values: ["--untracked-files"],
  }),
  diff: spec({ flags: [...GIT_DIFF_FLAGS, "--cached", "--staged"], values: ["-U", "--unified"] }),
  log: spec({
    flags: [
      ...GIT_DIFF_FLAGS, "--oneline", "--graph", "--decorate", "--all", "--follow", "--reverse",
      "--no-merges", "--first-parent",
    ],
    values: ["-n", "--max-count", "--format", "--pretty", "--since", "--until", "--author", "--grep", "-U", "--unified"],
    numericShort: true,
  }),
  show: spec({ flags: [...GIT_DIFF_FLAGS, "--oneline", "-s", "--no-patch"], values: ["--format", "--pretty", "-U", "--unified"] }),
  "rev-parse": spec({ flags: ["--show-toplevel", "--git-dir", "--abbrev-ref", "--short", "--verify", "--is-inside-work-tree"], cluster: false }),
  "ls-files": spec({ flags: ["-m", "--modified", "-o", "--others", "--exclude-standard", "-c", "--cached", "-d", "--deleted"] }),
  blame: spec({ values: ["-L"] }),
  branch: spec({ flags: ["--show-current", "-a", "--all", "-r", "--remotes", "-v", "-vv"], maxOperands: 0, cluster: false }),
  grep: spec({ flags: ["-n", "-i", "-l", "-w", "-c", "-E", "-F", "-I", "--cached"], values: ["-e"] }),
};

/** `git [--no-pager] [-C <dir>] <read subcommand> ...`; every other global
 * option (notably `-c`, `--exec-path`, `--git-dir`) is rejected. */
export function gitSubcommandIndex(args: readonly string[]): number {
  let i = 0;
  while (i < args.length && args[i]!.startsWith("-")) {
    if (args[i] === "--no-pager") i++;
    else if (args[i] === "-C" && valueOk(args[i + 1])) i += 2;
    else return -1;
  }
  return i;
}

function git(args: readonly string[]): boolean {
  const i = gitSubcommandIndex(args);
  if (i < 0) return false;
  const validate = own(GIT_SUBCOMMANDS, args[i]);
  return validate !== undefined && validate(args.slice(i + 1));
}

const GH_COMMON = ["-R", "--repo", "--json", "-q", "--jq"];
const GH_SUBCOMMANDS: Readonly<Record<string, Readonly<Record<string, Validator>>>> = {
  pr: {
    checks: spec({ flags: ["--required"], values: GH_COMMON, maxOperands: 1 }),
    view: spec({ flags: ["-c", "--comments"], values: GH_COMMON, maxOperands: 1 }),
    diff: spec({ flags: ["--name-only", "--patch"], values: [...GH_COMMON, "--color"], maxOperands: 1 }),
    list: spec({ values: [...GH_COMMON, "-L", "--limit", "-s", "--state", "-B", "--base", "-A", "--author", "-l", "--label", "-S", "--search"], maxOperands: 0 }),
    status: spec({ values: GH_COMMON, maxOperands: 0 }),
  },
  issue: {
    view: spec({ flags: ["-c", "--comments"], values: GH_COMMON, maxOperands: 1 }),
    list: spec({ values: [...GH_COMMON, "-L", "--limit", "-s", "--state", "-A", "--author", "-l", "--label", "-S", "--search"], maxOperands: 0 }),
    status: spec({ values: GH_COMMON, maxOperands: 0 }),
  },
  run: {
    view: spec({ flags: ["--log", "--log-failed", "-v", "--verbose"], values: [...GH_COMMON, "-j", "--job"], maxOperands: 1 }),
    list: spec({ values: [...GH_COMMON, "-L", "--limit", "-b", "--branch", "-w", "--workflow"], maxOperands: 0 }),
  },
  repo: { view: spec({ values: GH_COMMON, maxOperands: 1 }) },
};

function gh(args: readonly string[]): boolean {
  const [group, action, ...rest] = args;
  const actions = own(GH_SUBCOMMANDS, group);
  const validate = actions === undefined ? undefined : own(actions, action);
  return validate !== undefined && validate(rest);
}

/** `sed -n '<line>[,<line>]p' [file...]` only: no in-place edit, no `w`. */
function sed(args: readonly string[]): boolean {
  return args[0] === "-n" && /^\d+(,\d+)?p$/.test(args[1] ?? "") && args.slice(2).every((arg) => !arg.startsWith("-"));
}

/** Native programs with the same grammar under every shell. */
const NATIVE: Readonly<Record<string, Validator>> = {
  rg: RG, git, gh,
  head: spec({ flags: ["-q", "-v"], values: ["-n", "--lines", "-c", "--bytes"], numericShort: true }),
};

const POSIX_COMMANDS: Readonly<Record<string, Validator>> = {
  ...NATIVE,
  sed,
  grep: spec({
    flags: ["-n", "-i", "-r", "-R", "-l", "-L", "-c", "-v", "-w", "-x", "-E", "-F", "-o", "-H", "-h", "-s", "-q", "-I", "--color=never"],
    values: ["-e", "--regexp", "-m", "--max-count", "-A", "-B", "-C", "--context", "--include", "--exclude", "--exclude-dir"],
  }),
  cat: spec({ flags: ["-n", "-b", "-s", "-A", "-v", "-E", "-T"] }),
  tail: spec({ flags: ["-q", "-v"], values: ["-n", "--lines", "-c", "--bytes"], numericShort: true }),
  wc: spec({ flags: ["-l", "-w", "-c", "-m", "-L"] }),
  sort: spec({ flags: ["-n", "-r", "-u", "-f", "-h", "-V", "-b"], values: ["-k", "-t"] }),
  uniq: (args) => !args.some(arg => /[*?\[]/.test(arg)) && spec({ flags: ["-c", "-d", "-u", "-i"], maxOperands: 1 })(args),
  cut: spec({ flags: ["-s"], values: ["-d", "-f", "-c", "-b"] }),
  ls: spec({ flags: ["-l", "-a", "-A", "-1", "-h", "-R", "-t", "-r", "-S", "-d", "-F"] }),
  find: (args) => !args.includes("--") && spec({
    flags: ["-print", "-print0", "-prune", "-o", "-or", "-a", "-and", "-not", "-empty", "-L", "-P", "-H", "-follow"],
    values: ["-name", "-iname", "-path", "-ipath", "-wholename", "-type", "-maxdepth", "-mindepth", "-size", "-mtime", "-mmin", "-newer", "-regex", "-iregex"],
    cluster: false,
  })(args),
  pwd: spec({ flags: ["-P", "-L"], maxOperands: 0 }),
  echo: spec({ flags: ["-n", "-e", "-E"] }),
};

const ps = (value: ArgSpec): Validator => spec({ ...value, cluster: false, caseInsensitive: true });
const PATH_VALUES = ["-path", "-literalpath"];
const GET_CONTENT = ps({ flags: ["-raw"], values: [...PATH_VALUES, "-totalcount", "-head", "-first", "-tail", "-last", "-encoding"] });
const SELECT_STRING = ps({
  flags: ["-simplematch", "-casesensitive", "-notmatch", "-allmatches", "-list", "-quiet", "-raw"],
  values: [...PATH_VALUES, "-pattern", "-context", "-encoding", "-include", "-exclude"],
});
const GET_CHILD_ITEM = ps({ flags: ["-recurse", "-file", "-directory", "-force", "-name", "-hidden"], values: [...PATH_VALUES, "-filter", "-include", "-exclude", "-depth"] });
const GET_LOCATION = ps({ maxOperands: 0 });
const SELECT_OBJECT = ps({ flags: ["-unique"], values: ["-first", "-last", "-skip", "-index", "-property", "-expandproperty"] });

/** PowerShell cmdlets (lower-case keys; PowerShell resolves names
 * case-insensitively). Only full names and aliases that mean the same thing on
 * every platform. The shell does not expand wildcards for cmdlets. */
const POWERSHELL_CMDLETS: Readonly<Record<string, Validator>> = {
  "get-content": GET_CONTENT,
  gc: GET_CONTENT,
  "select-string": SELECT_STRING,
  sls: SELECT_STRING,
  "get-childitem": GET_CHILD_ITEM,
  gci: GET_CHILD_ITEM,
  "select-object": SELECT_OBJECT,
  select: SELECT_OBJECT,
  "measure-object": ps({ flags: ["-line", "-word", "-character", "-ignorewhitespace"], maxOperands: 0 }),
  "sort-object": ps({ flags: ["-unique", "-descending", "-casesensitive"], values: ["-property"] }),
  "get-location": GET_LOCATION,
  pwd: GET_LOCATION,
  "get-item": ps({ flags: ["-force"], values: PATH_VALUES }),
  "test-path": ps({ values: [...PATH_VALUES, "-pathtype"] }),
  "resolve-path": ps({ flags: ["-relative"], values: PATH_VALUES }),
};

/** Only a word that cannot be turned into another option by the shell. */
const noShellGlobs = (words: readonly Word[]): boolean => words.every((word) => !word.leadingGlob);

function segmentOk(words: readonly Word[], dialect: Dialect): boolean {
  const [head, ...rest] = words;
  if (head === undefined || !head.plain || head.brace || head.leadingGlob) return false;
  const args = rest.map((word) => word.text);
  if (dialect !== "powershell") {
    const validate = own(POSIX_COMMANDS, head.text);
    if (validate && noShellGlobs(rest) && validate(args)) return true;
  }
  if (dialect !== "posix") {
    // PowerShell resolves command names case-insensitively; PowerShell 7 on
    // Unix expands wildcards for native programs.
    const name = head.text.toLowerCase();
    const cmdlet = own(POWERSHELL_CMDLETS, name);
    if (cmdlet) return cmdlet(args);
    const native = own(NATIVE, name);
    if (native && noShellGlobs(rest) && native(args)) return true;
  }
  return false;
}

function isReadOnlyCommand(command: string, dialect: Dialect): boolean {
  if (command.length > MAX_COMMAND_LENGTH) return false;
  const source = command.replace(/^[ \t\n]+|[ \t\n]+$/g, "");
  if (source.length === 0) return false;
  // Printable ASCII, tab, and newline only: no control characters, and none of
  // the Unicode dashes and quotes PowerShell treats as syntax.
  if (/[^\t\n\x20-\x7e]/.test(source)) return false;
  const segments = lex(source, dialect);
  if (segments === undefined) return false;
  return segments.every((segment) => {
    // PowerShell's stop-parsing token hands the rest of the line over verbatim.
    if (dialect !== "posix" && segment.some((word) => word.plain && word.text === "--%")) return false;
    const expanded: Word[] = [];
    for (const word of segment) {
      const words = dialect === "posix" ? expandBraces(word) : [word];
      if (words === undefined) return false;
      expanded.push(...words);
    }
    return segmentOk(expanded, dialect);
  });
}
