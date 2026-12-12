import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative } from "node:path";
import test from "node:test";
import ts from "typescript";
import { ensureIgnoredFixtureRoot } from "./helpers/ignored-fixture-root";

// Focused contract tests for .github/workflows/session-host-alpha.yml — the
// separate fail-closed Windows alpha runtime matrix. Like ci-workflow.test.ts,
// these pin the invariants CI correctness depends on with targeted structural
// assertions (no YAML parser dependency): read-only triggers on every enforced
// path, immutable action pins matching ci.yml, finite bounds, fresh exclusive
// runner-temp roots without cleanup, the opt-in fail-closed Main acceptance,
// and explicit focused test selection instead of the broad suite glob.
// Synthetic helper fixtures are allocated under the ignored own-root
// node_modules subtree with explicit names and retained: no default-temp
// allocation and no recursive cleanup of entries this test cannot positively
// identify as its own.

const projectRoot = join(dirname(__dirname), "..");
const alphaPath = join(projectRoot, ".github", "workflows", "session-host-alpha.yml");
const ciPath = join(projectRoot, ".github", "workflows", "ci.yml");

/**
 * Read a checked-in workflow or source file as LF text. A Windows checkout with
 * `core.autocrlf` yields CRLF working files; the contracts below pin the
 * committed LF content, so only the line terminator is normalized here.
 */
function readText(path: string): string {
  return readFileSync(path, "utf8").replace(/\r\n/g, "\n");
}

function readAlpha(): string {
  return readText(alphaPath);
}

function readCi(): string {
  return readText(ciPath);
}

/** Pinned `owner/repo@<sha>` references appearing in a workflow source. */
function pinnedActions(source: string): Set<string> {
  return new Set([...source.matchAll(/uses: (\S+@[0-9a-f]{40})/g)].map((match) => match[1]));
}

/** The body of the top-level `on:` block. */
function onBlock(source: string): string {
  const lines = source.split("\n");
  const start = lines.findIndex((line) => line === "on:");
  assert.ok(start !== -1, "expected an on: block");
  const body: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (line.trim() === "") { body.push(line); continue; }
    if (line.length - line.trimStart().length <= 0) break;
    body.push(line);
  }
  return body.join("\n");
}

/** The body of the single acceptance job block. */
function jobBlock(source: string): string {
  const lines = source.split("\n");
  const start = lines.findIndex((line) => line === "  windows-acceptance:");
  assert.ok(start !== -1, "expected the windows-acceptance job");
  const body: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (line.trim() === "") { body.push(line); continue; }
    if (line.length - line.trimStart().length <= 2) break;
    body.push(line);
  }
  return body.join("\n");
}

/** The body of the named step: from its entry to the next step entry of any kind. */
function stepOf(job: string, name: string): string {
  const marker = `      - name: ${name}`;
  const start = job.indexOf(marker);
  assert.ok(start !== -1, `expected the named step ${name}`);
  const after = job.slice(start + 1);
  const nextStep = after.search(/^      - /m);
  return nextStep === -1 ? after : after.slice(0, nextStep);
}

/** Full-line YAML comments removed, so prose never trips a negative assertion. */
function withoutComments(source: string): string {
  return source.split("\n").filter((line) => !line.trimStart().startsWith("#")).join("\n");
}

type TestDeclaration = { callee: string; title: string | undefined; options: string | undefined; arity: number; topLevel: boolean };

/**
 * Every node:test-style declaration in a source, read through the TypeScript
 * parser so a commented-out or quoted copy never counts: the callee spelling
 * (`test`, `test.skip`, `it`, `describe`, ...), the literal title if any, the
 * options argument's source text, its argument count, and whether it is a
 * top-level statement.
 */
