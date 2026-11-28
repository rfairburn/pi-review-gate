import assert from "node:assert/strict";

/**
 * #818: the read-only Claude research profile's per-call gate decision for one
 * tool, read from the options the adapter handed the SDK. The profile installs
 * exactly one unmatched PreToolUse hook and no `canUseTool` callback (Claude Code
 * never consults one for allow-listed or self-approved read-only tools, and the
 * SDK warns about it). The hook either denies or leaves the call to the normal
 * permission flow ("none"); it never grants.
 */
export async function researchGateDecision(
  options: Record<string, unknown> | undefined,
  toolName: string,
): Promise<"deny" | "none"> {
  assert.equal(options?.canUseTool, undefined, "no canUseTool callback beside bare allowedTools (#818)");
  const hooks = options?.hooks as Record<string, Array<{ matcher?: string; hooks: Array<(...args: unknown[]) => Promise<unknown>> }>> | undefined;
  const matchers = hooks?.PreToolUse;
  assert.ok(matchers !== undefined && matchers.length === 1, "exactly one PreToolUse matcher");
  assert.equal(matchers[0].matcher, undefined, "the gate matches every tool");
  assert.equal(matchers[0].hooks.length, 1, "exactly one gate callback");
  const output = await matchers[0].hooks[0](
    { hook_event_name: "PreToolUse", tool_name: toolName, tool_input: {}, tool_use_id: "tool-use-1", session_id: "session-1", transcript_path: "", cwd: "" },
    "tool-use-1",
    { signal: new AbortController().signal },
  ) as { hookSpecificOutput?: { hookEventName?: string; permissionDecision?: string; permissionDecisionReason?: string } };
  const specific = output.hookSpecificOutput;
  if (specific === undefined) {
    assert.deepEqual(output, {}, "a profile tool gets no decision at all");
    return "none";
  }
  assert.equal(specific.hookEventName, "PreToolUse");
  assert.equal(specific.permissionDecision, "deny", "the gate never grants");
  assert.equal(specific.permissionDecisionReason, `Tool ${toolName} is outside the read-only research profile.`);
  return "deny";
}
