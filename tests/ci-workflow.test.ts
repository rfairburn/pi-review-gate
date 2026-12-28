import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { loadReleaseModule } from "./helpers/release-scripts";

// Focused contract tests for .github/workflows/ci.yml. The workflow has no
// YAML parser dependency available, so these tests pin the invariants that CI
// correctness depends on with targeted structural assertions instead of
// snapshots: triggers, permissions, concurrency safety, action pins, browser
// prerequisites, and the full-suite command surface.

const projectRoot = join(dirname(__dirname), "..");
const workflowPath = join(projectRoot, ".github", "workflows", "ci.yml");
const releaseWorkflowPath = join(projectRoot, ".github", "workflows", "release.yml");
const sessionHostWorkflowPath = join(projectRoot, ".github", "workflows", "session-host-alpha.yml");

/**
 * Read a checked-in workflow or source file as LF text. A Windows checkout with
 * `core.autocrlf` yields CRLF working files; the contracts below pin the
 * committed LF content, so only the line terminator is normalized here.
 */
function readText(path: string): string {
  return readFileSync(path, "utf8").replace(/\r\n/g, "\n");
}

function readWorkflow(): string {
  return readText(workflowPath);
}

function readReleaseWorkflow(): string {
  return readText(releaseWorkflowPath);
}

function readSessionHostWorkflow(): string {
  return readText(sessionHostWorkflowPath);
}

/** Collapse whitespace/newlines so folded YAML block scalars compare as one line. */
function flattened(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** Drop full-line YAML comments so prose mentions of forbidden constructs don't trip negative assertions. */
function withoutComments(source: string): string {
  return source.split("\n").filter((line) => !line.trimStart().startsWith("#")).join("\n");
}

/** Pinned `owner/repo@<sha>` references appearing in a workflow source. */
function pinnedActions(source: string): Set<string> {
  return new Set([...source.matchAll(/uses: (\S+@[0-9a-f]{40})/g)].map((match) => match[1]));
}

/**
 * Return the body of a top-level (or job-level) YAML block key: the lines
 * after `key:` until the next line with indent <= the key's own indent.
 */
function blockOf(source: string, key: string, indent: number): string {
  const lines = source.split("\n");
  const start = lines.findIndex((line) => line === `${" ".repeat(indent)}${key}:`);
  assert.ok(start !== -1, `expected a ${key}: block at indent ${indent}`);
  const body: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (line.trim() === "") { body.push(line); continue; }
    const lineIndent = line.length - line.trimStart().length;
    if (lineIndent <= indent) break;
    body.push(line);
  }
  return body.join("\n");
}

type MatrixRow = { label: string; version: string };

/**
 * Parse a job's explicit `strategy.matrix.include:` rows into label/pin pairs.
 * The stable per-major check-identity contract requires each row to pair one
 * bare Node major (`node-major`, the value the check name renders) with that
 * line's exact `node-version` pin (the value setup-node installs and logs), so
 * raising a line's patch or minor floor changes only the pin.
 */
function matrixRows(jobBlock: string): MatrixRow[] {
  const lines = jobBlock.split("\n");
  const matrixAt = lines.findIndex((line) => line === "      matrix:");
  assert.ok(matrixAt !== -1, "the job must declare a strategy.matrix block");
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
 * Enforce the stable per-major check identity on parsed matrix rows: exactly
 * the expected leg per supported major in order, each label a bare major, each
 * pin an exact `major.minor.patch` of that same major, and no duplicated,
 * collapsed, or missing leg. Applied to the real workflows and to deliberately
 * mutated sources, so the contract cannot pass vacuously.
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

test("workflow triggers cover pull requests, main pushes, and manual dispatch", () => {
  const source = readWorkflow();
  const on = blockOf(source, "on", 0);
  assert.match(on, /^  pull_request:$/m, "pull_request must be enabled and unrestricted");
  assert.match(on, /^  workflow_dispatch:$/m, "manual dispatch must be enabled");
  assert.match(on, /^  push:$/m, "push must be enabled");
  const push = blockOf(source, "push", 2);
  assert.match(push, /^    branches:$/m);
  assert.match(push, /^      - main$/m, "push must be limited to main");
  assert.doesNotMatch(source, /pull_request_target/, "pull_request_target must stay absent");
  assert.match(on, /^  workflow_call:$/m, "the trusted release workflow must be able to reuse this exact verification set");
  assert.doesNotMatch(withoutComments(on), /^  (schedule|workflow_run|pull_request_target):/m,
    "no scheduling or chained trigger belongs to CI: scheduling is the release workflow's own trigger");
});

test("the reusable call surface is exactly one required target_sha string and nothing else", () => {
  const on = blockOf(withoutComments(readWorkflow()), "on", 0);
  const call = blockOf(on, "workflow_call", 2);
  assert.deepEqual([...call.matchAll(/^    ([a-z_]+):/gm)].map((match) => match[1]), ["inputs"],
    "on.workflow_call declares inputs only: no secrets (the reused CI can never sign or publish) and no outputs");
  const inputs = blockOf(call, "inputs", 4);
  assert.deepEqual([...inputs.matchAll(/^      ([^\s:][^:]*):/gm)].map((match) => match[1]), ["target_sha"],
    "the only call input is the exact release target");
  const target = blockOf(inputs, "target_sha", 6);
  assert.match(target, /^        required: true$/m, "a reusing caller must always name its exact target");
  assert.match(target, /^        type: string$/m);
  assert.doesNotMatch(target, /default:/, "a required target carries no default that could select another commit");
  // Ordinary manual dispatch declares no inputs, so GitHub rejects a dispatch
  // that tries to pass target_sha: only the reusing caller can set it.
  assert.equal(blockOf(on, "workflow_dispatch", 2).trim(), "",
    "ordinary manual dispatch must keep declaring no inputs");
});

test("workflow keeps least-privilege read-only permissions", () => {
  const source = readWorkflow();
  const permissions = blockOf(source, "permissions", 0);
  assert.match(permissions.trim(), /^contents:\s*read$/m);
  assert.doesNotMatch(permissions, /write|packages|id-token|deployments|statuses|checks/,
    "no write-scoped permission is allowed");
});

test("concurrency cancels only superseded pull-request heads, never drops merged commits on main", () => {
  const source = readWorkflow();
  const concurrency = blockOf(source, "concurrency", 0);
  assert.equal(concurrency.match(/^  group: (.+)$/m)?.[1], CI_CONCURRENCY_GROUP,
    "ordinary groups must stay separated by event type and keyed by PR number for pull requests, falling back to the commit SHA, and a reused release call (non-empty target) must take its own per-run slot: without the event separator a dispatch (or a PR branch named like a main SHA) could replace or cancel the pending push run of that SHA");
  assert.match(concurrency, /cancel-in-progress: \$\{\{ github\.event_name == 'pull_request' \}\}/);
  assert.doesNotMatch(source, /cancel-in-progress: *true/, "cancellation must stay limited to pull_request events");
  assert.doesNotMatch(concurrency, /github\.head_ref/, "grouping by head branch name lets same-named fork branches cancel each other's PR checks");
  assert.doesNotMatch(concurrency, /group: ci-\$\{\{ github\.workflow \}\}-\$\{\{ github\.ref \}\}/,
    "do not group the whole main branch into a single pending slot");
});

/** The exact ci.yml concurrency group template (ordinary runs and the reused release call). */
const CI_CONCURRENCY_GROUP = "ci-${{ inputs.target_sha && format('release-{0}-{1}', inputs.target_sha, github.run_id) || format('{0}-{1}-{2}', github.workflow, github.event_name, github.event.pull_request.number || github.sha) }}";

// --- Workflow expression simulation ----------------------------------------
// The workflow has no YAML/expression evaluator dependency, so this minimal
// evaluator implements the GitHub expression subset the pinned templates and
// conditions use: string literals, context paths, format(), fromJSON(), !, ==,
// !=, <, <=, >, >=, &&, ||, and parentheses, with GitHub's value-returning and
// short-circuiting && / || and loose, case-insensitive comparison. A fromJSON()
// of malformed JSON (such as a skipped job's empty output) throws exactly when
// GitHub would actually evaluate it; an operand && / || short-circuits past is
// still parsed and its paths still validated, but never decoded. Unknown context paths, functions, or syntax fail
// loudly so any change to a pinned expression is reviewed rather than
// silently accepted.

type EventContext = {
  eventName: "pull_request" | "push" | "workflow_dispatch" | "schedule";
  sha: string;
  headRef?: string;
  pullRequestNumber?: number;
  /** github.workflow: "CI" for ordinary runs, the CALLER's name inside a reused call. */
  workflow?: string;
  /** inputs.target_sha: set only by a reused release call. */
  targetSha?: string;
  runId?: string;
  ref?: string;
};

type ExpressionValue = string | number | boolean | null;

function lookupExpressionPath(path: string, context: EventContext): ExpressionValue {
  switch (path) {
    case "github.workflow": return context.workflow ?? "CI";
    case "github.event_name": return context.eventName;
    case "github.sha": return context.sha;
    case "github.head_ref": return context.headRef ?? "";
    case "github.run_id": return context.runId ?? "4242";
    case "github.ref": return context.ref ?? (context.eventName === "pull_request" ? `refs/pull/${context.pullRequestNumber}/merge` : "refs/heads/main");
    case "github.event.repository.default_branch": return "main";
    case "github.event.pull_request.number": return context.pullRequestNumber ?? null; // unset for non-PR events
    case "inputs.target_sha": return context.targetSha ?? null; // absent outside the reusable call
    default: throw new Error(`unsupported workflow expression path: ${path}`);
  }
}

function expressionTruthy(value: ExpressionValue): boolean {
  return !(value === null || value === false || value === 0 || value === "" || Number.isNaN(value));
}

function expressionString(value: ExpressionValue): string {
  return value === null ? "" : String(value);
}

function expressionNumber(value: ExpressionValue): number {
  if (value === null) return 0;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "number") return value;
  return value.trim() === "" ? 0 : Number(value);
}

function expressionEquals(left: ExpressionValue, right: ExpressionValue): boolean {
  if (typeof left === "string" && typeof right === "string") return left.toLowerCase() === right.toLowerCase();
  if (typeof left === typeof right) return left === right;
  return expressionNumber(left) === expressionNumber(right);
}

/** GitHub's <, <=, >, >=: case-insensitive for two strings, otherwise numeric (NaN compares false). */
function expressionCompare(operator: string, left: ExpressionValue, right: ExpressionValue): boolean {
  const both = typeof left === "string" && typeof right === "string";
  const a = both ? (left as string).toLowerCase() : expressionNumber(left);
  const b = both ? (right as string).toLowerCase() : expressionNumber(right);
  if (Number.isNaN(a) || Number.isNaN(b)) return false;
  switch (operator) {
    case "<": return a < b;
    case "<=": return a <= b;
    case ">": return a > b;
    default: return a >= b;
  }
}

/** Optional overrides: a job-condition path lookup and zero-argument status functions. */
type ExpressionHooks = {
  lookup?: (path: string) => ExpressionValue;
  statusFunctions?: Record<string, () => boolean>;
};

