/**
 * Durable tool authorization and activation contract for executor tasks.
 *
 * `allowedToolCatalog` is the complete set a child may load. The
 * `initialActiveTools` is the startup-visible subset used by Pi-native
 * workers. Keeping the two values in one validated contract prevents a
 * restored or retried task from widening authorization.
 */
import { GIT_READ_TOOL_NAME } from "../git-read/tool";
import { CODEMODE_TOOL_NAME, DEFERRED_TOOL_SEARCH_NAME, NATIVE_MCP_RESOURCE_HELPER_NAMES } from "../tool-inventory";
export const EXECUTOR_TOOL_CATALOG_ENV = "PI_REVIEW_GATE_EXECUTOR_TOOL_CATALOG";
/**
 * Re-exported canonical binding (#279). The definition lives in the pure
 * `tool-inventory` module so config/settings validation can reference the
 * required loader name without importing this catalog's Git dependency
 * graph; established callers keep importing it from here unchanged.
 */
export { DEFERRED_TOOL_SEARCH_NAME } from "../tool-inventory";
/**
 * Canonical native discovery set (issues #71/#72). Pi supplies `grep`,
 * `find`, and `ls` as built-in read-only tools; Claude's adapter maps the
 * same capability names onto native `Grep`/`Glob`. This is the single source
 * for the policy: the conservative initial-active subset keeps them active
 * from the first request in every operating mode and delegated role whenever
 * the parent registry authorizes them.
 */
export const NATIVE_DISCOVERY_TOOLS = ["grep", "find", "ls"] as const;
/**
 * Native shell tools that may start active for execution workers (#94). Pi
 * ships `bash` on every platform and an optional `powershell` tool on Windows
 * (docs/windows.md); a host exposes whichever it actually registered, so the
 * order lists both and the authorized-catalog filter below drops any shell
 * the host did not authorize. Neither name ever widens a catalog on its own.
 * #421: both shells share this order with parity. Native-host support for Pi's
 * builtin `powershell` (which Pi 1.3 registers on every platform but can only
 * run on Windows) is decided upstream, where the top-level authority is
 * derived, so an unsupported builtin never reaches this filter.
 */
const EXECUTOR_SHELL_TOOLS = ["bash", "powershell"] as const;
/**
 * Conservative startup subset for deferred-tool sessions, in every top-level
 * operating mode and delegated role. Launch-authorized native read-only
 * discovery belongs to that subset: it is active from the first request — no
 * `tool_search` activation step — and mode switches never deactivate it
 * (the planning visibility policy keeps it). Every entry is still filtered
 * through the captured authorized catalog. Registry removal via --tools,
 * --exclude-tools, or --no-tools keeps those capabilities excluded.
 *
 * `GitRead` (#73) belongs to the subset wherever the durable catalog admits
 * it: Pi research workers carry it in their parent intersection and start
 * with it active, no `tool_search` step. Top-level capture deliberately does
 * not treat it as baseline there — its top-level activity is pinned to the
 * plan/research operating mode by the deferred-tool manager instead — and
 * execute-kind child catalogs never contain it at all.
 *
 * `codemode` (#724, which supersedes the #224 deferral) joins the subset
 * wherever the durable catalog admits it: Pi's stock `model-only` codemode
 * wrapper becomes an ordinary baseline tool, active from the first request of
 * a freshly captured write-mode catalog with no `tool_search` step, exactly
 * like `edit` or `read`. A registered name whose live exposure is native
 * `codemode`/`deferred` stays outside the declared base under the unchanged
 * exposure rule (the loader still declares it on search), so this entry adds
 * no new activation path. Nothing widens here — read-only research workers
 * never receive it (see RESEARCH_ALLOWED_TOOLS); the executor deny list and
 * native registry restrictions remove the name from a newly admitted child
 * ceiling before this filter runs (the primary `topLevelDeny` list instead
 * narrows the primary role's own active and discovery surfaces and never
 * narrows a captured executor ceiling), and a deferred-off catalog keeps its
 * ordinary full-active contract. Durable catalogs that already recorded their
 * own initial subset keep it verbatim: existing subsets are never migrated.
 */
export const DEFAULT_EXECUTOR_INITIAL_TOOL_ORDER = [
  "read", ...NATIVE_DISCOVERY_TOOLS, GIT_READ_TOOL_NAME, ...EXECUTOR_SHELL_TOOLS, "edit", "write", "ApplyPatch", "SubtasksStart",
  CODEMODE_TOOL_NAME,
] as const;

