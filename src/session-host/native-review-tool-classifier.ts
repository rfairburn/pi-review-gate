import { isReadOnlyInvocation } from "../review-invocation";
import { parseClaudeReviewManagedToolName } from "./native-review-managed-evidence";

// The status channel carries identities only. Normalize exact provider names;
// a command needs the separate, scoped observation of its arguments.
const claudeBuiltins = [
  "Read", "Grep", "Glob", "LS", "WebFetch", "WebSearch", "TodoWrite", "TodoRead",
  "NotebookRead", "ListMcpResourcesTool", "ReadMcpResourceTool", "Bash", "PowerShell",
  "Write", "Edit", "MultiEdit", "NotebookEdit", "Task", "Agent",
];
export const CLAUDE_READ_ONLY_TOOLS: ReadonlySet<string> = new Set(
  claudeBuiltins.filter(name => isReadOnlyInvocation(name)),
);

export function isClaudeReadOnlyTool(toolName: string, serverName?: string): boolean {
  const managed = serverName && parseClaudeReviewManagedToolName(toolName);
  if (managed && managed.serverName === serverName) return isReadOnlyInvocation(managed.tool);
  return CLAUDE_READ_ONLY_TOOLS.has(toolName);
}

const codexItems = new Map([ ["web-search", "web_search"], ["command", "bash"], ["file-change", "write"] ]);
export const CODEX_READ_ONLY_ITEM_CATEGORIES: ReadonlySet<string> = new Set(
  [...codexItems].filter(([, name]) => isReadOnlyInvocation(name)).map(([category]) => category),
);
export function isCodexReadOnlyItemCategory(category: unknown): boolean {
  return typeof category === "string" && CODEX_READ_ONLY_ITEM_CATEGORIES.has(category);
}
