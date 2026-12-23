/**
 * #279: the loader registers under Pi's replaceable builtin name, so the
 * native tool-search extension is not loaded and this single loader owns all
 * discovery/activation (including codemode/deferred-exposure and MCP tools).
 *
 * The canonical binding lives in this pure, dependency-free module so
 * configuration and settings validation can reference the required loader
 * name without pulling the executor tool catalog's Git implementation into
 * their import graph. `execution/tool-catalog.ts` re-exports it for the
 * established callers.
 */
export const DEFERRED_TOOL_SEARCH_NAME = "tool_search";

/**
 * The native Pi codemode tool name (Pi 1.0 `builtin:codemode`). Pi registers
 * it; this extension never does. Its canonical binding lives here, beside the
 * loader name, so configuration-only consumers (the standalone
 * review-settings catalog, issue #653) can reference it without the deferred
 * tool manager's import graph; `deferred-tools.ts` re-exports it for its
 * established callers and documents its discovery semantics.
 */
export const CODEMODE_TOOL_NAME = "codemode";

/** Pi's MCP resource tools: native MCP names without the `mcp__` prefix. */
export const NATIVE_MCP_RESOURCE_HELPER_NAMES: ReadonlySet<string> = new Set([
  "list_mcp_resources",
  "list_mcp_resource_templates",
  "read_mcp_resource",
]);

export interface ToolInventoryEntry {
  name: string;
  /** Canonical host metadata description; only a compact purpose is rendered. */
  description?: string;
}

export interface ToolInventoryOptions {
  deferred?: boolean;
  /** Upper bound for one tool's compact purpose (default 60 characters). */
  maxPurposeChars?: number;
}

export const DEFAULT_MAX_PURPOSE_CHARS = 60;

/**
 * Reduce a canonical tool description to a super-short TL;DR purpose: the
 * first sentence, whitespace-collapsed, trailing period trimmed, and bounded
 * at a word boundary. Never invents text: an empty description yields an
 * empty purpose and the inventory renders the bare name.
 */
export function compactToolPurpose(
  description: string,
  maxChars: number = DEFAULT_MAX_PURPOSE_CHARS,
): string {
  const normalized = description.replace(/\s+/g, " ").trim();
  if (!normalized) return "";
  const sentence = /^(.*?[.!?])(?:\s|$)/.exec(normalized)?.[1] ?? normalized;
  const trimmed = sentence.replace(/[.!?]+$/, "").trim();
  return boundedWords(trimmed, Math.max(1, maxChars));
}

function boundedWords(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const cut = text.lastIndexOf(" ", maxChars - 1);
  const head = (cut > 0 ? text.slice(0, cut) : text.slice(0, maxChars - 1)).replace(/[,:;]+$/, "");
  return `${head}…`;
}

/**
 * Render a deterministic inventory from the authoritative role catalog: every
 * discovery-set name exactly once, each with a super-short compact purpose
 * from canonical tool metadata. Full schemas and long-form descriptions stay
 * deferred; this is the single list in startup guidance. An empty discovery
 * set renders guidance only — no redundant inventory sentence.
 */
export function renderAuthorizedToolInventory(
  entries: readonly ToolInventoryEntry[],
  options: ToolInventoryOptions = {},
): string {
  const maxPurposeChars = options.maxPurposeChars ?? DEFAULT_MAX_PURPOSE_CHARS;
  const purposes = new Map<string, string>();
  for (const entry of entries) {
    const name = typeof entry?.name === "string" ? entry.name.trim() : "";
    if (!name || purposes.has(name)) continue;
    purposes.set(name, compactToolPurpose(entry?.description ?? "", maxPurposeChars));
  }
  const names = [...purposes.keys()].sort(compareNames);
  const lines: string[] = [];
  if (names.length > 0) {
    const list = names
      .map((name) => {
        const purpose = purposes.get(name)!;
        return purpose ? `"${name}" (${purpose})` : `"${name}"`;
      })
      .join(", ");
    lines.push(`Authorized tool names with purpose: ${list}.`);
  }
  if (options.deferred) {
    lines.push(
      "If an authorized tool is inactive, call tool_search with its exact name; tool_search only activates it. Invoke the activated tool on the next turn.",
    );
  } else {
    lines.push("Invoke an available tool by its exact name.");
  }
  return lines.join(" ");
}

function compareNames(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
