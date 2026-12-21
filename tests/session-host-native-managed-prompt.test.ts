import assert from "node:assert/strict";
import test from "node:test";
import { formatManagedPrompt, isManagedPrompt } from "../src/session-host/native-managed-prompt";

test("a managed notification is recognized only by its reserved first line, and its content is kept verbatim", () => {
  const content = "[pi-review-subtask-watch]\nstill running\n";
  const prompt = formatManagedPrompt(content);
  assert.equal(prompt, `[pi-review-managed-notification]\n${content}`);
  assert.equal(isManagedPrompt(prompt), true);
  for (const other of [
    undefined,
    "",
    "Please continue.",
    content,
    "Task task-1 landed independently.",
    `What does this mean?\n${prompt}`,
    ` ${prompt}`,
    "[pi-review-managed-notification]",
    "[pi-review-managed-notification] what is this?",
  ]) assert.equal(isManagedPrompt(other), false, JSON.stringify(other));
});
