import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test from "node:test";
import { skipOrFail } from "./bridge-fakes";
import { createNativeMcpFixture, describeFixturePrerequisites } from "./pi-native-mcp-fixture";

const ELIGIBLE = "pending_probe__eligible";
const DENIED = "pending_probe__denied";
const MISSING = "pending_probe__missing";

test("native Pi 1.10 codemode waits at the call site and reconciles late extension tools without granting access", { timeout: 60_000 }, async (t) => {
  const options = {
    candidateEntry: process.env.PI_REVIEW_GATE_CANDIDATE_ENTRY,
    additionalExtensions: [resolve("tests/fixtures/pi-pending-namespace-probe.cjs")],
    noMcpServers: true,
    gateConfig: {
      enabled: true,
      operatingMode: "execute",
      review: { activeReviewers: [], primaryEnabled: false, subtaskEnabled: false },
      execution: { deferredPiTools: true },
      tools: { topLevelDeny: [DENIED] },
    },
  };
  const { ok, host, problems } = describeFixturePrerequisites(options);
  if (!ok || !options.candidateEntry) {
    skipOrFail(t, `pending namespace regression requires the native Pi runtime and scratch candidate: ${problems.join("; ")}`);
    return;
  }
  if (host?.version !== "1.10.0") {
    skipOrFail(t, `pending namespace regression requires Pi 1.10.0, got ${host?.version ?? "none"}`);
    return;
  }
  assert.notEqual(resolve(options.candidateEntry), resolve("dist/src/index.js"), "use a fresh scratch candidate");
  const fixture = createNativeMcpFixture(options);
  t.after(async () => { if (fixture.paths?.scratch) await fixture.dispose(); });
  await fixture.start();

  const before = await fixture.probeDump();
  assert.ok(before.activeTools?.includes("codemode"));
  assert.ok(before.allTools?.some((tool) => tool.name === "read"));
  assert.ok(!before.allTools?.some((tool) => tool.name.startsWith("pending_probe__")));

  await fixture.setTurnScript([{
    codemode: `// @options: {"timeout_ms": 15000}
await tools.read({ path: ".pi/mcp.json" });
text(await tools.${ELIGIBLE}({}));
for (const name of ${JSON.stringify([DENIED, MISSING])}) {
  try { await tools[name]({}); text(name + ": unexpectedly ran"); }
  catch (error) { text(name + ": " + error.message); }
}`,
  }]);
  await fixture.promptTurn("Run the synthetic pending namespace and denial witness.", { turnMs: 30_000 });

  const journal = (await readFile(join(fixture.paths.project, "pending-namespace.jsonl"), "utf8"))
    .trim().split("\n").map((line) => JSON.parse(line) as unknown);
  assert.deepEqual(journal, [
    {
      waiting: true, pending: true, registered: false,
      nativeSource: "builtin:codemode", nativeReach: [],
      loaderSource: resolve(options.candidateEntry), loaderReach: "all",
    },
    { executed: ELIGIBLE },
  ], "the native script requested the tool before registration; only the eligible callee had an effect");

  const events = fixture.sessionEvents.filter((event) => event.type === "tool_execution_end");
  const root = events.find((event) => event.toolName === "codemode" && event.parentToolCallId == null);
  assert.ok(root, "the native codemode root finished");
  assert.notEqual(root.isError, true, JSON.stringify(root));
  const nested = events.filter((event) => event.parentToolCallId === root.toolCallId);
  assert.deepEqual(nested.slice(0, 2).map(({ toolName, isError }) => ({ toolName, isError })), [
    { toolName: "read", isError: false },
    { toolName: ELIGIBLE, isError: false },
  ], "the already-ready call and the newly registered tool both went through native nested execution, in order");
  assert.ok(nested.some((event) => event.toolName === DENIED && event.isError === true), "the registered denied tool reached the live admission gate");
  assert.ok(!nested.some((event) => event.toolName === MISSING), "an unavailable name never reached native execution");
  const result = JSON.stringify(root.result);
  assert.match(result, /eligible pending tool ran/);
  assert.match(result, /blocked.*Top-level tools/i);
  assert.match(result, /pending_probe__missing.*has no such tool/i);
  assert.doesNotMatch(result, /unexpectedly ran/);
});
