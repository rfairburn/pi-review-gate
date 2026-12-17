import { isAbsolute, join, posix } from "node:path";

interface WriteFinding {
  operation: string;
  target?: string;
}

export function discardOutput(path: string, windows = false): boolean {
  return (path.startsWith("/") && posix.normalize(path) === "/dev/null")
    || (windows && /^nul:?$/i.test(path));
}

/** Positive evidence only. No shell evaluation, executable lookup or inference
 * from unknown syntax. The same findings feed eligibility and target capture. */
export function shellWrites(command: string, powershell: boolean, depth = 0): WriteFinding[] {
  const tokens = literalShellTokens(command, powershell);
  const writes: WriteFinding[] = [];
  function output(operation: string, target?: ShellLiteralToken): void {
    if (target?.literal && target.text && !target.operator && !discardOutput(target.text, powershell)) {
      writes.push({ operation, target: target.text });
    }
  }
  let words: ShellLiteralToken[] = [];
  function inspect(): void {
    const [executable, ...args] = words;
    if (!executable?.literal || (powershell && executable.quoted)) return;
    const name = executable.text.split(/[\\/]/).pop()!;
    const tool = powershell ? name.toLowerCase() : name;
    // Provider renderings quote the script as one argv word, even for
    // Windows paths. Decode that word once, not arbitrary quoted arguments.
    if (args.at(-1)?.literal && (depth === 0 || depth === 1 && /^cmd(?:\.exe)?$/i.test(name))) {
      const flags = args.slice(0, -1).map(arg => arg.text).join(" ");
      const win = /^(pwsh|powershell)(\.exe)?$/i.test(name) && /^(?:-NoProfile )?-Command$/i.test(flags);
      const cmd = /^cmd(?:\.exe)?$/i.test(name) && /^(?:\/d )?\/c$/i.test(flags);
      if (win || cmd || (/^(bash|sh|zsh)$/.test(name) && /^-l?c$/.test(flags))) {
        const script = args.at(-1)!.text;
        if (cmd && /[%!^]/.test(script)) return;
        for (const write of shellWrites(script, win || cmd, depth + 1)) writes.push(write);
        return;
      }
    }
    const values = args.map(arg => arg.text);
    if (values.includes("--help") || values.includes("--version")) return;
    if (powershell && values.some(value => /^-whatif$/i.test(value))) return;
    if (tool === "git") {
      let i = 0;
      let directory: string | undefined = "";
      while (args[i]?.text === "--no-pager" || args[i]?.text === "-C") {
        if (args[i++]!.text === "--no-pager") continue;
        const dir = args[i++];
        if (!dir?.literal) directory = undefined;
        else if (isAbsolute(dir.text)) directory = dir.text;
        else if (directory !== undefined) directory = join(directory, dir.text);
      }
      const sub = args[i++]?.text;
      const options = values.slice(i, values.indexOf("--", i) < 0 ? undefined : values.indexOf("--", i));
      if (sub === "apply" && args[i] && !options.some(arg => ["--check", "--stat", "--numstat", "--summary"].includes(arg))
        || sub === "clean" && options.some(arg => /^-[a-z]*f/.test(arg) || arg === "--force")
          && !options.some(arg => /^-[a-z]*n/.test(arg) || arg === "--dry-run")
        || sub === "restore" && args[i] && !options.includes("--help")) {
        writes.push({ operation: "git_" + sub });
      }
      if (!["diff", "log", "show"].includes(sub ?? "")) return;
      for (; i < args.length; i++) {
        const option = args[i]!;
        if (option.text === "--") break;
        if (!option.literal) continue;
        const target = option.text === "--output" ? args[++i]
          : option.text.startsWith("--output=") ? { literal: true, text: option.text.slice(9) } : undefined;
        if (target?.literal && target.text && !discardOutput(target.text, powershell)) {
          writes.push({ operation: "git_output", target: isAbsolute(target.text) || directory === "" ? target.text
            : directory === undefined ? undefined : join(directory, target.text) });
        }
      }
      return;
    }
    if (powershell && /^(set-content|add-content|out-file|new-item|remove-item|copy-item|move-item)$/.test(tool)) {
      const copy = tool === "copy-item" || tool === "move-item";
      const named = values.findIndex(value => copy ? /^-Destination$/i.test(value) : /^-(LiteralPath|Path|FilePath)$/i.test(value));
      let i = 0;
      while (/^-(Value|Encoding|ItemType)$/i.test(values[i] ?? "")) i += 2;
      const path = args[named < 0 ? i + Number(copy) : named + 1];
      if (path?.literal && !path.text.startsWith("-") && !/^[a-z]{2,}:/i.test(path.text)) {
        if (["set-content", "add-content", "out-file"].includes(tool)) output("powershell_write", path);
        else writes.push({ operation: "powershell_write", target: path.text });
      }
      return;
    }
    if (tool === "sort") {
      for (let i = 0; i < args.length && values[i] !== "--"; i++) {
        const option = args[i]!;
        if (option.text === "-o" || option.text === "--output") output("sort_output", args[++i]);
        else if (option.text.startsWith("--output=")) output("sort_output", { ...option, text: option.text.slice(9) });
      }
    }
    if (tool === "find" && values.some((arg, i) => arg === "-delete"
      && !/^-(?:i?name|i?path|i?regex|printf|pattern)$/.test(values[i - 1] ?? ""))) {
      writes.push({ operation: "find_delete" });
    }
    if (["sed", "perl"].includes(tool) && values.some(arg => /^-(?:[a-zA-Z]*i\b|-in-place(?:=|$))/.test(arg))) {
      writes.push({ operation: "in_place_shell_edit" });
    }
    let index = 0;
    while (/^-[a-zA-Z]+$/.test(values[index] ?? "")) {
      const option = values[index++]!;
      if (tool === "touch" && ["-r", "-d", "-t"].includes(option) || tool === "mkdir" && option === "-m") index++;
    }
    if (values[index] === "--") index++;
    if (["tee", "touch", "rm", "mkdir"].includes(tool)) {
      for (const arg of args.slice(index)) {
        if (!arg.literal || !arg.text || arg.text.startsWith("-")) continue;
        if (tool === "tee") output("tee_write", arg);
        else writes.push({ operation: "shell_" + tool, target: arg.text });
      }
    }
    if ((tool === "cp" || tool === "mv") && args.length > index + 1) {
      for (const arg of tool === "mv" ? args.slice(index) : args.slice(-1)) {
        if (arg.literal && !arg.text.startsWith("-")) writes.push({ operation: "shell_" + tool, target: arg.text });
      }
    }
  }
  // Rebase each command's findings together, including redirects and wrapper
  // results. Only an && successor can rely on a successful literal cd.
  let cwd: string | undefined = "";
  let chainStart: string | undefined = cwd;
  const parents: Array<[string | undefined, string | undefined]> = [];
  let firstWrite = 0;
  let previous = "";
  function finish(separator: string): void {
    // A newline immediately after a connector continues the same list.
    if (separator === "\n" && !words.length && firstWrite === writes.length && ["&&", "||", "|"].includes(previous)) return;
    inspect();
    for (; firstWrite < writes.length; firstWrite++) {
      const write = writes[firstWrite]!;
      const target = write.target;
      if (!target || cwd === "" || isAbsolute(target) || /^~(?:\/|$)/.test(target)) continue;
      write.target = cwd === undefined ? undefined : join(cwd, target);
    }
    const [name, ...args] = words;
    if (name?.literal && (powershell ? !name.quoted && /^cd$/i.test(name.text) : name.text === "cd")) {
      const dir = args.length === 2 && args[0]?.text === "--" ? args[1] : args.length === 1 ? args[0] : undefined;
      if (separator !== "&&" || previous === "|" || !dir?.literal || !dir.text || dir.text === "-") cwd = undefined;
      else if (isAbsolute(dir.text) || /^~(?:\/|$)/.test(dir.text)) cwd = dir.text;
      else if (cwd !== undefined) cwd = join(cwd, dir.text);
    }
    if (separator === "(") {
      parents.push([cwd, chainStart]);
      chainStart = cwd;
    } else if (separator === ")" && parents.length) {
      [cwd, chainStart] = parents.pop()!;
    } else if (separator === "&" && !powershell) {
      // POSIX backgrounds the whole AND/OR list, not just its last command.
      cwd = chainStart;
    } else if (separator === ";" || separator === "\n" || separator === "||") {
      // The next command may run even if the cd failed. An uncertain target
      // cannot establish that a recognized write was a no-op.
      if (cwd !== chainStart) cwd = undefined;
      if (separator !== "||") chainStart = cwd;
    }
    previous = separator;
    words = [];
  }
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (!token.operator) {
      if (words.length || !(token.assignment || token.commandPrefix)) words.push(token);
    } else if ([";", "\n", "|", "||", "&&", "&", "(", ")"].includes(token.text)) {
      finish(token.text);
    } else {
      const operand = tokens[++i];
      if ([">", ">>", "&>", "&>>"].includes(token.text)) output("shell_redirection", operand);
    }
  }
  finish("");
  return writes;
}