function testDeclarations(source: string): TestDeclaration[] {
  const file = ts.createSourceFile("declarations.test.ts", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const found: TestDeclaration[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const base = ts.isIdentifier(callee) ? callee
        : ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) ? callee.expression : undefined;
      if (base !== undefined && ["test", "it", "describe"].includes(base.text)) {
        const [title, options] = node.arguments;
        found.push({
          callee: callee.getText(file),
          title: title !== undefined && ts.isStringLiteralLike(title) ? title.text : undefined,
          options: options?.getText(file),
          arity: node.arguments.length,
          topLevel: ts.isExpressionStatement(node.parent) && ts.isSourceFile(node.parent.parent),
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

const LAUNCHER_STEP = "Real source launcher acceptance (cmd and direct PowerShell, opt-in, fail-closed)";
/** Each real source-launcher leg's own test file, keyed by its fixed leg name. */
const LAUNCHER_LEG_FILES: ReadonlyArray<readonly [leg: string, file: string]> = [
  ["cmd", "session-host-launcher-windows-acceptance-cmd"],
  ["direct-ps", "session-host-launcher-windows-acceptance-direct-ps"],
];
const LAUNCHER_PORTABLE_FILE = "session-host-launcher-windows-acceptance";
/** Both cold legs first, each in its own Node process, then the portable file; at most two at once. */
const LAUNCHER_COMMAND = [
  "node", "--test", "--test-concurrency=2",
  ...[...LAUNCHER_LEG_FILES.map(([, file]) => file), LAUNCHER_PORTABLE_FILE].map((file) => `dist-test/tests/${file}.test.js`),
];

/**
 * The whitespace-split tokens of a step's folded `run: >-` command, or
 * undefined unless it folds into ONE command line. YAML keeps the line breaks
 * around a more-indented or blank line in a folded scalar, so every command
 * line must sit at exactly the ten-space block indent with no blank line.
 */
function foldedRun(step: string): string[] | undefined {
  const lines = step.split("\n");
  const at = lines.findIndex((line) => line === "        run: >-");
  if (at === -1) return undefined;
  const block: string[] = [];
  for (const line of lines.slice(at + 1)) {
    if (line.trim() !== "" && !line.startsWith(" ".repeat(9))) break;
    block.push(line);
  }
  while (block.length > 0 && block[block.length - 1]!.trim() === "") block.pop();
  if (block.length === 0 || !block.every((line) => /^ {10}\S/.test(line))) return undefined;
  return block.join(" ").trim().split(/\s+/);
}

/** Every executable call to `name` in a TypeScript source; comments and strings never count. */
function sourceCalls(source: string, name: string): Array<{ call: ts.CallExpression; topLevel: boolean }> {
  const file = ts.createSourceFile("source.ts", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const calls: Array<{ call: ts.CallExpression; topLevel: boolean }> = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === name) {
      calls.push({ call: node, topLevel: ts.isExpressionStatement(node.parent) && node.parent.parent === file });
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return calls;
}

/** The one test call executed directly by the shared registration function. */
function sharedLauncherCase(source: string): ts.CallExpression | undefined {
  const calls = sourceCalls(source, "test");
  if (calls.length !== 1) return undefined;
  const call = calls[0]!.call;
  const statement = call.parent;
  if (!ts.isExpressionStatement(statement) || !ts.isBlock(statement.parent)) return undefined;
  const body = statement.parent;
  const owner = body.parent;
  return ts.isFunctionDeclaration(owner) && owner.name?.text === "registerWindowsSourceLauncherLeg"
    && owner.body === body && body.statements.length === 1 ? call : undefined;
}

/**
 * The leg each executable `registerWindowsSourceLauncherLeg` call registers:
 * its literal leg when it is a top-level statement with one string literal,
 * otherwise a marker that can never equal a leg name.
 */
function launcherLegRegistrations(source: string): string[] {
  return sourceCalls(source, "registerWindowsSourceLauncherLeg").map(({ call, topLevel }) => {
    const [leg, ...extra] = call.arguments;
    return topLevel && leg !== undefined && extra.length === 0 && ts.isStringLiteral(leg) ? leg.text : "<not a fixed top-level leg>";
  });
}

/** Declared `test(...)` titles in source order, duplicates kept; a non-literal title is a marker. */
function declaredTestTitles(source: string): string[] {
  return sourceCalls(source, "test").map(({ call, topLevel }) => {
    const title = call.arguments[0];
    return topLevel && title !== undefined && ts.isStringLiteral(title) ? title.text : "<not a literal top-level case>";
  });
}

/** The portable source-launcher cases, each registered exactly once, in order. */
const LAUNCHER_PORTABLE_TITLES = [
  "source-launcher acceptance bounds are finite and fit the whole-file budget",
  "launcher New ownership witness rejects the welcome header, a stale footer, and a partial native border",
  "launcher owner draft witness rejects a fresh header over a stale native pane and altered drafts",
  "launcher frame-wait diagnostics carry bounded exit and journal evidence, never terminal content",
  "launcher native journal wait observes a durable session_start whose notification was dropped",
  "launcher native journal wait keeps its unchanged 30-second deadline and fabricates no readiness",
  "launcher native journal wait keeps the leg abort fences verbatim",
  "launcher native journal wait diagnostics are bounded counts that never carry journal content",
  "launcher failure cleanup reserves every step inside the original budget",
  "launcher failure cleanup charges every step against one elapsed deadline",
  "launcher ConPTY reader settlement is bounded and keeps the observed-outer-exit guard",
  "launcher restoration witnesses reject corrupted options, unrestored raw mode, and provider drift",
  "leg deadline blocks further input and observer creation after cancellation",
  "leg deadline cancels a pending guarded wait",
  "launcher frame-wait diagnostics never include terminal content",
  "retained launcher-stage proof is bound to the current prepared-stage producer",
  "retained launcher-stage proof admits only one complete current stage",
];

type MatrixRow = { label: string; version: string };

/**
 * Parse the acceptance job's explicit `strategy.matrix.include:` rows into
 * label/pin pairs. The stable per-major check-identity contract requires each
 * row to pair one bare Node major (`node-major`, the value the check name
 * renders and therefore the qualified caller context too) with that line's exact
 * `node-version` pin (the value setup-node installs and logs), so raising a
 * line's patch or minor floor changes only the pin.
 */
function matrixRows(job: string): MatrixRow[] {
  const lines = job.split("\n");
  const matrixAt = lines.findIndex((line) => line === "      matrix:");
  assert.ok(matrixAt !== -1, "the acceptance job must declare a strategy.matrix block");
  const includeAt = lines.findIndex((line, index) => index > matrixAt && line === "        include:");
  assert.ok(includeAt !== -1,
    "the matrix must declare explicit include: rows pairing each stable check-name label with its exact pinned runtime");
  const rows: MatrixRow[] = [];
  for (const line of lines.slice(includeAt + 1)) {
    if (line.trim() === "" || line.trimStart().startsWith("#")) continue;
    if (line.length - line.trimStart().length < 10) break;
    const row = /^(\s*)- node-major: (\S+)$/.exec(line);
    if (row) {
      rows.push({ label: row[2], version: "" });
      continue;
    }
    const pin = /^(\s*)node-version: (\S+)$/.exec(line);
    assert.ok(pin && rows.length > 0, `unexpected line inside the matrix include rows: ${line}`);
    assert.ok(rows[rows.length - 1].version === "", `a matrix row may pin node-version exactly once: ${line}`);
    rows[rows.length - 1].version = pin[2];
  }
  assert.ok(rows.length > 0, "the matrix must declare at least one include row");
  for (const row of rows) {
    assert.ok(row.version !== "", "every matrix row must pair a node-major label with a node-version pin");
  }
  return rows;
}

/**
 * Enforce the stable per-major check identity on parsed matrix rows: exactly the
 * expected leg per supported major in order, each label a bare major, each pin
 * an exact `major.minor.patch` of that same major, and no duplicated, collapsed,
 * or missing leg. Applied to the real workflow and to deliberately mutated
 * sources, so the contract cannot pass vacuously.
 */
function assertMatrixIdentity(rows: MatrixRow[], expected: MatrixRow[], what: string): void {
  assert.deepEqual(rows, expected,
    `${what} must pair each stable major label with its exact pinned runtime, with no collapsed, missing, duplicated, or reordered leg`);
  assert.equal(new Set(rows.map((row) => row.label)).size, rows.length,
    `${what} labels must stay distinct: two rows sharing a label collapse two required contexts into one`);
  assert.equal(new Set(rows.map((row) => row.version)).size, rows.length,
    `${what} runtime pins must stay distinct: one leg per supported line`);
  for (const row of rows) {
    assert.match(row.label, /^\d+$/,
      `${what} labels must be a bare Node major, never a pinned patch version that renames the required context on every floor bump`);
    assert.match(row.version, /^\d+\.\d+\.\d+$/,
      `${what} runtime pins must stay exact major.minor.patch security floors, never a floating line`);
    assert.equal(row.version.split(".")[0], row.label,
      `${what} labels must name the major of the runtime they pin`);
  }
}

/** The two native alpha legs at the exact patched Node 22 and Node 24 floors. */
const ALPHA_ROWS: MatrixRow[] = [
  { label: "22", version: "22.23.5" },
  { label: "24", version: "24.22.3" },
];

/**
 * Every real `if:` condition line outside full-line comments, with its
 * indentation. Job keys sit at indent 4 and step keys at indent 8, so this
 * distinguishes a conditional job from a conditional step.
 */
function conditions(source: string): Array<{ indent: number; text: string }> {
  return [...withoutComments(source).matchAll(/^([ ]*)if: (.+)$/gm)].map((match) => ({
    indent: match[1].length,
    text: match[2].trim(),
  }));
}

test("alpha workflow is reusable-call plus manual dispatch only, with no independent automatic trigger", () => {
  const source = readAlpha();
  const on = onBlock(source);
  assert.match(on, /^  workflow_call:$/m,
    "ci.yml must be able to call this matrix as a reusable workflow");
  assert.match(on, /^  workflow_dispatch:$/m,
    "the targeted single-commit host run must stay available");
  // Removing the independent pull_request/push triggers is what keeps the
  // automatic Windows matrix running exactly once per CI run (through ci.yml)
  // instead of twice. Nothing here may quietly re-add an automatic path.
  assert.doesNotMatch(on, /^  pull_request:/m,
    "an independent pull_request trigger would run a second automatic Windows matrix beside the ci.yml caller");
  assert.doesNotMatch(on, /^  push:/m,
    "an independent push trigger would duplicate the main-push matrix the ci.yml caller already provides");
  assert.doesNotMatch(source, /pull_request_target|workflow_run|schedule:/,
    "no alternate trigger path may reach the alpha matrix");
  // The reusable entry point takes one optional string input (the release
  // target ci.yml forwards) and no secrets: the matrix reads only the event's
  // own read-only token.
  assert.doesNotMatch(on, /^\s+secrets:/m, "no callable secret surface");
  const call = on.slice(on.indexOf("  workflow_call:\n") + "  workflow_call:\n".length, on.indexOf("  workflow_dispatch:"));
  assert.equal(withoutComments(call).replace(/\s+$/, ""), [
    "    inputs:",
    "      target_sha:",
    "        description: Exact full commit SHA of a reused release verification; empty for ordinary CI.",
    "        required: false",
    "        type: string",
    "        default: ''",
  ].join("\n"), "the only call input is the optional release target, defaulting to empty (ordinary CI)");
  assert.equal(withoutComments(on.slice(on.indexOf("  workflow_dispatch:"))).trim(), "workflow_dispatch:",
    "the targeted dispatch declares no inputs, so it can never select a release target");
  assert.equal((source.match(/^on:$/gm) ?? []).length, 1, "exactly one on: block");
});

test("alpha workflow keeps least-privilege read-only permissions", () => {
  const source = readAlpha();
  assert.match(source, /^permissions:\n  contents: read$/m, "the root permission must stay read-only");
  assert.equal((source.match(/^permissions:/gm) ?? []).length, 1,
    "no job may carry its own permissions block");
  assert.doesNotMatch(source, /contents:\s*write|packages:|id-token|deployments|secrets:\s*inherit/,
    "no write-scoped permission or inherited secret is allowed");
});

function alphaConcurrency(source: string): string {
  return source.slice(source.indexOf("concurrency:"), source.indexOf("\njobs:"));
}

function groupLine(concurrency: string): string {
  const match = concurrency.match(/^  group: (.+)$/m);
  assert.ok(match, "expected a concurrency group line");
  return match[1];
}

test("alpha concurrency namespace is a fixed prefix that can never collide with ci.yml and never cancels another run", () => {
  const source = readAlpha();
  const concurrency = alphaConcurrency(source);
  assert.equal(groupLine(concurrency),
    "session-host-alpha-${{ inputs.target_sha && format('release-{0}-{1}', inputs.target_sha, github.run_id) || format('{0}-{1}', github.event_name, github.event.pull_request.number || github.sha) }}",
    "ordinary groups keep the event separator and the PR-number/SHA key, and a reused release call takes its own per-run slot, all under a fixed literal prefix");
  // `github.workflow` is the CALLER's name inside a reusable workflow, so
  // interpolating it here would namespace this group by whoever called it and
  // could put the matrix in ci.yml's own namespace.
  assert.doesNotMatch(concurrency, /github\.workflow/,
    "a called workflow inherits the caller's github.workflow: the group prefix must stay a fixed literal so the matrix can never land in the caller's pending slot");
  assert.equal(groupLine(concurrency).split("-")[0], "session",
    "the fixed prefix keeps its own namespace");
  assert.match(concurrency, /^  cancel-in-progress: false$/m,
    "a called or dispatched matrix run must never cancel the caller's run, another PR head's run, or a main-push publication run");
  assert.doesNotMatch(source, /cancel-in-progress: *(true|\$\{)/,
    "no conditional or unconditional cancellation may return to this workflow");
  assert.doesNotMatch(concurrency, /github\.head_ref/, "grouping by head branch name lets same-named fork branches cancel each other's runs");

  // Disjoint namespaces: the alpha prefix can never equal ci.yml's prefix for
  // any event/key combination, so the two workflows never share a pending slot.
  const ciConcurrency = readCi().slice(readCi().indexOf("concurrency:"), readCi().indexOf("\njobs:"));
  const ciPrefix = groupLine(ciConcurrency).slice(0, groupLine(ciConcurrency).indexOf("${{"));
  const alphaPrefix = groupLine(concurrency).slice(0, groupLine(concurrency).indexOf("${{"));
  assert.notEqual(alphaPrefix, ciPrefix, "the matrix and CI must not share a concurrency namespace");
  assert.ok(ciPrefix.startsWith("ci-") && alphaPrefix.startsWith("session-host-alpha-"),
    `unexpected concurrency prefixes: ci=${ciPrefix} alpha=${alphaPrefix}`);
  // ci.yml keeps the PR-only cancellation that supersedes a stale PR head
  // (which tears down that head's matrix legs as children of the caller run).
  assert.match(ciConcurrency, /cancel-in-progress: \$\{\{ github\.event_name == 'pull_request' \}\}/,
    "PR-head supersession must stay where it cannot cancel another workflow's run: in the caller");
});

test("every alpha action is pinned to an immutable commit SHA matching ci.yml", () => {
  const source = readAlpha();
  const uses = [...source.matchAll(/uses: (\S+?@([0-9a-f]{40}))(?:\s+#\s*(\S+))?/g)]
    .map((match) => [match[1], match[3] ?? ""] as const);
  assert.ok(uses.length >= 2, "expected pinned checkout and setup-node");
  for (const [reference, comment] of uses) {
    assert.match(reference, /^[^@]+@[0-9a-f]{40}$/, `not an immutable SHA pin: ${reference}`);
    assert.match(comment, /^v\d/, `missing human version comment for ${reference}`);
  }
  const alphaPins = pinnedActions(source);
  const ciPins = pinnedActions(readCi());
  for (const reference of alphaPins) {
    assert.ok(ciPins.has(reference), `${reference} must match a SHA pinned in ci.yml`);
  }
  const ciCheckout = [...ciPins].find((pin) => pin.startsWith("actions/checkout@"));
  const ciSetupNode = [...ciPins].find((pin) => pin.startsWith("actions/setup-node@"));
  assert.ok(ciCheckout && alphaPins.has(ciCheckout), "checkout must use the exact ci.yml pin");
  assert.ok(ciSetupNode && alphaPins.has(ciSetupNode), "setup-node must use the exact ci.yml pin");
  assert.doesNotMatch(source, /uses: \S+@v\d/, "no floating version tags are allowed");
});

test("alpha matrix runs windows-latest on both supported Node lines", () => {
  const job = jobBlock(readAlpha());
  assert.match(job, /runs-on: windows-latest/, "the acceptance needs a genuinely native Windows runner");
  assertMatrixIdentity(matrixRows(job), ALPHA_ROWS, "the two native alpha legs");
  assert.match(job, /^          node-version: \$\{\{ matrix\.node-version \}\}$/m,
    "setup-node must install each row's exact pinned runtime, not the label's major");
  assert.match(job, /fail-fast: false/);
});

test("the alpha identity contract rejects mismatched, collapsed, or missing legs", () => {
  const source = readAlpha();
  const check = (text: string) => assertMatrixIdentity(matrixRows(jobBlock(text)), ALPHA_ROWS, "the two native alpha legs");
  const reject = (mutated: string, why: string) => {
    assert.notEqual(mutated, source, `the ${why} mutation must actually change the workflow text`);
    assert.throws(() => check(mutated), `the alpha identity contract must reject ${why}`);
  };

  check(source);
  reject(source.replace("          - node-major: 24\n            node-version: 24.22.3",
    "          - node-major: 24\n            node-version: 22.23.5"),
  "a stable label pinned to another major's runtime");
  reject(source.replace("          - node-major: 24\n            node-version: 24.22.3\n", ""),
    "a dropped major that removes one native leg and its required context");
  reject(source.replace("          - node-major: 22\n            node-version: 22.23.5",
    "          - node-major: 22\n            node-version: 22"),
  "a floating Node 22 line in place of the exact pinned floor");
  reject(source.replace("          - node-major: 22\n            node-version: 22.23.5",
    "          - node-major: 22.23.5\n            node-version: 22.23.5"),
  "a patch-level label that renames the required context on the next floor bump");
});

test("alpha runtime is bounded by independent job and step timeouts", () => {
  const source = readAlpha();
  const job = jobBlock(source);
  const jobCap = job.match(/^    timeout-minutes: (\d+)\s*$/m);
  assert.ok(jobCap, "the acceptance job must carry an active, job-scoped cap");
  assert.ok(Number(jobCap![1]) <= 60,
    "the job cap must accommodate two cold real wrapper builds, the direct Main lane, and the bounded issue 776 native steps while staying finite");
  const mainStep = stepOf(job, "Real public Windows ConPTY Main acceptance (opt-in, fail-closed)");
  const stepCap = mainStep.match(/^        timeout-minutes: (\d+)\s*$/m);
  assert.ok(stepCap, "the opt-in Main acceptance step must carry its own active cap");
  assert.ok(Number(stepCap![1]) <= 10, "the Main acceptance step cap must stay below the job budget");
  const launcherStep = stepOf(job, "Real source launcher acceptance (cmd and direct PowerShell, opt-in, fail-closed)");
  const launcherCap = launcherStep.match(/^        timeout-minutes: (\d+)\s*$/m);
  assert.ok(launcherCap, "the real source launcher acceptance step must carry its own active cap");
  assert.ok(Number(launcherCap![1]) <= 20, "the source launcher step cap must stay below the job budget");
  assert.doesNotMatch(source, /continue-on-error/, "no step may tolerate failure: missing prerequisites fail loudly");
});

test("alpha workflow publishes nothing and merges nothing", () => {
  const source = readAlpha();
  assert.doesNotMatch(source, /gh (release|pr merge|workflow run|repo deploy)/,
    "the alpha matrix must not publish, merge, or trigger other workflows");
  assert.doesNotMatch(source, /workflows:\s*write/, "no workflow write grant");
});

test("alpha job runs on every enforced trigger path with no hidden skip", () => {
  const source = readAlpha();
  // A conditional job could take the whole matrix out of the enforced
  // dependency set, and any second conditional step could hide a missing
  // prerequisite behind a skip. The single permitted step condition is the
  // launcher acceptance gate pinned by its own contract test below, which can
  // only run the launcher more often than before, never vacuously.
  assert.doesNotMatch(withoutComments(source), /^ {2,6}if:/m,
    "no job may carry a condition: a conditional matrix job could be skipped out of the enforced dependency set");
  assert.equal(conditions(source).length, 1,
    "no job or step condition may skip an enforced trigger path or a missing prerequisite, except the single launcher acceptance gate");
  assert.equal(conditions(source)[0].indent, 8,
    "the one permitted condition must be a step condition, never a job condition");
});

test("launcher acceptance collects its own outcome after a Main failure without masking it", () => {
  const source = readAlpha();
  const job = jobBlock(source);
  const exportStep = stepOf(job, "Export pinned Pi runtime and staged candidate pins");
  const exportId = exportStep.match(/^        id: ([a-z][a-z0-9_]*)\s*$/m)?.[1];
  assert.ok(exportId,
    "the final prerequisite export step must carry a stable id for the launcher gate to anchor on");

  const launcherStep = stepOf(job, "Real source launcher acceptance (cmd and direct PowerShell, opt-in, fail-closed)");
  const gate = conditions(launcherStep)[0];
  assert.ok(gate, "the launcher acceptance step must carry the one narrow prerequisite gate");
  assert.equal(gate.indent, 8, "the gate must be a step condition, not a job condition");
  assert.equal(gate.text, `\${{ !cancelled() && steps.${exportId}.outcome == 'success' }}`,
    "the gate must stay exactly a non-cancelled run plus the anchor step's own success: no always(), failure(), !success(), or disjunction may start the launcher without its prerequisites");

  // The anchor is the last unconditional provisioning/compile/pin-export step:
  // it can only report success when every step ahead of it succeeded, so a
  // missing prerequisite keeps the launcher from starting an unusable case and
  // that prerequisite failure still fails the job.
  const anchorIndex = job.indexOf("      - name: Export pinned Pi runtime and staged candidate pins");
  const launcherIndex = job.indexOf("      - name: Real source launcher acceptance (cmd and direct PowerShell, opt-in, fail-closed)");
  assert.ok(anchorIndex !== -1 && launcherIndex > anchorIndex,
    "the gated launcher step must stay after its anchor step");
  for (const prerequisite of [
    "Install dependencies",
    "Create fresh exclusive runner-temp child roots",
    "Install pinned Pi UI runtime (fresh runner-temp root)",
    "Compile candidate extension into fresh scratch (never live dist)",
    "Copy packaged scripts into fresh candidate (bounded copier)",
    "Create fresh complete source fixture (bounded copier, no dist or node_modules)",
    "Verify the Python 3 prerequisite for real DDGS provisioning",
    "Compile test bundle (direct tsc, no clean)",
  ]) {
    const index = job.indexOf(`      - name: ${prerequisite}`);
    assert.ok(index !== -1 && index < anchorIndex,
      `${prerequisite} must stay ahead of the gate anchor, so its failure keeps the launcher from starting`);
    assert.equal(conditions(stepOf(job, prerequisite)).length, 0,
      `${prerequisite} must stay unconditional: a conditional prerequisite could report success while missing`);
  }

  // Independent outcome collection, never failure masking: the direct Main
  // acceptance keeps running unconditionally and nothing tolerates its failure.
  const mainStep = stepOf(job, "Real public Windows ConPTY Main acceptance (opt-in, fail-closed)");
  assert.equal(conditions(mainStep).length, 0,
    "the direct Main acceptance must stay unconditional so its failure still fails the step, the job, and the check");
  assert.equal(conditions(exportStep).length, 0, "the gate anchor step must stay unconditional");
  assert.doesNotMatch(withoutComments(source), /\bcontinue-on-error\b|always\(\)|!success\(\)|\bfailure\(\)/,
    "no tolerated-failure or unconditional-run construct may turn a failed Main or launcher leg green");

  // The gate changes only when the step runs: its command, cap, and fail-closed
  // opt-in stay exactly as they were.
  assert.match(launcherStep, /^        timeout-minutes: 20\s*$/m,
    "the launcher step cap must stay unchanged by the gate");
  assert.match(launcherStep, /PI_REVIEW_GATE_REQUIRE_WINDOWS_SESSION_HOST: "1"/,
    "the launcher step must keep its fail-closed opt-in under the gate");
  assert.deepEqual(foldedRun(launcherStep), LAUNCHER_COMMAND,
    "the gate never changes the launcher step command: the two per-leg files, then the portable file, at most two at once");
  // Negative controls: a more-indented or blank line would split the folded
  // scalar into several PowerShell lines, so it must fail the command pin.
  const cmdLine = "          dist-test/tests/session-host-launcher-windows-acceptance-cmd.test.js\n";
  assert.equal(launcherStep.split(cmdLine).length - 1, 1, "the cmd leg file sits on its own command line");
  assert.equal(foldedRun(launcherStep.replace(cmdLine, `  ${cmdLine}`)), undefined,
    "a more-indented command line must fail the launcher command pin");
  assert.equal(foldedRun(launcherStep.replace(cmdLine, `\n${cmdLine}`)), undefined,
    "a blank line inside the command must fail the launcher command pin");
});

test("alpha roots are fresh exclusive runner-temp children, never cleaned or replaced", () => {
  const source = readAlpha();
  assert.match(source, /node scripts\/ci\/session-host-windows-acceptance\.cjs create-root \$env:RUNNER_TEMP/,
    "the alpha roots must be allocated as unique fresh children of RUNNER_TEMP by the acceptance helper");
  assert.doesNotMatch(source, /CreateTempSubdirectory/,
    "the .NET CreateTempSubdirectory string overload takes a name prefix, not a parent path; do not regress to it");
  assert.match(source, /if \(\[string\]::IsNullOrEmpty\(\$alpha\) -or -not \[System\.IO\.Path\]::IsPathRooted\(\$alpha\)\) \{ throw/,
    "a missing or non-absolute allocation must fail the step, not fall back to a relative path");
  assert.doesNotMatch(source, /Remove-Item[\s\S]{0,80}-Recurse|rm -rf/,
    "no recursive cleanup or existing-tree replacement is allowed");
});

const ACCEPTANCE_HELPER = join(projectRoot, "scripts", "ci", "session-host-windows-acceptance.cjs");

// Explicitly named synthetic fixture root under the ignored own-root
// node_modules subtree. The backing chain is validated without following
// links, each invocation allocates a fresh exclusive parent, and everything
// created below it is retained: no default temp allocation, no recursive
// deletion, no cleanup at all.
const FIXTURE_REL_PATH = "node_modules/.prg-alpha-workflow-fixtures";

function fixtureRoot(): string {
  return ensureIgnoredFixtureRoot(projectRoot, FIXTURE_REL_PATH);
}

function allocateRoot(parent: string): string {
  return execFileSync(process.execPath, [ACCEPTANCE_HELPER, "create-root", parent], { encoding: "utf8" }).trim();
}

test("create-root allocates distinct exclusive children under the supplied parent", () => {
  // A fresh exclusive parent per invocation: O_EXCL mkdtemp cannot be
  // prepopulated, so no sentinel or child can pre-exist.
  const parent = allocateRoot(fixtureRoot());
  const preExisting = join(parent, "pre-existing.txt");
  writeFileSync(preExisting, "keep", { flag: "wx" });
  const first = allocateRoot(parent);
  const second = allocateRoot(parent);
  assert.notEqual(first, second, "each allocation must be a distinct fresh root");
  for (const root of [first, second]) {
    assert.ok(isAbsolute(root), "the allocated root must be absolute");
    const rel = relative(parent, root);
    assert.match(rel, new RegExp(`^session-host-alpha-[A-Za-z0-9]+$`),
      "the root must be a direct child of the supplied parent");
    assert.ok(lstatSync(root).isDirectory(), "the allocated root must be a real directory");
  }
  assert.equal(readFileSync(preExisting, "utf8"), "keep", "existing parent content must survive untouched");
  assert.ok(readdirSync(parent).includes("pre-existing.txt"), "the parent keeps its pre-existing entries");
  assert.ok(existsSync(first) && existsSync(second),
    "allocated fixture roots are retained under the ignored own-root subtree, never cleaned up");
});

test("create-root fails closed when the parent is missing", () => {
  const missing = join(fixtureRoot(), "missing-parent");
  assert.throws(() => allocateRoot(missing), /cannot stat parent directory/,
    "a missing parent must fail the allocation, not create it implicitly");
});

test("fixture allocation refuses a prepopulated symlink without modifying it or its target", () => {
  // The link and its target live inside a fresh validated fixture parent so
  // a pre-existing node_modules redirect cannot move these writes.
  const parent = allocateRoot(fixtureRoot());
  const linkPath = join(parent, "backing-link");
  const linkRelPath = relative(projectRoot, linkPath).replaceAll("\\", "/");
  const target = join(parent, "target");
  // Plant (and retain) a symlink where a fixture backing component would be.
  mkdirSync(target);
  writeFileSync(join(target, "sentinel.txt"), "keep", { flag: "wx" });
  symlinkSync(target, linkPath, "junction");
  const before = lstatSync(linkPath, { bigint: true });
  assert.throws(() => ensureIgnoredFixtureRoot(projectRoot, linkRelPath),
    /refusing symlinked or non-directory fixture backing path/,
    "a symlinked backing component must fail closed instead of redirecting creation");
  const after = lstatSync(linkPath, { bigint: true });
  assert.equal(after.dev, before.dev, "the planted link must remain in place");
  assert.equal(after.ino, before.ino, "the planted link must remain in place");
  assert.equal(readFileSync(join(target, "sentinel.txt"), "utf8"), "keep",
    "the link target must survive untouched");
});

test("fixture allocation rejects a replaced backing ancestor without cleanup or sentinel modification", () => {
  // A fresh exclusive ancestor per invocation keeps the test re-runnable on
  // top of retained fixtures.
  const ancestorRoot = allocateRoot(ensureIgnoredFixtureRoot(projectRoot, "node_modules/.prg-alpha-ancestor"));
  writeFileSync(join(ancestorRoot, "sentinel.txt"), "keep", { flag: "wx" });
  const relPath = relative(projectRoot, join(ancestorRoot, "a")).replaceAll("\\", "/");
  // Replace the validated ancestor with a different real directory while the
  // helper creates the next component; the receipt chain must reject it.
  const fsReal = require("node:fs") as typeof import("node:fs");
  const realMkdirSync = fsReal.mkdirSync;
  fsReal.mkdirSync = ((p: string) => {
    if (p === join(ancestorRoot, "a")) {
      renameSync(ancestorRoot, `${ancestorRoot}-moved`);
      realMkdirSync(ancestorRoot);
    }
    return realMkdirSync(p);
  }) as typeof realMkdirSync;
  try {
    assert.throws(() => ensureIgnoredFixtureRoot(projectRoot, relPath),
      /fixture backing directory was replaced/,
      "a replaced backing ancestor must fail closed instead of being followed");
  } finally {
    fsReal.mkdirSync = realMkdirSync;
  }
  assert.equal(readFileSync(join(`${ancestorRoot}-moved`, "sentinel.txt"), "utf8"), "keep",
    "the sentinel in the moved original must survive untouched");
  assert.ok(existsSync(ancestorRoot), "the replacing directory must be retained, not cleaned up");
});

test("alpha installs the locked Pi UI runtime with real exit propagation", () => {
  const job = jobBlock(readAlpha());
  const install = stepOf(job, "Install pinned Pi UI runtime (fresh runner-temp root)");
  assert.match(install, /Copy-Item scripts\/ci\/pi-ui-runtime\/package\.json, scripts\/ci\/pi-ui-runtime\/package-lock\.json/,
    "the native install must use the canonical locked manifest");
  assert.match(install, /npm ci --ignore-scripts --no-audit --no-fund/,
    "the runtime install must be a lockfile-exact ci with no lifecycle scripts");
  assert.match(install, /if \(\$LASTEXITCODE -ne 0\) \{ exit \$LASTEXITCODE \}/,
    "the npm ci exit code must propagate for real");
  const manifest = JSON.parse(readFileSync(join(projectRoot, "scripts", "ci", "pi-ui-runtime", "package.json"), "utf8")) as {
    dependencies?: Record<string, string>;
  };
  assert.equal(manifest.dependencies?.["@earendil-works/pi-coding-agent"], "1.10.0",
    "the UI runtime must be pinned to exact Pi 1.10.0 in the canonical manifest");
  const lock = JSON.parse(readFileSync(join(projectRoot, "scripts", "ci", "pi-ui-runtime", "package-lock.json"), "utf8")) as {
    packages?: Record<string, { version?: string }>;
  };
  assert.equal(lock.packages?.["node_modules/@earendil-works/pi-coding-agent"]?.version, "1.10.0",
    "the lock must freeze exact Pi 1.10.0, not a drifted version");
});

test("alpha root dependency install is lockfile-exact, script-free, and bounded", () => {
  const job = jobBlock(readAlpha());
  const install = stepOf(job, "Install dependencies");
  assert.match(install, /^        timeout-minutes: \d+\s*$/m,
    "the root install must carry its own active step cap");
  assert.match(install, /npm ci --ignore-scripts/,
    "the root install must be lockfile-exact with no lifecycle scripts");
  assert.match(install, /if \(\$LASTEXITCODE -ne 0\) \{ exit \$LASTEXITCODE \}/,
    "the npm ci exit code must propagate for real");
});

test("alpha check name is stable without claiming configured branch settings", () => {
  const source = readAlpha();
  assert.doesNotMatch(source, /do not rename without updating branch settings|no required-check branch setting is configured today/i,
    "the workflow must not guess externally configured branch-protection state");
  assert.match(source, /workflow does not configure branch protection/,
    "the check-name comment describes this workflow's bounded authority, not external settings");
  assert.match(source, /name: Windows session host alpha \(Node \$\{\{ matrix\.node-major \}\}\)/,
    "both matrix instances retain the stable check-name contract, named from the per-major label rather than the pinned version");
  assert.doesNotMatch(source, /^ {4}name: [^\n]*\d+\.\d+\.\d+/m,
    "no emitted check name may embed a pinned version: every floor bump would rename the qualified required context");
});

test("alpha exports the pinned agent, canonical JS CLI, and staged candidate entry", () => {
  const job = jobBlock(readAlpha());
  const exportStep = stepOf(job, "Export pinned Pi runtime and staged candidate pins");
  assert.match(exportStep, /Join-Path \$env:PRG_ALPHA_PI_RUNTIME "node_modules\\@earendil-works\\pi-coding-agent"/,
    "the installed agent root must be the locked package directory");
  assert.match(exportStep, /Join-Path \$agent "dist\\bundle\\cli\.js"/,
    "the CLI pin must be the installed package's canonical readable JS entry");
  assert.match(exportStep, /PI_REVIEW_GATE_INSTALLED_AGENT=\$agent/,
    "the harness must receive the explicit installed agent root");
  assert.match(exportStep, /PI_REVIEW_GATE_INSTALLED_PI_BIN=\$cli/,
    "the harness must receive the canonical CLI pin");
  assert.match(exportStep, /PI_REVIEW_GATE_EXPECT_PI_VERSION=1\.10\.0/,
    "the acceptance must assert exact Pi 1.10.0");
  assert.match(exportStep, /Join-Path \$env:PRG_ALPHA_CANDIDATE "dist\\src\\index\.js"/,
    "the candidate entry must be the staged scratch build");
  assert.match(exportStep, /PI_REVIEW_GATE_CANDIDATE_ENTRY=\$entry/,
    "the harness must receive the staged candidate entry");
});

test("alpha stages the candidate in fresh scratch without live dist or dependency links", () => {
  const job = jobBlock(readAlpha());
  const compile = stepOf(job, "Compile candidate extension into fresh scratch (never live dist)");
  assert.match(compile, /npx tsc -p tsconfig\.json --outDir "\$env:PRG_ALPHA_CANDIDATE\\dist"/,
    "the candidate must be compiled into the fresh runner-temp scratch root");
  const scripts = stepOf(job, "Copy packaged scripts into fresh candidate (bounded copier)");
  assert.match(scripts, /node scripts\/ci\/session-host-windows-acceptance\.cjs copy-scripts scripts "\$env:PRG_ALPHA_CANDIDATE\\scripts"/,
    "the packaged scripts must be copied by the bounded copier");
  assert.ok(existsSync(join(projectRoot, "scripts", "ci", "session-host-windows-acceptance.cjs")),
    "the bounded copier must exist in the repository");
  const source = readAlpha();
  assert.doesNotMatch(source, /ln -sfn|SymbolicLink/,
    "no node_modules or scripts symlink may stand in for the staged candidate tree");
});

test("alpha compiles tests directly and runs only explicit focused test files", () => {
  const job = jobBlock(readAlpha());
  const build = stepOf(job, "Compile test bundle (direct tsc, no clean)");
  assert.match(build, /npx tsc -p tsconfig\.test\.json/,
    "the test bundle must compile directly from tsconfig.test.json");
  assert.doesNotMatch(build, /clean:test|build:test/, "no clean step may precede the direct compile");

  const components = stepOf(job, "Named-pipe broker/reporter/protocol component tests");
  assert.match(components, /node --test dist-test\/tests\/session-host-broker\.test\.js dist-test\/tests\/session-host-reporter\.test\.js/,
    "the named-pipe broker and reporter component tests must run as explicit compiled files");
  const helper = stepOf(job, "Pure Windows helper-contract tests");
  assert.match(helper, /node --test dist-test\/tests\/session-host-native-windows-helper-contract\.test\.js/,
    "the pure Windows helper-contract test must run as an explicit compiled file");

  const mainStep = stepOf(job, "Real public Windows ConPTY Main acceptance (opt-in, fail-closed)");
  assert.match(mainStep, /node --test dist-test\/tests\/session-host-native-windows-main\.test\.js/,
    "the opt-in real Main/ConPTY test must run as an explicit compiled file");
  assert.match(mainStep, /dist-test\/tests\/session-host-native-windows-network\.test\.js/,
    "the same-harness Network storage companion runs in the same opt-in Main step");
  assert.match(mainStep, /dist-test\/tests\/session-host-native-windows-conpty-reader\.test\.js/,
    "the generic owned-ConPTY reader-settlement regression runs in that same existing opt-in step, under the same unchanged check name");
  assert.match(mainStep, /PI_REVIEW_GATE_REQUIRE_WINDOWS_SESSION_HOST: "1"/,
    "missing Pi/ConPTY/PowerShell prerequisites must hard-fail, never skip");

  const launcherStep = stepOf(job, LAUNCHER_STEP);
  assert.deepEqual(foldedRun(launcherStep), LAUNCHER_COMMAND,
    "the real source launcher acceptance runs each cold leg file in its own Node process, at most two at once, plus the portable file");
  for (const file of LAUNCHER_COMMAND.filter((token) => token.startsWith("dist-test/"))) {
    assert.equal(job.split(file).length - 1, 1, `${file} is selected exactly once`);
  }
  assert.match(launcherStep, /PI_REVIEW_GATE_REQUIRE_WINDOWS_SESSION_HOST: "1"/,
    "the launcher acceptance must hard-fail on missing Windows prerequisites, never skip");

  // #935: the four real Windows relay cases run one fixed case per file, then
  // the original file's two portable relay-child cases; up to four files
  // overlap, each in its own Node process.
  const relayStep = stepOf(job, "Real Windows native MCP broker-to-relay bootstrap acceptance");
  const relayPrefix = "session-host-native-mcp-windows-relay";
  const relayNative: ReadonlyArray<readonly [file: string, title: string]> = [
    [`${relayPrefix}-claude-bootstrap-windows-native`, "real Windows: production ACL staging, the broker's named pipe, and a subprocess relay serve one authenticated list and call, once"],
    [`${relayPrefix}-codex-held-ready-windows-native`, "#911 real Windows: a held first broker ready keeps the protected startup catalog session; nothing is dispatched before ready, then exactly one call"],
    [`${relayPrefix}-codex-capacity-windows-native`, "#911 real Windows: with all 16 authenticated Codex slots held, capacity is temporary and evicts nobody; one freed slot serves the same relay session exactly one call"],
    [`${relayPrefix}-codex-fail-closed-windows-native`, "#911 real Windows: bad credentials, a first-open protocol violation, and a withdrawn startup catalog fail closed with nothing dispatched"],
  ];
  const relayPortable = [
    { title: "portable: the relay child wrapper withholds secret-bearing output and reports only allowlisted closed codes", options: "{ timeout: 60_000 }" },
    { title: "portable: relay child teardown settles a graceful exit, and terminates a child blocked in a synchronous helper as a tree", options: "{ timeout: 120_000 }" },
  ];
  const relayFiles = [...relayNative.map(([file]) => file), relayPrefix];
  const relayCommand = relayStep.match(/^        run: >-\n((?:          .+\n?)+)/m)?.[1]?.trim().split(/\s+/);
  assert.deepEqual(relayCommand, ["node", "--test", "--test-concurrency=4", ...relayFiles.map((file) => `dist-test/tests/${file}.test.js`)],
    "the four real Windows relay files run first, then the portable file, at most four files at once");
  for (const file of relayFiles) {
    assert.equal(job.split(`dist-test/tests/${file}.test.js`).length - 1, 1, `${file} is selected exactly once`);
  }
  assert.deepEqual(readdirSync(join(projectRoot, "tests")).filter((file) => file.startsWith(`${relayPrefix}-`) && file.endsWith(".test.ts")).sort(),
    relayNative.map(([file]) => `${file}.test.ts`).sort(), "every relay case file is one of the selected native files");
  assert.match(relayStep, /^        timeout-minutes: 15\s*$/m, "the relay acceptance step keeps its own finite cap");
  assert.equal(conditions(relayStep).length, 0, "the relay acceptance step must not become conditionally skippable");
  // Each real case keeps its own 5-minute bound, inside the step cap, so one
  // hang cannot consume the step; its skip off Windows is never evidence.
  const relaySupport = readText(join(projectRoot, "tests", `${relayPrefix}-native-support.ts`));
  assert.match(relaySupport, /^const IS_WINDOWS = process\.platform === "win32";$/m);
  assert.match(relaySupport, /^const TEST_TIMEOUT_MS = 5 \* 60_000;$/m, "each real Windows relay case keeps its 5-minute timeout");
  assert.match(relaySupport, /^export const native = \{\n  skip: IS_WINDOWS\n    \? false\n    : "real Windows ACL, named-pipe, and subprocess relay acceptance requires a Windows host; a POSIX skip is not Windows evidence",\n  timeout: TEST_TIMEOUT_MS,\n\};$/m,
    "the native case options keep their skip reason and per-case timeout");
  // Every selected file imports the support module, so a declaration there
  // would register in each of those processes.
  assert.deepEqual(testDeclarations(relaySupport), [], "relay support must not register tests");
  // Exact declarations, read as real call expressions: each native file holds
  // only its one case with the native options, the original file holds only
  // the two portable cases with their own timeouts, and the manifest maps
  // each native file to exactly its case.
  const relayDeclarations = (file: string): Array<{ title: string | undefined; options: string | undefined }> => {
    const declarations = testDeclarations(readText(join(projectRoot, "tests", `${file}.test.ts`)));
    for (const declaration of declarations) {
      assert.ok(declaration.callee === "test" && declaration.topLevel && declaration.arity === 3,
        `${file}: only plain top-level test(title, options, body) declarations`);
    }
    return declarations.map(({ title, options }) => ({ title, options }));
  };
  const manifest = JSON.parse(readText(join(projectRoot, ".github", "windows-test-coverage.json"))) as {
    files: Record<string, { nativeCases?: string[]; invocations?: unknown[] }>;
  };
  for (const [file, title] of relayNative) {
    assert.deepEqual(relayDeclarations(file), [{ title, options: "native" }], `${file} declares exactly its one real Windows case`);
    assert.deepEqual(manifest.files[`tests/${file}.test.ts`]?.nativeCases, [title], `${file}: the manifest maps exactly that case`);
    assert.deepEqual(manifest.files[`tests/${file}.test.ts`]?.invocations,
      [{ job: "session-host-alpha.yml#windows-acceptance", filter: "full" }], `${file}: one unfiltered alpha invocation`);
  }
  assert.deepEqual(relayDeclarations(relayPrefix), relayPortable, "the original file keeps exactly the two portable cases");
  assert.equal(manifest.files[`tests/${relayPrefix}.test.ts`]?.nativeCases, undefined, "the portable file maps no native case");
  // Each of the six relay registrations is declared exactly once in the suite.
  const relayTitles = [...relayNative.map(([, title]) => title), ...relayPortable.map(({ title }) => title)];
  const relayTitleCounts = new Map(relayTitles.map((title) => [title, 0]));
  for (const file of readdirSync(join(projectRoot, "tests")).filter((candidate) => candidate.endsWith(".test.ts"))) {
    const source = readText(join(projectRoot, "tests", file));
    if (!relayTitles.some((title) => source.includes(title))) continue;
    for (const { title } of testDeclarations(source)) {
      if (title !== undefined && relayTitleCounts.has(title)) relayTitleCounts.set(title, relayTitleCounts.get(title)! + 1);
    }
  }
  assert.deepEqual([...relayTitleCounts.values()], relayTitles.map(() => 1), "each relay registration is declared exactly once");

  const reviewLaneStep = stepOf(job, "Native automatic review lane (named-pipe relay, Codex shim, coordinator)");
  const reviewSuites = [
    ...["hook", "hook-launch-prep", "coordinator", "lane", "lane-owner", "tool-classifier"].map((suite) => `session-host-native-review-${suite}`),
    "native-tool-evidence",
    "session-host-native-codex-tui-relay",
    "session-host-native-codex-owned-composite",
    "session-host-native-codex-root-item-evidence",
  ];
  const reviewCommand = reviewLaneStep.match(/^        run: >-\n((?:          .+\n?)+)/m)?.[1]?.trim().split(/\s+/);
  const reviewFiles = reviewSuites.map((suite) => `dist-test/tests/${suite}.test.js`);
  assert.deepEqual(reviewCommand, ["node", "--test", "--test-concurrency=4", ...reviewFiles]);
  for (const file of reviewFiles) {
    assert.equal(job.split(file).length - 1, 1, `${file} is selected exactly once`);
  }
  assert.match(reviewLaneStep, /^        timeout-minutes: \d+\s*$/m, "the review lane step keeps its own finite cap");
  assert.equal(conditions(reviewLaneStep).length, 0, "the review lane step must not become conditionally skippable");

  // #912 route-store shards: every native shard on disk is selected exactly
  // once in the one unconditional storage step, and the retired single file
  // is never selected again.
  const testFiles = readdirSync(join(projectRoot, "tests")).sort();
  for (const { name, prefix, count, timeout, portable } of [
    { name: "Native Windows Claude private route storage", prefix: "session-host-native-claude-attach-routing-store", count: 7, timeout: 900000, portable: false },
    { name: "Windows Claude relays read exact protected routes", prefix: "session-host-native-claude-attach-route-windows-relay", count: 5, timeout: 300000, portable: true },
  ]) {
    const step = stepOf(job, name);
    const nativeShards = testFiles.filter((file) => file.startsWith(`${prefix}-`) && file.endsWith("-windows-native.test.ts"));
    assert.equal(nativeShards.length, count, `${name}: all native shards are present`);
    const files = [...nativeShards, ...(portable ? [`${prefix}.test.ts`] : [])]
      .map((file) => `dist-test/tests/${file.slice(0, -".ts".length)}.js`);
    const command = step.match(/^        run: >-\n((?:          .+\n?)+)/m)?.[1]?.trim().split(/\s+/);
    assert.deepEqual(command, ["node", "--test", "--test-concurrency=4", `--test-timeout=${timeout}`, ...files], name);
    for (const file of files) {
      assert.equal(job.split(file).length - 1, 1, `${file} is selected exactly once`);
    }
    assert.ok(!job.includes(`dist-test/tests/${prefix}-windows-native.test.js`), `${name}: the retired monolith is not selected`);
    assert.match(step, /^        timeout-minutes: 20\s*$/m, `${name}: keep the 20-minute cap`);
    assert.equal(conditions(step).length, 0, `${name}: no conditional skip`);
  }

  const source = readAlpha();
  assert.doesNotMatch(source, /dist-test\/tests\/\*\.test\.js/,
    "the alpha matrix must stay focused; the broad suite glob belongs to ordinary CI");
  for (const line of source.split("\n").filter((candidate) => candidate.includes("run:"))) {
    assert.doesNotMatch(line, /npm (?:run )?test(?![\w:-])/, `unsafe test command: ${line.trim()}`);
    assert.doesNotMatch(line, /npm run build(?![\w:-])/, "CI must not rebuild live dist");
  }
});

test("native launch-prep evidence runs after its prerequisites and before independent acceptance", () => {
  const job = jobBlock(readAlpha());
  const preparation = "Native MCP and observer launch-prep (Windows ACL artifacts)";
  const step = stepOf(job, preparation);
  assert.ok(job.indexOf("Export pinned Pi runtime and staged candidate pins") < job.indexOf(preparation));
  assert.ok(job.indexOf(preparation) < job.indexOf("Named-pipe broker/reporter/protocol component tests"));
  assert.ok(job.indexOf(preparation) < job.indexOf("Real public Windows ConPTY Main acceptance (opt-in, fail-closed)"));
  assert.equal(conditions(step).length, 0, "native launch-prep evidence is never conditionally skipped");
  assert.doesNotMatch(step, /continue-on-error/, "a launch-prep failure still fails the job");
});

test("alpha stages a fresh complete source fixture without dist or node_modules", () => {
  const source = readAlpha();
  const job = jobBlock(source);
  assert.match(source, /PRG_ALPHA_SOURCE_FIXTURE=/, "the alpha must allocate and export a fresh source fixture root");
  assert.match(source, /PI_REVIEW_GATE_LAUNCHER_SOURCE_ROOT=\$env:PRG_ALPHA_SOURCE_FIXTURE/,
    "the launcher acceptance must receive the fresh source fixture root explicitly");
  const copy = stepOf(job, "Create fresh complete source fixture (bounded copier, no dist or node_modules)");
  assert.match(copy, /node scripts\/ci\/session-host-windows-acceptance\.cjs copy-source \. "\$env:PRG_ALPHA_SOURCE_FIXTURE"/,
    "the fresh complete source fixture must come from the bounded copy-source copier");
  assert.match(copy, /if \(\$LASTEXITCODE -ne 0\) \{ exit \$LASTEXITCODE \}/,
    "the copier exit code must propagate for real");
  assert.doesNotMatch(copy, /Remove-Item|copy-scripts[\s\S]{0,40}source/,
    "the source fixture is never cleaned or replaced");
  const prereq = stepOf(job, "Verify the Python 3 prerequisite for real DDGS provisioning");
  assert.match(prereq, /Get-Command python\.exe -CommandType Application/, "the real DDGS prerequisite must be an actual Python application");
  assert.match(prereq, /sys\.version_info >= \(3, 9\)/, "the Python prerequisite must be bounded to 3.9+");
  assert.match(prereq, /PI_REVIEW_GATE_LAUNCHER_PYTHON=\$python/, "the pinned interpreter must be exported for the launcher environment");
  assert.doesNotMatch(source, /ddgs==|npm install[\s\S]{0,40}ddgs/i,
    "no DDGS stub or pre-provisioned dependency may replace the real launcher setup");
});

test("alpha launcher acceptance exercises both real source wrappers with required Windows failures", () => {
  const source = readAlpha();
  const helper = readText(join(projectRoot, "tests", "helpers", "session-host-native-windows-launcher.ts"));
  assert.match(helper, /LAUNCHER_LEGS = \["cmd", "direct-ps"\] as const/,
    "both the .cmd and direct PowerShell wrappers are exercised");
  assert.match(helper, /"\/d", "\/s", "\/c", cmdEntry/, "the .cmd leg must go through trusted cmd.exe /d /s /c");
  assert.match(helper, /"-File", psEntry/, "the direct leg must go through trusted PowerShell -File");
  assert.match(helper, /LAUNCHER_EXPECT_PI_VERSION = "1\.10\.0"/, "the launcher lane pins exact Pi 1.10.0");
  assert.match(helper, /LAUNCHER_PTY_VERSION = "1\.2\.0-beta\.15"/, "the lane pins the exact public node-pty version");
  assert.match(helper, /assertShellSafeArguments/, "unverifiable shell quoting must fail loud instead of being faked");

  // The real leg case lives once in the shared non-test helper; each per-leg
  // test file registers it exactly once for its fixed leg.
  const legSource = readText(join(projectRoot, "tests", "helpers", "session-host-launcher-windows-acceptance-leg.ts"));
  assert.match(legSource, /^export function registerWindowsSourceLauncherLeg\(leg: LauncherLegName\): void \{$/m,
    "the shared leg case registers exactly one named leg per call");
  const registration = sharedLauncherCase(legSource);
  assert.ok(registration, "calling the shared helper must register exactly one real leg case unconditionally");
  const caseSource = registration.getText();
  assert.equal(sharedLauncherCase(legSource.replace(caseSource, (text) => `if (false)\n  ${text}`)), undefined,
    "a disabled native test registration must not satisfy the inventory");
  assert.match(caseSource,
    /^test\(`real Windows source launcher \(\$\{leg\}\) stages, builds, runs a native Pi child, and restores`, \{\n    timeout: LAUNCHER_LEG_DEADLINE_MS,\n/,
    "the real leg case keeps its exact title and its enforced 9-minute test deadline");
  assert.match(legSource, /^const optIn = process\.env\[LAUNCHER_REQUIRE_ENV\] === "1";$/m,
    "the opt-in is read from the same fail-closed environment variable");
  assert.match(caseSource,
    /skip: optIn \? false : `\$\{LAUNCHER_REQUIRE_ENV\}=1 is required; this is not Windows host proof`/,
    "without the opt-in env the lane must skip and say it is not Windows host proof");
  assert.match(caseSource, /resolveLauncherRuntime\(\)/, "the opted-in lane must resolve its pinned runtime before any harness work");
  assert.match(caseSource, /new LegDeadline\(LAUNCHER_BODY_DEADLINE_MS, testSignal\)/,
    "the leg must carry an explicit enforced deadline linked to the test signal, with cleanup reserved");
  assert.match(caseSource, /driver\.deadline\.assertOpen\("exit observer creation"\)/,
    "observer creation must be blocked after cancellation");
  assert.match(caseSource, /await driver\.settleSubscriptions\(\);\n\s*deadline\.dispose\(\);/,
    "subscriptions must always settle in finally even on a cancelled leg");
  assert.doesNotMatch(legSource, /\bconcurrency\s*:/, "the leg case never runs concurrently inside its file");

  // Full inventory: across every top-level test file, each shipped leg is
  // registered exactly once, from its own per-leg file and nowhere else.
  const testsDir = join(projectRoot, "tests");
  const registrations: Array<[file: string, leg: string]> = [];
  for (const name of readdirSync(testsDir).filter((entry) => entry.endsWith(".test.ts")).sort()) {
    const text = readText(join(testsDir, name));
    // A call must name the function, so files without the name hold none.
    if (!text.includes("registerWindowsSourceLauncherLeg")) continue;
    for (const leg of launcherLegRegistrations(text)) registrations.push([name.slice(0, -".test.ts".length), leg]);
  }
  assert.deepEqual(registrations, LAUNCHER_LEG_FILES.map(([leg, file]) => [file, leg]),
    "each real wrapper leg is registered exactly once, by an executable top-level call with its fixed literal leg, in its own test file");
  for (const [leg, file] of LAUNCHER_LEG_FILES) {
    const wrapper = readText(join(testsDir, `${file}.test.ts`));
    assert.doesNotMatch(wrapper, /\bconcurrency\s*:/, `${file} adds no in-file concurrency`);
    for (const runner of ["test", "it", "describe", "suite"]) {
      assert.equal(sourceCalls(wrapper, runner).length, 0, `${file} stays a thin wrapper: no ${runner}() of its own`);
    }
    // Negative controls: a commented-out or duplicated registration never
    // satisfies the inventory.
    const call = `registerWindowsSourceLauncherLeg(${JSON.stringify(leg)});`;
    assert.equal(wrapper.split(call).length - 1, 1, `${file} carries its one registration statement`);
    assert.deepEqual(launcherLegRegistrations(wrapper.replace(call, `// ${call}`)), [],
      "a commented-out registration must not count as a registered leg");
    assert.deepEqual(launcherLegRegistrations(wrapper.replace(call, `${call}\n${call}`)), [leg, leg],
      "a duplicated registration must be counted twice");
  }

  const testSource = readText(join(projectRoot, "tests", "session-host-launcher-windows-acceptance.test.ts"));
  assert.doesNotMatch(testSource, /real Windows source launcher \(|for \(const leg of LAUNCHER_LEGS\)/,
    "the portable file no longer registers a real leg, so neither leg can run twice");
  assert.doesNotMatch(testSource, /\bconcurrency\s*:/, "the portable cases still run in order inside their file");
  assert.deepEqual(declaredTestTitles(testSource), LAUNCHER_PORTABLE_TITLES,
    "the original file declares exactly the portable source-launcher cases, each once and in order, and no real leg");
  assert.equal(sourceCalls(testSource, "registerWindowsSourceLauncherLeg").length, 0,
    "the portable file registers no real leg");
  assert.match(testSource, /launcher restoration witnesses reject corrupted options, unrestored raw mode/,
    "the synthetic restoration negatives must stay in the lane");
  assert.match(testSource, /leg deadline blocks further input and observer creation after cancellation/,
    "the synthetic cancellation case must stay in the lane");
  // The single permitted condition is the launcher acceptance prerequisite gate
  // pinned by its own contract test; nothing else may become conditional.
  assert.equal(conditions(source).length, 1,
    "the launcher acceptance gate must stay the only job or step condition in the matrix");

  const preload = readText(join(projectRoot, "tests", "fixtures", "session-host-windows-launcher-preload.cjs"));
  assert.match(preload, /launcherEntryIsActual/, "the preload must positively identify the actual launcher entry");
  assert.match(preload, /nativeChildIsActual/, "the preload must positively identify real native children");
  assert.match(preload, /process\.stdout\.isTTY !== true/, "a piped version probe must never be mistaken for a native child");
  assert.match(preload, /LAUNCHER_INSTANCES_PATTERN/, "the shared observer must wrap only the production lazy-load anchor");
  assert.match(preload, /session-host-windows-launcher-restoration/,
    "restoration must come from the exact-boolean witness module");
  assert.doesNotMatch(preload, /nodeOptionsPresent/,
    "a merely-nonempty NODE_OPTIONS check is not restoration evidence");
  assert.match(preload, /launcher_restoration/, "the launcher must journal its bounded restoration witness");

  const launcherHelper = readText(join(projectRoot, "tests", "helpers", "session-host-native-windows-launcher.ts"));
  assert.match(launcherHelper, /export class LegDeadline/, "the enforced per-leg deadline must be a reusable contract");
  assert.match(launcherHelper, /export function frameWaitFailure\([\s\S]{0,400}void terminalContent/,
    "frame-wait diagnostics must be fixed-metadata only and never read terminal content");
  assert.doesNotMatch(launcherHelper, /frame=\$\{|; frame=/,
    "no diagnostic may interpolate a terminal frame");
  assert.match(launcherHelper, /useConptyDll: true/,
    "the launcher outer transport must select the same bundled public ConPTY as the shipped source path");
  assert.doesNotMatch(launcherHelper, /useConpty\s*:/,
    "the deprecated ignored useConpty hint is never used by the launcher outer transport");

  const harness = readText(join(projectRoot, "tests", "helpers", "session-host-native-windows-harness.ts"));
  assert.match(harness, /Windows native Main acceptance requires public Pi 1\.10\.0/,
    "the independently required direct Main lane must pin the same exact Pi 1.10.0 fixture");
  assert.match(harness, /useConptyDll: true/,
    "the direct Main outer transport must select the same bundled public ConPTY as the shipped source path");
  assert.doesNotMatch(harness, /useConpty\s*:/,
    "the deprecated ignored useConpty hint is never used by the direct Main outer transport");
  const hostEnv = /const hostEnv: NodeJS\.ProcessEnv = \{([\s\S]*?)\n    \};/.exec(harness)?.[1] ?? "";
  assert.match(hostEnv, /\n      HOME: options\.home,\n      USERPROFILE: options\.home,\n/, "Main's profile stays the owned home");
  assert.match(hostEnv, /\n      APPDATA: join\(options\.home, "AppData", "Roaming"\),\n      LOCALAPPDATA: join\(options\.home, "AppData", "Local"\),\n/,
    "Main's per-user profile folders point inside the owned home, as in the launcher fixture");
  const osNames = /const WINDOWS_OS_ENV_NAMES = \[([\s\S]*?)\] as const;/.exec(harness)?.[1] ?? "";
  const probeFixture = join(projectRoot, "tests", "fixtures", "session-host-windows-console-probe.cjs");
  assert.deepEqual([...osNames.matchAll(/"([^"]+)"/g)].map((match) => match[1]),
    [...(require(probeFixture) as { PROFILE_SYSTEM_NAMES: readonly string[] }).PROFILE_SYSTEM_NAMES],
    "Main copies exactly the fixed OS names of the probe's passing profile control");
  assert.match(harness, /for \(const name of WINDOWS_OS_ENV_NAMES\) \{\n      const value = process\.env\[name\];\n      if \(typeof value === "string" && value\.length > 0\) hostEnv\[name\] = value;\n    \}/,
    "only the fixed OS names are copied from the host environment");
  assert.doesNotMatch(harness, /\.\.\.process\.env\b|Object\.assign\([^)]*process\.env/,
    "the harness never copies the full ambient environment");
  assert.match(harness, /\n    if \(this\.exitEvent\) await closeExitedOwnedConptyReader\(this\.pty\);\n  \}\n\n  get forcedCleanup\(\)/,
    "the owned ConPTY reader is settled last in settleSubscriptions, and only after the actual outer exit");
});

test("alpha installs no .NET SDK or external toolchain", () => {
  const source = readAlpha();
  assert.doesNotMatch(source, /\bdotnet\b|choco install|winget install/,
    "the builtin PowerShell public Process observer needs no SDK install");
});

test("the opt-in Main test fails closed without its Windows prerequisites", () => {
  const source = readText(join(projectRoot, "tests", "session-host-native-windows-main.test.ts"));
  assert.match(source, /skip: optIn \? false : `\$\{WINDOWS_REQUIRE_ENV\}=1 is required; this is not Windows host proof`/,
    "without the opt-in env the test must skip, and the skip must say it is not Windows host proof");
  assert.match(source, /resolveWindowsRuntime\(\)/,
    "the opted-in test must resolve its pinned runtime before any harness work");
  const harness = readText(join(projectRoot, "tests", "helpers", "session-host-native-windows-harness.ts"));
  assert.match(harness, /required real Windows Main acceptance was requested on a non-Windows host/,
    "the runtime resolver must fail closed off Windows");
  assert.match(harness, /Windows native Main acceptance requires explicit staged candidate and pinned public Pi runtime env/,
    "missing pinned runtime/candidate env must fail closed after opt-in");
});

test("Windows bundled-ConPTY and geometry-aware Quit witness corrections stay in place", () => {
  const observer = readText(join(projectRoot, "tests", "fixtures", "session-host-windows-pty-observer.cjs"));
  assert.match(observer, /conptyDll,\n\s*\};/,
    "the shared PTY observer journals the genuine inner spawn bundled-ConPTY boolean");
  assert.doesNotMatch(observer, /PRG334/,
    "the bundled-ConPTY selection must never depend on a test-only env switch");

  const harnessSource = readText(join(projectRoot, "tests", "helpers", "session-host-native-windows-harness.ts"));
  assert.match(harnessSource, /windowsQuitConfirmationFrameMatches\(/,
    "the direct Main confirmation uses the exact canonical-row witness at the actual pane geometry");
  assert.doesNotMatch(harnessSource, /isQuitConfirmationFrame\(/,
    "the direct Main confirmation never falls back to the substring membership witness");
  assert.doesNotMatch(harnessSource, /frame\.includes\("2 session\(s\) starting, alive, or host-owned"\)/,
    "the unwrapped whole-frame count substring is not a valid 32-column confirmation witness");
  const launcherHelperSource = readText(join(projectRoot, "tests", "helpers", "session-host-native-windows-launcher.ts"));
  assert.match(launcherHelperSource, /windowsQuitConfirmationFrameMatches\(/,
    "the launcher confirmation uses the same exact canonical-row witness");
  assert.doesNotMatch(launcherHelperSource, /isQuitConfirmationFrame\(/,
    "the launcher confirmation never falls back to the substring membership witness");
});