/**
 * #1208: the parent authority over tool names that only a running Pi can
 * report (MCP servers, third-party extensions, native codemode). A parent with
 * no live Pi registry records this rule instead of the names. It is authority,
 * not discovery: the worker admits a name only when its own live registry
 * provides it AND this rule permits it.
 */
export interface LaunchToolRule {
  /** Exact names never admitted: denied, restricted, or outside the worker role. */
  withheld: string[];
  /** Non-MCP names: any, or only these exact names. */
  ordinary: "any" | string[];
  /** Native MCP names: any, or only these exact names. */
  mcp: "any" | string[];
}

/** The rule as captured for one admitted Pi worker task. */
export interface ExecutorLaunchToolRule extends LaunchToolRule {
  /**
   * Which rule-admitted names start active: every one of them (deferred tools
   * off), or only these when the worker's registry provides them.
   */
  initialActive: "all" | string[];
}

export interface ExecutorToolCatalog {
  allowedToolCatalog: string[];
  initialActiveTools: string[];
  /**
   * #1208: present only for tasks admitted without a live Pi registry. Fixed at
   * admission like the exact names; Pi workers apply it, and every other
   * executor ignores it.
   */
  launchToolRule?: ExecutorLaunchToolRule;
}

/** Records that carry the durable catalog contract (task and operation records). */
export interface ExecutorToolCatalogCarrier {
  executorToolCatalog?: ExecutorToolCatalog;
}

/**
 * Pre-cutover compatibility fields. They are never read, written, compared,
 * or migrated; their presence without the canonical contract marks an
 * unsupported old-format record or request.
 */
const LEGACY_RECORD_CATALOG_FIELDS = ["executorAllowedTools", "executorInitialActiveTools"] as const;
const LEGACY_REQUEST_CATALOG_FIELDS = ["allowedTools", "initialActiveTools"] as const;

function hasAnyField(value: object, fields: readonly string[]): boolean {
  return fields.some((field) => (value as Record<string, unknown>)[field] !== undefined);
}

function hasLegacyCatalogFields(carrier: object): boolean {
  return hasAnyField(carrier, LEGACY_RECORD_CATALOG_FIELDS);
}

/**
 * Reject executor requests that carry pre-cutover compatibility fields
 * without the canonical contract. A valid canonical catalog takes precedence
 * and stale copies are ignored; genuinely catalog-free requests remain
 * legitimate for adapters without a native allowlist surface.
 */
export function rejectPreCutoverRequestFields(request: ExecutorToolCatalogCarrier): void {
  if (request.executorToolCatalog === undefined && hasAnyField(request, LEGACY_REQUEST_CATALOG_FIELDS)) {
    throw new Error(
      "Unsupported pre-cutover executor request: the request carries legacy allowedTools/initialActiveTools fields without the canonical executorToolCatalog contract.",
    );
  }
}

/**
 * Remove pre-cutover compatibility keys from a newly created record so fresh
 * durable data never carries mirrors. Restoration paths deliberately do not
 * call this: existing doubled records are consumed, not rewritten.
 */
export function stripLegacyCatalogFields(carrier: object): void {
  for (const field of LEGACY_RECORD_CATALOG_FIELDS) {
    delete (carrier as Record<string, unknown>)[field];
  }
}

/** Stable first-seen normalization: trim names, reject blanks, and dedupe. */
export function normalizeToolNames(names: readonly string[], label = "tool set"): string[] {
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const value of names) {
    if (typeof value !== "string") throw new Error(`Invalid ${label}: every tool name must be a string.`);
    const name = value.trim();
    if (!name) throw new Error(`Invalid ${label}: tool names must not be empty.`);
    if (seen.has(name)) continue;
    seen.add(name);
    normalized.push(name);
  }
  return normalized;
}

/** Whether Pi treats the name as an MCP tool for `--tools` filtering. */
export function isNativeMcpToolName(name: string): boolean {
  return name.startsWith("mcp__") || NATIVE_MCP_RESOURCE_HELPER_NAMES.has(name);
}

/**
 * The one authorization decision for a name outside the exact catalog. The
 * loader and the recursive `Subtasks*` controls are never admitted, whatever
 * the rule says. The caller supplies the live registry; this grants nothing by
 * itself.
 */