interface ShellLiteralToken {
  text: string;
  operator?: true;
  literal?: boolean;
  quoted?: true;
  assignment?: true;
  commandPrefix?: true;
}

/** Local lexical handling for easy literal targets, not shell evaluation. No
 * expansion, dynamic cwd tracking or conditional execution is attempted. PowerShell keeps its literal path backslashes;
 * this small token scan is not a general PowerShell parser either. */
function literalShellTokens(command: string, powershell: boolean): ShellLiteralToken[] {
  const tokens: ShellLiteralToken[] = [];
  const escape = powershell ? "`" : "\\";
  const heredocs: Array<{ delimiter: string; stripTabs: boolean }> = [];
  let pendingHeredoc: string | undefined;
  let index = 0;
  while (index < command.length) {
    const char = command[index]!;
    if (char === "\n") {
      tokens.push({ text: "\n", operator: true });
      index++;
      // A simple heredoc body is data, even when it contains command-shaped
      // text. Do not run candidate matching over that body.
      for (const { delimiter, stripTabs } of heredocs.splice(0)) {
        while (index < command.length) {
          const end = command.indexOf("\n", index);
          const line = command.slice(index, end < 0 ? undefined : end);
          index = end < 0 ? command.length : end + 1;
          if ((stripTabs ? line.replace(/^\t+/, "") : line) === delimiter) break;
        }
      }
      continue;
    }
    if (/\s/.test(char)) { index++; continue; }
    if (char === "#") {
      const end = command.indexOf("\n", index);
      index = end < 0 ? command.length : end;
      continue;
    }
    // Comparisons inside a test or arithmetic expression are not redirects.
    if (!powershell && (command.startsWith("[[", index) || command.startsWith("((", index))) {
      const end = command.indexOf(char === "[" ? "]]" : "))", index + 2);
      if (end < 0) break;
      tokens.push({ text: "", literal: false });
      index = end + 2;
      continue;
    }
    // Preserve separators in an unquoted Windows launcher path.
    const launcher = !powershell && /^[a-z]:\\[^\s"'<>;|&()]+/i.exec(command.slice(index))?.[0];
    if (launcher) {
      tokens.push({ text: launcher, literal: true });
      index += launcher.length;
      continue;
    }
    // Unquoted digits adjoining a redirection identify its descriptor.
    const descriptor = !powershell && /^[0-9]+(?=[<>])/.exec(command.slice(index))?.[0];
    if (descriptor) {
      index += descriptor.length;
      continue;
    }
    const operator = /^(?:&>>|&>|>>|>&|<<<|<<-|<<|<&|&&|\|\||[<>;|&()])/.exec(command.slice(index))?.[0];
    if (operator) {
      tokens.push({ text: operator, operator: true });
      index += operator.length;
      pendingHeredoc = !powershell && ["<<", "<<-"].includes(operator) ? operator : undefined;
      continue;
    }
    // Check syntax before quote removal so 'NAME=value' and NA\\ME=value
    // cannot be mistaken for an unquoted assignment-name prefix.
    const assignment = !powershell && /^[A-Za-z_][A-Za-z0-9_]*=/.test(command.slice(index));
    // Only unquoted, standalone reserved prefixes preserve command position.
    // The extractor checks this flag only while expecting a command name.
    const commandPrefix = !powershell && /^(?:\{|!)(?=$|[\s<>;|&()])/.test(command.slice(index));
    const quotedWord = char === "'" || char === '"';
    let text = "";
    let literal = true;
    while (index < command.length && !/[\s<>;|&()]/.test(command[index]!)) {
      const next = command[index++]!;
      if (next === "'" || next === '"') {
        const quote = next;
        let closed = false;
        while (index < command.length) {
          const quoted = command[index++]!;
          if (quoted === quote) {
            if (powershell && command[index] === quote) { text += quote; index++; continue; }
            closed = true;
            break;
          }
          if (quote === '"' && quoted === escape && index < command.length
            && (powershell || /[$`"\\\n]/.test(command[index]!))) {
            const escaped = command[index++]!;
            if (escaped !== "\n") text += escaped;
          } else {
            text += quoted;
            if (quote === '"' && (quoted === "$" || (!powershell && quoted === "`"))) literal = false;
          }
        }
        if (!closed) literal = false;
      } else if (next === escape && index < command.length) {
        const escaped = command[index++]!;
        if (escaped !== "\n") text += escaped;
      } else {
        text += next;
        if (/[$*?\[]/.test(next) || (!powershell && next === "`")) literal = false;
      }
    }
    tokens.push({
      text, literal, ...(quotedWord ? { quoted: true as const } : {}),
      ...(assignment && literal ? { assignment: true as const } : {}),
      ...(commandPrefix && literal ? { commandPrefix: true as const } : {}),
    });
    if (pendingHeredoc) {
      if (literal) heredocs.push({ delimiter: text, stripTabs: pendingHeredoc === "<<-" });
      pendingHeredoc = undefined;
    }
  }
  return tokens;
}
