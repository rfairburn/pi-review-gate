import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import test from "node:test";
import ts from "typescript";

import { declaredTestCases, type DeclaredCase } from "./helpers/declared-test-cases";

// Windows CI coverage drift contract (issue 776).
//
// Every top-level test file that is Windows-named, compares a platform value
// with the Windows platform id, or reaches such a comparison through an
// imported tests/ support module must be classified in
// .github/windows-test-coverage.json:
//   (a) runs on Windows,
//   (b) runs only on Linux, a gap from before every case had to run on Windows,
//   (c) skips on Windows, the same kind of gap.
// No entry may be added to (b) or (c), and every case a pull request adds or
// renames must run on Windows (addedCaseProblems, against the tested base).
// Every (a) file must keep a declared Windows invocation, and the declared
// invocations are compared with the commands that actually run on the
// enforced triggers: files, name filters (no skip/only filters), opt-in
// environment values, and required earlier steps. Required native cases are
// bound to the exact titles of real node:test call expressions (read through
// the TypeScript parser, so commented-out declarations do not count), and
// declared prerequisite steps can be pinned by their exact run commands.
// Every literal test case gated on real symlink capability must also be selected
// by at least one declared Windows invocation of its file, classified or not.
// Only unconditional jobs and steps count as coverage, except the one pinned
// launcher acceptance gate.
//
// Workflows are parsed structurally, like ci-workflow.test.ts: no YAML parser.

const projectRoot = join(dirname(__dirname), "..");
const MANIFEST_PATH = join(projectRoot, ".github", "windows-test-coverage.json");
const CI_PATH = join(projectRoot, ".github", "workflows", "ci.yml");
const ALPHA_PATH = join(projectRoot, ".github", "workflows", "session-host-alpha.yml");
const ALPHA_USES = "./.github/workflows/session-host-alpha.yml";

// Built from parts so this file never matches its own selection rule.
const WIN_ID = "win" + "32";
const PLATFORM_COMPARISON = new RegExp(`[!=]==?\\s*["']${WIN_ID}["']|["']${WIN_ID}["']\\s*[!=]==?`);
// The one existing step condition that keeps a step on every enforced trigger:
// the launcher acceptance gate, pinned by tests/session-host-windows-workflow.test.ts.
const LAUNCHER_ACCEPTANCE_GATE = "${{ !cancelled() && steps.export_pins.outcome == 'success' }}";

type Triage = "a" | "b" | "c";
/** An earlier step required by id; with `run`, its exact run command is pinned too. */
type Prerequisite = string | { id: string; run: string };
type Invocation = { job: string; filter: "full" | string[]; env?: Record<string, string>; after?: Prerequisite[] };
type Entry = { triage: Triage; reason: string; invocations?: Invocation[]; nativeCases?: string[]; via?: string };
type Manifest = { schema: number; files: Record<string, Entry> };

type Command = { files: string[]; namePatterns: string[]; skipPatterns: number; only: boolean };
type Step = { name: string; id?: string; condition?: string; tolerated?: true; env: Record<string, string>; commands: Command[]; run: string };
type Job = { key: string; env: Record<string, string>; steps: Step[] };

type CoverageInput = {
  ci: string;
  alpha: string;
  manifest: Manifest;
  /** Top-level test sources keyed by basename without `.test.ts`. */
  tests: Map<string, string>;
  /** Reads a repository-relative support module, or undefined when absent. */
  readSupport: (relativePath: string) => string | undefined;
};