export function launchToolRulePermits(rule: LaunchToolRule, name: string): boolean {
  if (!name || name === DEFERRED_TOOL_SEARCH_NAME || name.startsWith("Subtasks") || rule.withheld.includes(name)) return false;
  const scope = isNativeMcpToolName(name) ? rule.mcp : rule.ordinary;
  return scope === "any" || scope.includes(name);
}

/** Validate and copy a rule; a malformed one throws rather than widening or being dropped. */
export function normalizeLaunchToolRule(value: unknown): LaunchToolRule {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("Invalid launch tool rule: an object is required.");
  const { withheld, ordinary, mcp } = value as Record<string, unknown>;
  const names = (list: unknown, label: string): string[] => {
    if (!Array.isArray(list)) throw new Error(`Invalid launch tool rule: ${label} must be a list of tool names.`);
    return normalizeToolNames(list as string[], `launch tool rule ${label}`);
  };
  return {
    withheld: names(withheld, "withheld"),
    ordinary: ordinary === "any" ? "any" : names(ordinary, "ordinary"),
    mcp: mcp === "any" ? "any" : names(mcp, "mcp"),
  };
}

function normalizeExecutorLaunchToolRule(value: unknown): ExecutorLaunchToolRule {
  const rule = normalizeLaunchToolRule(value);
  const { initialActive } = value as Record<string, unknown>;
  if (initialActive === "all") return { ...rule, initialActive };
  if (!Array.isArray(initialActive)) throw new Error("Invalid launch tool rule: initialActive must be \"all\" or a list of tool names.");
  return { ...rule, initialActive: normalizeToolNames(initialActive as string[], "launch tool rule initialActive") };
}

/** Conservative startup subset for newly delegated deferred-tool workers. */
export function defaultExecutorInitialActiveTools(allowedToolCatalog: readonly string[]): string[] {
  const allowed = new Set(normalizeToolNames(allowedToolCatalog, "allowed tool catalog"));
  return DEFAULT_EXECUTOR_INITIAL_TOOL_ORDER.filter((name) => allowed.has(name));
}

/**
 * Derive the Pi executor-role catalog from the durable parent-authorized
 * contract. Subtasks* controls belong only to the top-level orchestrator; the
 * executor extension deliberately does not register recursive delegation.
 * External adapters continue consuming the unmodified durable catalog.
 */
export function createPiWorkerToolCatalog(catalog: ExecutorToolCatalog): ExecutorToolCatalog {
  const normalized = createExecutorToolCatalog(catalog.allowedToolCatalog, catalog.initialActiveTools, catalog.launchToolRule);
  const allowedToolCatalog = normalized.allowedToolCatalog.filter((name) => !name.startsWith("Subtasks"));
  const allowed = new Set(allowedToolCatalog);
  return createExecutorToolCatalog(
    allowedToolCatalog,
    normalized.initialActiveTools.filter((name) => allowed.has(name)),
    normalized.launchToolRule,
  );
}

/**
 * The native Pi tool-policy arguments for one worker catalog. `--tools` is the
 * hard launch boundary and `tool_search` the sole control tool added outside
 * the durable catalog. Under a launch tool rule, Pi's own patterns keep the
 * names the parent could not list registered, and `--exclude-tools` removes
 * the withheld ones from the registry; the worker's boundary applies the same
 * rule to every live name, so a pattern alone authorizes nothing.
 */
export function piWorkerToolArgs(catalog: ExecutorToolCatalog): string[] {
  const rule = catalog.launchToolRule;
  const tools = [...catalog.allowedToolCatalog, DEFERRED_TOOL_SEARCH_NAME];
  if (!rule) return ["--tools", [...new Set(tools)].join(",")];
  const literal = (names: readonly string[]): string[] => names.filter((name) => !/[*,]/.test(name));
  const scoped = (scope: "any" | string[], patterns: readonly string[]): string[] =>
    scope === "any" ? [...patterns] : literal(scope).filter((name) => launchToolRulePermits(rule, name));
  const mcpPatterns = ["mcp__*", ...NATIVE_MCP_RESOURCE_HELPER_NAMES];
  tools.push(...scoped(rule.ordinary, ["*"]), ...scoped(rule.mcp, mcpPatterns));
  const allowed = new Set(catalog.allowedToolCatalog);
  const excluded = [
    // An exact catalog name is never withheld by the same contract.
    ...literal(rule.withheld).filter((name) => !allowed.has(name)),
    ...(rule.mcp !== "any" && rule.mcp.length === 0 && !catalog.allowedToolCatalog.some(isNativeMcpToolName) ? mcpPatterns : []),
  ];
  return [
    "--tools", [...new Set(tools)].join(","),
    ...(excluded.length === 0 ? [] : ["--exclude-tools", [...new Set(excluded)].join(",")]),
  ];
}