function evaluateExpression(expression: string, context: EventContext, hooks: ExpressionHooks = {}): ExpressionValue {
  const tokens = [...expression.matchAll(/\s*('(?:[^']|'')*'|&&|\|\||==|!=|<=|>=|<|>|!|\(|\)|,|[A-Za-z_][\w.-]*|\S)/g)].map((match) => match[1]);
  let position = 0;
  let skipping = 0;
  const peek = () => tokens[position];
  const take = (expected?: string) => {
    const token = tokens[position++];
    if (expected !== undefined && token !== expected) throw new Error(`expected ${expected} in ${expression}, found ${token}`);
    return token;
  };
  const primary = (): ExpressionValue => {
    const token = take();
    if (token === undefined) throw new Error(`unexpected end of expression: ${expression}`);
    if (token === "(") { const value = or(); take(")"); return value; }
    if (token === "!") return !expressionTruthy(primary());
    if (token.startsWith("'")) return token.slice(1, -1).replace(/''/g, "'");
    if (token === "true" || token === "false") return token === "true";
    if (token === "null") return null;
    if (/^\d+$/.test(token)) return Number(token);
    if (peek() === "(") {
      const status = hooks.statusFunctions?.[token];
      if (status) { take("("); take(")"); return status(); }
      if (token === "fromJSON") {
        take("(");
        const text = expressionString(or());
        take(")");
        if (skipping > 0) return null;
        const decoded: unknown = JSON.parse(text); // malformed JSON is a workflow evaluation error
        if (decoded !== null && typeof decoded === "object") throw new Error(`unsupported non-scalar fromJSON in ${expression}`);
        return decoded as ExpressionValue;
      }
      if (token !== "format") throw new Error(`unsupported workflow expression function: ${token}`);
      take("(");
      const args = [or()];
      while (peek() === ",") { take(","); args.push(or()); }
      take(")");
      return expressionString(args[0]).replace(/\{(\d+)\}/g, (_, index: string) => expressionString(args[Number(index) + 1]));
    }
    if (/^[A-Za-z_]/.test(token)) return hooks.lookup ? hooks.lookup(token) : lookupExpressionPath(token, context);
    throw new Error(`unsupported workflow expression token ${token} in ${expression}`);
  };
  const comparison = (): ExpressionValue => {
    let value = primary();
    while (["<", "<=", ">", ">="].includes(peek())) {
      const operator = take();
      value = expressionCompare(operator, value, primary());
    }
    return value;
  };
  const equality = (): ExpressionValue => {
    let value = comparison();
    while (peek() === "==" || peek() === "!=") {
      const operator = take();
      const right = comparison();
      value = operator === "==" ? expressionEquals(value, right) : !expressionEquals(value, right);
    }
    return value;
  };
  /** Parse (and validate) an operand GitHub never evaluates because && / || already short-circuited. */
  const skipped = (parse: () => ExpressionValue): void => { skipping += 1; try { parse(); } finally { skipping -= 1; } };
  const and = (): ExpressionValue => {
    let value = equality();
    while (peek() === "&&") {
      take();
      if (expressionTruthy(value)) value = equality(); else skipped(equality);
    }
    return value;
  };
  const or = (): ExpressionValue => {
    let value = and();
    while (peek() === "||") {
      take();
      if (expressionTruthy(value)) skipped(and); else value = and();
    }
    return value;
  };
  const result = or();
  if (position !== tokens.length) throw new Error(`trailing workflow expression tokens in ${expression}`);
  return result;
}

/** Render a `${{ }}`-interpolated template against a context. */
function renderTemplate(template: string, context: EventContext): string {
  return template.replace(/\$\{\{ (.+?) \}\}/g, (_, expression: string) => expressionString(evaluateExpression(expression, context)));
}

/** Evaluate a job or step `if:` (bare or `${{ }}`-wrapped) for a context. */
function evaluateCondition(condition: string, context: EventContext): boolean {
  const wrapped = /^\$\{\{ (.+) \}\}$/.exec(condition.trim());
  return expressionTruthy(evaluateExpression(wrapped ? wrapped[1] : condition, context));
}

function concurrencyGroup(context: EventContext): string {
  const source = readWorkflow();
  const concurrency = blockOf(source, "concurrency", 0);
  const match = concurrency.match(/^  group: (.+)$/m);
  assert.ok(match, "expected a concurrency group line");
  return renderTemplate(match[1], context);
}

function cancelInProgress(source: string, context: EventContext): string {
  const concurrency = blockOf(source, "concurrency", 0);
  const match = concurrency.match(/^  cancel-in-progress: (.+)$/m);
  assert.ok(match, "expected a cancel-in-progress line");
  return renderTemplate(match[1], context);
}

test("the expression simulator follows GitHub semantics for the constructs the pinned templates use", () => {
  const push: EventContext = { eventName: "push", sha: "a".repeat(40) };
  assert.equal(evaluateExpression("inputs.target_sha && 'x' || 'y'", push), "y", "an absent input is falsy");
  assert.equal(evaluateExpression("inputs.target_sha && 'x' || 'y'", { ...push, targetSha: "" }), "y", "an empty input is falsy");
  assert.equal(evaluateExpression("inputs.target_sha && 'x' || 'y'", { ...push, targetSha: "b".repeat(40) }), "x");
  assert.equal(evaluateExpression("!inputs.target_sha", push), true);
  assert.equal(evaluateExpression("github.event_name == 'PUSH'", push), true, "string equality is case-insensitive");
  assert.equal(evaluateExpression("format('{0}-{1}', 'a', github.event.pull_request.number)", push), "a-", "null formats as empty");
  assert.throws(() => evaluateExpression("github.token", push), /unsupported workflow expression path/);
  assert.throws(() => evaluateExpression("contains('a', 'b')", push), /unsupported workflow expression function/);
  assert.equal(evaluateExpression("null == ''", push), true, "an absent input equals the empty string");
  assert.equal(evaluateExpression("fromJSON('1') <= fromJSON('2')", push), true);
  assert.equal(evaluateExpression("fromJSON('3') <= fromJSON('2')", push), false);
  assert.equal(evaluateExpression("fromJSON('2') <= fromJSON('2') && 1 < 2 && 2 > 1 && 2 >= 2", push), true);
  assert.equal(evaluateExpression("'b' > 'A'", push), true, "string ordering is case-insensitive");
  assert.throws(() => evaluateExpression("fromJSON('') <= 1", push), SyntaxError, "a skipped job's empty output cannot be decoded");
  assert.equal(evaluateExpression("false && fromJSON('') <= 1", push), false, "&& never evaluates past a falsy operand");
  assert.equal(evaluateExpression("true || fromJSON('') <= 1", push), true, "|| never evaluates past a truthy operand");
  assert.throws(() => evaluateExpression("false && github.token", push), /unsupported workflow expression path/,
    "a short-circuited operand is still validated");
});

test("concurrency groups never collide across event types or distinct PRs", () => {
  const mainSha = "a".repeat(40);
  const otherMainSha = "b".repeat(40);

  // Distinct PR numbers keep distinct groups even when two forks open PRs
  // from identically named branches (the old head_ref-based group collided).
  const prOne = concurrencyGroup({ eventName: "pull_request", sha: "c".repeat(40), headRef: "feature-x", pullRequestNumber: 1 });
  const prTwoSameBranch = concurrencyGroup({ eventName: "pull_request", sha: "d".repeat(40), headRef: "feature-x", pullRequestNumber: 2 });
  assert.notEqual(prOne, prTwoSameBranch, "distinct PR numbers must not share a group even with the same branch name");

  // A new commit on the SAME PR shares its group so superseded heads cancel
  // only their own previous run.
  const prOneUpdated = concurrencyGroup({ eventName: "pull_request", sha: "e".repeat(40), headRef: "feature-x", pullRequestNumber: 1 });
  assert.equal(prOne, prOneUpdated, "a new commit on the same PR must share its group so superseded heads cancel");

  // Push and manual dispatch of the same main SHA keep separate groups, so a
  // queued or running dispatch can never replace the pending push run (the
  // event that invokes the future push-only publisher).
  const pushMain = concurrencyGroup({ eventName: "push", sha: mainSha });
  const dispatchMain = concurrencyGroup({ eventName: "workflow_dispatch", sha: mainSha });
  assert.notEqual(pushMain, dispatchMain, "a manual dispatch must not share the push group of the same SHA");

  // A PR whose head branch is literally named after a main SHA cannot cancel
  // that push's run.
  const prNamedLikeSha = concurrencyGroup({ eventName: "pull_request", sha: "f".repeat(40), headRef: mainSha, pullRequestNumber: 3 });
  assert.notEqual(prNamedLikeSha, pushMain, "a PR branch named after a main SHA must not share the push group");

  // Distinct merged commits on main keep distinct groups: with the default
  // pending policy ("single") a shared group would drop a queued run for one
  // merged commit when another is enqueued.
  const pushOther = concurrencyGroup({ eventName: "push", sha: otherMainSha });
  assert.notEqual(pushMain, pushOther, "distinct main pushes must not share a pending slot");
});

test("ordinary CI groups are byte-identical to the pre-reuse template", () => {
  // The pre-reuse group was ci-<workflow>-<event>-<PR number or SHA>; every
  // ordinary run must still land in exactly that slot (no inputs.target_sha).
  const legacy = (context: EventContext) =>
    `ci-CI-${context.eventName}-${context.pullRequestNumber ?? context.sha}`;
  const contexts: EventContext[] = [
    { eventName: "push", sha: "a".repeat(40) },
    { eventName: "workflow_dispatch", sha: "a".repeat(40) },
    { eventName: "pull_request", sha: "c".repeat(40), pullRequestNumber: 12 },
  ];
  for (const context of contexts) {
    assert.equal(concurrencyGroup(context), legacy(context), `the ordinary ${context.eventName} group must not change`);
  }
  assert.equal(cancelInProgress(readWorkflow(), contexts[2]), "true", "a superseded PR head still cancels its own run");
  assert.equal(cancelInProgress(readWorkflow(), contexts[0]), "false", "a main push is never cancelled");
  assert.equal(cancelInProgress(readWorkflow(), contexts[1]), "false", "a manual dispatch is never cancelled");
});

test("a reused release call takes an independent per-run slot that no ordinary run can share", () => {
  const folded = "f".repeat(40);
  const mainTip = "a".repeat(40);
  // Inside a reused workflow the github context belongs to the release caller:
  // its own name, its schedule or dispatch event, and its trigger SHA.
  const release = (eventName: "schedule" | "workflow_dispatch", runId: string): EventContext =>
    ({ eventName, sha: mainTip, workflow: "Release", targetSha: folded, runId });
  const scheduled = concurrencyGroup(release("schedule", "101"));
  const dispatched = concurrencyGroup(release("workflow_dispatch", "102"));
  assert.equal(scheduled, `ci-release-${folded}-101`);
  assert.equal(dispatched, `ci-release-${folded}-102`);
  assert.notEqual(scheduled, concurrencyGroup(release("schedule", "103")),
    "two release runs of one target never share a pending slot, so the called verification never replaces another");
  const ordinary = [
    { eventName: "push", sha: folded },
    { eventName: "push", sha: mainTip },
    { eventName: "workflow_dispatch", sha: folded },
    { eventName: "workflow_dispatch", sha: mainTip },
    { eventName: "pull_request", sha: folded, pullRequestNumber: 5 },
  ] satisfies EventContext[];
  for (const context of ordinary) {
    const group = concurrencyGroup(context);
    assert.notEqual(group, scheduled, `a release call must never share the ordinary ${context.eventName} slot`);
    assert.notEqual(group, dispatched, `a dispatched release must never share the ordinary ${context.eventName} slot`);
    assert.ok(!group.startsWith("ci-release-"), `ordinary groups stay outside the release namespace: ${group}`);
  }
  for (const context of [release("schedule", "101"), release("workflow_dispatch", "102")]) {
    assert.equal(cancelInProgress(readWorkflow(), context), "false", "a release verification is never auto-cancelled");
  }
});

test("every action is pinned to an immutable commit SHA with a human version comment", () => {
  const uses = [...readWorkflow().matchAll(/uses: (\S+?@([0-9a-f]{40}))(?:\s+#\s*(\S+))?/g)]
    .map((match) => [match[1], match[3] ?? ""] as const);
  assert.ok(uses.length >= 4, "expected pinned checkout and setup-node in both jobs");
  for (const [reference, comment] of uses) {
    assert.match(reference, /^[^@]+@[0-9a-f]{40}$/, `not an immutable SHA pin: ${reference}`);
    assert.match(comment, /^v\d/, `missing human version comment for ${reference}`);
  }
  assert.ok(uses.some(([reference]) => reference.startsWith("actions/checkout@")), "checkout must be pinned");
  assert.ok(uses.some(([reference]) => reference.startsWith("actions/setup-node@")), "setup-node must be pinned");
  assert.doesNotMatch(readWorkflow(), /uses: \S+@v\d/, "no floating version tags are allowed");
});

/** The focused Verify step that runs the graphics Base64 payload-cap regressions. */
const GRAPHICS_BOUNDS_STEP_NAME = "Session-host graphics Base64 bounds tests";

test("verify job keeps its stable check name, Node matrix, and fast tiers", () => {
  const source = readWorkflow();
  assert.match(source, /name: Verify \(Node \$\{\{ matrix\.node-major \}\}\)/);
  const verify = blockOf(source, "verify", 2);
  assert.deepEqual(matrixRows(verify).map((row) => row.version), ["22.23.5", "24.22.3", "26.13.1"],
    "each supported Node line runs once, at its exact patched security floor");
  assert.equal((verify.match(/run: npm run test:package/g) ?? []).length, 1,
    "the Node 26 entry joins the same matrix: no duplicate broad stage is added");
  assert.match(verify, /fail-fast: false/);
  assert.match(verify, /timeout-minutes: \d+/);
  assert.match(verify, /run: npm run check:static/);
  assert.match(verify, /fetch-depth: 0/,
    "the PR candidate check needs full first-parent history from the immutable baseline");
  assert.match(verify, /run: node scripts\/release\/pr-candidate\.cjs/,
    "the verify job runs the read-only per-build changelog candidate prediction");
  assert.match(verify, /run: npm run test:fast/);
  assert.match(verify, /run: npm run test:package/);
  const graphicsStep = stepOf(verify, GRAPHICS_BOUNDS_STEP_NAME);
  assert.match(graphicsStep,
    /^        run: node --test dist-test\/tests\/session-host-frame-writer\.test\.js dist-test\/tests\/session-host-kitty-graphics\.test\.js$/m,
    "the graphics Base64 payload-cap regressions run on every Verify Node lane, not only on the full-suite leg");
  assert.doesNotMatch(graphicsStep, /^        if: /m,
    "the graphics bounds step stays unconditional: a matrix-scoped condition would drop it from some Node lanes");
  assert.doesNotMatch(verify, /^    if: /m,
    "the Verify job stays unconditional, so all three Node lanes reach the graphics bounds step");
  assert.match(verify, /PI_REVIEW_GATE_SKIP_PLAYWRIGHT_CHROMIUM: "1"/,
    "the fast tier needs no browser, so Chromium provisioning stays skipped");
  assert.match(verify, /node --test dist-test\/tests\/ci-workflow\.test\.js/,
    "the verify jobs exercise these workflow contract tests");
});

// --- Stable per-major CI check identities (issue #669 follow-up) ----------
// Required contexts are named from the matrix's explicit per-major labels, not
// from the pinned runtime versions: raising a line's patch or minor security
// floor keeps every required context satisfiable with no ruleset edit, while
// setup-node still installs (and logs) the exact pinned runtime. Adding or
// dropping a supported major stays a separate support decision that renames
// checks. These are source-level contracts, not proof of live ruleset state.

const VERIFY_ROWS: MatrixRow[] = [
  { label: "22", version: "22.23.5" },
  { label: "24", version: "24.22.3" },
  { label: "26", version: "26.13.1" },
];

test("Verify legs pair each stable major label with its exact pinned floor", () => {
  const source = readWorkflow();
  const verify = blockOf(source, "verify", 2);
  assert.match(source, /^    name: Verify \(Node \$\{\{ matrix\.node-major \}\}\)$/m,
    "the check name must render the stable per-major label, never the pinned runtime version");
  assertMatrixIdentity(matrixRows(verify), VERIFY_ROWS, "the three Verify legs");
  assert.match(verify, /^          node-version: \$\{\{ matrix\.node-version \}\}$/m,
    "setup-node must install each row's exact pinned runtime, not the label's major");
  assert.doesNotMatch(source, /^ {4}name: [^\n]*\d+\.\d+\.\d+/m,
    "no required-check name may embed a pinned version: every floor bump would rename the required contexts");
});

test("the Verify identity contract rejects mismatched, collapsed, or missing legs", () => {
  const source = readWorkflow();
  const check = () => assertMatrixIdentity(matrixRows(blockOf(source, "verify", 2)), VERIFY_ROWS, "the three Verify legs");
  const reject = (mutated: string, why: string) => {
    assert.notEqual(mutated, source, `the ${why} mutation must actually change the workflow text`);
    const mutatedRows = () => assertMatrixIdentity(matrixRows(blockOf(mutated, "verify", 2)), VERIFY_ROWS, "the three Verify legs");
    assert.throws(mutatedRows, `the Verify identity contract must reject ${why}`);
  };

  check();
  reject(source.replace("          - node-major: 24\n            node-version: 24.22.3",
    "          - node-major: 24\n            node-version: 26.13.1"),
  "a stable label pinned to another major's runtime");
  reject(source.replace("          - node-major: 26\n            node-version: 26.13.1",
    "          - node-major: 24\n            node-version: 24.22.3"),
  "a duplicated leg that collapses two required contexts into one");
  reject(source.replace("          - node-major: 26\n            node-version: 26.13.1\n", ""),
    "a dropped major that removes a required context");
  reject(source.replace("          - node-major: 26\n            node-version: 26.13.1",
    "          - node-major: 26\n            node-version: 26"),
  "a floating Node 26 line in place of the exact pinned floor");
  reject(source.replace("          - node-major: 22\n            node-version: 22.23.5",
    "          - node-major: 22.23.5\n            node-version: 22.23.5"),
  "a patch-level label that renames the required context on the next floor bump");
});

test("full-tests job runs for pull requests, default-branch pushes, and manual dispatch", () => {
  const source = readWorkflow();
  assert.match(source, /^  full-tests:$/m, "the job id must stay stable for downstream callers");
  const full = blockOf(source, "full-tests", 2);
  assert.match(
    full,
    /if: github\.event_name != 'push' \|\| github\.ref == format\('refs\/heads\/\{0\}', github\.event\.repository\.default_branch\)/,
    "the condition must run the suite on every enforced trigger path with no hidden push-only skip",
  );
  assert.match(full, /name: Full suite \(Node 24\)/);
  assert.match(full, /^    timeout-minutes: 40\s*$/m,
    "the Linux full-suite job must keep an active, job-scoped 40-minute runtime cap (a commented-out value or a 40 on a prerequisite step must not pass)");
  assert.match(full, /^          node-version: 24\.22\.3$/m,
    "the full suite must select the exact patched Node 24 security floor, never a floating 24.x that a stale runner tool cache could satisfy");
  assert.doesNotMatch(full, /node-version: 24\.x/);
});

test("full-suite provisions Chromium with Linux OS dependencies, narrowly", () => {
  const source = readWorkflow();
  const full = blockOf(source, "full-tests", 2);
  assert.match(full, /run: npx playwright install --with-deps chromium/,
    "the browser needs its Linux system libraries on the runner");
  assert.doesNotMatch(full, /npx playwright install(?! --with-deps)/m,
    "do not install browsers without OS dependencies");
  const installStep = full.slice(full.indexOf("Install dependencies"), full.indexOf("Install Chromium"));
  assert.match(installStep, /PI_REVIEW_GATE_SKIP_PLAYWRIGHT_CHROMIUM: "1"/,
    "npm ci must not double-provision the browser outside the --with-deps step");
  assert.doesNotMatch(source, /^env:/m,
    "the skip flag must stay scoped to the jobs/steps that want it, never global");
});

/**
 * The exact full-suite command line CI runs. Its coverage is the local
 * `npm run test:run` command — same dist-test/tests/*.test.js glob — with its own
 * fixed four-file concurrency and two additive, CI-only diagnostics: a 5-minute
 * built-in per-test bound and the stderr-bound per-file progress reporter.
 */
const FULL_SUITE_COMMAND = "node --test --test-concurrency=4 --test-timeout=300000 --test-reporter=spec --test-reporter=./scripts/ci/test-file-progress.cjs --test-reporter-destination=stdout --test-reporter-destination=stderr dist-test/tests/*.test.js";

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** The body of the named `Full test suite` step: from its entry to the next step entry of any kind. */
function suiteStepOf(full: string): string {
  const stepIndex = full.indexOf("      - name: Full test suite");
  assert.ok(stepIndex !== -1, "the named Full test suite step must exist");
  const afterStepEntry = full.slice(stepIndex + 1);
  const nextStep = afterStepEntry.search(/^      - /m);
  return nextStep === -1 ? afterStepEntry : afterStepEntry.slice(0, nextStep);
}

/** The suite step must run exactly the documented command: unchanged coverage plus only the two CI-only diagnostics. */
function assertExactSuiteCommand(scope: string): void {
  assert.match(scope, new RegExp(`^        run: \\|\\n          umask 0002\\n          ${escapeRegExp(FULL_SUITE_COMMAND)}\\s*$`, "m"),
    "the Full test suite step must run under umask 0002 (the modern Ubuntu default, #1045) and keep the exact suite command line: the same dist-test/tests/*.test.js glob as npm run test:run, its own fixed four-file concurrency, plus only --test-timeout=300000 and the spec+progress reporter/destination pair; any other change alters coverage or diagnostics");
}

test("full-suite compiles the test bundle and runs the compiled suite without mutating live dist", () => {
  const source = readWorkflow();
  const full = blockOf(source, "full-tests", 2);
  assert.match(full, /run: npm run build:test/);
  assertExactSuiteCommand(suiteStepOf(full));
  // The CI-only diagnostics must be the built-in bound and the real in-repo
  // reporter, and the selection must stay exactly the local full suite's.
  assert.ok(existsSync(join(projectRoot, "scripts", "ci", "test-file-progress.cjs")),
    "the stderr-bound progress reporter must exist in the repository");
  const pkg = JSON.parse(readFileSync(join(projectRoot, "package.json"), "utf8")) as { scripts?: Record<string, string> };
  const localRun = pkg.scripts?.["test:run"] ?? "";
  assert.match(localRun, /^node scripts\/test-scratch\.cjs -- node --test --test-concurrency=auto dist-test\/tests\/\*\.test\.js$/,
    "the local full-suite command must keep the same glob under scratch cleanup, with concurrency from the CPU count");
  assert.ok(FULL_SUITE_COMMAND.includes("dist-test/tests/*.test.js"), "the CI command must keep the local suite's selection");
  assert.ok(FULL_SUITE_COMMAND.includes("--test-concurrency=4"), "the CI command keeps its own fixed concurrency");
  for (const line of full.split("\n").filter((candidate) => candidate.includes("run:"))) {
    assert.doesNotMatch(line, /npm (?:run )?test(?![\w:-])/, `unsafe full-suite command: ${line.trim()}`);
    assert.doesNotMatch(line, /npm run build(?![\w:-])/, "CI must not rebuild live dist; use build:test");
    assert.doesNotMatch(line, /npm run test:integration|npm run test:serial/, `unexpected full-suite command: ${line.trim()}`);
  }
});

test("full-suite runtime is bounded by independent job and step timeouts", () => {
  const source = readWorkflow();
  const full = blockOf(source, "full-tests", 2);

  // Job-level cap: the exact active job property line at the 4-space YAML
  // mapping indent. Commented-out caps and a 40 scoped to a prerequisite
  // step's own timeout property must not satisfy the job guard.
  assert.match(full, /^    timeout-minutes: 40\s*$/m,
    "the Linux full-suite job must carry an active, job-scoped 40-minute cap");
  assert.doesNotMatch(full, /^ *timeout-minutes: 45\s*$/m,
    "the over-generous 45-minute cap must not return at job or step level");

  // Step-level cap scoped to the named suite step itself: a hang stops at 25
  // minutes without waiting on the job-level budget, while the other steps of
  // this job keep their own provisioning budget. The step body extends to the
  // next step entry of any kind (named or uses), not just another named step.
  const suiteStep = suiteStepOf(full);
  assert.match(suiteStep, /^        timeout-minutes: 25\s*$/m,
    "the Full test suite step must carry its own active 25-minute cap, scoped to that step only");
  // The timeouts bound runtime, not coverage: the bounded step must keep the
  // exact documented command line (same glob/concurrency as the local suite,
  // plus only the two CI-only diagnostics).
  assertExactSuiteCommand(suiteStep);
  assert.doesNotMatch(suiteStep, /continue-on-error/,
    "the bounded suite step must fail loudly instead of tolerating failure");
});

test("full-suite always provides the Pi agent-core runtime for the native outer-error regression", () => {
  const source = readWorkflow();
  const full = blockOf(source, "full-tests", 2);
  assert.match(full, /cp scripts\/ci\/pi-agent-runtime\/package\.json scripts\/ci\/pi-agent-runtime\/package-lock\.json "\$RUNNER_TEMP\/pi-agent-runtime\/"/,
    "the isolated runtime must install from the canonical locked manifest, not an ad-hoc package.json");
  assert.match(full, /rm -rf "\$RUNNER_TEMP\/pi-agent-runtime"/,
    "the runtime must be freshly installed into a clean runner-temp directory");
  assert.match(full, /npm ci --no-audit --no-fund/,
    "the runtime install must be a lockfile-exact ci; live range re-resolution breaks on upstream publish races");
  const manifest = JSON.parse(readFileSync(join(projectRoot, "scripts", "ci", "pi-agent-runtime", "package.json"), "utf8")) as {
    dependencies?: Record<string, string>;
  };
  assert.equal(manifest.dependencies?.["@earendil-works/pi-agent-core"], "1.12.0",
    "the runtime must be pinned to exact Pi 1.12.0 in the canonical manifest");
  const lock = JSON.parse(readFileSync(join(projectRoot, "scripts", "ci", "pi-agent-runtime", "package-lock.json"), "utf8")) as {
    packages?: Record<string, { version?: string }>;
  };
  assert.equal(lock.packages?.["node_modules/@earendil-works/pi-agent-core"]?.version,
    manifest.dependencies?.["@earendil-works/pi-agent-core"],
    "the lock must freeze the exact pinned runtime version, not a drifted one");
  assert.equal(lock.packages?.["node_modules/@earendil-works/pi-agent-core"]?.version, "1.12.0",
    "the lock must freeze exact Pi 1.12.0, not a drifted version");
  assert.match(full, /PI_BROWSER_AGENT_RUNTIME=\$RUNNER_TEMP\/pi-agent-runtime\/node_modules\/@earendil-works\/pi-agent-core\/dist\/index\.js/,
    "the regression points at the installed agent-core entry, not a mock");
  assert.doesNotMatch(full, /continue-on-error/, "the runtime step must not be an optional skip");
});

// --- Pinned Pi UI runtime, real-host gate, and fd provisioning ---------------
// The full suite must exercise the real Pi native UI (issue #26): a locked
// full pi-coding-agent runtime installed in the runner temp, the real-host
// helpers pointed at it, the required-host gate on, and the fd file-finder
// provisioned for the native `@` picker. None of this ships as a package
// dependency, and none of it may silently skip.

const PI_PACKAGES = [
  "@earendil-works/pi-coding-agent",
  "@earendil-works/pi-tui",
  "@earendil-works/pi-agent-core",
] as const;

function fullJobBlock(): string {
  return blockOf(readWorkflow(), "full-tests", 2);
}

function readRootPackageJson(): Record<string, Record<string, string> | undefined> {
  return JSON.parse(readFileSync(join(projectRoot, "package.json"), "utf8"));
}

function readRootLock(): { packages?: Record<string, unknown> } {
  return JSON.parse(readFileSync(join(projectRoot, "package-lock.json"), "utf8"));
}

function readPiUiRuntimeManifest(): { dependencies?: Record<string, string> } {
  return JSON.parse(readFileSync(join(projectRoot, "scripts", "ci", "pi-ui-runtime", "package.json"), "utf8"));
}

function readPiUiRuntimeLock(): { packages?: Record<string, { version?: string; dependencies?: Record<string, string> }> } {
  return JSON.parse(readFileSync(join(projectRoot, "scripts", "ci", "pi-ui-runtime", "package-lock.json"), "utf8"));
}

test("full-suite installs the locked Pi UI runtime, provisions fd, and requires real Pi hosts", () => {
  const full = fullJobBlock();

  // The locked full UI runtime installs from the canonical manifest, exactly
  // like the agent-core runtime, into the runner temp.
  assert.match(full, /Install pinned full Pi UI runtime/);
  assert.match(full, /cp scripts\/ci\/pi-ui-runtime\/package\.json scripts\/ci\/pi-ui-runtime\/package-lock\.json "\$RUNNER_TEMP\/pi-ui-runtime\/"/,
    "the UI runtime must install from the canonical locked manifest, not an ad-hoc package.json");
  assert.match(full, /rm -rf "\$RUNNER_TEMP\/pi-ui-runtime"/,
    "the UI runtime must be freshly installed into a clean runner-temp directory");
  assert.match(full, /npm ci --no-audit --no-fund/,
    "the runtime install must be a lockfile-exact ci; live range re-resolution breaks on upstream publish races");
  const manifest = readPiUiRuntimeManifest();
  const pin = manifest.dependencies?.["@earendil-works/pi-coding-agent"];
  assert.equal(pin, "1.12.0",
    "the UI runtime must be pinned to exact Pi 1.12.0 in the canonical manifest");
  const lock = readPiUiRuntimeLock();
  assert.equal(lock.packages?.[""]?.dependencies?.["@earendil-works/pi-coding-agent"], pin,
    "the UI runtime lock root must match the manifest's exact Pi version");
  assert.equal(lock.packages?.["node_modules/@earendil-works/pi-coding-agent"]?.version, pin,
    "the UI runtime lock must freeze the exact pinned version, not a drifted one");
  assert.equal(lock.packages?.["node_modules/@earendil-works/pi-tui"]?.version, pin,
    "the installed runtime must carry the pinned pi-tui peer for the real TUI components");
  assert.equal(lock.packages?.["node_modules/@earendil-works/pi-agent-core"]?.version, pin,
    "the installed runtime must carry the same pinned pi-agent-core peer");

  // Real-host helpers point at the locked runtime; a missing host fails the
  // gated tests instead of silently skipping.
  assert.match(full, /PI_REVIEW_GATE_INSTALLED_AGENT=\$RUNNER_TEMP\/pi-ui-runtime\/node_modules\/@earendil-works\/pi-coding-agent/,
    "the real-host helpers must be pointed at the locked runtime, not ambient installs");
  assert.match(full, /PI_REVIEW_GATE_INSTALLED_PI_BIN=\$RUNNER_TEMP\/pi-ui-runtime\/node_modules\/\.bin/,
    "the command-path smoke must resolve the fresh npm-generated pi executable shim");
  assert.match(full, /PI_REVIEW_GATE_EXPECT_PI_VERSION=1\.12\.0/,
    "the installed-command smoke must assert exact Pi 1.12.0");
  assert.match(full, /PI_REVIEW_GATE_REQUIRE_PI_HOST=1/,
    "the full suite must require real Pi hosts: gated tests fail rather than skip when Pi is missing");
  assert.doesNotMatch(full, /continue-on-error/, "the runtime steps must not be optional");

  // The TUI smoke launches the built candidate through the public extension
  // seam; the candidate must be compiled into the runner temp, never into the
  // checkout's live dist.
  assert.match(full, /--outDir "\$RUNNER_TEMP\/review-gate-candidate\/dist"/,
    "the candidate extension must be built into scratch, never into the checkout's live dist");
  assert.match(full, /ln -sfn "\$GITHUB_WORKSPACE\/node_modules" "\$RUNNER_TEMP\/review-gate-candidate\/node_modules"/,
    "the candidate must reach the checkout's installed tree: the compiled entry resolves " +
    "playwright/linkedom/undici/... with plain Node resolution, which fails outside the checkout");
  assert.match(full, /ln -sfn "\$GITHUB_WORKSPACE\/scripts" "\$RUNNER_TEMP\/review-gate-candidate\/scripts"/,
    "the candidate loads packaged mode prompts from scripts/ at extension activation");
  assert.match(full, /PI_REVIEW_GATE_CANDIDATE_ENTRY=\$RUNNER_TEMP\/review-gate-candidate\/dist\/src\/index\.js/,
    "the smoke resolves the built candidate through an explicit test-only path");

  // The fd file-finder is provisioned for the native `@` picker; provisioning
  // failure fails the job, and the resolved path is exported so the @ test
  // never depends on ambient PATH variance.
  assert.match(full, /apt-get install -y --no-install-recommends fd-find/,
    "the full suite must provision the fd file-finder the native @ picker needs");
  assert.match(full, /command -v fd >\/dev\/null 2>&1 \|\| command -v fdfind >\/dev\/null 2>&1/,
    "the fd provisioning step must fail the job when no finder binary is available");
  assert.match(full, /PI_REVIEW_GATE_FD=\$\(command -v fd \|\| command -v fdfind\)/,
    "the resolved finder path must be exported so the @ test never depends on ambient PATH variance");

  // The gate must be scoped to required host jobs/steps, not preset globally.
  // Linux's full suite and the dedicated native Windows command smoke require
  // Pi; unrelated jobs retain their optional local-style host skips.
  for (const jobId of topLevelJobIds(readWorkflow())) {
    const job = blockOf(readWorkflow(), jobId, 2);
    const envBlock = job.match(/^    env:\n((?:      .*\n?)*)/m);
    if (!envBlock) continue;
    assert.doesNotMatch(envBlock[1], /PI_REVIEW_GATE_REQUIRE_PI_HOST/,
      `job ${jobId} must not preset PI_REVIEW_GATE_REQUIRE_PI_HOST; required-host gating stays scoped to the Linux full suite and Windows smoke step`);
  }

  // Nothing of the Pi runtime ships as a package dependency, and the root
  // lock never gains a Pi runtime entry.
  const pkg = readRootPackageJson();
  for (const section of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
    const deps = pkg[section] ?? {};
    for (const name of PI_PACKAGES) {
      assert.equal(deps[name], undefined,
        `${section}.${name} would ship Pi as a package dependency; the UI runtime must stay a test-only CI install`);
    }
  }
  const rootLock = readRootLock();
  for (const name of PI_PACKAGES) {
    assert.equal(rootLock.packages?.[`node_modules/${name}`], undefined,
      `the root lock must not gain a Pi runtime entry (${name})`);
  }
});

test("both real-host @ picker cases honor the required-host CI gate", () => {
  for (const name of ["native-editor-bridge.test.ts", "user-question-editor-parity.test.ts"]) {
    const source = readText(join(projectRoot, "tests", name));
    const start = source.indexOf('test("real host: the fd-backed @ picker');
    assert.ok(start >= 0, `${name} must exercise the real Pi @ picker`);
    const next = source.indexOf("\ntest(", start + 5);
    const pickerCase = source.slice(start, next < 0 ? undefined : next);
    assert.match(pickerCase, /if \(!fdPath\) \{[\s\S]*?skipOrFail\(t,/,
      `${name} must fail instead of skip when fd is absent under the required-host gate`);
    assert.doesNotMatch(pickerCase, /\bt\.skip\(/,
      `${name} must not silently skip the picker under the required-host gate`);
  }
});

// --- Reused release verification (#898) ------------------------------------
// ci.yml no longer publishes. The trusted release workflow reuses this exact
// workflow through `workflow_call` with a required `target_sha`, so the same
// nine verification lanes a main push runs also verify the exact folded
// release commit. ci.yml declares no secret and grants no write, so the reused
// call can verify but never sign or publish. These are source-level contracts
// over the checked-in YAML, not proof of live GitHub behavior.

/** Every job of ci.yml: the complete verification set, and nothing else. */
const CI_JOB_IDS = ["verify", "full-tests", "windows-launcher", "windows-shell", "windows-session-host", "macos-native"];

/** The release workflow's reusing job name: it prefixes the nine release verification contexts. */
const RELEASE_VERIFY_JOB_NAME = "Verify exact release commit";

function topLevelJobIds(source: string): string[] {
  return [...blockOf(source, "jobs", 0).matchAll(/^  ([a-z][a-z0-9-]*):$/gm)].map((match) => match[1]);
}

function jobPermissions(jobBlock: string): string | null {
  const match = jobBlock.match(/^    permissions:\n((?:      .*\n?)*)/m);
  return match ? match[1] : null;
}

/** Every `uses: actions/setup-java@...` step block, up to the next step or job key. */
function setupJavaSteps(source: string): string[] {
  const lines = source.split("\n");
  const steps: string[] = [];
  lines.forEach((line, index) => {
    if (!/^\s*- uses: actions\/setup-java@/.test(line)) return;
    const body = [line];
    for (const next of lines.slice(index + 1)) {
      if (next.trim() === "") continue;
      if (next.length - next.trimStart().length <= 6) break;
      body.push(next);
    }
    steps.push(body.join("\n"));
  });
  return steps;
}

test("ci.yml carries no publisher: no release job or call, no secret, no write grant", () => {
  const source = withoutComments(readWorkflow());
  assert.deepEqual(topLevelJobIds(source), CI_JOB_IDS,
    "ci.yml holds exactly the verification jobs: the push-triggered publisher moved to the release workflow");
  assert.doesNotMatch(source, /uses: \.\/\.github\/workflows\/release\.yml/,
    "CI must never invoke the release workflow: release scheduling and publishing live there alone");
  assert.doesNotMatch(source, /\bsecrets\b/,
    "ci.yml references, declares, and forwards no secret, so a reused call has nothing to sign or publish with");
  assert.doesNotMatch(source, /^\s+[a-z-]+:\s*write\s*$/m, "no job in ci.yml may carry a write-scoped permission");
  assert.match(blockOf(source, "permissions", 0).trim(), /^contents:\s*read$/,
    "the workflow-level default stays read-only, which also caps every reused call");
  for (const jobId of CI_JOB_IDS) {
    const permissions = jobPermissions(blockOf(source, jobId, 2));
    if (permissions !== null) assert.equal(permissions.trim(), "contents: read", `job ${jobId} may only restate read-only access`);
  }
  assert.doesNotMatch(source, /^    environment:/m, "no CI job may enter a protected deployment environment");
  assert.doesNotMatch(source, /gh (release|pr merge|workflow run|repo deploy)|npm publish|git push|git tag /,
    "no CI step may publish, tag, push, or trigger another workflow");
  assert.doesNotMatch(source, /Publish numbered prerelease/, "the publisher check now belongs to the release workflow");
});

test("inputs.target_sha only selects the checkout, the release slot, and the forwarded matrix target", () => {
  const lines = withoutComments(readWorkflow()).split("\n").filter((line) => /inputs\.target_sha|^\s*target_sha:/.test(line));
  assert.ok(lines.length >= 6, "every pinned use of the release target is enumerated here");
  const allowed = [
    /^      target_sha:$/, // the call-surface declaration
    /^  group: ci-\$\{\{ inputs\.target_sha && /, // the per-run release slot
    /^          ref: \$\{\{ inputs\.target_sha \}\}$/, // the exact checkout
    /^          TARGET_SHA: \$\{\{ inputs\.target_sha \}\}$/, // the HEAD check, through env only
    /^      target_sha: \$\{\{ inputs\.target_sha \|\| '' \}\}$/, // forwarded to the alpha matrix
    /^        if: github\.event_name == 'workflow_dispatch' && !inputs\.target_sha$/, // ordinary-dispatch-only sampling
  ];
  for (const line of lines) {
    assert.ok(allowed.some((pattern) => pattern.test(line)), `unexpected use of the release target: ${line.trim()}`);
  }
  // Never interpolated into a script body: the HEAD check reads it from env.
  for (const step of [...CI_JOB_IDS.flatMap((id) => stepsOf(blockOf(readWorkflow(), id, 2)))]) {
    const run = step.match(/^        run: [|>]-?\n((?:          .*\n?)*)/m)?.[1] ?? step.match(/^        run: (.+)$/m)?.[1] ?? "";
    assert.doesNotMatch(run, /\$\{\{[^}]*target_sha/, "a run body must never interpolate the release target");
  }
});

test("the PR release candidate hook keeps its script path, stays read-only, and receives only the read-only token", () => {
  const verify = blockOf(readWorkflow(), "verify", 2);
  assert.doesNotMatch(verify, /PR changelog candidate check/, "the candidate hook was renamed with its broader rules");
  const step = stepOf(verify, "PR release candidate check (read-only)");
  assert.match(step, /^        run: node scripts\/release\/pr-candidate\.cjs$/m,
    "the replacement candidate rules keep the same script path");
  assert.equal(flattened(stepEnvOf(step)), "GITHUB_TOKEN: ${{ github.token }}",
    "the only extra input is the run's own read-only GITHUB_TOKEN (no secret, no broadened permission)");
  assert.doesNotMatch(step, /^        (if|continue-on-error):/m,
    "the hook stays unconditional on every Verify lane; the script owns its own event no-op rules");
  assert.ok(verify.indexOf("- name: Static checks") < verify.indexOf("- name: PR release candidate check (read-only)")
    && verify.indexOf("- name: PR release candidate check (read-only)") < verify.indexOf("- name: Fast tests"),
  "the hook keeps its place between static checks and the fast tier");
});

const EXACT_CHECKOUT_STEP = "Verify exact checkout";
const CHECKOUT_USES = "      - uses: actions/checkout@df4cb1c069e1874edd31b4311f1884172cec0e10 # v6.0.3";

/** Every job id in a workflow that carries steps, with its ordered steps. */
function stepJobs(source: string): [string, string[]][] {
  return topLevelJobIds(source)
    .map((id) => [id, stepsOf(blockOf(source, id, 2))] as [string, string[]])
    .filter(([, steps]) => steps.length > 0);
}

test("every checkout selects only the passed release target and verifies HEAD before any other step", () => {
  const ci = readWorkflow();
  const alpha = readSessionHostWorkflow();
  const canonical = stepsOf(blockOf(ci, "verify", 2))[1];
  assert.ok(canonical.startsWith(`      - name: ${EXACT_CHECKOUT_STEP}`), "the Verify job's second step is the exact-HEAD check");
  let checkouts = 0;
  for (const [label, source] of [["ci.yml", ci], ["session-host-alpha.yml", alpha]] as const) {
    assert.doesNotMatch(withoutComments(source), /actions\/checkout@(?!df4cb1c069e1874edd31b4311f1884172cec0e10)/,
      `${label}: every checkout keeps the existing pin`);
    for (const [jobId, steps] of stepJobs(source)) {
      const checkoutSteps = steps.filter((step) => step.startsWith(CHECKOUT_USES));
      assert.equal(checkoutSteps.length, 1, `${label}/${jobId} checks out exactly once`);
      assert.ok(steps[0].startsWith(CHECKOUT_USES), `${label}/${jobId} checks out first`);
      const checkout = withoutComments(steps[0]);
      assert.match(checkout, /^        with:$/m);
      assert.equal((checkout.match(/^          ref: \$\{\{ inputs\.target_sha \}\}$/gm) ?? []).length, 1,
        `${label}/${jobId}: the ref is exactly the release target, which is empty for ordinary runs so checkout keeps its default event commit (the PR synthetic merge commit)`);
      assert.equal((checkout.match(/^          ref:/gm) ?? []).length, 1, `${label}/${jobId}: no second ref override`);
      assert.doesNotMatch(checkout, /github\.(sha|ref|head_ref)|pull_request\.head/,
        `${label}/${jobId}: the ordinary checkout must not be redirected away from the event default`);
      assert.ok(steps[1].startsWith(`      - name: ${EXACT_CHECKOUT_STEP}`),
        `${label}/${jobId}: the exact-HEAD check runs immediately after checkout, before setup, install, or any test`);
      assert.equal(steps[1].trimEnd(), canonical.trimEnd(), `${label}/${jobId}: every exact-HEAD check is the same simple step`);
      checkouts += 1;
    }
  }
  assert.equal(checkouts, 6, "five ci.yml jobs plus the alpha matrix job check out source");
  assert.match(stepsOf(blockOf(ci, "verify", 2))[0], /^          fetch-depth: 0$/m,
    "the Verify checkout keeps full history for the candidate check");
  assert.match(canonical, /^        shell: bash$/m, "one shell on every runner, including Windows");
  assert.equal(flattened(stepEnvOf(canonical)),
    "TARGET_SHA: ${{ inputs.target_sha }} EVENT_SHA: ${{ github.sha }} RUN_WORKFLOW: ${{ github.workflow }}");
  assert.doesNotMatch(canonical, /^        (if|continue-on-error):/m, "the exact-HEAD check is unconditional and unforgiving");
});

test("the exact-HEAD check accepts only the exact expected commit (executed in a disposable repository)", () => {
  // Executes the step's own bash body with real Git; the Linux Verify lanes and
  // full suite always run it, and a host without bash or Git fails, never skips.
  const body = stepRunOf(stepOf(blockOf(readWorkflow(), "verify", 2), EXACT_CHECKOUT_STEP))
    .split("\n").map((line) => line.replace(/^ {10}/, "")).join("\n");
  const root = mkdtempSync(join(tmpdir(), "prg-exact-checkout-"));
  try {
    // A caller such as a Git hook can export repository and config overrides
    // (GIT_DIR, GIT_WORK_TREE, GIT_INDEX_FILE, ...). Strip every inherited
    // GIT_* variable so fixture initialization and the Bash check stay inside
    // the owned root and can never touch another repository.
    const gitEnv: NodeJS.ProcessEnv = Object.fromEntries(
      Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)),
    );
    gitEnv.GIT_CONFIG_NOSYSTEM = "1";
    gitEnv.GIT_CONFIG_GLOBAL = join(root, "no-global-config");
    const git = (...args: string[]) => {
      const result = spawnSync("git", ["-c", "user.name=ci", "-c", "user.email=ci@example.invalid", "-c", "commit.gpgsign=false", ...args],
        { cwd: root, env: gitEnv, encoding: "utf8" });
      assert.equal(result.status, 0, `git ${args.join(" ")} failed: ${result.stderr}`);
      return result.stdout.trim();
    };
    git("init", "-q", "--template=");
    git("commit", "-q", "--allow-empty", "-m", "fixture");
    const head = git("rev-parse", "HEAD");
    const other = head === "0".repeat(40) ? "1".repeat(40) : "0".repeat(40);
    const run = (targetSha: string, eventSha: string, workflow: string) => spawnSync("bash", ["-c", body], {
      cwd: root, encoding: "utf8",
      env: { ...gitEnv, TARGET_SHA: targetSha, EVENT_SHA: eventSha, RUN_WORKFLOW: workflow },
    }).status;
    assert.equal(run("", head, "CI"), 0, "an ordinary run passes on its own event commit");
    assert.equal(run("", head, "Session host alpha (Windows)"), 0, "a targeted alpha dispatch passes on its own event commit");
    assert.equal(run(head, other, "Release"), 0, "a reused release call passes on its exact target, not its trigger commit");
    assert.notEqual(run(other, head, "Release"), 0, "a release target other than HEAD fails");
    assert.notEqual(run("", head, "Release"), 0, "a reusing caller with an empty target never falls back to its trigger commit");
    assert.notEqual(run("", other, "CI"), 0, "an ordinary run on the wrong commit fails");
    assert.notEqual(run("main", head, "Release"), 0, "a branch name is not an exact target");
    assert.notEqual(run(head.toUpperCase(), head, "Release"), 0, "only a full lowercase SHA is accepted");
    assert.notEqual(run(head.slice(0, 12), head, "Release"), 0, "an abbreviated SHA is not an exact target");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  assert.ok(!existsSync(root), "the disposable repository is removed");
});

test("the full suite's unchanged condition runs on every ordinary path and in the reused release call", () => {
  const full = blockOf(readWorkflow(), "full-tests", 2);
  const condition = full.match(/^    if: (.+)$/m)?.[1];
  assert.ok(condition, "the full suite keeps its existing condition");
  const folded = "f".repeat(40);
  const runs: [EventContext, boolean][] = [
    [{ eventName: "pull_request", sha: "c".repeat(40), pullRequestNumber: 3 }, true],
    [{ eventName: "push", sha: "a".repeat(40), ref: "refs/heads/main" }, true],
    [{ eventName: "push", sha: "a".repeat(40), ref: "refs/heads/feature" }, false],
    [{ eventName: "workflow_dispatch", sha: "a".repeat(40), ref: "refs/heads/feature" }, true],
    [{ eventName: "schedule", sha: "a".repeat(40), workflow: "Release", targetSha: folded }, true],
    [{ eventName: "workflow_dispatch", sha: "a".repeat(40), workflow: "Release", targetSha: folded }, true],
  ];
  for (const [context, expected] of runs) {
    assert.equal(evaluateCondition(condition, context), expected,
      `full-suite condition for ${context.eventName} ${context.ref ?? ""} ${context.targetSha ? "(release)" : ""}`);
  }
});

test("Android release isolates unsigned build, protected signing, and immutable transfer", () => {
  const source = withoutComments(readReleaseWorkflow());
  const build = blockOf(source, "android-build", 2);
  const signer = blockOf(source, "android-sign", 2);
  const publisher = blockOf(source, "release", 2);
  // Builds, signing, and publishing start only from the attempt-specific
  // verification evidence, never from the reused verification's own result.
  assert.ok(jobNeeds(build).includes("verify-evidence"), "the unsigned build needs the verification evidence");
  assert.ok(!jobNeeds(build).includes("verify"), "the unsigned build never needs the reused verification directly");
  assert.ok(jobNeeds(build).includes("preflight"), "the unsigned build takes its release number from the preflight plan");
  assert.match(build, /RELEASE_N: \$\{\{ needs\.preflight\.outputs\.n \}\}/, "the release number comes from the preflight plan");
  assert.match(build, /:client-core:test :app:assembleRelease -PreleaseNumber=/);
  assert.doesNotMatch(build, /secrets\.|contents: write/);
  for (const needed of ["verify-evidence", "android-build"]) {
    assert.ok(jobNeeds(signer).includes(needed), `the signer needs ${needed}`);
  }
  assert.ok(!jobNeeds(signer).includes("verify"), "the signer never needs the reused verification directly");
  assert.match(signer, /environment: android-release/);
  assert.doesNotMatch(signer, /npm |gradlew|cache:|contents: write/);
  assert.match(signer, /artifact-ids: \$\{\{ needs.android-build.outputs.artifact_id \}\}/);
  assert.match(publisher, /artifact-ids: \$\{\{ needs.android-sign.outputs.artifact_id \}\}/);
  for (const block of [signer, publisher]) {
    assert.match(block, /node scripts\/release\/android.cjs check-artifact/);
    assert.match(block, /ARTIFACT_DIGEST: \$\{\{ needs.android-(build|sign).outputs.artifact_digest \}\}/);
    assert.doesNotMatch(block, /run-id:|pattern:|overwrite:|continue-on-error/);
  }
  for (const secret of ["ANDROID_SIGNING_KEYSTORE_BASE64", "ANDROID_SIGNING_PASSWORD", "ANDROID_SIGNING_ALIAS"]) {
    assert.equal((source.match(new RegExp(`secrets\\.${secret}`, "g")) ?? []).length, 1);
    assert.ok(signer.includes(`secrets.${secret}`));
    assert.ok(!publisher.includes(`secrets.${secret}`));
  }
  assert.ok(signer.indexOf("android.cjs sdk") < signer.indexOf("secrets.ANDROID_SIGNING"));
  assert.doesNotMatch(source, /secrets: inherit|\.p12|\.keystore|path: \$\{\{ runner.temp \}\}\s*$/m);
  assert.match(jobPermissions(signer) ?? "", /^      actions: read$/m, "the signer reads immutable same-run artifact metadata read-only");
});

test("only a fresh valid plan with successful evidence, Android build and signing can publish", () => {
  const publisher = blockOf(withoutComments(readReleaseWorkflow()), "release", 2);
  const folded = publisher.match(/^    if: >-\n((?:      .*\n)+)/m)?.[1];
  const expression = flattened(folded ?? publisher.match(/^    if: (.+)$/m)?.[1] ?? "");
  assert.notEqual(expression, "", "the publisher carries an explicit condition");
  assert.match(expression, /needs\.verify-evidence\.result == 'success'/,
    "publication requires the attempt-specific evidence job's own success");
  assert.match(expression, /needs\.preflight\.outputs\.outcome == 'build'/, "only a current build plan reaches publication");
  assert.doesNotMatch(expression, /needs\.(plan|verify)\./,
    "neither the retired plan job nor the reused verification's own (skippable-as-success) result may decide publication");
  const needed = jobNeeds(publisher);
  for (const job of ["preflight", "verify-evidence", "android-build", "android-sign"]) {
    assert.ok(needed.includes(job), `the publisher needs ${job}`);
  }
  const statusNames = ["success", "failure", "cancelled", "always"];
  const usesStatus = statusNames.some((name) => new RegExp(`\\b${name}\\(\\)`).test(expression));

  // GitHub job-condition semantics: every result defaults to success, a
  // condition without a status function gets GitHub's implicit success()
  // guard, and only paths the publisher can actually read are accepted.
  type Run = { outcome: string; planAttempt?: string; results?: Record<string, string>; cancelled?: boolean };
  const evaluate = ({ outcome, planAttempt = "1", results = {}, cancelled = false }: Run): boolean => {
    for (const job of Object.keys(results)) assert.ok(needed.includes(job), `test case names an unneeded job ${job}`);
    const result = (job: string) => results[job] ?? "success";
    const github: Record<string, string> = {
      "github.run_attempt": "1",
    };
    const lookup = (path: string): ExpressionValue => {
      const needsMatch = /^needs\.([a-z][a-z0-9-]*)\.(result|outputs\.([a-z_][a-z0-9_]*))$/.exec(path);
      if (needsMatch) {
        assert.ok(needed.includes(needsMatch[1]), `the publisher condition reads ${needsMatch[1]}, which it does not need`);
        if (needsMatch[2] === "result") return result(needsMatch[1]);
        if (path === "needs.preflight.outputs.outcome") return outcome;
        if (path === "needs.preflight.outputs.attempt") return planAttempt;
        throw new Error(`unexpected publisher condition output ${path}`);
      }
      if (path in github) return github[path];
      throw new Error(`unexpected publisher condition path ${path}`);
    };
    const statusFunctions = {
      success: () => !cancelled && needed.every((job) => result(job) === "success"),
      failure: () => needed.some((job) => result(job) === "failure"),
      cancelled: () => cancelled,
      always: () => true,
    };
    const value = expressionTruthy(evaluateExpression(expression, { eventName: "schedule", sha: "a".repeat(40) }, { lookup, statusFunctions }));
    return usesStatus ? value : statusFunctions.success() && value;
  };

  assert.equal(evaluate({ outcome: "build" }), true, "a fully built and signed candidate can publish");
  assert.equal(evaluate({ outcome: "build", planAttempt: "2" }), false, "a plan from another attempt cannot publish");
  for (const bad of ["failure", "cancelled", "skipped"]) {
    for (const job of needed) {
      assert.equal(evaluate({ outcome: "build", results: { [job]: bad } }), false, `a ${bad} ${job} job must block publication`);
    }
  }
  assert.equal(evaluate({ outcome: "build", cancelled: true }), false, "a cancelled run never publishes");
  for (const outcome of ["unknown", "no-change", "disabled", "verify-published"]) {
    assert.equal(evaluate({ outcome }), false, `a ${outcome} plan never reaches the publisher`);
  }
  assert.match(publisher, /RELEASE_BRANCH_PLAN: \$\{\{ needs\.preflight\.outputs\.plan \}\}/);
});

// --- Settled #898 release layout --------------------------------------------
// The release workflow owns scheduling and publishing: it runs on its own
// schedule or a main-only dispatch, queues runs, prepares the exact folded
// release commit on a release branch from frozen main, reuses the complete CI
// against that exact commit, independently proves all nine real legs
// succeeded for this run attempt, and only then builds, signs, and publishes.
// These assertions describe the settled layout and fail until release.yml
// adopts it; they never accept the retired push-called publisher.

/** A job's `needs:` list in flow, scalar, or block style. */
function jobNeeds(jobBlock: string): string[] {
  const flow = jobBlock.match(/^    needs: \[(.*)\]$/m);
  if (flow) return flow[1].split(",").map((name) => name.trim()).filter(Boolean);
  const scalar = jobBlock.match(/^    needs: (\S+)$/m);
  if (scalar) return [scalar[1]];
  const block = jobBlock.match(/^    needs:\n((?:      - .*\n?)+)/m);
  return block ? [...block[1].matchAll(/^      - (\S+)$/gm)].map((match) => match[1]) : [];
}

test("release.yml reuses the exact complete CI for its folded target and gates every write on attempt-specific evidence (settled #898 layout)", () => {
  const source = withoutComments(readReleaseWorkflow());
  const on = blockOf(source, "on", 0);
  assert.match(on, /^  schedule:$/m, "the release workflow schedules itself");
  assert.match(on, /^    - cron: '17 3 \* \* \*'$/m, "the settled daily schedule");
  assert.match(on, /^  workflow_dispatch:$/m, "a manual release dispatch stays available");
  assert.doesNotMatch(on, /^  (push|pull_request|pull_request_target|workflow_call|workflow_run):/m,
    "no push-called, reusable, or chained publisher path survives");
  assert.match(source, /refs\/heads\/main/, "dispatch is accepted only from main");
  const concurrency = blockOf(source, "concurrency", 0);
  assert.match(concurrency, /^  queue: max$/m, "release runs queue instead of replacing each other");
  assert.doesNotMatch(concurrency, /^  cancel-in-progress: (?!false$)/m, "an in-flight release is never auto-cancelled");
  const group = concurrency.match(/^  group: (.+)$/m)?.[1] ?? "";
  assert.ok(group !== "" && !group.startsWith("ci-") && !group.startsWith("session-host-alpha-"),
    `the outer release group must stay outside the CI and matrix namespaces: ${group}`);
  assert.match(source, /^permissions: \{\}$/m, "the workflow default grants nothing; jobs opt into their exact permissions");

  const jobs = topLevelJobIds(source);
  const order = ["preflight", "branch", "verify", "verify-evidence"];
  for (const id of [...order, "android-build", "android-sign", "release", "backport"]) {
    assert.ok(jobs.includes(id), `release.yml must define the ${id} job`);
  }
  assert.deepEqual(order.map((id) => jobs.indexOf(id)), [...order.map((id) => jobs.indexOf(id))].sort((a, b) => a - b),
    "preflight, then the release branch, then the reused verification, then its evidence");

  const verify = blockOf(source, "verify", 2);
  assert.match(verify, new RegExp(`^    name: ${escapeRegExp(RELEASE_VERIFY_JOB_NAME)}$`, "m"),
    "the reusing job's exact name prefixes every qualified release verification context");
  assert.match(verify, /^    uses: \.\/\.github\/workflows\/ci\.yml$/m, "the release reuses this exact CI workflow");
  assert.equal(blockOf(verify, "with", 4).replace(/\s+$/, ""), "      target_sha: ${{ needs.branch.outputs.target }}",
    "the only input is the exact folded commit the branch job prepared");
  assert.ok(jobNeeds(verify).includes("branch"), "verification needs the prepared release branch");
  assert.match(verify, /^    if: needs\.preflight\.outputs\.attempt == format\('\{0\}', github\.run_attempt\)$/m,
    "a partial re-run cannot reuse a plan from another attempt");
  assert.doesNotMatch(verify, /^    (secrets|continue-on-error):/m,
    "the reused verification receives no secret and its failure is never tolerated");
  assert.doesNotMatch(jobPermissions(verify) ?? "", /write/, "the reused verification stays read-only");

  const evidence = blockOf(source, "verify-evidence", 2);
  assert.deepEqual(jobNeeds(evidence), ["preflight", "verify"],
    "the evidence job directly needs the preflight plan and the reused verification");
  assert.doesNotMatch(jobPermissions(evidence) ?? "", /write/, "the evidence job stays read-only");
  assert.match(jobPermissions(evidence) ?? "", /^      actions: read$/m, "the evidence job reads this run's jobs read-only");
  assert.match(evidence, /github\.run_attempt/,
    "evidence is attempt-specific: a skipped or stale leg reported as success by another attempt never counts");
  assert.doesNotMatch(evidence, /^    (secrets|environment):|secrets\./m, "the evidence job touches no secret");

  for (const id of ["android-build", "android-sign", "release"]) {
    const needs = jobNeeds(blockOf(source, id, 2));
    assert.ok(needs.includes("verify-evidence"), `${id} must depend on the attempt-specific verification evidence`);
    assert.ok(!needs.includes("verify"), `${id} must not accept the reused verification's own (skippable-as-success) result directly`);
  }
  assert.match(blockOf(source, "android-sign", 2), /^    environment: android-release$/m,
    "signing stays in the protected environment");
  assert.match(blockOf(source, "android-build", 2), /:client-core:test :app:assembleRelease -PreleaseNumber=/,
    "the unsigned build keeps the full JVM core tests");

  const inventory = blockOf(source, "inventory", 2);
  assert.equal(jobPermissions(inventory)?.trim(), "contents: write", "draft visibility needs the job-scoped write token");
  assert.doesNotMatch(source, /NUMBERED_RELEASE_LEGACY_TAG|vars\.NUMBERED_RELEASE/, "no manual cutoff or activation setting survives");
  assert.deepEqual(jobNeeds(inventory), ["eligibility"], "the write-grant inventory waits for the read-only eligibility stage");
  assert.match(inventory, /needs\.eligibility\.outputs\.pending == 'true'/,
    "do not allocate a write token when the exact source has no pending fragments");
  assert.match(inventory, /for page in \$\(seq 1 20\)/);
  assert.match(inventory, /releases\?per_page=100&page=\$\{page\}/);
  assert.match(inventory, /release listing may be truncated; failing closed/);
  assert.match(inventory, /map\(select\(\.draft == false\)\)/, "reconcile against the full published listing");
  assert.match(inventory, /test\("\^b\[1-9\]\[0-9\]\*\$"\)/, "other drafts must not reach the output");
  assert.match(inventory, /sort_by\(\(\.tag_name \| length\), \.tag_name\) \| \.\[-1:\]/,
    "only the highest numbered draft may cross the job boundary");
  assert.doesNotMatch(inventory, /\buses:|\b(node|npm|git|gh)\s|--(data|request)|\b(POST|PATCH|DELETE)\b/,
    "inventory runs only isolated listing code and must not check out, install, or write to GitHub");
  const eligibility = blockOf(source, "eligibility", 2);
  assert.equal(jobPermissions(eligibility)?.trim(), "contents: read", "eligibility is an isolated read-only stage");
  assert.match(eligibility, /ref: \$\{\{ github\.sha \}\}/, "eligibility reads the exact event source");
  assert.match(eligibility, /persist-credentials: false/);
  assert.match(eligibility, /node scripts\/release\/branch-plan\.cjs eligibility/);
  assert.doesNotMatch(eligibility, /GITHUB_TOKEN|secrets\.|vars\.|^    needs:/m, "eligibility needs no token, secret, variable, or prior job");
  const preflight = blockOf(source, "preflight", 2);
  assert.deepEqual(jobNeeds(preflight), ["eligibility", "inventory"]);
  assert.match(preflight, /needs\.eligibility\.outputs\.pending == 'true'/);
  assert.doesNotMatch(preflight, /cancelled\(\)|always\(\)|result == 'skipped'/,
    "preflight never runs on a skipped or failed inventory");
  assert.doesNotMatch(jobPermissions(preflight) ?? "", /write/, "the planning job remains read-only");
  assert.match(jobPermissions(preflight) ?? "", /^      pull-requests: read$/m,
    "planning may read the prior release's exact backport PR but cannot write it");
  assert.deepEqual((jobPermissions(preflight) ?? "").trim().split(/\n\s*/), ["contents: read", "pull-requests: read"],
    "planning holds no Actions grant: it neither queries nor waits for main push CI");
  assert.match(preflight, /RELEASE_INVENTORY: \$\{\{ needs\.inventory\.outputs\.releases \}\}/);
  assert.match(preflight, /RELEASE_INVENTORY_ATTEMPT: \$\{\{ needs\.inventory\.outputs\.attempt \}\}/);
  const writers = jobs.filter((id) => /write/.test(jobPermissions(blockOf(source, id, 2)) ?? ""));
  assert.match(jobPermissions(blockOf(source, "release", 2)) ?? "", /^      contents: write$/m,
    "the publisher keeps the contents: write grant needed to create releases and tags");
  assert.deepEqual(writers.sort(), ["backport", "branch", "inventory", "release"], "isolate jobs that need write-capable Contents access");
  const backport = blockOf(source, "backport", 2);
  assert.deepEqual(jobNeeds(backport), ["preflight", "release"]);
  assert.match(backport, /needs\.release\.result == 'success'/);
  assert.match(backport, /needs\.preflight\.outputs\.outcome == 'build'/);
  // Only the opener may run on a later attempt of the same run (a maintainer
  // re-running just that failed job); it never accepts a later plan, and every
  // producer keeps its exact same-attempt guard.
  assert.match(backport, /fromJSON\(needs\.preflight\.outputs\.attempt\) <= fromJSON\(github\.run_attempt\)/);
  assert.doesNotMatch(backport, /needs\.preflight\.outputs\.attempt == /);
  for (const id of ["branch", "verify", "verify-evidence", "android-build", "android-sign", "release"]) {
    const block = blockOf(source, id, 2);
    assert.match(block, /needs\.preflight\.outputs\.attempt == format\('\{0\}', github\.run_attempt\)/, `${id} keeps its exact attempt guard`);
    assert.doesNotMatch(block, /fromJSON\(needs\.preflight\.outputs\.attempt\)/, `${id} never accepts an earlier attempt's plan`);
  }
  assert.deepEqual((jobPermissions(backport) ?? "").trim().split(/\n\s*/), ["contents: write", "pull-requests: write", "actions: read"],
    "the opener adds only a read grant to query the original publisher run's evidence");
  assert.doesNotMatch(jobs.filter((id) => id !== "backport").map((id) => jobPermissions(blockOf(source, id, 2)) ?? "").join("\n"), /pull-requests: write/);
  assert.match(backport, /ref: \$\{\{ github\.sha \}\}/);
  assert.match(backport, /persist-credentials: false/);
  assert.match(backport, /git fetch --no-tags origin \+refs\/heads\/main:refs\/remotes\/origin\/main/);
  assert.match(backport, /run: node scripts\/release\/backport-pr\.cjs/);
  assert.match(backport, /RELEASE_BRANCH_PLAN: \$\{\{ inputs\.backport_tag == '' && needs\.preflight\.outputs\.plan \|\| '' \}\}/,
    "an ordinary opener receives the preflight plan; a recovery dispatch receives an empty plan");
  assert.doesNotMatch(backport, /npm ci|secrets\.|always\(\)|failure\(\)|success\(\)/, "no diagnostics or writes on an unsuccessful producer run");
  assert.deepEqual(backport.match(/!?cancelled\(\)/g), ["!cancelled()"], "the opener's only status function is the explicit !cancelled() guard");
  for (const line of source.match(/^\s*GITHUB_TOKEN: .+$/gm) ?? []) {
    assert.equal(line.trim(), "GITHUB_TOKEN: ${{ github.token }}", "the token is always the run's own scoped GITHUB_TOKEN");
  }
  assert.doesNotMatch(source, /secrets:\s*inherit|workflows:\s*write|workflow_run/);

  // Shared pins match CI; Android-only actions keep their verified immutable pins.
  const ciPins = pinnedActions(readWorkflow());
  const androidPins = new Set([
    "actions/setup-java@dded0888837ed1f317902acf8a20df0ad188d165",
    "actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9",
    "actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333",
  ]);
  for (const reference of pinnedActions(source)) {
    assert.ok(ciPins.has(reference) || androidPins.has(reference), `${reference} must match an independently verified immutable action pin`);
  }
  assert.doesNotMatch(source, /uses: (?!\.\/)\S+@(?![0-9a-f]{40}\b)/, "no floating action reference");

  // The release workflow is the only caller that reuses CI with a target.
  const workflowsDir = join(projectRoot, ".github", "workflows");
  const callers = readdirSync(workflowsDir).filter((name) => /\.ya?ml$/.test(name))
    .filter((name) => /uses: \.\/\.github\/workflows\/ci\.yml/.test(withoutComments(readText(join(workflowsDir, name)))));
  assert.deepEqual(callers, ["release.yml"], "only the trusted release workflow reuses CI");
  assert.equal((source.match(/uses: \.\/\.github\/workflows\/ci\.yml/g) ?? []).length, 1, "CI is reused exactly once per release run");
});

test("release runs with no pending fragments end after the read-only eligibility stage; trusted main only", () => {
  const source = withoutComments(readReleaseWorkflow());
  const conditionOf = (id: string) => {
    const block = blockOf(source, id, 2);
    const folded = block.match(/^    if: >-\n((?:      .*\n)+)/m)?.[1];
    return flattened(folded ?? block.match(/^    if: (.+)$/m)?.[1] ?? "");
  };
  type Run = { event: EventContext["eventName"]; ref?: string; refType?: string; repository?: string; pending?: string;
    backportTag?: string | null; results?: Record<string, string> };
  const runs = (id: string, run: Run): boolean => {
    const needed = jobNeeds(blockOf(source, id, 2));
    const result = (job: string) => run.results?.[job] ?? "success";
    const expression = conditionOf(id);
    assert.notEqual(expression, "", `${id} carries an explicit condition`);
    const lookup = (path: string): ExpressionValue => {
      if (path === "github.repository") return run.repository ?? "rfairburn/pi-review-gate";
      if (path === "github.ref") return run.ref ?? "refs/heads/main";
      if (path === "github.ref_type") return run.refType ?? "branch";
      if (path === "github.event_name") return run.event;
      // Absent for a scheduled run; the blank default for an ordinary dispatch.
      if (path === "inputs.backport_tag") return run.backportTag !== undefined ? run.backportTag : run.event === "workflow_dispatch" ? "" : null;
      if (path === "needs.eligibility.outputs.pending") {
        assert.ok(needed.includes("eligibility"), `${id} reads eligibility without needing it`);
        return run.pending ?? "";
      }
      throw new Error(`unexpected release condition path ${path} in ${id}`);
    };
    const statusFunctions = { success: () => needed.every((job) => result(job) === "success") };
    const value = expressionTruthy(evaluateExpression(expression, { eventName: run.event, sha: "a".repeat(40) }, { lookup, statusFunctions }));
    assert.ok(!/\b(always|cancelled|failure)\(\)/.test(expression), `${id} relies on GitHub's implicit success()`);
    return statusFunctions.success() && value;
  };
  for (const event of ["schedule", "workflow_dispatch"] as const) {
    assert.equal(runs("eligibility", { event }), true, `a ${event} run on trusted main checks eligibility`);
    assert.equal(runs("inventory", { event, pending: "false" }), false, "no pending fragments: no write-grant inventory");
    assert.equal(runs("inventory", { event, pending: "" }), false, "a missing eligibility output never allocates the write grant");
    assert.equal(runs("inventory", { event, pending: "true" }), true);
    assert.equal(runs("inventory", { event, pending: "true", results: { eligibility: "failure" } }), false,
      "an invalid pending fragment tree fails eligibility instead of reading as empty");
    assert.equal(runs("preflight", { event, pending: "false", results: { inventory: "skipped" } }), false,
      "no pending fragments: no preflight, branch, release CI, tag, or release");
    assert.equal(runs("preflight", { event, pending: "true", results: { inventory: "skipped" } }), false,
      "pending fragments never proceed without the authoritative inventory");
    assert.equal(runs("preflight", { event, pending: "true", results: { inventory: "failure" } }), false);
    assert.equal(runs("preflight", { event, pending: "true" }), true);
  }
  assert.equal(runs("eligibility", { event: "workflow_dispatch", backportTag: "" }), true, "a blank backport_tag is an ordinary release run");
  for (const backportTag of ["b384", " ", "0"]) {
    assert.equal(runs("eligibility", { event: "workflow_dispatch", backportTag }), false,
      `a nonempty backport_tag (${JSON.stringify(backportTag)}) never enters the release graph`);
  }
  for (const id of ["eligibility", "inventory", "preflight"]) {
    for (const bad of [{ event: "push" as const }, { event: "pull_request" as const }, { event: "schedule" as const, ref: "refs/heads/topic" },
      { event: "schedule" as const, refType: "tag" }, { event: "workflow_dispatch" as const, repository: "fork/pi-review-gate" }]) {
      assert.equal(runs(id, { ...bad, pending: "true" }), false, `${id} refuses ${JSON.stringify(bad)}`);
    }
  }
  // Every downstream producer is reachable only through the preflight plan.
  // The opener alone states !cancelled() so a legitimate re-run is not skipped
  // by a re-evaluated reusable verification; its own explicit results gate it
  // (see the opener dispatch and retry contract below).
  for (const id of ["branch", "verify", "verify-evidence", "android-build", "android-sign", "release", "backport"]) {
    const needs = jobNeeds(blockOf(source, id, 2));
    assert.ok(needs.includes("preflight") || needs.includes("branch"), `${id} depends on the gated preflight`);
    if (id === "backport") continue;
    assert.doesNotMatch(conditionOf(id), /\b(always|cancelled|failure)\(\)/, `${id} is skipped when preflight is skipped`);
  }
});

// --- Opener retry and explicit backport recovery (#898 follow-up) ----------
// Live run 47900981914 published an immutable b384 on attempt 1, then the
// opener failed. Re-running it (attempt 2) re-evaluated the reused verification
// as skipped (its same-attempt guard no longer matched), and the opener's
// implicit success() saw that skipped ancestor and skipped the opener despite
// the successful original publisher. This simulates the whole release job graph
// under GitHub-like job semantics: a job without a status function gets the
// implicit success() over ALL transitive ancestors (so an ancestor skip
// propagates), `needs.<id>` reads only direct needs, a skipped job's outputs are
// empty, jobs kept from an earlier attempt are not re-evaluated, and an
// expression error (such as fromJSON of an empty output) fails the test.

type ReleaseGraphRun = {
  event: EventContext["eventName"];
  /** inputs.backport_tag; defaults to absent for schedule, blank for workflow_dispatch. */
  backportTag?: string | null;
  repository?: string;
  ref?: string;
  refType?: string;
  runAttempt?: string;
  cancelled?: boolean;
  pending?: string;
  outcome?: string;
  planAttempt?: string;
  /** Results of jobs that run in this attempt (default success). */
  fail?: Record<string, string>;
  /** Jobs kept from an earlier attempt with their earlier result; they are not re-evaluated. */
  retained?: Record<string, string>;
  /** Replace a job's condition (used only to reproduce the pre-fix opener). */
  conditions?: Record<string, string>;
};

const RELEASE_PRODUCER_JOBS = ["eligibility", "inventory", "preflight", "branch", "verify", "verify-evidence",
  "android-build", "android-sign", "release"];

function releaseConditionOf(source: string, id: string): string {
  const block = blockOf(source, id, 2);
  const folded = block.match(/^    if: >-\n((?:      .*\n)+)/m)?.[1];
  return flattened(folded ?? block.match(/^    if: (.+)$/m)?.[1] ?? "");
}

function releaseGraphLookup(run: ReleaseGraphRun, needs: string[], results: Record<string, string>) {
  const outputs: Record<string, Record<string, string>> = {
    eligibility: { pending: run.pending ?? "true" },
    preflight: { outcome: run.outcome ?? "build", attempt: run.planAttempt ?? "1", plan: "{\"plan\":\"exact\"}" },
  };
  return (path: string): ExpressionValue => {
    switch (path) {
      case "github.repository": return run.repository ?? "rfairburn/pi-review-gate";
      case "github.ref": return run.ref ?? "refs/heads/main";
      case "github.ref_type": return run.refType ?? "branch";
      case "github.event_name": return run.event;
      case "github.run_attempt": return run.runAttempt ?? "1";
      case "inputs.backport_tag":
        return run.backportTag !== undefined ? run.backportTag : run.event === "workflow_dispatch" ? "" : null;
    }
    const match = /^needs\.([a-z][a-z0-9-]*)\.(result|outputs\.([a-z_][a-z0-9_]*))$/.exec(path);
    if (!match) throw new Error(`unexpected release condition path ${path}`);
    assert.ok(needs.includes(match[1]), `${path} reads a job that is not a direct need`);
    const result = results[match[1]];
    assert.ok(result !== undefined, `${match[1]} must be settled before its dependents`);
    if (match[2] === "result") return result;
    if (result === "skipped") return "";
    const value = outputs[match[1]]?.[match[3]];
    if (value === undefined) throw new Error(`unexpected release condition output ${path}`);
    return value;
  };
}

function simulateReleaseGraph(run: ReleaseGraphRun): Record<string, string> {
  const source = withoutComments(readReleaseWorkflow());
  const results: Record<string, string> = {};
  const ancestors: Record<string, Set<string>> = {};
  for (const id of topLevelJobIds(source)) {
    const needs = jobNeeds(blockOf(source, id, 2));
    ancestors[id] = new Set(needs.flatMap((need) => [need, ...(ancestors[need] ?? [])]));
    if (run.retained && id in run.retained) { results[id] = run.retained[id]; continue; }
    const expression = run.conditions?.[id] ?? releaseConditionOf(source, id);
    assert.notEqual(expression, "", `${id} carries an explicit condition`);
    const chain = [...ancestors[id]].map((job) => results[job]);
    const statusFunctions = {
      success: () => !run.cancelled && chain.every((result) => result === "success"),
      failure: () => chain.some((result) => result === "failure"),
      cancelled: () => run.cancelled === true,
      always: () => true,
    };
    const usesStatus = /\b(success|failure|cancelled|always)\(\)/.test(expression);
    // GitHub evaluates `success() && (<if>)` for a condition without a status function.
    const runsJob = (usesStatus || statusFunctions.success()) && expressionTruthy(evaluateExpression(expression,
      { eventName: run.event, sha: "a".repeat(40) }, { lookup: releaseGraphLookup(run, needs, results), statusFunctions }));
    results[id] = runsJob ? run.fail?.[id] ?? "success" : "skipped";
  }
  return results;
}

/** The jobs a simulated run actually started (any non-skipped result). */
function startedJobs(results: Record<string, string>, retained: Record<string, string> = {}): string[] {
  return Object.keys(results).filter((id) => !(id in retained) && results[id] !== "skipped");
}

test("the backport_tag input is an optional blank-by-default dispatch string reaching only the opener's step env", () => {
  const source = withoutComments(readReleaseWorkflow());
  const dispatch = blockOf(blockOf(source, "on", 0), "workflow_dispatch", 2);
  assert.deepEqual([...blockOf(dispatch, "inputs", 4).matchAll(/^      (\S+):$/gm)].map((match) => match[1]), ["backport_tag"],
    "backport_tag is the only dispatch input");
  const input = blockOf(dispatch, "backport_tag", 6);
  assert.match(input, /^        type: string$/m);
  assert.match(input, /^        required: false$/m);
  assert.match(input, /^        default: ''$/m, "a blank default keeps an ordinary dispatch a normal release");
  assert.doesNotMatch(source, /github\.event\.inputs/, "inputs are read only through the typed inputs context");
  const uses = source.split("\n").filter((line) => line.includes("inputs.backport_tag"));
  const jobs = topLevelJobIds(source);
  const owners = uses.map((line) => jobs.find((id) => blockOf(source, id, 2).split("\n").includes(line)));
  assert.deepEqual([...new Set(owners)], ["eligibility", "backport"], "only the release entry gate and the opener read the input");
  for (const id of jobs) {
    for (const step of stepsOf(blockOf(source, id, 2))) {
      const run = step.match(/^      (?:- |  )run: (.*(?:\n {10}.*)*)/m)?.[1] ?? "";
      assert.doesNotMatch(run, /inputs\.|BACKPORT_RELEASE_TAG/, `${id} never interpolates the tag into a shell script`);
    }
    for (const line of blockOf(source, id, 2).split("\n").filter((candidate) => /\$\{\{[^}]*inputs\.backport_tag/.test(candidate))) {
      assert.match(line, /^          (RELEASE_BRANCH_PLAN|BACKPORT_RELEASE_TAG): /, `${id} passes the tag only through a step env value: ${line.trim()}`);
    }
  }
  const openerSteps = stepsOf(blockOf(source, "backport", 2)).filter((candidate) => candidate.includes("BACKPORT_RELEASE_TAG"));
  assert.equal(openerSteps.length, 1, "exactly one opener step receives the tag");
  const step = openerSteps[0];
  assert.match(step, /^      - run: node scripts\/release\/backport-pr\.cjs$/m, "only the backport script receives the tag");
  assert.match(stepEnvOf(step), /^          BACKPORT_RELEASE_TAG: \$\{\{ inputs\.backport_tag \}\}$/m);
  assert.equal((source.match(/BACKPORT_RELEASE_TAG/g) ?? []).length, 1, "the tag env exists only on the opener step");

  // An ordinary opener receives the exact preflight plan; recovery always an empty one.
  const plan = stepEnvOf(step).match(/^          RELEASE_BRANCH_PLAN: \$\{\{ (.+) \}\}$/m)?.[1] ?? "";
  const render = (backportTag: string | null) => evaluateExpression(plan, { eventName: "workflow_dispatch", sha: "a".repeat(40) }, {
    lookup: (path) => {
      if (path === "inputs.backport_tag") return backportTag;
      if (path === "needs.preflight.outputs.plan") return "{\"plan\":\"exact\"}";
      throw new Error(`unexpected plan path ${path}`);
    },
  });
  assert.equal(expressionString(render("")), "{\"plan\":\"exact\"}");
  assert.equal(expressionString(render(null)), "{\"plan\":\"exact\"}", "a scheduled run (absent input) keeps the plan");
  assert.equal(expressionString(render("b384")), "", "a recovery dispatch never forwards a plan, even if one existed");

  // Recovery shares the workflow-level numbered queue; no job opts out of it.
  const concurrency = blockOf(source, "concurrency", 0);
  assert.equal(concurrency.trim(), "group: numbered-release\n  queue: max");
  assert.doesNotMatch(blockOf(source, "jobs", 0), /^    concurrency:/m, "no job takes a separate concurrency slot");
});

test("the opener refuses any ref but the exact case-sensitive main before running repository code", () => {
  const source = withoutComments(readReleaseWorkflow());
  const steps = stepsOf(blockOf(source, "backport", 2));
  const guard = steps[0];
  assert.match(guard, /^        run: test "\$GITHUB_REF" = 'refs\/heads\/main'$/m, "the opener's first step is the exact ref guard");
  assert.doesNotMatch(guard, /\$\{\{|^\s+(uses|env|if|continue-on-error):/m,
    "the guard reads only the runner's own GITHUB_REF and can neither be skipped nor tolerated");
  const firstCheckout = steps.findIndex((step) => /uses: actions\/checkout@/.test(step));
  assert.ok(firstCheckout > 0, "no checkout, action, or repository script precedes the guard");
  assert.ok(steps.slice(0, firstCheckout).every((step) => !/\buses:|node |npm |git /.test(step)));
  // GitHub's case-insensitive expression equality admits a case-variant
  // branch to the job condition; only the guard step stops it.
  assert.deepEqual(startedJobs(simulateReleaseGraph({ event: "workflow_dispatch", backportTag: "b384", ref: "refs/heads/Main" })),
    ["backport"], "the job condition alone cannot distinguish refs/heads/Main");
  const run = guard.match(/^        run: (.+)$/m)?.[1] ?? "";
  const exit = (ref: string) => spawnSync("bash", ["-c", run], { env: { PATH: process.env.PATH ?? "", GITHUB_REF: ref } }).status;
  assert.equal(exit("refs/heads/main"), 0, "the exact trusted ref passes");
  for (const ref of ["refs/heads/Main", "refs/heads/MAIN", "refs/heads/main-x", "refs/heads/main ", "refs/tags/main", "main", ""]) {
    assert.notEqual(exit(ref), 0, `${JSON.stringify(ref)} is refused before checkout`);
  }
});

test("a nonempty backport_tag on trusted main runs only the opener; any other context runs nothing", () => {
  const recovery = simulateReleaseGraph({ event: "workflow_dispatch", backportTag: "b384" });
  assert.deepEqual(startedJobs(recovery), ["backport"], "no eligibility, inventory, plan, verification, build, sign, or publish");
  for (const id of RELEASE_PRODUCER_JOBS) assert.equal(recovery[id], "skipped", `${id} never runs in recovery`);
  // The pending output cannot leak the producers back in.
  assert.deepEqual(startedJobs(simulateReleaseGraph({ event: "workflow_dispatch", backportTag: "b384", pending: "true" })), ["backport"]);
  // A maintainer re-running a failed recovery opener still runs only the opener.
  assert.deepEqual(startedJobs(simulateReleaseGraph({ event: "workflow_dispatch", backportTag: "b384", runAttempt: "2",
    retained: Object.fromEntries(RELEASE_PRODUCER_JOBS.map((id) => [id, "skipped"])) }),
  Object.fromEntries(RELEASE_PRODUCER_JOBS.map((id) => [id, "skipped"]))), ["backport"]);

  const refusals: Array<[string, ReleaseGraphRun]> = [
    ["a cancelled run", { event: "workflow_dispatch", backportTag: "b384", cancelled: true }],
    ["a fork", { event: "workflow_dispatch", backportTag: "b384", repository: "fork/pi-review-gate" }],
    ["another branch", { event: "workflow_dispatch", backportTag: "b384", ref: "refs/heads/topic" }],
    ["a tag ref", { event: "workflow_dispatch", backportTag: "b384", ref: "refs/tags/b384", refType: "tag" }],
    ["a scheduled event", { event: "schedule", backportTag: "b384" }],
    ["a push event", { event: "push", backportTag: "b384" }],
    ["a pull_request event", { event: "pull_request", backportTag: "b384" }],
  ];
  for (const [what, run] of refusals) {
    assert.deepEqual(startedJobs(simulateReleaseGraph(run)), [], `a backport_tag from ${what} runs no job at all`);
  }
});

test("the normal release graph is unchanged and the opener survives a legitimate retry's skipped verification", () => {
  const all = [...RELEASE_PRODUCER_JOBS, "backport"];
  for (const event of ["schedule", "workflow_dispatch"] as const) {
    assert.deepEqual(startedJobs(simulateReleaseGraph({ event })), all, `a ${event} build plan runs every job once`);
    assert.deepEqual(startedJobs(simulateReleaseGraph({ event, pending: "false" })), ["eligibility"],
      "no pending fragments: only eligibility, and the opener's condition never decodes an empty attempt");
    for (const outcome of ["no-change", "verify-published", "disabled", "unknown"]) {
      assert.deepEqual(startedJobs(simulateReleaseGraph({ event, outcome })), ["eligibility", "inventory", "preflight"],
        `a ${outcome} plan never reaches a producer or the opener`);
    }
    for (const failed of RELEASE_PRODUCER_JOBS) {
      const results = simulateReleaseGraph({ event, fail: { [failed]: "failure" } });
      assert.equal(results.backport, "skipped", `a failed ${failed} never opens a backport`);
      assert.equal(results.release === "success", false, `a failed ${failed} never publishes`);
    }
    assert.deepEqual(startedJobs(simulateReleaseGraph({ event, cancelled: true })), [], "a cancelled run starts nothing");
  }

  // Attempt 2 of live run 47900981914: the producers' attempt-1 results are
  // kept, the reused verification is re-evaluated (and skipped), and the failed
  // opener is re-run.
  const kept = { eligibility: "success", inventory: "success", preflight: "success", branch: "success",
    "verify-evidence": "success", "android-build": "success", "android-sign": "success", release: "success" };
  const retry: ReleaseGraphRun = { event: "schedule", runAttempt: "2", retained: kept };
  const preFix = "needs.preflight.outputs.outcome == 'build' && fromJSON(needs.preflight.outputs.attempt) <= " +
    "fromJSON(github.run_attempt) && needs.release.result == 'success'";
  const reproduced = simulateReleaseGraph({ ...retry, conditions: { backport: preFix } });
  assert.equal(reproduced.verify, "skipped", "the reused verification is re-evaluated as skipped on a later attempt");
  assert.equal(reproduced.backport, "skipped", "the simulator reproduces the live implicit-success() skip");
  const fixed = simulateReleaseGraph(retry);
  assert.deepEqual(startedJobs(fixed, kept), ["backport"], "only the opener re-runs, never a producer");
  assert.equal(fixed.backport, "success", "a legitimate retry opens the backport despite the skipped verification");
  // Re-evaluating (hence skipping) every producer between preflight and the
  // kept successful publisher changes nothing; the producers stay skipped.
  const planKept = { eligibility: "success", inventory: "success", preflight: "success" };
  const widened = simulateReleaseGraph({ event: "schedule", runAttempt: "2", retained: { ...planKept, release: "success" } });
  assert.deepEqual(startedJobs(widened, { ...planKept, release: "success" }), ["backport"]);
  // A re-evaluated publisher is skipped by its same-attempt guard and never
  // counts as the original successful publisher.
  const republish = simulateReleaseGraph({ event: "schedule", runAttempt: "2", retained: planKept });
  assert.deepEqual(startedJobs(republish, planKept), [], "a retry never re-runs a producer or opens without the original publisher");
  assert.equal(simulateReleaseGraph({ event: "workflow_dispatch", runAttempt: "3", retained: kept }).backport, "success");

  const inconsistent: Array<[string, ReleaseGraphRun]> = [
    ["a failed original publisher", { ...retry, retained: { ...kept, release: "failure" } }],
    ["a cancelled original publisher", { ...retry, retained: { ...kept, release: "cancelled" } }],
    ["a skipped original publisher", { ...retry, retained: { ...kept, release: "skipped" } }],
    ["a failed original preflight", { ...retry, retained: { ...kept, preflight: "failure" } }],
    ["a plan from a later attempt", { ...retry, planAttempt: "3" }],
    ["a non-build plan", { ...retry, outcome: "no-change" }],
    ["a cancelled retry", { ...retry, cancelled: true }],
    ["a retry from a fork", { ...retry, repository: "fork/pi-review-gate" }],
    ["a retry off main", { ...retry, ref: "refs/heads/topic" }],
    ["a nonempty backport_tag outside a dispatch, even beside kept producer results", { ...retry, backportTag: "b384" }],
  ];
  for (const [what, run] of inconsistent) {
    assert.equal(simulateReleaseGraph(run).backport, "skipped", `${what} never opens a backport`);
  }

  // Only the opener states a status function; every producer keeps GitHub's
  // implicit success() and its own unchanged gate.
  const source = withoutComments(readReleaseWorkflow());
  for (const id of RELEASE_PRODUCER_JOBS) {
    assert.doesNotMatch(releaseConditionOf(source, id), /\b(success|failure|cancelled|always)\(\)/, `${id} keeps the implicit success() guard`);
  }
  assert.match(releaseConditionOf(source, "backport"), /^!cancelled\(\) && /, "the opener states !cancelled() explicitly");
});

// --- Native Windows session-host alpha matrix caller (issue #211) ----------
// ci.yml calls .github/workflows/session-host-alpha.yml as a read-only reusable
// workflow so the native Windows session-host legs stay part of the complete
// verification set (ordinary runs and the reused release call) instead of a
// parallel automatic matrix. These are source-level DAG
// and trust-boundary contracts. They are NOT proof of live GitHub state: the
// required-context names a called matrix actually produces, and the repository
// ruleset that requires them, can only be confirmed from a live run and the live
// ruleset, neither of which these tests can observe. They also do not claim that
// a required-context list alone rejects a fabricated skipped conclusion — the
// design instead keeps every automatic verification path unconditional.

const SESSION_HOST_CALLER_JOB = "windows-session-host";

function sessionHostCallerBlock(): string {
  return blockOf(readWorkflow(), SESSION_HOST_CALLER_JOB, 2);
}

/** Evaluate any workflow's top-level concurrency group template for a context. */
function evaluateConcurrencyGroup(source: string, context: EventContext): string {
  const start = source.indexOf("\nconcurrency:");
  assert.ok(start !== -1, "expected a top-level concurrency block");
  const concurrency = source.slice(start, source.indexOf("\njobs:"));
  const match = concurrency.match(/^  group: (.+)$/m);
  assert.ok(match, "expected a concurrency group line");
  return renderTemplate(match[1], context);
}

test("ci calls the session-host alpha matrix as an unconditional read-only reusable job", () => {
  const source = readWorkflow();
  assert.ok(existsSync(sessionHostWorkflowPath),
    "the called matrix workflow must exist in the checkout: a missing callee fails closed at workflow-parse time, and a caller pointing at an absent file must never be tolerated");
  assert.match(source, new RegExp(`^  ${SESSION_HOST_CALLER_JOB}:$`, "m"),
    "the caller job id must stay stable: its name prefixes the two matrix contexts");
  const job = sessionHostCallerBlock();
  assert.match(job, /uses: \.\/\.github\/workflows\/session-host-alpha\.yml$/m,
    "the caller must invoke the local reusable matrix workflow by relative path");
  // Unconditional on every enforced trigger path: an `if:` here would be a way
  // to skip the native legs out of the verification set, and a `needs:` here
  // would let an earlier failure skip the matrix instead of reporting it.
  assert.doesNotMatch(job, /^ {4}(if|needs):/m,
    "the caller must carry no if:/needs: so the matrix runs on every enforced trigger path and can never be skipped out of the verification set");
  assert.match(jobPermissions(job) ?? "", /^      contents:\s*read$/m,
    "the caller-side grant must stay read-only so the effective token cannot widen");
  assert.doesNotMatch(job, /^ {4}secrets:/m, "no secret may be passed to the read-only verification matrix");
  assert.equal(blockOf(job, "with", 4).replace(/\s+$/, ""), "      target_sha: ${{ inputs.target_sha || '' }}",
    "the only input is the release target forwarded unchanged: empty for ordinary runs, the exact folded commit for a reused release call");
  assert.doesNotMatch(job, /runs-on:|steps:/,
    "a reusable-workflow job carries no runner or steps of its own");
  assert.doesNotMatch(job, /continue-on-error/,
    "the caller must not tolerate a failed matrix leg");
  // The caller itself must never be able to publish.
  assert.doesNotMatch(job, /contents:\s*write|gh release|uses: \.\/\.github\/workflows\/release\.yml/,
    "the verification caller must carry no publish path");
});

test("the complete verification set is the nine real legs and the Windows matrix still runs once", () => {
  const source = readWorkflow();
  const alpha = readSessionHostWorkflow();
  const alphaOn = alpha.slice(alpha.indexOf("\non:"));
  // The matrix no longer starts on its own: ci.yml is the only automatic path,
  // so exactly one automatic Windows session-host matrix runs per CI run.
  assert.match(alphaOn.slice(0, alphaOn.indexOf("\npermissions:")), /^  workflow_call:$/m,
    "the matrix must stay callable by ci.yml");
  assert.doesNotMatch(alphaOn.slice(0, alphaOn.indexOf("\npermissions:")), /^  (pull_request|push):/m,
    "an independent pull_request/push trigger would run a duplicate automatic Windows matrix beside the caller");
  assert.match(alphaOn, /^  workflow_dispatch:$/m,
    "the targeted single-commit host run must remain available");

  // Nine real verification legs: three Verify floors, the full suite, the two
  // native Windows jobs, the native macOS job, and the matrix's two Node lines.
  // They are every job of ci.yml, so the reused release call runs the same
  // nine legs as a main push.
  const verifyRows = matrixRows(blockOf(source, "verify", 2));
  assert.deepEqual(verifyRows.map((row) => row.version), ["22.23.5", "24.22.3", "26.13.1"],
    "three Verify legs at the exact patched floors");
  const alphaRows = matrixRows(blockOf(alpha, "windows-acceptance", 2));
  assert.deepEqual(alphaRows.map((row) => row.version), ["22.23.5", "24.22.3"],
    "the matrix contributes exactly two native legs");
  assert.equal(verifyRows.length + 1 + 2 + 1 + alphaRows.length, 9,
    "verify legs + full suite + two native Windows jobs + one native macOS job + two native session-host legs = nine verification legs");
  assert.deepEqual(topLevelJobIds(withoutComments(source)), CI_JOB_IDS,
    "every verification job is part of the reused set, and nothing else is");
  // No duplicated full suite or Windows matrix inside the callee: it runs its
  // own focused native tiers only.
  assert.doesNotMatch(alpha, /npm run test:run|npm run test:integration|dist-test\/tests\/\*\.test\.js/,
    "the called matrix must stay focused; the full suite stays in full-tests");
  assert.equal((source.match(/runs-on: windows-latest/g) ?? []).length, 2,
    "ci.yml itself keeps exactly two automatic Windows jobs; the third native matrix arrives only through the callee");
  assert.equal((source.match(/runs-on: macos-latest/g) ?? []).length, 1,
    "ci.yml keeps exactly one native macOS job: the native legs are never duplicated across jobs");
});

test("matrix keeps its fail-closed prerequisites, pins, and deadlines while reused", () => {
  const alpha = readSessionHostWorkflow();
  // Two original opt-in acceptance steps, the issue 776 console-attachment probe,
  // and the issue 922 Resume acceptance; the manifest contract pins which step
  // each opt-in belongs to.
  assert.equal((alpha.match(/PI_REVIEW_GATE_REQUIRE_WINDOWS_SESSION_HOST: "1"/g) ?? []).length, 4,
    "every opt-in fail-closed native acceptance step and the opt-in console-attachment probe must survive the reuse conversion");
  for (const required of [
    "Real public Windows ConPTY Main acceptance (opt-in, fail-closed)",
    "Real source launcher acceptance (cmd and direct PowerShell, opt-in, fail-closed)",
    "Named-pipe broker/reporter/protocol component tests",
    "Pure Windows helper-contract tests",
    "Real pinned-provider Windows workspace completion regression",
  ]) {
    assert.ok(alpha.includes(`- name: ${required}`), `the reused matrix must retain the ${required} step`);
  }
  // Unchanged finite bounds and read-only posture.
  // Issue 776 raised the finite job budget from 45 to 60 for its bounded native
  // steps, each of which carries its own step cap.
  assert.match(alpha, /^    timeout-minutes: 60$/m, "the job budget must stay the finite issue 776 budget");
  assert.match(alpha, /timeout-minutes: 10\n/, "the Main acceptance step cap must stay unchanged");
  assert.match(alpha, /timeout-minutes: 20\n/, "the launcher acceptance step cap must stay unchanged");
  assert.doesNotMatch(alpha, /continue-on-error/, "no step may tolerate a missing prerequisite");
  // The matrix job itself stays unconditional, and the only step condition is
  // the launcher acceptance prerequisite gate pinned by
  // tests/session-host-windows-workflow.test.ts. It can only start the launcher
  // more often than before, never vacuously and never on a cancelled run.
  assert.doesNotMatch(withoutComments(alpha), /^ {2,6}if:/m,
    "no matrix job may carry a condition: a conditional job could be skipped out of the enforced dependency set");
  assert.equal((withoutComments(alpha).match(/^ {8}if: /gm) ?? []).length, 1,
    "the launcher acceptance prerequisite gate must stay the only step condition: no other enforced native leg may become skippable");
  assert.match(alpha, /^permissions:\n  contents: read$/m, "the reused matrix stays read-only");
  assert.doesNotMatch(alpha, /contents:\s*write|secrets:|workflows:/,
    "reuse must not add a write grant or any secret surface");
  const alphaPins = pinnedActions(alpha);
  const ciPins = pinnedActions(readWorkflow());
  for (const reference of alphaPins) {
    assert.ok(ciPins.has(reference), `${reference} must stay pinned identically to ci.yml`);
  }
  assert.ok(alphaPins.size >= 2, "checkout and setup-node must stay SHA-pinned");
});

test("matrix concurrency can never cancel the caller, another PR head, or a main-push run", () => {
  const source = readWorkflow();
  const alpha = readSessionHostWorkflow();
  const mainSha = "a".repeat(40);
  const contexts: EventContext[] = [
    { eventName: "push", sha: mainSha },
    { eventName: "workflow_dispatch", sha: mainSha },
    { eventName: "pull_request", sha: "c".repeat(40), headRef: "feature-x", pullRequestNumber: 7 },
  ];
  for (const context of contexts) {
    const caller = evaluateConcurrencyGroup(source, context);
    const callee = evaluateConcurrencyGroup(alpha, context);
    assert.notEqual(callee, caller,
      `the matrix must never share the caller's pending slot (${context.eventName})`);
    assert.ok(callee.startsWith("session-host-alpha-"), `unexpected matrix group: ${callee}`);
    assert.ok(caller.startsWith("ci-"), `unexpected caller group: ${caller}`);
  }
  // A matrix run of one event can never replace another event's run, and a
  // targeted dispatch can never cancel the main push that publishes.
  assert.notEqual(
    evaluateConcurrencyGroup(alpha, { eventName: "push", sha: mainSha }),
    evaluateConcurrencyGroup(alpha, { eventName: "workflow_dispatch", sha: mainSha }),
    "a manual matrix dispatch must not share the main push group"
  );
  assert.notEqual(
    evaluateConcurrencyGroup(alpha, { eventName: "pull_request", sha: "d".repeat(40), pullRequestNumber: 1 }),
    evaluateConcurrencyGroup(alpha, { eventName: "pull_request", sha: "e".repeat(40), pullRequestNumber: 2 }),
    "distinct PRs must not share a matrix group"
  );
  assert.match(alpha, /^  cancel-in-progress: false$/m,
    "the matrix must never cancel a run: PR supersession belongs to the caller's own PR-only cancellation");
  assert.doesNotMatch(withoutComments(source), /cancel-in-progress: *true/,
    "ci.yml cancellation must stay event-conditional so a main push is never cancelled");
  // Ordinary matrix groups are byte-identical to the pre-reuse template.
  for (const context of contexts) {
    assert.equal(evaluateConcurrencyGroup(alpha, context),
      `session-host-alpha-${context.eventName}-${context.pullRequestNumber ?? context.sha}`,
      `the ordinary ${context.eventName} matrix group must not change`);
  }
});

test("a matrix reached through a reused release call takes its own per-run slot", () => {
  const source = readWorkflow();
  const alpha = readSessionHostWorkflow();
  const folded = "f".repeat(40);
  const mainTip = "a".repeat(40);
  // The nested matrix inherits the release caller's github context too.
  const release: EventContext = { eventName: "workflow_dispatch", sha: mainTip, workflow: "Release", targetSha: folded, runId: "77" };
  const releaseGroup = evaluateConcurrencyGroup(alpha, release);
  assert.equal(releaseGroup, `session-host-alpha-release-${folded}-77`);
  assert.notEqual(releaseGroup, evaluateConcurrencyGroup(alpha, { ...release, runId: "78" }),
    "two release runs never share a matrix slot");
  assert.notEqual(releaseGroup, evaluateConcurrencyGroup(source, release), "the matrix never shares its caller's slot");
  for (const context of [
    { eventName: "workflow_dispatch", sha: mainTip },
    { eventName: "workflow_dispatch", sha: folded },
    { eventName: "push", sha: folded },
    { eventName: "pull_request", sha: folded, pullRequestNumber: 9 },
  ] satisfies EventContext[]) {
    assert.notEqual(evaluateConcurrencyGroup(alpha, context), releaseGroup,
      `an ordinary or targeted ${context.eventName} matrix run can never replace the release verification's matrix`);
  }
});

test("failed, skipped, cancelled, or missing lanes fail the verification instead of passing it", () => {
  const source = readWorkflow();
  const job = sessionHostCallerBlock();
  // A failed or cancelled matrix leg fails the caller job, and through it the
  // whole CI run (or the reusing release job): nothing may tolerate it.
  assert.doesNotMatch(withoutComments(source), /continue-on-error|always\(\)|failure\(\)/,
    "no CI job or step may tolerate a failure or override the implicit success() guard");
  // Skipped: nothing on the enforced path may skip a lane. The full suite's
  // existing condition is the only job condition (true on every enforced path
  // and in the reused release call, asserted above), and the only ci.yml step
  // condition is the ordinary-dispatch-only diagnostic sampling.
  assert.doesNotMatch(job, /^ {4}if:/m, "a conditional caller could be skipped out of the verification set");
  const jobConditions = withoutComments(source).match(/^ {4}if: .+$/gm) ?? [];
  assert.deepEqual(jobConditions.length, 1, "only the full suite carries its existing job condition");
  assert.ok(blockOf(source, "full-tests", 2).includes(jobConditions[0]));
  const stepConditions = withoutComments(source).match(/^ {8}if: .+$/gm) ?? [];
  assert.deepEqual(stepConditions, ["        if: github.event_name == 'workflow_dispatch' && !inputs.target_sha"],
    "the diagnostic sampling stays the only ci.yml step condition");
  const alphaWorkflow = readSessionHostWorkflow();
  assert.doesNotMatch(withoutComments(alphaWorkflow), /^ {2,6}if:/m,
    "a conditional matrix job could be skipped out of the verification set");
  const alphaStepConditions = withoutComments(alphaWorkflow).match(/^ {8}if: (.+)$/gm) ?? [];
  assert.equal(alphaStepConditions.length, 1,
    "only the launcher acceptance step may carry a condition, so no enforced native leg can be skipped out of the verification set");
  assert.match(alphaStepConditions[0] ?? "", /\$\{\{ !cancelled\(\) && steps\.[a-z][a-z0-9_]*\.outcome == 'success' \}\}/,
    "the one condition must keep requiring a non-cancelled run and a successful prerequisite export, so a skipped launcher can only mean a real failure that already failed the job");
  assert.doesNotMatch(withoutComments(source), /secrets:\s*inherit/, "reuse must not widen the secret blast radius");
  // Missing: the callee must exist and stay read-only, or the whole run fails
  // to parse rather than reporting success.
  assert.ok(existsSync(sessionHostWorkflowPath), "the callee workflow must exist");
  assert.doesNotMatch(alphaWorkflow, /gh (release|pr merge|workflow run|repo deploy)|make release|npm publish/,
    "the reused matrix must not gain a publish path");
});

/** The nine stable check names (top-level contexts for ordinary CI runs). */
const CI_CHECK_NAMES = [
  "Verify (Node 22)", "Verify (Node 24)", "Verify (Node 26)",
  "Full suite (Node 24)",
  "Windows launcher (Node 22)",
  "Windows shell (Node 24)",
  "macOS native validation (Node 24)",
  "Session host alpha matrix / Windows session host alpha (Node 22)",
  "Session host alpha matrix / Windows session host alpha (Node 24)",
];

/**
 * The check names ci.yml and its called matrix emit, rendered from the job
 * `name:` templates and matrix rows, with a reusable caller's job name joined
 * by " / " as GitHub qualifies reusable-workflow jobs. Source-level only: the
 * live contexts and the ruleset requiring them are confirmed from a live run.
 */
function renderedCheckNames(): string[] {
  const source = readWorkflow();
  const alpha = readSessionHostWorkflow();
  const render = (template: string, row?: MatrixRow) =>
    template.replace("${{ matrix.node-major }}", row?.label ?? "<no matrix>");
  const names: string[] = [];
  for (const jobId of CI_JOB_IDS) {
    const job = blockOf(source, jobId, 2);
    const name = job.match(/^    name: (.+)$/m)?.[1];
    assert.ok(name, `job ${jobId} carries an explicit stable name`);
    if (/^    uses: /m.test(job)) {
      const callee = blockOf(alpha, "windows-acceptance", 2);
      const calleeName = callee.match(/^    name: (.+)$/m)?.[1] ?? "";
      for (const row of matrixRows(callee)) names.push(`${name} / ${render(calleeName, row)}`);
    } else if (/^      matrix:$/m.test(job)) {
      for (const row of matrixRows(job)) names.push(render(name, row));
    } else {
      names.push(name);
    }
  }
  return names;
}

test("the nine ordinary CI check names stay byte-identical", () => {
  assert.deepEqual(renderedCheckNames().sort(), [...CI_CHECK_NAMES].sort(),
    "no required context may be renamed, added, or dropped by the release reuse");
  // The release branch's CI proof matches live job names against its own list.
  // Hold that shipped list to the workflow too, so the two cannot drift apart
  // and leave every release waiting on a job that no longer exists.
  const { CI_JOBS } = loadReleaseModule<{ CI_JOBS: string[] }>("branch-plan.cjs");
  assert.deepEqual([...CI_JOBS].sort(), renderedCheckNames().sort(),
    "the release CI proof must expect exactly the jobs the workflow emits");
  const callerName = sessionHostCallerBlock().match(/^    name: (.+)$/m);
  assert.ok(callerName, "the caller job must carry an explicit stable name");
  assert.equal(callerName![1], "Session host alpha matrix",
    "the caller's stable name is the qualified-context prefix of the two matrix legs");
  // A reused release call qualifies the same nine names under its own caller
  // job name, leaving the ordinary top-level contexts untouched.
  const releaseContexts = CI_CHECK_NAMES.map((name) => `${RELEASE_VERIFY_JOB_NAME} / ${name}`);
  assert.equal(new Set(releaseContexts).size, 9);
  for (const name of releaseContexts) {
    assert.ok(!CI_CHECK_NAMES.includes(name), `a release context never shadows an ordinary required context: ${name}`);
  }
});

test("windows launcher job runs the native .cmd coverage on every enforced trigger path", () => {
  const source = readWorkflow();
  const job = blockOf(source, "windows-launcher", 2);
  assert.match(source, /^  windows-launcher:$/m, "the job id must stay stable for downstream callers");
  assert.match(job, /runs-on: windows-latest/,
    "the .cmd launcher and helper need a genuinely native Windows runner");
  assert.match(job, /name: Windows launcher \(Node 22\)/,
    "the native job name keeps the stable per-major label, so a Node 22 patch or minor floor bump never renames this required context");
  assert.match(job, /^          node-version: 22\.23\.5$/m, "the patched Node 22 security floor must be exercised natively");
  assert.doesNotMatch(withoutComments(job), /22\.19\.0/, "the native job must not keep selecting or naming the superseded Node 22 floor");
  assert.match(job, /PI_REVIEW_GATE_SKIP_PLAYWRIGHT_CHROMIUM: "1"/,
    "the launcher tier needs no browser, so Chromium provisioning stays skipped");
  assert.match(job, /run: npm run build:test/,
    "dist-test is not checked in: the job must compile the tests it runs");
  assert.match(job, /run: node --test dist-test\/tests\/launcher-cmd\.test\.js/,
    "the focused launcher test file (including native win32 cases) must run");
  assert.match(job, /run: npm run build$/m,
    "the launcher's development build seam must be validated with the native toolchain");
  assert.match(job, /run: node scripts\/check-docs\.cjs/,
    "the public docs surface must validate with the same deterministic rules");
  assert.doesNotMatch(job, /shellcheck/, "shellcheck is unavailable on Windows runners");
  for (const line of job.split("\n").filter((candidate) => candidate.includes("run:"))) {
    assert.doesNotMatch(line, /npm run test:run|npm run test:integration/,
      `the native job must stay focused on launcher coverage, not the full suite: ${line.trim()}`);
  }

  // Keep the pre-existing native Windows regression suites as required steps;
  // the installed-Pi smoke is additive, not a replacement for launcher/Git
  // checkpoint/child-process coverage.
  for (const requiredStep of [
    "Windows Git checkpoint native smoke",
    "Windows raw checkpoint regressions",
    "Windows exact source identity regressions",
    "Launcher tests (helper pipeline + native .cmd cases)",
    "Pi child launch tests (alias-independent, native Windows)",
    "Docs checker regression tests",
  ]) {
    assert.ok(job.includes(`- name: ${requiredStep}`), `native Windows job must retain ${requiredStep}`);
  }
});

test("bounded cleanup ownership regressions run natively after the unchanged launcher race tier", () => {
  const job = blockOf(readWorkflow(), "windows-launcher", 2);
  const launcherName = "Launcher tests (helper pipeline + native .cmd cases)";
  const cleanupName = "Bounded cleanup-lock ownership regressions (native Windows)";
  const launcher = withoutComments(stepOf(job, launcherName));
  const cleanup = withoutComments(stepOf(job, cleanupName));
  // These two existing YAML steps use single-line run values, not the block
  // scalars the sampling helper stepRunOf parses.
  assert.equal(launcher.match(/^        run: ([^\r\n]+)$/m)?.[1], "node --test dist-test/tests/launcher-cmd.test.js",
    "the original eight-racer tier keeps its exact command and concurrency");
  assert.equal(cleanup.match(/^        run: ([^\r\n]+)$/m)?.[1],
    "node --test --test-concurrency=1 dist-test/tests/prepare-application-cleanup-probe.test.js",
    "the complete ownership module runs separately and sequentially, without a case filter or retry");
  assert.ok(job.indexOf(`- name: ${cleanupName}`) > job.indexOf(`- name: ${launcherName}`),
    "the additional helper probes never precede or warm the original cold-launch tier");
  assert.doesNotMatch(cleanup, /^\s*if:|continue-on-error|timeout-minutes/m,
    "native ownership coverage is unconditional and adds no new timeout or error exemption");
  assert.match(job, /^    timeout-minutes: 25\s*$/m,
    "the Windows job budget is exactly 25 minutes");
});

test("native Windows launcher job freshly installs the pinned Pi and requires exact command-path coverage", () => {
  const job = blockOf(readWorkflow(), "windows-launcher", 2);
  const installStart = job.indexOf("      - name: Install fresh locked Pi runtime (native Windows)");
  const smokeStart = job.indexOf("      - name: Installed Pi command RPC and registration smoke (native Windows)");
  assert.ok(installStart >= 0, "the native job must install a separate full Pi runtime");
  assert.ok(smokeStart > installStart, "the native smoke must run after the fresh runtime install");
  const install = job.slice(installStart, smokeStart);
  assert.match(install, /Join-Path \$env:RUNNER_TEMP "pi-ui-runtime"/,
    "the Windows Pi runtime must live in RUNNER_TEMP, outside the checkout and developer profile");
  assert.match(install, /Remove-Item -LiteralPath \$runtime -Recurse -Force/,
    "the Windows runtime directory must be clean before installation");
  assert.match(install, /Copy-Item scripts\/ci\/pi-ui-runtime\/package\.json, scripts\/ci\/pi-ui-runtime\/package-lock\.json/,
    "the native install must use the canonical locked manifest");
  assert.match(install, /npm ci --no-audit --no-fund/,
    "the native runtime must be installed from the exact lock, not global/ambient Pi or a floating installer");
  const smoke = job.slice(smokeStart, job.indexOf("      - name:", smokeStart + 1));
  assert.match(smoke, /node --test dist-test\/tests\/pi-installed-launch\.test\.js/,
    "the native Windows host must run the actual installed-command RPC/registration smoke");
  assert.match(smoke, /PI_REVIEW_GATE_INSTALLED_PI_BIN: \$\{\{ runner\.temp \}\}\\pi-ui-runtime\\node_modules\\\.bin/,
    "the Windows smoke must resolve npm's actual installed pi.cmd bin directory");
  assert.match(smoke, /PI_REVIEW_GATE_INSTALLED_AGENT: \$\{\{ runner\.temp \}\}\\pi-ui-runtime\\node_modules\\@earendil-works\\pi-coding-agent/,
    "the Windows smoke must pin the exact installed package root");
  assert.match(smoke, /PI_REVIEW_GATE_CANDIDATE_ENTRY: \$\{\{ github\.workspace \}\}\\dist\\src\\index\.js/,
    "the Windows smoke must load the built candidate extension");
  assert.match(smoke, /PI_REVIEW_GATE_REQUIRE_PI_HOST: "1"/,
    "missing installed-host/bin/candidate prerequisites must hard-fail on Windows");
  assert.match(smoke, /PI_REVIEW_GATE_EXPECT_PI_VERSION: "1\.12\.0"/,
    "the native smoke must require the actual Pi CLI to report exact 1.12.0");
  assert.doesNotMatch(smoke, /continue-on-error|t\.skip\(/,
    "the native installed-command smoke is required, never an optional skip");

  const childStart = job.indexOf("      - name: Pi child launch tests (alias-independent, native Windows)");
  assert.ok(childStart > smokeStart, "the child adapter regressions must run against the installed runtime");
  const child = job.slice(childStart, job.indexOf("      - name:", childStart + 1));
  for (const name of ["PI_REVIEW_GATE_INSTALLED_PI_BIN", "PI_REVIEW_GATE_INSTALLED_AGENT", "PI_REVIEW_GATE_CANDIDATE_ENTRY"]) {
    assert.match(child, new RegExp(`${name}:`), `the real child cases must receive ${name}`);
  }
  assert.match(child, /PI_REVIEW_GATE_REQUIRE_PI_HOST: "1"/,
    "the real child registration cases must fail rather than skip missing Windows prerequisites");
  assert.match(child, /PI_REVIEW_GATE_EXPECT_PI_VERSION: "1\.12\.0"/,
    "the Windows real child cases must use the same exact 1.12.0 runtime");
  assert.match(child, /run: node --test dist-test\/tests\/pi-child-launch\.test\.js dist-test\/tests\/pi-child-teardown\.test\.js/,
    "native Windows must also exercise bounded reviewer, RPC executor, and recovery teardown");

  const shell = blockOf(readWorkflow(), "windows-shell", 2);
  for (const suite of [
    "dist-test/tests/background-shell-windows.test.js",
    "dist-test/tests/background-shell-acknowledged-settlement.test.js",
    "dist-test/tests/background-shell-jobs.test.js",
    "dist-test/tests/background-process-readiness.test.js",
    // #421: the real native PowerShell host probe behind shell parity.
    "dist-test/tests/native-powershell-support.test.js",
  ]) {
    assert.ok(shell.includes(suite), `the separate Windows shell cleanup suite must remain required: ${suite}`);
  }
});

// #405: Windows PowerShell discovery follows Pi's chain (PATH plus the two
// standard install locations) with one retry when the `where` lookup times
// out. The windows-shell runner image provides PowerShell 7, so an absence on
// this job is a failure rather than a silent loss of the pwsh coverage, and
// one non-gating step explains such a failure.
const PWSH_DIAGNOSTICS_STEP = "PowerShell 7 prerequisite diagnostics";
const WINDOWS_SHELL_TEST_STEP = "Run Windows shell tests (native)";

test("the Windows shell job requires PowerShell 7 and diagnoses its discovery (#405)", () => {
  const job = blockOf(readWorkflow(), "windows-shell", 2);
  const diagnostics = stepOf(job, PWSH_DIAGNOSTICS_STEP);
  const shellTests = stepOf(job, WINDOWS_SHELL_TEST_STEP);
  assert.ok(
    job.indexOf(`      - name: ${PWSH_DIAGNOSTICS_STEP}`) < job.indexOf(`      - name: ${WINDOWS_SHELL_TEST_STEP}`),
    "the diagnostics must run before the shell tests they explain",
  );
  assert.match(diagnostics, /^        shell: pwsh$/m, "the diagnostics read the shell the job tests");
  assert.match(diagnostics, /^\s*\$PSVersionTable\.PSVersion$/m, "the running PowerShell edition is printed");
  assert.match(diagnostics, /\(Get-Command pwsh\.exe -All -ErrorAction SilentlyContinue\)\.Source/,
    "every pwsh.exe on PATH is printed, and a missing one never fails the step");
  assert.match(diagnostics, /Test-Path "\$env:ProgramFiles\\PowerShell\\7\\pwsh\.exe"/,
    "the #405 install-location fallback candidate is reported");
  assert.match(diagnostics, /Measure-Command \{\s*\n\s*node -e /,
    "the where lookup's elapsed time is measured, through a bounded subprocess rather than a step command");
  assert.doesNotMatch(diagnostics, /^\s*(?:where\.exe|& where)/m,
    "where.exe is never invoked as a step command whose not-found status the step could inherit");
  const whereProbeBound = /timeout: (\d+)/.exec(diagnostics)?.[1];
  assert.ok(whereProbeBound !== undefined,
    "the where probe declares a fixed spawnSync timeout, so a stalled lookup cannot consume the job budget");
  assert.ok(Number(whereProbeBound) > 0 && Number(whereProbeBound) <= 30_000,
    `the where probe's bound stays finite and far below the job budget: ${whereProbeBound}`);
  // Diagnosis only: it must not become a new gate, exemption, or deadline, and
  // it must build or test nothing.
  assert.doesNotMatch(diagnostics, /^        (if|continue-on-error|timeout-minutes):/m,
    "the diagnostics step gates nothing and adds no new timeout or error exemption");
  assert.match(diagnostics, /^\s*exit 0\s*$/m,
    "the step reports the child's error or not-found status instead of propagating it as its own exit code");
  assert.doesNotMatch(withoutComments(diagnostics), /npm (?:run )?test(?![\w:-])|npm run build(?![\w:-])/,
    "the diagnostics step builds and tests nothing");

  assert.match(stepEnvOf(shellTests), /^\s*PI_REVIEW_GATE_REQUIRE_PWSH: "1"$/m,
    "the Windows shell test step must require PowerShell 7 instead of skipping its pwsh coverage");
  for (const step of stepsOf(job)) {
    if (step.includes(`      - name: ${WINDOWS_SHELL_TEST_STEP}`)) continue;
    assert.doesNotMatch(withoutComments(step), /PI_REVIEW_GATE_REQUIRE_PWSH/,
      "the requirement stays scoped to the one step whose tests read it");
  }
});

test("native Windows child step includes production cancellation settlement and unknown-exception regressions", () => {
  const job = blockOf(readWorkflow(), "windows-launcher", 2);
  const child = withoutComments(stepOf(job, CHILD_LAUNCH_STEP));
  const suites = [
    "pi-child-launch",
    "pi-child-teardown",
    "pi-settlement-lineage-diagnostics",
    "review-cancellation-settlement",
    "review-cancellation-unknown",
  ].map((name) => `dist-test/tests/${name}.test.js`);
  assert.match(child, new RegExp(`^        run: ${escapeRegExp(`node --test ${suites.join(" ")}`)}\\s*$`, "m"),
    "#397 regressions must run in the same native step with all previous child-process coverage and no changed test flags");
  assert.doesNotMatch(child, /^        (?:if|continue-on-error|timeout-minutes):/m,
    "the required child step must not gain a skip, tolerated failure, or new timeout policy");
});

// --- Manual-dispatch compaction lineage sampling (#335 follow-up) ----------
// The exact-head diagnostic run of the settlement-lineage stage codes collected
// no refusal, so the workflow carries one finite sampling step. These assertions
// pin it as evidence collection and nothing else: inert on every required-check
// trigger path, exactly five fresh invocations of the one existing compiled case,
// every predetermined sample run regardless of an earlier failure, any failure
// failing the step, and no new configuration, model call, or deadline.

const SAMPLING_STEP = "Compaction lineage sampling (manual dispatch only)";
const CHILD_LAUNCH_STEP = "Pi child launch tests (alias-independent, native Windows)";
const COMPACTION_CASE_TITLE = "executor compaction recovery launches the default pi child through the same resolver";
const COMPACTION_SAMPLE_COUNT = 5;

/** One named step inside a job block: from its entry to the next step entry. */
function stepOf(jobBlock: string, stepName: string): string {
  const start = jobBlock.indexOf(`      - name: ${stepName}`);
  assert.ok(start >= 0, `the ${stepName} step must exist`);
  const after = jobBlock.slice(start + 1);
  const next = after.search(/^      - /m);
  return next === -1 ? after : after.slice(0, next);
}

/** Every step entry in a job block, in file order. */
function stepsOf(jobBlock: string): string[] {
  const steps: string[] = [];
  let current: string[] | null = null;
  for (const line of jobBlock.split("\n")) {
    if (/^      - /.test(line)) {
      if (current) steps.push(current.join("\n"));
      current = [line];
      continue;
    }
    if (current) current.push(line);
  }
  if (current) steps.push(current.join("\n"));
  return steps;
}

/** A step's `env:` mapping lines, or the empty string when it declares none. */
function stepEnvOf(stepBlock: string): string {
  const match = stepBlock.match(/^        env:\n((?:          .*\n?)*)/m);
  return match ? match[1] : "";
}

/** A step's block-scalar `run:` body. */
function stepRunOf(stepBlock: string): string {
  const match = stepBlock.match(/^        run: \|\n((?:          .*\n?)*)/m);
  assert.ok(match, "the step must carry a block-scalar run body");
  return match[1];
}

/** The sampling loop body: from the counted `while` line to its own closing brace. */
function samplingLoopBody(run: string): string {
  const lines = run.split("\n");
  const start = lines.findIndex((line) => /^          while \(\$samples -lt \d+\) \{$/.test(line));
  assert.ok(start !== -1, "the samples must be driven by a counted while loop over $samples");
  const body: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (line === "          }") break;
    body.push(line);
  }
  assert.ok(body.length > 0, "the sampling loop must have a body");
  return body.join("\n");
}

test("compaction lineage sampling runs only on ordinary manual dispatch with the pinned Pi environment", () => {
  const job = blockOf(readWorkflow(), "windows-launcher", 2);
  assert.doesNotMatch(readWorkflow(), /^  [a-z-]*sampl[a-z-]*:$/m,
    "sampling must stay a step of the existing Windows launcher job, never a new job");
  assert.doesNotMatch(job, /^    if:/m,
    "the Windows launcher job itself must stay unconditional so every enforced trigger path keeps its required native coverage");

  const dispatchGated = stepsOf(job).filter((step) => /^        if: .*workflow_dispatch/m.test(step));
  assert.equal(dispatchGated.length, 1, "exactly one Windows launcher step may be manual-dispatch gated");
  assert.ok(dispatchGated[0].includes(`- name: ${SAMPLING_STEP}`),
    "the manual-dispatch gate belongs to the compaction lineage sampling step alone");

  const step = stepOf(job, SAMPLING_STEP);
  const condition = step.match(/^        if: (.+)$/m)?.[1] ?? "";
  assert.equal(condition, "github.event_name == 'workflow_dispatch' && !inputs.target_sha",
    "the sampling step is gated on an ordinary manual dispatch: a reused release call inherits its caller's event name, so the empty release target is what tells the two apart");
  // The diagnostic samples run only for an ordinary manual CI dispatch: never
  // for pull requests or pushes, and never in a reused release call (scheduled
  // or dispatched), which runs exactly the main-push lanes.
  const folded = "f".repeat(40);
  const runs: [EventContext, boolean][] = [
    [{ eventName: "workflow_dispatch", sha: "a".repeat(40) }, true],
    [{ eventName: "push", sha: "a".repeat(40) }, false],
    [{ eventName: "pull_request", sha: "c".repeat(40), pullRequestNumber: 4 }, false],
    [{ eventName: "workflow_dispatch", sha: "a".repeat(40), workflow: "Release", targetSha: folded }, false],
    [{ eventName: "schedule", sha: "a".repeat(40), workflow: "Release", targetSha: folded }, false],
  ];
  for (const [context, expected] of runs) {
    assert.equal(evaluateCondition(condition, context), expected,
      `sampling for ${context.eventName}${context.targetSha ? " (reused release call)" : ""}`);
  }

  // Same pinned installed Pi 1.12.0 environment as the required child-launch step:
  // no new configuration surface, and missing prerequisites still hard-fail.
  const child = stepOf(job, CHILD_LAUNCH_STEP);
  assert.ok(job.indexOf(`- name: ${CHILD_LAUNCH_STEP}`) < job.indexOf(`- name: ${SAMPLING_STEP}`),
    "the samples must run against the installed runtime the child-launch step provisions");
  assert.equal(stepEnvOf(step), stepEnvOf(child),
    "the sampling step must reuse the child-launch step's pinned installed-Pi environment exactly: no new flags, no relaxed host gate");
  assert.match(stepEnvOf(step), /PI_REVIEW_GATE_REQUIRE_PI_HOST: "1"/,
    "missing installed-host prerequisites must fail the sample rather than skip it");
  assert.match(stepEnvOf(step), /PI_REVIEW_GATE_EXPECT_PI_VERSION: "1\.12\.0"/,
    "the samples must use the same exact Pi 1.12.0 runtime as the required native step");
  assert.doesNotMatch(step, /continue-on-error/,
    "a sampling failure must fail the step; it can never be tolerated into green");
  assert.doesNotMatch(step, /--model|API_KEY|OPENAI|ANTHROPIC|provider/i,
    "the samples must not add a provider or model call");

  // Bounded, and bounded only by this step: the job cap and every deadline inside
  // the tested process/lineage paths stay exactly as they were.
  assert.match(step, /^        timeout-minutes: 10\s*$/m,
    "the sampling step must carry its own finite cap");
  assert.match(job, /^    timeout-minutes: 25\s*$/m,
    "the Windows launcher job cap must stay exactly 25 minutes; the samples fit inside it");
  assert.doesNotMatch(stepRunOf(step), /--test-timeout|--test-concurrency|--test-only/,
    "the sampling command must not add or relax per-test bounds or selection beyond the anchored name pattern");
});

test("compaction lineage sampling runs five fixed fresh samples and fails on any failed sample", () => {
  const job = blockOf(readWorkflow(), "windows-launcher", 2);
  const run = stepRunOf(stepOf(job, SAMPLING_STEP));

  // The sampled case is the existing compiled case, selected by an anchored
  // exact-title pattern that matches exactly one test in the file. A rename must
  // fail here rather than turn every sample into a vacuous green.
  const testSource = readText(join(projectRoot, "tests", "pi-child-launch.test.ts"));
  const titles = [...testSource.matchAll(/^test\("([^"]+)"/gm)].map((match) => match[1]);
  assert.ok(titles.includes(COMPACTION_CASE_TITLE),
    "the sampled case must keep its exact title in tests/pi-child-launch.test.ts");
  assert.doesNotMatch(COMPACTION_CASE_TITLE, /[.*+?^${}()|[\]\\]/,
    "the anchored-pattern assertions below assume a metacharacter-free case title");
  const titleAssignment = run.match(/^          \$title = '([^']+)'\s*$/m);
  assert.ok(titleAssignment, "the sampled case title must be pinned verbatim in the step");
  assert.equal(titleAssignment[1], COMPACTION_CASE_TITLE);
  assert.match(run, /^          \$pattern = '\^' \+ \$title \+ '\$'$/m,
    "the selection pattern must anchor the exact case title with ^ and $");
  assert.equal(titles.filter((title) => new RegExp(`^${COMPACTION_CASE_TITLE}$`).test(title)).length, 1,
    "the anchored pattern must select exactly the one sampled case");

  // Exactly one test invocation exists in the step: the five samples come from the
  // counted loop, never from duplicated, fallback, or retry command lines.
  const invocations = run.match(/^\s*node --test .*$/gm) ?? [];
  assert.equal(invocations.length, 1,
    "the step must contain exactly one test invocation: five samples come from the counted loop, never from repeated or fallback command lines");
  assert.match(invocations[0], /--test-name-pattern="\$pattern"/,
    "each sample must select the case through the anchored pattern");
  assert.match(run, /^          \$suite = 'dist-test\/tests\/pi-child-launch\.test\.js'\s*$/m,
    "the sampled suite must be the existing compiled child-launch file");
  assert.ok(invocations[0].trim().endsWith("$suite"),
    "each sample must run only that one existing compiled suite file, with no additional targets");
  assert.equal((run.match(/dist-test\/tests\/[\w.-]+/g) ?? []).length, 1,
    "exactly one compiled test file may be named anywhere in the step");
  assert.doesNotMatch(invocations[0], /--test-update|sed |perl |Set-Content|Out-File|Add-Content/,
    "the step must not rewrite the sampled test, its assertions, or its fixtures");

  // Fixed size, one increment per iteration, no early exit, accumulated failure.
  assert.match(run, new RegExp(`^          while \\(\\$samples -lt ${COMPACTION_SAMPLE_COUNT}\\) \\{$`, "m"),
    `the loop must be fixed at exactly ${COMPACTION_SAMPLE_COUNT} predetermined samples`);
  assert.equal((run.match(/-lt \d+/g) ?? []).length, 1, "the sample count must appear exactly once, as the loop bound");
  const loop = samplingLoopBody(run);
  assert.equal((loop.match(/\$samples\+\+/g) ?? []).length, 1,
    "one sample consumed per iteration: no sample is ever rerun");
  assert.doesNotMatch(loop, /^\s*(?:break|continue|exit)\b|;\s*(?:break|continue|exit)\b/m,
    "an earlier failure must never stop a later predetermined sample or leave the loop early");
  assert.match(loop, /\$ran = \(Test-Path[\s\S]*Select-String[\s\S]*-SimpleMatch -Quiet\)/,
    "a sample counts only when the anchored case actually ran: a filtered zero-test run must not report green");
  assert.equal((loop.match(/\$failed\+\+/g) ?? []).length, 2,
    "both failure paths must accumulate: a nonzero sample exit and a sample that ran no matching case");
  assert.match(run, /if \(\$failed -gt 0\) \{[\s\S]*exit 1/,
    "any accumulated sample failure must fail the step");
  assert.equal((run.match(/^\s*exit \d+$/gm) ?? []).length, 1,
    "the step exits exactly once, after every sample has run");
  assert.ok(run.indexOf("exit 1") > run.indexOf("fixed samples passed"),
    "the failure exit must come after the post-loop summary, never inside the sampling loop");
  assert.doesNotMatch(run, /\|\| *true|-RetryCount|retry/i, "no retry-for-green path is allowed anywhere in the step");
});

/**
 * Per-line Node security floors (November 2026 Node.js security releases).
 * A bare `>=22.23.5` would still admit unpatched 24.x and 26.x releases, so
 * the engine range distinguishes each supported line's floor while leaving
 * other majors' existing eligibility (23.x, 25.x, and later majors) unchanged.
 */
const NODE_ENGINE_RANGE = ">=22.23.5 <24.0.0 || >=24.22.3 <26.0.0 || >=26.13.1";

test("engine floor, CI minimum, and locked Pi fixtures stay consistent", () => {
  // Keep the package engine floors aligned with CI's per-line minimums; the
  // independently pinned Pi test runtimes retain their own version contracts.
  const pkg = readRootPackageJson();
  assert.equal(pkg.engines?.node, NODE_ENGINE_RANGE,
    "the package engine range must carry each supported line's patched security floor");
  const rootLock = readRootLock() as { packages?: Record<string, { engines?: { node?: string } }> };
  assert.equal(rootLock.packages?.[""]?.engines?.node, pkg.engines?.node,
    "the lock's root package must mirror the engine floor exactly");
  const source = readWorkflow();
  assert.deepEqual(matrixRows(blockOf(source, "verify", 2)).map((row) => row.version),
    ["22.23.5", "24.22.3", "26.13.1"],
    "CI's matrix must exercise each engine line's exact floor, never an older Node");
  assert.doesNotMatch(withoutComments(source), /node-version: 24\.x|22\.19\.0/,
    "no CI selection or check name may keep a floating Node 24 line or the superseded Node 22 floor");
  assert.match(source, /^          node-version: 22\.23\.5$/m,
    "the native Windows floor job must exercise the same patched Node 22 engine floor");
  // Both CI runtime fixtures name the exact Pi 1.12.0 release, above the alpha's
  // stable 1.0.4 minimum.
  const agentManifest = JSON.parse(
    readFileSync(join(projectRoot, "scripts", "ci", "pi-agent-runtime", "package.json"), "utf8"),
  ) as { dependencies?: Record<string, string> };
  assert.equal(agentManifest.dependencies?.["@earendil-works/pi-agent-core"], "1.12.0",
    "the agent-core runtime must stay pinned to the exact Pi 1.12.0 release");
  assert.equal(readPiUiRuntimeManifest().dependencies?.["@earendil-works/pi-coding-agent"], "1.12.0",
    "the Pi UI runtime must stay pinned to the exact Pi 1.12.0 release");
  // One Pi release, four legs: the browser agent-core fixture, the pinned full
  // UI fixture, the sidebar's managed fallback default, and the shipped TUI
  // alias. #850 was exactly this drift — the agent-core fixture left behind on
  // its own older release while the UI and managed pins moved — so each leg is
  // contracted by equality against the managed default, not merely repeated as
  // a literal that a partial bump could still leave behind.
  const managedDefault = /const PI_PROVISION_VERSION = "([\d.]+)"/u
    .exec(readText(join(projectRoot, "scripts", "pi-review-sessions.cjs")))?.[1];
  assert.equal(managedDefault, readPiUiRuntimeManifest().dependencies?.["@earendil-works/pi-coding-agent"],
    "the managed fallback default and the pinned UI runtime must track the same exact Pi release");
  assert.equal(agentManifest.dependencies?.["@earendil-works/pi-agent-core"], managedDefault,
    "the browser agent-core fixture must track the same exact Pi release as the managed fallback default (#850)");
  assert.equal(pkg.dependencies?.["pi-session-host-tui"], `npm:@earendil-works/pi-tui@${managedDefault}`,
    "the shipped TUI alias must pin the same exact Pi release as the managed fallback default");
});

test("Windows shell and the release workflow select the exact patched Node 24 floor", () => {
  // A floating 24.x can be satisfied by an older runner tool-cache entry, so
  // every remaining Node 24 selection names the exact patched floor.
  const shell = blockOf(readWorkflow(), "windows-shell", 2);
  assert.match(shell, /name: Windows shell \(Node 24\)/, "the Windows shell check name keeps naming its Node line");
  assert.match(shell, /^          node-version: 24\.22\.3$/m);
  const release = withoutComments(readReleaseWorkflow());
  const selections = [...release.matchAll(/^\s*node-version: (\S+)$/gm)].map((match) => match[1]);
  for (const id of ["android-build", "android-sign", "release"]) {
    assert.match(blockOf(release, id, 2), /^          node-version: 24\.22\.3$/m,
      `${id} must explicitly select the pinned Node runtime`);
  }
  assert.deepEqual(selections, Array(selections.length).fill("24.22.3"),
    "every release job that selects Node must select the exact patched Node 24 floor");
});

test("Android release jobs select the pinned Temurin JDK with the exact vendor selector", () => {
  // The pinned actions/setup-java rejects the four-component canonical `21.0.13.1+2`
  // label and resolves a requested version that carries build metadata with
  // semver.compareBuild. Adoptium's official metadata for jdk-21.0.13.1+2 publishes
  // that same build as semver `21.0.13+100000002.0.LTS`, so every setup-java step must
  // quote exactly that vendor selector; this is a source-level contract, not proof of
  // an installed tool.
  const source = withoutComments(readReleaseWorkflow());
  const steps = setupJavaSteps(source);
  assert.equal(steps.length, 3, "the builder, signer, and publisher each provision the pinned JDK");
  for (const step of steps) {
    assert.match(step, /^\s*- uses: actions\/setup-java@dded0888837ed1f317902acf8a20df0ad188d165 # v5\.0\.0$/m,
      "the JDK provisioner stays on its independently verified immutable pin");
    assert.match(step, /^\s*distribution: temurin$/m);
    assert.match(step, /^\s*java-version: '21\.0\.13\+100000002\.0\.LTS'$/m,
      "the selector must stay quoted so YAML keeps the vendor build metadata intact");
  }
  assert.doesNotMatch(source, /java-version:\s*'?21\.0\.13\.1\+2'?\s*$/m,
    "the unsatisfiable canonical label must not be used as a selector anywhere in the release builder");
  assert.doesNotMatch(source, /java-version:\s*'?(?:latest|openjdk|21(?:\.x|\.\*)?)'?,?\s*$/im,
    "no floating major, wildcard, or latest JDK selection may replace the pinned build");
});

test("activation tests keep the default runtime role in CI", () => {
  const source = readWorkflow();
  assert.doesNotMatch(source, /^ *PI_REVIEW_GATE_RUNTIME_ROLE:.*$/m,
    "PI_REVIEW_GATE_RUNTIME_ROLE must stay unset so activation tests observe default behavior");
});

test("the native Windows storage step also runs the Network storage protection proofs (Refs #494)", () => {
  const job = blockOf(readWorkflow(), "windows-launcher", 2);
  const step = stepOf(job, "Protected peer state and native ACL storage (not terminal UI readiness)");
  assert.match(step, /^        timeout-minutes: 8$/m, "the step keeps its existing cap");
  const run = step.match(/^        run: (.+)$/m)?.[1] ?? "";
  for (const file of [
    "session-host-peer-state-permissions-windows-native",
    "session-host-network-peer-state-default",
    "session-host-storage-protection-windows-native",
  ]) {
    assert.ok(run.includes(`dist-test/tests/${file}.test.js`), `${file} runs in the native storage step`);
  }
  assert.match(run, /--test-concurrency=1 --test-timeout=120000/, "the native storage files stay serialized and bounded");
});

// Issue #277: the native interactive CLI hosting path is only proven on a real
// Windows host. These assertions pin the two additive native steps — one per
// existing Windows job — as unconditional executions of the two new compiled
// suites, and pin that the suites still exist as sources. Nothing here changes
// an existing check name, pin, or step.
const NATIVE_CLI_WINDOWS_SUITES = [
  "session-host-native-cli-windows-pty",
  "session-host-native-cli-windows-delivery",
];

for (const [jobId, stepName] of [
  // The step label names the job's stable per-major Node line, not a pinned
  // patch release, so raising that line's security floor never renames it.
  ["windows-launcher", "Native interactive CLI Windows ConPTY acceptance (Node 22)"],
  ["windows-shell", "Native interactive CLI Windows ConPTY acceptance (Node 24)"],
] as const) {
  test(`${jobId} natively runs the native interactive CLI ConPTY acceptance suites`, () => {
    const job = blockOf(readWorkflow(), jobId, 2);
    const step = stepOf(job, stepName);
    for (const suite of NATIVE_CLI_WINDOWS_SUITES) {
      assert.ok(step.includes(`dist-test/tests/${suite}.test.js`),
        `${suite} must run natively in the ${jobId} job`);
      assert.ok(existsSync(join(projectRoot, "tests", `${suite}.test.ts`)),
        `${suite} must exist as a test source for the ${jobId} step to compile`);
    }
    // The real ConPTY tier is required evidence on a Windows host: never a
    // conditional, a tolerated failure, or a step with its own new deadline.
    const command = withoutComments(step);
    assert.doesNotMatch(command, /^        (?:if|continue-on-error|timeout-minutes):/m,
      `the ${jobId} native CLI step stays unconditional with no new exemption or timeout`);
    assert.doesNotMatch(command, /--test-name-pattern|--test-only|skip/,
      `the ${jobId} native CLI step selects whole suites, never a narrowed subset`);
    assert.doesNotMatch(command, /--model|API_KEY|OPENAI|ANTHROPIC|provider/i,
      "the native CLI acceptance adds no provider or model call");
    // Both suites must be inside the job that already builds the test bundle.
    assert.match(job, /run: npm run build:test/, `${jobId} must compile the suites it runs`);
  });
}

// --- Native macOS validation job (issue #685) ------------------------------
// The real-native-Main / real-PTY / real-Pi legs and the real extended-ACL and
// `chflags` legs skip on non-darwin hosts in the existing Linux/Windows jobs.
// These contracts pin the ONE native macOS job that runs exactly
// those existing compiled cases: unconditional single-leg execution on a hosted
// macOS runner, a fail-closed prerequisite gate, the canonical locked Pi runtime
// and its exported pins, step-scoped required-host gates, exact whole-file and
// exact anchored selection with no silently skipped intended coverage, no
// duplicated broad tier, and an unchanged publication trust boundary. They are
// source-level contracts only: they prove nothing about a live macOS run, the
// live ruleset, or any case's actual pass status — only a real native run does.

const MACOS_JOB = "macos-native";
const MACOS_CHECK_NAME = "macOS native validation (Node 24)";
const MACOS_PREREQ_STEP = "Verify macOS native prerequisites";

/** The steps carrying the existing macOS-only real-Main/PTY legs. */
const MACOS_NATIVE_MAIN_STEPS: [string, string[]][] = [
  ["Native Main lifecycle family (real PTY, real Pi)", [
    "session-host-native-main",
    "session-host-native-main-lifecycle",
    "session-host-native-main-notice",
  ]],
  ["Native Saved conversations and resume (real PTY, real Pi)", [
    "session-host-native-saved-main",
    "session-host-native-resume-tasks",
  ]],
  ["Native CLI, image, external-editor, and background-count legs (real PTY, real Pi)", [
    "session-host-native-cli-main-pty",
    "session-host-native-images",
    "session-host-native-external-editor",
    "session-host-native-raw-editor",
    "session-host-native-background-counts",
  ]],
];

const MACOS_ACL_STEP = "Native extended-ACL storage and peer-state proofs";
const MACOS_CHFLAGS_STEP = "Native chflags temp-file cleanup legs";

/** The step's folded `run: >-` value as one command line. */
function foldedRunOf(stepBlock: string): string {
  const match = withoutComments(stepBlock).match(/^        run: >-\n((?:          .*\n?)+)/m);
  assert.ok(match, "the step must carry a folded-scalar run value");
  return flattened(match[1]);
}

/** The single `--test-name-pattern='…'` argument of a step, unquoted. */
function namePatternOf(stepBlock: string): string {
  const matches = withoutComments(stepBlock).match(/--test-name-pattern='([^']*)'/g) ?? [];
  assert.equal(matches.length, 1, "the step must carry exactly one --test-name-pattern argument");
  return matches[0].slice("--test-name-pattern='".length, -1);
}

/** Every top-level `test("…")` title in a compiled test file's source. */
function topLevelTitlesOf(testSourcePath: string): string[] {
  return [...readText(testSourcePath).matchAll(/^test\("((?:[^"\\]|\\.)+)"/gm)].map((m) => m[1]);
}

/** Every `it("…")` title in a compiled test file's source (Node matches these by their own name). */
function itTitlesOf(testSourcePath: string): string[] {
  return [...readText(testSourcePath).matchAll(/^\s*it\("((?:[^"\\]|\\.)+)"/gm)].map((m) => m[1]);
}

function macosJobBlock(): string {
  return blockOf(readWorkflow(), MACOS_JOB, 2);
}

test("the native macOS job is a single unconditional leg on a real macOS runner", () => {
  const source = readWorkflow();
  assert.match(source, new RegExp(`^  ${MACOS_JOB}:$`, "m"),
    "the job id must stay stable in the complete verification set");
  const job = macosJobBlock();
  assert.match(job, new RegExp(`^    name: ${escapeRegExp(MACOS_CHECK_NAME)}$`, "m"),
    "the check name keeps the stable per-major Node label and never embeds a pinned patch version");
  assert.match(job, /^    runs-on: macos-latest$/m,
    "the native legs need a genuinely native macOS runner: a Linux runner would skip them silently");
  assert.match(job, /^          node-version: 24\.22\.3$/m,
    "the job selects the exact patched Node 24 security floor already pinned elsewhere in CI");
  assert.match(job, /^    timeout-minutes: 45$/m, "the job carries an active finite cap");
  // Unconditional and single-legged: an `if:` here would be a way to skip the
  // native legs out of the verification set, and a matrix would
  // duplicate every native leg under qualified context names.
  assert.doesNotMatch(job, /^    (if|needs|matrix|continue-on-error|secrets):/m,
    "the native job must stay unconditional, single-legged, secret-free, and never tolerate a failure");
  assert.equal(jobPermissions(job), null,
    "the native job inherits the workflow's read-only permission; it must not declare its own");
  assert.doesNotMatch(job, /gh (release|pr merge|workflow run|repo deploy)|npm publish|uses: \.\/\.github\/workflows\/release\.yml/,
    "the native verification job carries no publish path");
  assert.doesNotMatch(withoutComments(job), /PI_REVIEW_GATE_RUNTIME_ROLE|PI_REVIEW_GATE_EXECUTOR_TOOL_CATALOG/,
    "the delegated role/catalog markers stay unset: the real native Main harness rejects them outright");
  // The job-level env is the Chromium skip only; the required-host gates are
  // step-scoped (asserted below), matching every other job in this file.
  const jobEnv = job.match(/^    env:\n((?:      .*\n?)*)/m);
  assert.ok(jobEnv, "the job presets the Chromium provisioning skip");
  assert.equal(flattened(jobEnv[1]), 'PI_REVIEW_GATE_SKIP_PLAYWRIGHT_CHROMIUM: "1"',
    "the native legs need no browser, and the required-host gates must not be preset job-wide");
  assert.doesNotMatch(job, /npx playwright|apt-get|brew |choco |sudo /,
    "the native job installs no browser and changes no runner machine configuration");
});

test("the native macOS job fails closed on its platform, kqueue, Vim, and filesystem prerequisites", () => {
  const job = macosJobBlock();
  const step = stepOf(job, MACOS_PREREQ_STEP);
  const run = stepRunOf(step);
  // Each missing prerequisite fails the job at provisioning instead of surfacing
  // mid-suite: the harnesses spawn bare `python3` from PATH with no interpreter
  // pin, and the Ctrl+G leg checks /usr/bin/vim itself.
  assert.match(run, /test "\$\(uname -s\)" = "Darwin"/, "the runner must actually be Darwin");
  assert.match(run, /command -v python3 >\/dev\/null/, "the owned-PID exit observer needs python3 on PATH");
  assert.match(run, /select\.kqueue\(\)/, "the observer needs a real kqueue");
  assert.match(run, /KQ_FILTER_PROC/, "the observer registers a process filter");
  assert.match(run, /KQ_NOTE_EXIT/, "the observer registers the kernel exit note");
  assert.match(run, /test -x \/usr\/bin\/vim/, "the real Ctrl+G external-editor leg needs real Vim");
  assert.match(run, /command -v chmod >\/dev\/null/, "the ACL legs need chmod");
  assert.match(run, /test -x \/usr\/bin\/chflags/, "the transient-EPERM legs need chflags");
  // No tolerated failure anywhere in the gate.
  assert.doesNotMatch(step, /^        (if|continue-on-error):/m, "the prerequisite gate is unconditional");
  assert.doesNotMatch(run, /\|\| *true|\|\| *exit 0|:-|skip/i,
    "a missing prerequisite must fail the step; it can never be tolerated or skipped");
  // The gate precedes everything that depends on it.
  assert.ok(job.indexOf(`- name: ${MACOS_PREREQ_STEP}`) < job.indexOf("run: npm run build:test"),
    "prerequisites must be verified before the test bundle is built and the legs run");
});

test("the native macOS job reuses the canonical locked Pi runtime and exports only its pins", () => {
  const job = macosJobBlock();
  assert.match(job, /rm -rf "\$RUNNER_TEMP\/pi-ui-runtime"/,
    "the runtime must be freshly installed into a clean runner-temp directory");
  assert.match(job, /cp scripts\/ci\/pi-ui-runtime\/package\.json scripts\/ci\/pi-ui-runtime\/package-lock\.json "\$RUNNER_TEMP\/pi-ui-runtime\/"/,
    "the runtime must install from the one canonical locked manifest, never a restated second manifest");
  assert.match(job, /npm ci --no-audit --no-fund/,
    "the runtime install must be lockfile-exact, never a global, ambient, or range-resolving install");
  assert.doesNotMatch(withoutComments(job), /npm (?:view|install|i) @earendil-works|npm init|package\.json.*EOF|cat > /,
    "the job may not author an ad-hoc manifest or resolve a floating Pi version");
  const expectedVersion = readPiUiRuntimeManifest().dependencies?.["@earendil-works/pi-coding-agent"];
  assert.ok(expectedVersion, "the canonical Pi UI runtime manifest must pin a version");
  assert.match(job, new RegExp(`PI_REVIEW_GATE_EXPECT_PI_VERSION=${escapeRegExp(expectedVersion)}" >> "\\$GITHUB_ENV"`),
    "the exported version pin must come from the canonical manifest's exact Pi release, not a second literal list");
  assert.match(job, /PI_REVIEW_GATE_INSTALLED_AGENT=\$RUNNER_TEMP\/pi-ui-runtime\/node_modules\/@earendil-works\/pi-coding-agent/,
    "the native harness must be pointed at the locked runtime's exact package root");
  assert.match(job, /PI_REVIEW_GATE_INSTALLED_PI_BIN=\$RUNNER_TEMP\/pi-ui-runtime\/node_modules\/\.bin/,
    "the bin pin must be npm's actual installed bin directory: the harness rejects any other directory");
  // The shared harness compiles its own candidate into per-case scratch, so a
  // second candidate build here would be pure duplication.
  assert.doesNotMatch(withoutComments(job), /PI_REVIEW_GATE_CANDIDATE_ENTRY|npx tsc|review-gate-candidate/,
    "the harness compiles its own candidate: the job must not duplicate that build");
  assert.doesNotMatch(withoutComments(job), /pi-agent-runtime|fd-find|command -v fd/,
    "the agent-core fixture and the fd picker belong to the Linux full suite, not this job");
});

test("the native macOS job runs every existing real-Main suite in bounded serial steps that cannot silently skip", () => {
  const job = macosJobBlock();
  assert.match(job, /run: npm run build:test/, "the job compiles the suites it runs");
  const seenSuites: string[] = [];
  for (const [stepName, suites] of MACOS_NATIVE_MAIN_STEPS) {
    const step = stepOf(job, stepName);
    const command = foldedRunOf(step);
    assert.match(command, /^node --test --test-concurrency=1\b/,
      `${stepName} must run its suites serialized, as the documented native commands do`);
    assert.deepEqual(command.replace(/^node --test --test-concurrency=1 /, "").split(" "),
      suites.map((suite) => `dist-test/tests/${suite}.test.js`),
      `${stepName} must execute exactly these whole compiled suites, in order, with no extra target`);
    for (const suite of suites) {
      assert.ok(existsSync(join(projectRoot, "tests", `${suite}.test.ts`)),
        `${suite} must exist as a test source for the step to compile`);
      seenSuites.push(suite);
    }
    // Required-host gating is what turns the harnesses' ordinary local skip into
    // a hard failure on this host; without it a missing pin would stay green.
    const env = stepEnvOf(step);
    assert.match(env, /PI_REVIEW_GATE_REQUIRE_PI_HOST: "1"/,
      `${stepName} must fail rather than skip a missing Pi host, bin, version, Node floor, or PTY dependency`);
    if (suites.includes("session-host-native-saved-main")) {
      assert.match(env, /PI_REVIEW_GATE_REQUIRE_SAVED_SESSION_HOST: "1"/,
        `${stepName} must set the Saved-conversation gate: without it those legs still skip silently on macOS`);
    } else {
      assert.doesNotMatch(env, /PI_REVIEW_GATE_REQUIRE_SAVED_SESSION_HOST/,
        "the Saved gate belongs only to the steps that run the Saved harness");
    }
    assert.notEqual(env.trim(), "", `${stepName} declares its required-host env`);
    assert.doesNotMatch(env.replace(/PI_REVIEW_GATE_REQUIRE_PI_HOST: "1"|PI_REVIEW_GATE_REQUIRE_SAVED_SESSION_HOST: "1"/g, "").trim(),
      /\S/, "the native test steps add no configuration beyond the required-host gates");
    assert.match(step, /^        timeout-minutes: \d+$/m, `${stepName} carries its own finite cap`);
    assert.doesNotMatch(step, /^        (if|continue-on-error):/m, `${stepName} stays unconditional and unforgiving`);
    assert.doesNotMatch(command, /--test-name-pattern|--test-only|--test-timeout|skip/,
      `${stepName} selects whole suites and never relaxes a per-test bound`);
    assert.doesNotMatch(command, /--model|API_KEY|OPENAI|ANTHROPIC|provider/i,
      "the native legs add no provider or model call");
  }
  assert.equal(new Set(seenSuites).size, seenSuites.length, "no native suite runs twice in the job");
  // The platform skips themselves stay exactly as written: they are what keeps
  // the Linux and Windows legs skipping honestly instead of pretending.
  const harness = readText(join(projectRoot, "tests", "helpers", "session-host-native-main-harness.ts"));
  assert.match(harness, /if \(process\.platform !== "darwin"\) \{\n\s*t\.skip\(/,
    "the harness's non-darwin platform skip must stay untouched: the fail-closed behavior comes only from the required-host gate");
  const savedHarness = readText(join(projectRoot, "tests", "helpers", "session-host-native-saved-main-harness.ts"));
  assert.match(savedHarness, /PI_REVIEW_GATE_REQUIRE_SAVED_SESSION_HOST === "1"/,
    "the Saved harness keeps its own mandatory gate that the job's Saved step satisfies");
});

test("the native macOS filesystem tier selects the real ACL and chflags cases and nothing else", () => {
  const job = macosJobBlock();

  // The real extended-ACL proofs: 10 in session-host-storage-protection, 4 in
  // session-host-peer-state-permissions. The selector is deliberately narrower
  // than a bare "macOS" so the pure fixture-comparison cases — which already run
  // on every host in the Linux full suite — are not re-run here.
  const aclStep = stepOf(job, MACOS_ACL_STEP);
  const aclCommand = foldedRunOf(aclStep);
  assert.match(aclCommand, /^node --test --test-concurrency=1 --test-name-pattern=/,
    "the ACL tier runs serialized and selects by name");
  const aclPattern = new RegExp(namePatternOf(aclStep));
  const aclFiles = [...aclCommand.matchAll(/dist-test\/tests\/([\w.-]+)\.test\.js/g)].map((m) => m[1]);
  assert.deepEqual(aclFiles, ["session-host-storage-protection", "session-host-peer-state-permissions"],
    "the ACL tier runs exactly the two files carrying the real ACL fixtures");
  let aclTotal = 0;
  for (const file of aclFiles) {
    const titles = topLevelTitlesOf(join(projectRoot, "tests", `${file}.test.ts`));
    const selected = titles.filter((title) => aclPattern.test(title));
    assert.ok(selected.length >= 4, `${file} must contribute real-ACL cases to the native ACL tier`);
    aclTotal += selected.length;
    for (const title of titles) {
      if (title.startsWith("macOS ACL fixture comparison")) {
        assert.ok(!aclPattern.test(title),
          `${title} is a pure fixture comparison already proven on every host: the selector must exclude it`);
      }
    }
  }
  assert.equal(aclTotal, 14, "the native ACL tier selects exactly the 14 real extended-ACL cases");
  assert.match(aclStep, /^        timeout-minutes: \d+$/m, "the ACL tier carries its own finite cap");
  assert.doesNotMatch(aclStep, /^        (if|continue-on-error):/m, "the ACL tier stays unconditional and unforgiving");

  // The three chflags transient-EPERM legs, selected by their exact anchored
  // names so no other case in the file is re-run on this host.
  const chflagsStep = stepOf(job, MACOS_CHFLAGS_STEP);
  const chflagsCommand = foldedRunOf(chflagsStep);
  assert.deepEqual([...chflagsCommand.matchAll(/dist-test\/tests\/([\w.-]+)\.test\.js/g)].map((m) => m[1]),
    ["temp-file-cleanup"], "the chflags tier runs exactly the one file carrying those legs");
  const chflagsPattern = new RegExp(namePatternOf(chflagsStep));
  const chflagsTitles = itTitlesOf(join(projectRoot, "tests", "temp-file-cleanup.test.ts"));
  const chflagsSelected = chflagsTitles.filter((title) => chflagsPattern.test(title));
  assert.deepEqual(chflagsSelected, [
    "retries transient EPERM until the handle is released, then deletes",
    "fails with the original error when the contention persists past the budget",
    "does not fail a passing body over transient contention",
  ], "the chflags tier selects exactly the three existing macOS-only legs, in file order");
  assert.equal(chflagsSelected.length, 3, "no chflags leg may be dropped or duplicated by the selector");
  assert.ok(chflagsSelected.length < chflagsTitles.length,
    "the selector must stay narrower than the whole file: the other legs are not macOS-only");
  assert.match(chflagsStep, /^        timeout-minutes: \d+$/m, "the chflags tier carries its own finite cap");
  assert.doesNotMatch(chflagsStep, /^        (if|continue-on-error):/m, "the chflags tier stays unconditional and unforgiving");
});

const NATIVE_REVIEW_LANE_SUITES = [
  "session-host-native-review-hook",
  "session-host-native-review-hook-launch-prep",
  "session-host-native-review-coordinator",
  "session-host-native-review-lane",
  "session-host-native-review-lane-owner",
  "session-host-native-review-tool-classifier",
  "native-tool-evidence",
  "session-host-native-codex-tui-relay",
  "session-host-native-codex-owned-composite",
  "session-host-native-codex-root-item-evidence",
];

test("the native macOS job runs the automatic review lane and tool-evidence suites as whole, serialized, unconditional files", () => {
  const step = stepOf(macosJobBlock(), "Native automatic review lane (socket relay, Codex shim, coordinator)");
  assert.deepEqual(foldedRunOf(step).split(" "),
    ["node", "--test", "--test-concurrency=1", ...NATIVE_REVIEW_LANE_SUITES.map((suite) => `dist-test/tests/${suite}.test.js`)],
    "the review lane step executes exactly these whole compiled suites, in order");
  for (const suite of NATIVE_REVIEW_LANE_SUITES) {
    assert.ok(existsSync(join(projectRoot, "tests", `${suite}.test.ts`)), `${suite} must exist as a test source`);
  }
  assert.match(step, /^        timeout-minutes: \d+$/m, "the review lane step carries its own finite cap");
  assert.doesNotMatch(step, /^        (if|continue-on-error):/m, "the review lane step stays unconditional and unforgiving");
});

test("the native macOS job duplicates no broad tier and adds no secret or publish surface", () => {
  const job = macosJobBlock();
  const clean = withoutComments(job);
  // Every executed command in the job, from whichever scalar style it is written
  // in, so a folded or block run body cannot hide a duplicated broad tier.
  const commands = stepsOf(clean).filter((step) => /^        run:/m.test(step)).map((step) => {
    const folded = step.match(/^        run: >-\n((?:          .*\n?)+)/m);
    if (folded) return flattened(folded[1]);
    const block = step.match(/^        run: \|\n((?:          .*\n?)*)/m);
    if (block) return flattened(block[1]);
    const inline = step.match(/^        run: (.+)$/m);
    assert.ok(inline, "a run step must carry an inline, folded, or block scalar run value");
    return flattened(inline[1]);
  });
  assert.ok(commands.length >= 8, "the native job's every executed command must be enumerated here");
  for (const command of commands) {
    assert.doesNotMatch(command, /npm (?:run )?test(?![\w:-])/, `unsafe full-suite command: ${command}`);
    assert.doesNotMatch(command, /npm run build(?![\w:-])/, `the native job must never rebuild the live dist: ${command}`);
    for (const tier of ["npm run test:run", "npm run test:fast", "npm run test:package", "npm run test:integration",
      "npm run test:execution", "npm run test:serial", "npm run check:static"]) {
      assert.ok(!command.includes(tier), `${tier} already runs in its dedicated job: the native job stays focused`);
    }
    assert.doesNotMatch(command, /dist-test\/tests\/\*\.test\.js/, "the native job never runs a globbed suite");
  }
  // No secret or publish surface anywhere in CI (the reused release call
  // verifies only; signing and publishing stay in the release workflow).
  assert.doesNotMatch(withoutComments(readWorkflow()), /\bsecrets\b/, "the native job adds no secret surface");
  assert.doesNotMatch(clean, /always\(\)|failure\(\)|cancelled\(\)/,
    "overriding the implicit success() guard would let a failed native leg pass the verification");
  // A new required context must not shadow an existing one.
  assert.doesNotMatch(MACOS_CHECK_NAME, /Verify|Full suite|Windows launcher|Windows shell|Session host|Publish/,
    "the native macOS check name must stay distinct from every existing required-check name");
});