const lf = (text: string): string => text.replace(/\r\n/g, "\n");
const indentOf = (line: string): number => line.length - line.trimStart().length;
const unquote = (value: string): string => value.trim().replace(/^(["'])(.*)\1$/, "$2");

/** Top-level `jobs:` children as `key -> block lines`. */
function jobBlocks(source: string): Map<string, string[]> {
  const lines = lf(source).split("\n");
  const start = lines.indexOf("jobs:");
  assert.ok(start !== -1, "expected a top-level jobs: block");
  const jobs = new Map<string, string[]>();
  let current: string[] | undefined;
  for (const line of lines.slice(start + 1)) {
    if (line.trim() !== "" && indentOf(line) === 0) break;
    const key = /^  ([A-Za-z0-9_-]+):\s*$/.exec(line);
    if (key) { current = []; jobs.set(key[1], current); continue; }
    current?.push(line);
  }
  return jobs;
}

/** `KEY: value` entries of a mapping block whose entries sit at `indent`. */
function mappingAt(lines: string[], indent: number): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of lines) {
    if (line.trim() === "" || line.trimStart().startsWith("#")) continue;
    if (indentOf(line) !== indent) continue;
    const match = /^\s*([A-Za-z0-9_]+):\s*(.*)$/.exec(line);
    if (match) out[match[1]] = unquote(match[2]);
  }
  return out;
}

/** Lines of the nested block opened by `<indent>key:` within `lines`. */
function nestedBlock(lines: string[], key: string, indent: number): string[] {
  const at = lines.findIndex((line) => indentOf(line) === indent && line.trim() === `${key}:`);
  if (at === -1) return [];
  const body: string[] = [];
  for (const line of lines.slice(at + 1)) {
    if (line.trim() !== "" && indentOf(line) <= indent) break;
    body.push(line);
  }
  return body;
}

/** Direct or scratch-wrapped `node --test` invocations and their selection flags. */
function commandsOf(runLines: string[], folded: boolean): Command[] {
  const logical = folded ? [runLines.map((line) => line.trim()).join(" ")] : runLines.map((line) => line.trim());
  const commands: Command[] = [];
  for (const line of logical) {
    if (!/^node(?:\s+scripts\/test-scratch\.cjs\s+--\s+node)?\s+--test\b/.test(line)) continue;
    const tokens = (line.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? []).map((token) => token.replace(/["']/g, ""));
    const command: Command = { files: [], namePatterns: [], skipPatterns: 0, only: false };
    for (let index = 0; index < tokens.length; index += 1) {
      const token = tokens[index];
      const valueOf = (flag: string): string | undefined => token === flag ? tokens[++index] : token.startsWith(`${flag}=`) ? token.slice(flag.length + 1) : undefined;
      const name = valueOf("--test-name-pattern");
      if (name !== undefined) { command.namePatterns.push(name); continue; }
      if (valueOf("--test-skip-pattern") !== undefined) { command.skipPatterns += 1; continue; }
      if (token === "--test-only") { command.only = true; continue; }
      const file = /^dist-test\/tests\/([\w.-]+)\.test\.js$/.exec(token);
      if (file) command.files.push(file[1]);
    }
    commands.push(command);
  }
  return commands;
}

function parseSteps(jobLines: string[]): Step[] {
  const stepLines = nestedBlock(jobLines, "steps", 4);
  const chunks: string[][] = [];
  for (const line of stepLines) {
    if (/^      - /.test(line)) chunks.push([line.replace(/^      - /, "        ")]);
    else chunks.at(-1)?.push(line);
  }
  return chunks.map((chunk) => {
    const keys = mappingAt(chunk, 8);
    let commands: Command[] = [];
    let run = "";
    const runAt = chunk.findIndex((line) => /^        run:/.test(line));
    if (runAt !== -1) {
      const inline = chunk[runAt].replace(/^        run:\s*/, "");
      const block: string[] = [];
      for (const line of chunk.slice(runAt + 1)) {
        if (line.trim() !== "" && indentOf(line) <= 8) break;
        if (!line.trimStart().startsWith("#")) block.push(line);
      }
      const folded = inline === ">-" || inline === ">";
      const literal = inline === "|" || inline === "|-";
      commands = folded ? commandsOf(block, true) : literal ? commandsOf(block, false) : commandsOf([inline], false);
      const lines = block.map((line) => line.trim()).filter((line) => line !== "");
      run = folded ? lines.join(" ") : literal ? lines.join("\n") : inline.trim();
    }
    return {
      name: keys.name ?? "",
      id: keys.id,
      condition: keys.if,
      ...(chunk.some((line) => /^        continue-on-error:/.test(line)) ? { tolerated: true as const } : {}),
      env: mappingAt(nestedBlock(chunk, "env", 8), 10),
      commands,
      run,
    };
  });
}

/** Windows jobs that run on the enforced triggers, keyed `workflow#job`. */
function windowsJobs(ci: string, alpha: string): Map<string, Job> {
  const jobs = new Map<string, Job>();
  const ciJobs = jobBlocks(ci);
  // Any job-level condition can drop a whole job from the enforced triggers, and
  // a job allowed to fail proves nothing.
  const conditional = (lines: string[]): boolean => lines.some((line) => /^    (?:if|continue-on-error):/.test(line));
  const collect = (workflow: string, source: Map<string, string[]>): void => {
    for (const [key, lines] of source) {
      if (!lines.some((line) => /^    runs-on:\s*windows-latest\s*$/.test(line))) continue;
      if (conditional(lines)) continue;
      jobs.set(`${workflow}#${key}`, { key, env: mappingAt(nestedBlock(lines, "env", 4), 6), steps: parseSteps(lines) });
    }
  };
  collect("ci.yml", ciJobs);
  const callsAlpha = [...ciJobs.values()].some((lines) => !conditional(lines) && lines.some((line) => line.trim() === `uses: ${ALPHA_USES}`));
  if (callsAlpha) collect("session-host-alpha.yml", jobBlocks(alpha));
  return jobs;
}

/** Only unconditional steps that may not fail, and the one pinned launcher acceptance gate, count as enforced. */
const enforced = (step: Step): boolean => step.tolerated === undefined
  && (step.condition === undefined || step.condition === LAUNCHER_ACCEPTANCE_GATE);

/** `process.platform !== <Windows id>` (or `!=`), in either operand order. */
function isNotWindowsPlatform(node: ts.Node): boolean {
  if (!ts.isBinaryExpression(node)) return false;
  const operator = node.operatorToken.kind;
  if (operator !== ts.SyntaxKind.ExclamationEqualsEqualsToken && operator !== ts.SyntaxKind.ExclamationEqualsToken) return false;
  const sides = [node.left, node.right];
  return sides.some((side) => ts.isPropertyAccessExpression(side) && side.getText() === "process.platform")
    && sides.some((side) => ts.isStringLiteralLike(side) && side.text === WIN_ID);
}

/** The shared capability gate from tests/helpers; hosts that cannot create the link skip the case. */
const SYMLINK_GATE = "canCreateTestSymlink";

function isInlineCallback(node: ts.Node): node is ts.ArrowFunction | ts.FunctionExpression {
  return ts.isArrowFunction(node) || ts.isFunctionExpression(node);
}

/**
 * Whether a test callback passes its own context to the symlink capability gate
 * with a literal "file" or "dir" kind, at any depth of its body. A nested
 * function that rebinds the context name (a subtest's own `t`) is not this case.
 * A subtest started from this context (`t.test(...)`) with an inline callback and
 * a distinctly named context is: it only runs when this case is selected.
 */
function gatesOnSymlink(callback: ts.ArrowFunction | ts.FunctionExpression): boolean {
  const context = callback.parameters[0]?.name;
  if (context === undefined || !ts.isIdentifier(context)) return false;
  const visit = (node: ts.Node): boolean => {
    if (ts.isFunctionLike(node) && node.parameters.some(({ name }) => ts.isIdentifier(name) && name.text === context.text)) return false;
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === SYMLINK_GATE) {
      const [subject, kind] = node.arguments;
      if (subject !== undefined && ts.isIdentifier(subject) && subject.text === context.text
        && kind !== undefined && ts.isStringLiteralLike(kind) && ["file", "dir"].includes(kind.text)) return true;
    }
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "test"
      && ts.isIdentifier(node.expression.expression) && node.expression.expression.text === context.text) {
      const subtest = node.arguments.find(isInlineCallback);
      const subject = subtest?.parameters[0]?.name;
      if (subtest !== undefined && subject !== undefined && ts.isIdentifier(subject) && subject.text !== context.text
        && gatesOnSymlink(subtest)) return true;
    }
    return ts.forEachChild(node, visit) ?? false;
  };
  return visit(callback.body);
}

/** Parsed declaration facts for one exact source text. */
type CaseFacts = { titles: Set<string>; windowsOnly: string[]; symlinkGated: string[] };

/**
 * Declaration facts keyed by the exact source text they were parsed from. A case
 * that renames, comments out, or adds a declaration passes a different string and
 * is parsed afresh, so drift detection is unchanged. Only the compact facts are
 * kept (never the AST), and the cache lives for one file invocation only.
 */
const caseFacts = new Map<string, CaseFacts>();

/**
 * Exact literal titles of real `test(...)`/`it(...)` call expressions, the ones
 * whose options skip unless on Windows, and the ones whose callback gates on real
 * symlink capability. Comments and strings are not calls.
 * Identical source text reuses the parsed facts; every caller gets its own copy,
 * so no case can mutate another case's facts.
 */
function declaredCases(source: string): CaseFacts {
  let parsed = caseFacts.get(source);
  if (parsed === undefined) {
    parsed = parseCaseFacts(source);
    caseFacts.set(source, parsed);
  }
  return { titles: new Set(parsed.titles), windowsOnly: [...parsed.windowsOnly], symlinkGated: [...parsed.symlinkGated] };
}

function parseCaseFacts(source: string): CaseFacts {
  const titles = new Set<string>();
  const windowsOnly: string[] = [];
  const symlinkGated: string[] = [];
  const file = ts.createSourceFile("case.test.ts", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && ["test", "it", "nodeTest"].includes(node.expression.text)) {
      const [first, second] = node.arguments;
      if (first !== undefined && ts.isStringLiteralLike(first)) {
        titles.add(first.text);
        const skip = second !== undefined && ts.isObjectLiteralExpression(second)
          ? second.properties.find((property) => ts.isPropertyAssignment(property) && property.name.getText() === "skip")
          : undefined;
        if (skip !== undefined && ts.isPropertyAssignment(skip) && isNotWindowsPlatform(skip.initializer)) windowsOnly.push(first.text);
        const callback = node.arguments.find(isInlineCallback);
        if (callback !== undefined && gatesOnSymlink(callback)) symlinkGated.push(first.text);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return { titles, windowsOnly, symlinkGated };
}

/** Repository-relative support modules a test imports, transitively, within tests/. */
function supportClosure(start: string, read: (path: string) => string | undefined): string[] {
  const seen = new Set<string>();
  const startSource = read(start);
  const pending: Array<[string, string]> = startSource === undefined ? [] : [[start, startSource]];
  while (pending.length > 0) {
    const [path, source] = pending.pop()!;
    for (const match of source.matchAll(/(?:from\s+|require\(\s*|import\(\s*)["'](\.{1,2}\/[^"']+)["']/g)) {
      const base = posix.normalize(posix.join(posix.dirname(path), match[1]));
      if (!base.startsWith("tests/")) continue;
      for (const candidate of [base, base.replace(/\.js$/, ".ts"), `${base}.ts`]) {
        if (seen.has(candidate) || candidate.endsWith(".test.ts")) continue;
        const text = read(candidate);
        if (text === undefined) continue;
        seen.add(candidate);
        pending.push([candidate, text]);
        break;
      }
    }
  }
  return [...seen];
}

/** Commands that reference each file, per enforced Windows job. */
function windowsReferences(jobs: Map<string, Job>): Map<string, Array<{ job: string; step: Step; stepIndex: number; command: Command }>> {
  const references = new Map<string, Array<{ job: string; step: Step; stepIndex: number; command: Command }>>();
  for (const [jobKey, job] of jobs) {
    job.steps.forEach((step, stepIndex) => {
      if (!enforced(step)) return;
      for (const command of step.commands) {
        for (const file of command.files) {
          const list = references.get(file) ?? [];
          list.push({ job: jobKey, step, stepIndex, command });
          references.set(file, list);
        }
      }
    });
  }
  return references;
}

/** Cases by exact source text, read once: most files are the same on both sides. */
const casesBySource = new Map<string, DeclaredCase[]>();
function casesOf(source: string): DeclaredCase[] {
  let cases = casesBySource.get(source);
  if (cases === undefined) casesBySource.set(source, cases = declaredTestCases(source));
  return cases;
}

type ComparedInput = Pick<CoverageInput, "ci" | "alpha" | "manifest" | "tests">;

/**
 * What a change leaves out on Windows, compared with its base: a case it adds or
 * renames that no enforced Windows command selects, a case that starts skipping
 * there, a case that stops running there, and a new entry that records a gap. A
 * case that may skip there needs an opt-in its declared Windows run sets.
 */
function addedCaseProblems(base: ComparedInput, head: ComparedInput): string[] {
  const problems: string[] = [];
  const keyOf = (name: string): string => `tests/${name}.test.ts`;
  const runsOnWindows = (input: ComparedInput) => {
    const references = windowsReferences(windowsJobs(input.ci, input.alpha));
    // A computed title can only be covered by a run of the whole file, and a
    // subtest runs with the case it is in.
    const runs = (name: string, { title, computed, parent }: DeclaredCase): boolean => parent !== undefined ? runs(name, parent)
      : (references.get(name) ?? []).some(({ command }) => command.skipPatterns === 0 && !command.only
        && (command.namePatterns.length === 0 || (!computed && command.namePatterns.some((pattern) => new RegExp(pattern).test(title)))));
    return runs;
  };
  const [ranBefore, runsNow] = [runsOnWindows(base), runsOnWindows(head)];

  // Same-titled cases of one suite are one group: how many there are, how many
  // Windows runs, and the rows that generate them.
  type Group = { declared: DeclaredCase; count: number; running: number; rows: string[] };
  const groups = (input: ComparedInput, name: string, source: string): Map<string, Group> => {
    const found = new Map<string, Group>();
    const set = new Set((input.manifest.files[keyOf(name)]?.invocations ?? []).flatMap(({ env }) => Object.keys(env ?? {})));
    const path = (declared: DeclaredCase): unknown[] =>
      [declared.title, declared.computed, declared.suites, ...(declared.parent === undefined ? [] : path(declared.parent))];
    for (const declared of casesOf(source)) {
      const key = JSON.stringify(path(declared));
      const group = found.get(key) ?? { declared, count: 0, running: 0, rows: [] };
      group.count += 1;
      group.rows.push(...declared.rows);
      const optedIn = declared.optIns.some((variable) => set.has(variable) || (variable === "*" && set.size > 0));
      if (declared.windows === "runs" || (declared.windows === "unknown" && optedIn)) group.running += 1;
      found.set(key, group);
    }
    return found;
  };

  for (const [name, source] of head.tests) {
    const earlier = base.tests.get(name);
    const now = groups(head, name, source);
    const then = groups(base, name, earlier ?? "");
    for (const [key, { declared, count, running, rows }] of now) {
      const shown = `${keyOf(name)}: case ${declared.computed ? `titled by ${declared.title}` : JSON.stringify(declared.title)}`;
      const before = then.get(key) ?? { count: 0, running: 0, rows: [] };
      const left = [...before.rows];
      const newRow = rows.some((row) => {
        const at = left.indexOf(row);
        if (at !== -1) left.splice(at, 1);
        return at === -1;
      });
      const added = count > before.count || newRow;
      if (added && !runsNow(name, declared)) {
        problems.push(`${shown} is new and must run in a Windows job${declared.computed ? ", in a run of the whole file" : ""}`);
      } else if (!added && ranBefore(name, declared) && !runsNow(name, declared)) problems.push(`${shown} no longer runs in a Windows job`);
      if (running === 0 && (added || before.running > 0)) {
        problems.push(`${shown} skips on Windows, or may`);
      }
    }
  }
  for (const [key, { triage }] of Object.entries(head.manifest.files)) {
    const before = base.manifest.files[key]?.triage;
    if (triage !== "a" && triage !== before) {
      problems.push(`${key}: class (${triage}) records a gap and cannot be added; the file must run in a Windows job`);
    }
  }
  return problems;
}

/** Every drift problem; an empty list means the manifest and workflows agree. */
function coverageProblems(input: CoverageInput): string[] {
  const problems: string[] = [];
  const jobs = windowsJobs(input.ci, input.alpha);
  if (jobs.size < 3) problems.push(`expected at least three enforced Windows jobs, found ${[...jobs.keys()].join(", ") || "none"}`);
  const files = input.manifest.files ?? {};
  const keyOf = (name: string): string => `tests/${name}.test.ts`;

  const references = windowsReferences(jobs);

  // Selection: named, compared, or helper-delegated.
  const selected = new Map<string, string>();
  for (const [name, source] of input.tests) {
    if (/windows/i.test(name)) selected.set(name, "Windows-named");
    else if (PLATFORM_COMPARISON.test(source)) selected.set(name, "platform comparison");
    else {
      const helper = supportClosure(keyOf(name), (path) => path === keyOf(name) ? source : input.readSupport(path))
        .find((path) => PLATFORM_COMPARISON.test(input.readSupport(path) ?? ""));
      if (helper) selected.set(name, `platform comparison via ${helper}`);
    }
  }
  for (const [name, why] of selected) {
    if (!files[keyOf(name)]) problems.push(`${keyOf(name)} (${why}) has no entry in .github/windows-test-coverage.json`);
  }
  // Reverse direction: every file an enforced Windows job runs must be classified too.
  for (const [name, refs] of references) {
    if (selected.has(name) || files[keyOf(name)]) continue;
    const where = [...new Set(refs.map(({ job, step }) => `${job} step "${step.name}"`))].join(", ");
    problems.push(`${keyOf(name)} runs in ${where} but has no entry in .github/windows-test-coverage.json`);
  }

  // Every case gated on real symlink capability must be selected on Windows by at
  // least one declared invocation (the checks below bind those to real commands).
  // This covers all test files, so a file without a manifest entry is not exempt.
  for (const [name, source] of input.tests) {
    // Only avoids parsing files that never spell the gate; the parsed facts decide.
    if (!source.includes(SYMLINK_GATE)) continue;
    const invocations = files[keyOf(name)]?.invocations ?? [];
    for (const title of declaredCases(source).symlinkGated) {
      const covered = invocations.some(({ filter }) => filter === "full" || filter.some((pattern) => new RegExp(pattern).test(title)));
      if (!covered) problems.push(`${keyOf(name)}: symlink capability-gated case ${JSON.stringify(title)} is not selected by any Windows invocation`);
    }
  }

  for (const [key, entry] of Object.entries(files)) {
    const match = /^tests\/([\w.-]+)\.test\.ts$/.exec(key);
    const name = match?.[1];
    const source = name === undefined ? undefined : input.tests.get(name);
    if (name === undefined || source === undefined) { problems.push(`${key}: manifest entry names no existing top-level test file`); continue; }
    if (!["a", "b", "c"].includes(entry.triage)) problems.push(`${key}: triage must be a, b, or c`);
    if (typeof entry.reason !== "string" || entry.reason.trim() === "") problems.push(`${key}: reason must be non-empty`);
    const invocations = entry.invocations ?? [];
    if (!selected.has(name) && !references.has(name)) problems.push(`${key}: stale entry; the file is neither selected nor run by a Windows job`);
    if (entry.triage === "a" && invocations.length === 0) problems.push(`${key}: class (a) needs at least one Windows invocation`);

    if (entry.via !== undefined) {
      const helperSource = input.readSupport(entry.via);
      if (helperSource === undefined || !PLATFORM_COMPARISON.test(helperSource)) problems.push(`${key}: via ${entry.via} no longer carries a Windows platform comparison`);
      else if (!supportClosure(key, (path) => path === key ? source : input.readSupport(path)).includes(entry.via)) problems.push(`${key}: via ${entry.via} is no longer imported`);
    }

    // Required native cases are bound to exact declared titles.
    const declared = declaredCases(source);
    const nativeCases = entry.nativeCases ?? [];
    if (nativeCases.length > 0 && invocations.length === 0) problems.push(`${key}: nativeCases require a Windows invocation`);
    for (const title of nativeCases) {
      if (!declared.titles.has(title)) problems.push(`${key}: required native case is not declared (absent or renamed): ${JSON.stringify(title)}`);
    }
    for (const title of declared.windowsOnly) {
      if (invocations.length === 0) problems.push(`${key}: declares Windows-only case ${JSON.stringify(title)} but has no Windows invocation`);
      else if (!nativeCases.includes(title)) problems.push(`${key}: Windows-only case ${JSON.stringify(title)} is not listed in nativeCases`);
    }

    // Each declared invocation must be satisfied by an enforced command.
    for (const invocation of invocations) {
      const job = jobs.get(invocation.job);
      if (!job) { problems.push(`${key}: invocation names unknown or unenforced Windows job ${invocation.job}`); continue; }
      const satisfied = (references.get(name) ?? []).some(({ job: jobKey, step, stepIndex, command }) => {
        if (jobKey !== invocation.job) return false;
        if (command.skipPatterns > 0 || command.only) return false;
        if (invocation.filter === "full") { if (command.namePatterns.length > 0) return false; }
        else {
          const want = [...invocation.filter].sort();
          const have = [...command.namePatterns].sort();
          if (want.length === 0 || JSON.stringify(want) !== JSON.stringify(have)) return false;
          if (!nativeCases.every((title) => want.some((pattern) => new RegExp(pattern).test(title)))) return false;
        }
        const env = { ...job.env, ...step.env };
        if (!Object.entries(invocation.env ?? {}).every(([variable, value]) => env[variable] === value)) return false;
        return (invocation.after ?? []).every((prerequisite) => {
          const id = typeof prerequisite === "string" ? prerequisite : prerequisite.id;
          const run = typeof prerequisite === "string" ? undefined : prerequisite.run;
          return job.steps.slice(0, stepIndex)
            .some((earlier) => earlier.id === id && enforced(earlier) && (run === undefined || earlier.run === run));
        });
      });
      if (!satisfied) problems.push(`${key}: no enforced ${invocation.job} command satisfies ${JSON.stringify(invocation)}`);
    }

    // Every Windows command that runs the file must match a declared invocation.
    for (const { job: jobKey, step, command } of references.get(name) ?? []) {
      const job = jobs.get(jobKey)!;
      const env = { ...job.env, ...step.env };
      const declaredHere = invocations.filter((invocation) => invocation.job === jobKey);
      const matches = declaredHere.some((invocation) => {
        if (command.skipPatterns > 0 || command.only) return false;
        const filterOk = invocation.filter === "full" ? command.namePatterns.length === 0
          : JSON.stringify([...invocation.filter].sort()) === JSON.stringify([...command.namePatterns].sort());
        return filterOk && Object.entries(invocation.env ?? {}).every(([variable, value]) => env[variable] === value);
      });
      if (!matches) problems.push(`${key}: ${jobKey} step "${step.name}" runs the file without a matching declared invocation`);
    }
  }
  return problems;
}

/** The real repository inputs, as read once for this file invocation. */
type InputSnapshot = {
  readonly ci: string;
  readonly alpha: string;
  readonly manifestText: string;
  readonly tests: ReadonlyMap<string, string>;
  readonly readSupport: (relativePath: string) => string | undefined;
};

let snapshot: InputSnapshot | undefined;

/**
 * Reads every repository input once. The Node test runner gives this file its own
 * process, so the snapshot cannot outlive the invocation, and nothing is written
 * to disk or cached between invocations.
 */
function captureSnapshot(): InputSnapshot {
  const testsDir = join(projectRoot, "tests");
  const tests = new Map<string, string>();
  for (const file of readdirSync(testsDir)) {
    if (file.endsWith(".test.ts")) tests.set(file.slice(0, -".test.ts".length), readFileSync(join(testsDir, file), "utf8"));
  }
  // Support modules are read at most once per path, and only through this
  // snapshot's own reader: a case that supplies other support text passes its own
  // `readSupport`, which never consults this map, so it cannot see a stale read.
  const support = new Map<string, string | undefined>();
  const readSupport = (relativePath: string): string | undefined => {
    if (!support.has(relativePath)) {
      const absolute = join(projectRoot, ...relativePath.split("/"));
      support.set(relativePath, existsSync(absolute) && statSync(absolute).isFile() ? readFileSync(absolute, "utf8") : undefined);
    }
    return support.get(relativePath);
  };
  return {
    ci: readFileSync(CI_PATH, "utf8"),
    alpha: readFileSync(ALPHA_PATH, "utf8"),
    manifestText: readFileSync(MANIFEST_PATH, "utf8"),
    tests,
    readSupport,
  };
}

/**
 * The repository inputs for one case, from the single read above. The view is
 * isolated: `ci`/`alpha` are immutable strings, `tests` is a fresh Map, and the
 * manifest is parsed afresh, so a case that mutates its input (a renamed case, a
 * commented-out declaration, a deleted manifest entry) changes only its own copy
 * and never the snapshot or another case's input.
 */
function baseInput(): CoverageInput {
  snapshot ??= captureSnapshot();
  return {
    ci: snapshot.ci,
    alpha: snapshot.alpha,
    manifest: JSON.parse(snapshot.manifestText) as Manifest,
    tests: new Map(snapshot.tests),
    readSupport: snapshot.readSupport,
  };
}

/** The inputs at `revision`, reading only what differs from `head` out of Git. */
function inputAt(revision: string, head: CoverageInput): ComparedInput {
  const git = (...args: string[]): string => execFileSync("git", ["-C", projectRoot, ...args],
    { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
  const base = git("rev-parse", "--verify", `${revision}^{commit}`).trim();
  const lines = (text: string): string[] => text.split("\0").filter((line) => line !== "");
  const changed = new Set(lines(git("diff", "--no-renames", "--name-only", "-z", base, "--", "tests", ".github")));
  const show = (path: string, same: string): string => changed.has(path) ? git("show", `${base}:${path}`) : same;
  const tests = new Map<string, string>();
  for (const path of lines(git("ls-tree", "--name-only", "-z", base, "tests/"))) {
    const name = /^tests\/([^/]+)\.test\.ts$/.exec(path)?.[1];
    if (name !== undefined) tests.set(name, show(path, head.tests.get(name) ?? ""));
  }
  return {
    ci: show(".github/workflows/ci.yml", head.ci),
    alpha: show(".github/workflows/session-host-alpha.yml", head.alpha),
    manifest: JSON.parse(show(".github/windows-test-coverage.json", JSON.stringify(head.manifest))) as Manifest,
    tests,
  };
}

/** Replace exactly one occurrence, so a mutation can never silently miss. */
function once(text: string, from: string, to: string): string {
  const normalized = lf(text);
  assert.equal(normalized.split(from).length - 1, 1, `mutation anchor must occur exactly once: ${from}`);
  return normalized.replace(from, to);
}

const expectProblem = (input: CoverageInput, file: string, what: string): void => {
  const problems = coverageProblems(input);
  assert.ok(problems.some((problem) => problem.includes(file)), `${what} must fail the contract for ${file}; got ${JSON.stringify(problems)}`);
};

// The exact Git checkpoint smoke command both enforced Windows jobs run, kept
// here so the mutation fixtures below anchor against the actual step. The
// three anchored parent-redirection titles stay byte-identical to the
// workflow flags and the manifest filters.
const GIT_CHECKPOINT_SMOKE_PATTERNS = [
  "native Windows Git checkpoint",
  "^nested untracked capture refuses an outside parent before its first stat$",
  "^nested untracked capture refuses a parent redirected outside after listing$",
  "^nested untracked capture detects persistent parent swap even when leaf identity is unchanged$",
];
const GIT_CHECKPOINT_SMOKE_RUN = `node --test ${GIT_CHECKPOINT_SMOKE_PATTERNS.map((pattern) => `--test-name-pattern="${pattern}"`).join(" ")} dist-test/tests/git-checkpoint.test.js`;

test("the Windows coverage manifest classifies every selected test file and matches the enforced Windows commands", () => {
  const input = baseInput();
  assert.equal(input.manifest.schema, 1, "manifest schema version");
  assert.deepEqual(coverageProblems(input), []);
});

const COVERAGE_BASE = process.env.WINDOWS_COVERAGE_BASE?.trim() ?? "";

test("every case this change adds or renames runs on Windows, and none stops running there", {
  skip: COVERAGE_BASE === "" ? "WINDOWS_COVERAGE_BASE names no commit to compare with" : false,
}, () => {
  const head = baseInput();
  assert.deepEqual(addedCaseProblems(inputAt(COVERAGE_BASE, head), head), []);
});

test("the Verify and Windows jobs compare a pull request with the base its tested merge was built on", () => {
  const { ci, alpha } = baseInput();
  const verify = parseSteps(jobBlocks(ci).get("verify") ?? []);
  const comparing = (steps: Step[]): Step | undefined =>
    steps.find(({ commands }) => commands.some(({ files }) => files.includes("ci-test-platform-manifest")));
  for (const step of [comparing(verify), comparing(parseSteps(jobBlocks(alpha).get("windows-acceptance") ?? []))]) {
    assert.ok(step !== undefined && step.condition === undefined && step.tolerated === undefined);
    assert.equal(step.env.WINDOWS_COVERAGE_BASE, "${{ github.event_name == 'pull_request' && 'HEAD^1' || '' }}");
  }
  assert.ok(verify.findIndex(({ run }) => run === "node scripts/release/pr-candidate.cjs") < verify.indexOf(comparing(verify)!),
    "the step that proves HEAD^1 is the pull request's base runs first");
  assert.match(lf(alpha), /uses: actions\/checkout@[^\n]*\n        with:\n(?:          [^\n]*\n)*?          fetch-depth: 2\n/, "the Windows checkout has HEAD^1");
});

test("a change that leaves a case out on Windows is refused, whatever the reason", () => {
  const head = baseInput();
  const file = "synthetic-added";
  const key = `tests/${file}.test.ts`;
  const old = 'test("old", () => {});';
  const anchor = "      - name: Reviewer CLI launch preparation (native cmd.exe, UNC, volume)\n";
  const at = (source: string | undefined, run?: string, triage?: Triage, env?: Record<string, string>): ComparedInput => ({
    ...head,
    tests: new Map(source === undefined ? [] : [[file, source]]),
    ci: run === undefined ? head.ci : once(head.ci, anchor, `      - name: Synthetic\n        run: ${run}\n${anchor}`),
    manifest: triage === undefined ? head.manifest
      : { ...head.manifest, files: { ...head.manifest.files, [key]: {
        triage, reason: "synthetic", ...(env === undefined ? {} : { invocations: [{ job: "ci.yml#windows-shell", filter: "full" as const, env }] }),
      } } },
  });
  const whole = `node --test dist-test/tests/${file}.test.js`;
  const only = (title: string): string => `node --test --test-name-pattern="^${title}$" dist-test/tests/${file}.test.js`;
  const added = `${old} test("new", () => {});`;
  const refused = (base: ComparedInput, next: ComparedInput, ...reasons: RegExp[]): void => {
    const problems = addedCaseProblems(base, next);
    assert.equal(problems.length, reasons.length, JSON.stringify(problems));
    reasons.forEach((reason, index) => assert.match(problems[index]!, reason));
  };

  refused(at(old), at(old)); // a gap from before is not this change's
  refused(at(old), at(added), /"new" is new/);
  refused(at(undefined), at(old), /"old" is new/);
  refused(at(old), at('test("renamed", () => {});'), /"renamed" is new/);
  refused(at(old), at(added, whole));
  refused(at(old), at(added, only("new")));
  refused(at(old), at(added, only("old")), /"new" is new/);
  refused(at(old), at(added, whole.replace("--test ", "--test --test-skip-pattern=new ")), /"new" is new/);

  refused(at(old), at(`${old} for (const x of xs) test(\`new \${x}\`, () => {});`), /whole file/);
  refused(at(old), at(`${old} for (const x of xs) test(\`new \${x}\`, () => {});`, only("new")), /whole file/);
  refused(at(old), at(`${old} for (const x of xs) test(\`new \${x}\`, () => {});`, whole));

  refused(at(old, whole), at(old), /"old" no longer runs/);
  refused(at(added, whole), at(added, only("new")), /"old" no longer runs/);
  refused(at(old, whole), at(undefined)); // a deleted case has nothing to run

  // A table row is a case too, and so is a call to a function that forwards its title.
  const table = (rows: string): string => `const ROWS = [${rows}]; for (const row of ROWS) test(row, () => {});`;
  refused(at(table("1")), at(table("1")));
  refused(at(table("1")), at(table("1, 2")), /whole file/);
  refused(at(table("1")), at(table("1, 2"), whole));
  refused(at(table('{ name: "a", want: 1 }')), at(table('{ name: "a", want: 2 }'))); // a corrected row is the same case
  refused(at(table('{ name: "a" }')), at(table('{ name: "b" }')), /whole file/);
  refused(at(table('"a", "b"')), at(table('"b"'))); // fewer rows, or another order, add no case
  refused(at(table('"a", "b"')), at(table('"b", "a"')));
  const staged = (stage: string): string => `for (const { kind, stage } of [{ kind: "a", stage: "one" }, { kind: "a", stage: "${stage}" }]) test(\`\${kind} \${stage}\`, () => {});`;
  refused(at(staged("two")), at(staged("three")), /whole file/);
  // Two tests with a table of the same name each read their own.
  const tables = (first: string, second: string): string => `test("one", () => { const rows = [${first}]; use(rows); });
    test("two", async (t) => { const rows = [${second}]; for (const row of rows) await t.test(row, () => {}); });`;
  refused(at(tables('"a"', '"a"')), at(tables('"a", "b"', '"a"')));
  refused(at(tables('"a"', '"a"')), at(tables('"a"', '"a", "b"')), /titled by row is new/);
  const keyed = (rows: string): string => `const ROWS = {${rows}}; for (const [name] of Object.entries(ROWS)) test(name, () => {});`;
  refused(at(keyed("a: 1")), at(keyed("a: 1, b: 2")), /whole file/);
  refused(at(keyed("a: 1")), at(keyed("a: 2")));
  // A property is not the constant that happens to share its name.
  const property = (value: number): string => `const clone = ${value}; for (const row of [{ clone: false }]) test(String(row), () => {});`;
  refused(at(property(1)), at(property(2)));
  const built = (rows: string): string => `const make = () => [${rows}]; for (const row of make().filter(Boolean)) test(row, () => {});`;
  refused(at(built("1")), at(built("1, 2")), /whole file/);
  const counted = (last: number): string => `for (let i = 0; i < ${last}; i += 1) test(String(i), () => {});`;
  refused(at(counted(1)), at(counted(2)), /whole file/);
  const constant = (title: string): string => `const TITLE = "${title}"; test(TITLE, () => {});`;
  refused(at(constant("old")), at(constant("new")), /"new" is new/);
  const wrapped = (options: string, calls: string): string => `function own(name, run) { test(name, ${options}, run); } ${calls}`;
  refused(at(wrapped("{}", "")), at(wrapped("{}", 'own("new", () => {});')), /"new" is new/);
  refused(at(wrapped("{}", ""), whole), at(wrapped("{}", 'own("new", () => {});'), whole));

  // A function named `test` that also forwards options leaves the skip to its caller.
  const windows = `process.platform === "${WIN_ID}"`;
  const harness = (call: string): string => `function test(name, optionsOrBody, maybeBody) {
    const options = typeof optionsOrBody === "function" ? {} : optionsOrBody;
    const body = typeof optionsOrBody === "function" ? optionsOrBody : maybeBody;
    return nodeTest(name, options, async (t) => body(t)); } ${call}`;
  const overloaded = (call: string): string => `function test(name, optionsOrBody, maybeBody) {
    const tracked = (t) => (maybeBody ?? optionsOrBody)(t);
    if (typeof optionsOrBody === "function") { void nodeTest(name, tracked); } else { void nodeTest(name, optionsOrBody as never, tracked); } } ${call}`;
  for (const own of [harness, overloaded]) {
    for (const call of ['test("new", () => {});', 'test("new", { timeout: 1 }, () => {});', 'test("new", body);']) {
      refused(at(own(""), whole), at(own(call), whole));
      refused(at(own("")), at(own(call)), /"new" is new/);
    }
    refused(at(own(""), whole), at(own(`test("new", { skip: ${windows} }, () => {});`), whole), /"new" skips on Windows/);
    refused(at(own(""), whole), at(own('test("new", { skip: !canRun() }, () => {});'), whole), /"new" skips on Windows/);
  }

  const skipping = [
    ...[windows, `${windows} ? "why" : false`, 'process.platform !== "darwin"', `POSIX ? false : "why"`, "true", "!canRun()",
      'process.env.OPT_IN === "1" ? false : "why"'].map((skip) => `test("old", { skip: ${skip} }, () => {});`),
    `const SHARED = { skip: ${windows} }; test("old", SHARED, () => {});`,
    `const SHARED = { skip: ${windows} }; test("old", { ...SHARED, timeout: 1 }, () => {});`,
    'test("old", imported, () => {});',
    'test.skip("old", () => {});', 'test.todo("old");',
    `const alias = (${windows} ? nodeTest.skip : nodeTest) as typeof nodeTest; alias("old", () => {});`,
    `describe("group", { skip: ${windows} }, () => { it("old", () => {}); });`,
    wrapped(`{ skip: ${windows} }`, 'own("old", () => {});'),
    `test("old", (t) => { if (${windows}) { t.skip("why"); return; } });`,
    `test("old", () => { if (${windows}) return; });`,
    `test("old", () => { if (${windows}) { note(); return; } });`,
    'test("old", (t) => { if (!agent) return t.skip("why"); });',
    wrapped("{}", `own("old", () => { if (${windows}) return; });`),
    'if (POSIX) { test("old", () => {}); }', `if (${windows}) {} else test("old", () => {});`, 'POSIX && test("old", () => {});',
    'if (canRun()) test("old", () => {});', 'const alias = POSIX ? test : () => {}; alias("old", () => {});',
  ].map((source) => `const POSIX = process.platform !== "${WIN_ID}"; ${source}`);
  for (const source of skipping) {
    refused(at(old, whole), at(source, whole), /"old" skips on Windows, or may/);
    refused(at("", whole), at(source, whole), /"old" skips on Windows, or may/);
    refused(at(source, whole), at(source, whole)); // a gap from before is not this change's
  }
  for (const source of [`test("old", { skip: process.platform !== "${WIN_ID}" }, () => {});`, 'test("old", { skip: false }, () => {});',
    `test("old", (t) => { if (process.platform !== "${WIN_ID}") { t.skip("why"); return; } });`,
    `test("old", () => { if (${windows}) { assert.ok(true); return; } });`,
    `test("old", () => { if (${windows}) return assert.rejects(refusal()); });`,
    // One title with a case for each system still runs on Windows.
    `${old} test("old", { skip: ${windows} }, () => {});`]) {
    refused(at(old, whole), at(source, whole));
    refused(at("", whole), at(source, whole));
  }
  const suites = (skip: string): string => `describe("one", () => { it("same", () => {}); }); describe("two", () => { it("same", { skip: ${skip} }, () => {}); });`;
  refused(at(suites("false"), whole), at(suites(windows), whole), /"same" skips on Windows/);

  // A subtest runs with its case, and may not skip either.
  const parent = (child: string): string => `test("old", async (t) => { ${child} });`;
  refused(at(parent(""), whole), at(parent('await t.test("child", () => {});'), whole));
  refused(at(parent("")), at(parent('await t.test("child", () => {});')), /"child" is new/);
  refused(at(parent(""), whole), at(parent(`await t.test("child", { skip: ${windows} }, () => {});`), whole), /"child" skips on Windows/);

  // An opt-in counts only once the declared Windows run sets it.
  const opted = 'test("old", { skip: process.env.OPT_IN === "1" ? false : "why" }, () => {});';
  refused(at("", whole), at(opted, whole, "a", { OPT_IN: "1" }));
  refused(at("", whole), at(opted, whole, "a", {}), /"old" skips on Windows, or may/);
  refused(at("", whole), at(opted, whole, "a", { OTHER: "1" }), /"old" skips on Windows, or may/);
  refused(at("", whole), at('test("old", { skip: !canRun() }, () => { use(process.env.OPT_IN); });', whole, "a", { OPT_IN: "1" }), /"old" skips on Windows, or may/);

  refused(at(old), { ...at(added), ci: once(head.ci, anchor,
    `      - name: Synthetic\n        continue-on-error: true\n        run: ${whole}\n${anchor}`) }, /"new" is new/);

  refused(at(old), at(old, undefined, "b"), /class \(b\) records a gap/);
  refused(at(old, undefined, "a"), at(old, undefined, "c"), /class \(c\) records a gap/);
  refused(at(old, undefined, "c"), at(old, undefined, "c"));
  refused(at(old, undefined, "b"), at(old, undefined, "c"), /class \(c\) records a gap/);
});

test("every class (a) file has a Windows invocation", () => {
  const { manifest } = baseInput();
  const entries = Object.values(manifest.files);
  assert.ok(entries.some((entry) => entry.triage === "a"), "class (a) entries exist");
  for (const [key, entry] of Object.entries(manifest.files)) {
    if (entry.triage === "a") assert.ok((entry.invocations ?? []).length > 0, `${key} is class (a) and must run on Windows`);
  }
});

test("a filter added to a full-file invocation fails although the file stays in the workflow", () => {
  const input = baseInput();
  const alpha = once(input.alpha,
    "run: node --test dist-test/tests/session-host-broker.test.js",
    "run: node --test --test-name-pattern=\"does-not-match\" dist-test/tests/session-host-broker.test.js");
  expectProblem({ ...input, alpha }, "tests/session-host-broker.test.ts", "an excluding filter on the broker step");
});

test("the standard scratch wrapper preserves the native test selection contract", () => {
  const input = baseInput();
  const step = "      - name: Windows Git checkpoint native smoke (Node 24)\n        run: ";
  const wrapped = `node scripts/test-scratch.cjs -- ${GIT_CHECKPOINT_SMOKE_RUN}`;
  const ci = once(input.ci, step + GIT_CHECKPOINT_SMOKE_RUN, step + wrapped);
  assert.deepEqual(coverageProblems({ ...input, ci }), []);
  for (const command of [
    wrapped.replace("scripts/test-scratch.cjs", "scripts/other-wrapper.cjs"),
    wrapped.replace("--test --test-name-pattern", "--test --test-only --test-name-pattern"),
  ]) {
    expectProblem({ ...input, ci: once(ci, step + wrapped, step + command) }, "tests/git-checkpoint.test.ts",
      "an unrecognized wrapper or narrowing selector");
  }
});

test("removing a declared opt-in fails although the file stays in the workflow", () => {
  const input = baseInput();
  const alpha = once(input.alpha,
    "        env:\n          PI_REVIEW_GATE_REQUIRE_WINDOWS_SESSION_HOST: \"1\"\n        run: node --test dist-test/tests/session-host-native-windows-console-probe.test.js",
    "        run: node --test dist-test/tests/session-host-native-windows-console-probe.test.js");
  expectProblem({ ...input, alpha }, "tests/session-host-native-windows-console-probe.test.ts", "removing the console-probe opt-in");
});

test("a skip pattern beside a matching positive filter fails", () => {
  const input = baseInput();
  const step = "      - name: Windows Git checkpoint native smoke (Node 24)\n        run: ";
  const skipped = GIT_CHECKPOINT_SMOKE_RUN.replace("--test ", '--test --test-skip-pattern="native Windows Git checkpoint" ');
  const ci = once(input.ci, step + GIT_CHECKPOINT_SMOKE_RUN, step + skipped);
  expectProblem({ ...input, ci }, "tests/git-checkpoint.test.ts", "a skip pattern on the Git checkpoint step");
});

test("renaming a required native case in source alone fails", () => {
  const input = baseInput();
  const tests = new Map(input.tests);
  const original = tests.get("session-host-payload-transport");
  assert.ok(original, "payload-transport source exists");
  tests.set("session-host-payload-transport", once(original,
    "test(\"rejects unsafe namespaces and non-regular replacements before reading\"",
    "test(\"rejects unsafe namespaces (renamed)\""));
  expectProblem({ ...input, tests }, "tests/session-host-payload-transport.test.ts", "renaming a required native case");
});

test("a new Windows-only case outside a declared filter fails", () => {
  const input = baseInput();
  const tests = new Map(input.tests);
  const original = tests.get("git-checkpoint");
  assert.ok(original, "git-checkpoint source exists");
  const added = `${lf(original)}\ntest("a new native case", { skip: process.platform !== "${WIN_ID}" }, () => {});\n`;
  tests.set("git-checkpoint", added);
  expectProblem({ ...input, tests }, "tests/git-checkpoint.test.ts", "an unlisted Windows-only case");
});

test("dropping a class (a) step or moving it behind a dispatch-only condition fails", () => {
  const input = baseInput();
  const removed = once(input.ci, "        run: node --test dist-test/tests/cli-launch-preparation.test.js\n", "        run: echo removed\n");
  expectProblem({ ...input, ci: removed }, "tests/cli-launch-preparation.test.ts", "removing the class (a) step");
  const gated = once(input.ci,
    "      - name: Reviewer CLI launch preparation (native cmd.exe, UNC, volume)\n",
    "      - name: Reviewer CLI launch preparation (native cmd.exe, UNC, volume)\n        if: github.event_name == 'workflow_dispatch'\n");
  expectProblem({ ...input, ci: gated }, "tests/cli-launch-preparation.test.ts", "a dispatch-only condition");
  const disabled = once(input.ci,
    "      - name: Reviewer CLI launch preparation (native cmd.exe, UNC, volume)\n",
    "      - name: Reviewer CLI launch preparation (native cmd.exe, UNC, volume)\n        if: false\n");
  expectProblem({ ...input, ci: disabled }, "tests/cli-launch-preparation.test.ts", "an explicit false step condition");
});

test("a job-level dispatch-only condition removes that job's coverage", () => {
  const input = baseInput();
  const ci = once(input.ci, "    name: Windows shell (Node 24)\n", "    name: Windows shell (Node 24)\n    if: github.event_name == 'workflow_dispatch'\n");
  expectProblem({ ...input, ci }, "tests/cli-launch-preparation.test.ts", "a dispatch-only windows-shell job");
  expectProblem({ ...input, ci }, "tests/background-shell-windows.test.ts", "a dispatch-only windows-shell job");
});

test("commenting out a required native case in source alone fails although its text remains", () => {
  const input = baseInput();
  const tests = new Map(input.tests);
  const original = lf(tests.get("background-shell-integration") ?? "");
  const title = "  it(\"tracks exact ShellStart call liveness until the job settles\"";
  const start = original.indexOf(title);
  assert.ok(start !== -1, "the required liveness declaration exists");
  const end = original.indexOf("\n  });\n", start);
  assert.ok(end !== -1, "the required liveness declaration closes");
  const closeAt = end + "\n  });".length;
  tests.set("background-shell-integration", `${original.slice(0, start)}/*${original.slice(start, closeAt)}*/${original.slice(closeAt)}`);
  expectProblem({ ...input, tests }, "tests/background-shell-integration.test.ts", "commenting out the required liveness case");
});

test("replacing a pinned prerequisite command with a no-op fails although its id and order remain", () => {
  const input = baseInput();
  const alpha = lf(input.alpha);
  const marker = "        id: live_authority_host_support\n        timeout-minutes: 2\n        run: >-\n          ";
  const at = alpha.indexOf(marker);
  assert.ok(at !== -1, "the host-support probe step exists");
  const lineEnd = alpha.indexOf("\n", at + marker.length);
  const mutated = `${alpha.slice(0, at + marker.length)}node -e "process.exit(0)"${alpha.slice(lineEnd)}`;
  expectProblem({ ...input, alpha: mutated }, "tests/pi-native-tools-live-authority.test.ts", "a no-op host-support probe");
});

test("a Windows-job file whose manifest entry is deleted fails although the workflow is unchanged", () => {
  const input = baseInput();
  const files = { ...input.manifest.files };
  assert.ok(files["tests/background-shell-jobs.test.ts"], "background-shell-jobs is classified today");
  delete files["tests/background-shell-jobs.test.ts"];
  expectProblem({ ...input, manifest: { ...input.manifest, files } }, "tests/background-shell-jobs.test.ts", "deleting a Windows-job file's entry");
});

test("an unclassified Windows-named test file fails", () => {
  const input = baseInput();
  const tests = new Map(input.tests);
  tests.set("synthetic-windows-drift", "test(\"x\", () => {});\n");
  expectProblem({ ...input, tests }, "tests/synthetic-windows-drift.test.ts", "an unclassified Windows-named file");
});

test("the declaration parser binds exact literal titles and skip-unless-Windows cases", () => {
  const source = [
    "test(\"plain case\", () => {});",
    `test("native case", { skip: process.platform !== "${WIN_ID}" }, async () => {});`,
    "it('quoted \\'single\\' case', () => {});",
    "const ok = /x/.test(\"not a declaration\");",
    "// test(\"commented out\", () => {});",
    "/* test(\"block commented\", () => {}); */",
  ].join("\n");
  const { titles, windowsOnly } = declaredCases(source);
  assert.deepEqual([...titles].sort(), ["native case", "plain case", "quoted 'single' case"]);
  assert.deepEqual(windowsOnly, ["native case"]);
});

test("a symlink capability-gated case that no Windows invocation selects fails although other titles match", () => {
  const key = "tests/synthetic-windows-symlink.test.ts";
  const source = [
    "test(\"first gated\", (t) => { if (!canCreateTestSymlink(t, \"file\")) return; });",
    "it(\"second gated\", { timeout: 1000 }, async (ctx) => { try { { const ok = canCreateTestSymlink(ctx, 'dir'); } } finally {} });",
    "nodeTest(\"third gated\", async function (t) { await cleanup(async () => { if (canCreateTestSymlink(t, \"file\")) {} }); });",
    "test(\"commented gate\", (t) => { /* canCreateTestSymlink(t, \"file\"); */ // canCreateTestSymlink(t, \"dir\")",
    "});",
    "test(\"quoted gate\", (t) => { t.diagnostic('canCreateTestSymlink(t, \"file\")'); });",
    "test(\"subtest gate\", async (t) => { await t.test(\"child\", (t) => { canCreateTestSymlink(t, \"file\"); }); });",
    "// test(\"commented case\", (t) => { canCreateTestSymlink(t, \"file\"); });",
  ].join("\n");
  assert.deepEqual(declaredCases(source).symlinkGated, ["first gated", "second gated", "third gated"]);

  // One declared invocation and one matching enforced step per filter.
  const problemsFor = (filters: Array<"full" | string[]>): string[] => {
    const input = baseInput();
    const anchor = "      - name: Reviewer CLI launch preparation (native cmd.exe, UNC, volume)\n";
    const steps = filters.map((filter, index) => {
      const flags = filter === "full" ? "" : filter.map((pattern) => `--test-name-pattern="${pattern}" `).join("");
      return `      - name: Synthetic symlink step ${index}\n        run: node --test ${flags}dist-test/tests/synthetic-windows-symlink.test.js\n`;
    });
    const entry: Entry = { triage: "a", reason: "synthetic", invocations: filters.map((filter) => ({ job: "ci.yml#windows-shell", filter })) };
    return coverageProblems({
      ...input,
      ci: once(input.ci, anchor, steps.join("") + anchor),
      manifest: { ...input.manifest, files: { ...input.manifest.files, [key]: entry } },
      tests: new Map(input.tests).set("synthetic-windows-symlink", source),
    }).filter((problem) => problem.startsWith(key));
  };
  const missing = (title: string): string => `${key}: symlink capability-gated case "${title}" is not selected by any Windows invocation`;

  assert.deepEqual(problemsFor([["^first gated$"], ["^third gated$"]]), [missing("second gated")]);
  assert.deepEqual(problemsFor([["^first gated$", "^second gated$"], ["^third gated$"]]), [], "separate invocations may share the gated cases");
  assert.deepEqual(problemsFor(["full"]), [], "a full-file invocation selects every gated case");

  // A gated file that nothing else selects still needs a manifest entry that runs it.
  const input = baseInput();
  const unlisted = coverageProblems({ ...input, tests: new Map(input.tests).set("synthetic-unlisted", source) })
    .filter((problem) => problem.startsWith("tests/synthetic-unlisted.test.ts"));
  assert.equal(unlisted.length, 3, JSON.stringify(unlisted));
});

test("a symlink gate in a distinctly named subtest context requires its top-level case on Windows", () => {
  const key = "tests/synthetic-nested-symlink.test.ts";
  const source = [
    "test(\"arrow parent\", async (t) => { await t.test(\"arrow child\", async (linkTest) => { if (!canCreateTestSymlink(linkTest, \"file\")) return; }); });",
    "test(\"function parent\", async (t) => { await t.test(\"function child\", { timeout: 1000 }, async function (sub) { canCreateTestSymlink(sub, \"dir\"); }); });",
    "test(\"shadowed context\", async (t) => { await t.test(\"child\", (t) => { canCreateTestSymlink(t, \"file\"); }); });",
    "test(\"foreign receiver\", async (t) => { await other.test(\"child\", (sub) => { canCreateTestSymlink(sub, \"file\"); }); });",
    "test(\"foreign method\", async (t) => { await t.other(\"child\", (sub) => { canCreateTestSymlink(sub, \"file\"); }); });",
    "test(\"foreign subject\", async (t) => { await t.test(\"child\", (sub) => { canCreateTestSymlink(other, \"file\"); }); });",
    "test(\"rebound receiver\", async (t) => { await run(async (t) => { await t.test(\"child\", (sub) => { canCreateTestSymlink(sub, \"file\"); }); }); });",
    "test(\"commented gate\", async (t) => { await t.test(\"child\", (sub) => { /* canCreateTestSymlink(sub, \"file\"); */ }); });",
  ].join("\n");
  assert.deepEqual(declaredCases(source).symlinkGated, ["arrow parent", "function parent"]);

  // Only the gate problems matter here; the synthetic invocation has no workflow step.
  const missingFor = (filter: string[]): string[] => {
    const input = baseInput();
    const entry: Entry = { triage: "a", reason: "synthetic", invocations: [{ job: "ci.yml#windows-shell", filter }] };
    return coverageProblems({
      ...input,
      manifest: { ...input.manifest, files: { ...input.manifest.files, [key]: entry } },
      tests: new Map(input.tests).set("synthetic-nested-symlink", source),
    }).filter((problem) => problem.startsWith(`${key}: symlink capability-gated case`));
  };
  const missing = (title: string): string => `${key}: symlink capability-gated case "${title}" is not selected by any Windows invocation`;
  assert.deepEqual(missingFor(["^arrow child$", "^function parent$"]), [missing("arrow parent")], "a subtest title does not select its parent");
  assert.deepEqual(missingFor(["^arrow parent$", "^function parent$"]), []);
});