/** Build the canonical contract, defaulting to full-active when no initial set is given. */
export function createExecutorToolCatalog(
  allowedToolCatalog: readonly string[],
  initialActiveTools?: readonly string[],
  launchToolRule?: ExecutorLaunchToolRule,
): ExecutorToolCatalog {
  const allowed = normalizeToolNames(allowedToolCatalog, "allowed tool catalog");
  const initial = normalizeToolNames(initialActiveTools ?? allowed, "initial active tool set");
  const authorized = new Set(allowed);
  if (initial.some((name) => !authorized.has(name))) {
    // Do not enumerate names here: callers may source tool names from private
    // extensions. The invariant itself is enough for a useful diagnostic.
    throw new Error("Invalid executor tool catalog: initial active tools must be a subset of the allowed tool catalog.");
  }
  return {
    allowedToolCatalog: allowed,
    initialActiveTools: initial,
    ...(launchToolRule === undefined ? {} : { launchToolRule: normalizeExecutorLaunchToolRule(launchToolRule) }),
  };
}

/**
 * Read the canonical catalog from a persisted record.
 *
 * Doubled records consume the validated canonical contract and ignore any
 * stale pre-cutover copies without migration or rewrite-on-read. Records
 * carrying only pre-cutover fields are unsupported old-format catalogs and
 * fail explicitly instead of restoring historical full-active behavior;
 * records with no catalog fields at all remain legitimate no-catalog
 * contexts for callers that do not require one.
 */
export function resolveExecutorToolCatalog(carrier: ExecutorToolCatalogCarrier): ExecutorToolCatalog | undefined {
  const canonical = carrier.executorToolCatalog;
  if (canonical !== undefined) {
    if (!canonical || !Array.isArray(canonical.allowedToolCatalog) || !Array.isArray(canonical.initialActiveTools)) {
      throw new Error("Invalid executor tool catalog: both allowed and initial tool sets are required.");
    }
    return createExecutorToolCatalog(canonical.allowedToolCatalog, canonical.initialActiveTools, canonical.launchToolRule);
  }
  if (hasLegacyCatalogFields(carrier)) {
    throw new Error(
      "Unsupported pre-cutover executor tool catalog: the record carries legacy executorAllowedTools/executorInitialActiveTools fields without the canonical executorToolCatalog contract.",
    );
  }
  return undefined;
}

/** Persist the canonical contract only; records never carry compatibility mirrors. */
export function assignExecutorToolCatalog(
  carrier: ExecutorToolCatalogCarrier,
  catalog: ExecutorToolCatalog | undefined,
): void {
  if (!catalog) {
    delete carrier.executorToolCatalog;
    return;
  }
  // Normalization copies every list, so the record shares nothing with the input.
  carrier.executorToolCatalog = createExecutorToolCatalog(
    catalog.allowedToolCatalog,
    catalog.initialActiveTools,
    catalog.launchToolRule,
  );
}

/** Validate a record's canonical catalog in place after creation or durable restoration. */
export function normalizeExecutorToolCatalog(carrier: ExecutorToolCatalogCarrier): ExecutorToolCatalog | undefined {
  const catalog = resolveExecutorToolCatalog(carrier);
  assignExecutorToolCatalog(carrier, catalog);
  return catalog;
}

export function executorToolCatalogsEqual(left: ExecutorToolCatalog, right: ExecutorToolCatalog): boolean {
  return sameNames(left.allowedToolCatalog, right.allowedToolCatalog)
    && sameNames(left.initialActiveTools, right.initialActiveTools)
    && launchToolRulesEqual(left.launchToolRule, right.launchToolRule);
}

function launchToolRulesEqual(left: ExecutorLaunchToolRule | undefined, right: ExecutorLaunchToolRule | undefined): boolean {
  if (left === undefined || right === undefined) return left === right;
  return sameNames(left.withheld, right.withheld)
    && sameNames(left.ordinary, right.ordinary)
    && sameNames(left.mcp, right.mcp)
    && sameNames(left.initialActive, right.initialActive);
}

/** Exact ordered equality; a scope keyword equals only itself. */
function sameNames(left: string | readonly string[], right: string | readonly string[]): boolean {
  if (typeof left === "string" || typeof right === "string") return left === right;
  return left.length === right.length && left.every((name, index) => name === right[index]);
}
