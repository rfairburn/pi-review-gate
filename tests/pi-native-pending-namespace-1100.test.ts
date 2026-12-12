/**
 * Issue #1014 real-host regression for Pi 1.10's pending-namespace codemode
 * contract, on the REAL installed Pi 1.10+ (`pi --mode rpc`, the same hermetic
 * native MCP fixture the other native suites use): freshly compiled candidate
 * (PI_REVIEW_GATE_CANDIDATE_ENTRY, never the checkout's live dist/), scripted
 * in-process faux model (no provider, credential, or network), synthetic
 * HOME/agent dir, and the anonymized fixture MCP server instrumenting every
 * protocol event.
 *
 * What Pi 1.10 changed (upstream v1.10.0 release notes): the native
 * `codemode` tool's `reachesTools` returns no tools for any input — a script's
 * calls wait for the tools they name through pending namespaces — and the MCP
 * extension declares a server with `codemode`/`deferred` tools as a pending
 * namespace while it connects without tools registered. An extension that
 * registers tools late from its `tool_call` handler no longer learns which
 * tools a script names.
 *
 * Proven here against the real pipeline (never by asserting a name is absent
 * alone):
 * - with the fixture server's `tools/list` response held by an owned barrier,
 *   the server's namespace is actually pending (Pi's own
 *   `pi.getPendingNamespaces()` via the probe dump) when a codemode script
 *   starts; the script's FIRST nested statement — an already-registered
 *   probe witness tool — runs to completion (journal marker) while the
 *   namespace is still pending; releasing the barrier lets the script's
 *   second, namespaced call succeed through the real MCP pipeline (server
 *   tools/call event), and the live registry reconciles (tool registered with
 *   the namespace that was pending; the namespace no longer pending);
 * - the native codemode registry entry's `reachesTools` answers `[]` for both
 *   an empty input and a nonempty script naming a tool (the 1.10 contract),
 *   while the Review Gate-owned `tool_search` loader keeps the builtin's
 *   `"all"` reach contract as recognition metadata (Review Gate-owned
 *   dispatch metadata, a different contract from native codemode; Review
 *   Gate registers no codemode replacement on this branch);
 * - a nested call to a tool Review Gate denies (settings `topLevelDeny`) is
 *   blocked by the real guard with Review Gate attribution, and a call to a
 *   name whose server is disabled (native config seam + fresh session) fails
 *   bounded — in both cases the scripted call does not gain access: no
 *   tools/call reaches the server, the shared counter never moves, and the
 *   denied tool is still registered (denial is enforcement, not absence).
 *
 * Deliberately NOT covered (documented, not faked): the 1-minute pending-call
 * deadline itself (a bounded wall-clock wait adds no contract coverage), the
 * `api()`/`searchTools()` lookup variants of pending waiting (same Pi-internal
 * wait as a named call), and the non-MCP `pi.registerPendingNamespace`
 * extension seam (the MCP path is the production late-registration path; a
 * small extension-side case can be scoped separately). Older-host behavior is
 * retained by the existing native suites; this file skips below Pi 1.10.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve as resolvePath } from "node:path";
import test, { type TestContext } from "node:test";
import {
  createNativeMcpFixture,
  DEFAULT_SERVER_NAME,
  describeFixturePrerequisites,
  mcpToolName,
  type FixtureEvent,
  type NativeMcpFixture,
  type NativeMcpFixtureOptions,
  type ProbeDump,
} from "./pi-native-mcp-fixture";
import { skipOrFail } from "./bridge-fakes";

const TIMEOUTS = { requestMs: 30_000, connectMs: 30_000, turnMs: 90_000, dumpMs: 10_000 } as const;
const CODEMODE = "codemode";
const TOOL_SEARCH = "tool_search";
const SERVER_ECHO = mcpToolName(DEFAULT_SERVER_NAME, "echo");
const SERVER_COUNTER = mcpToolName(DEFAULT_SERVER_NAME, "counter");
const WITNESS_TOOL = "prgPendingWitness";
const WITNESS_PHASE = "namespace-pending";

function versionAtLeast(version: string, major: number, minor: number): boolean {
  const match = /^(\d+)\.(\d+)/.exec(version.trim());
  if (!match) return false;
  const hostMajor = Number(match[1]);
  const hostMinor = Number(match[2]);
  return hostMajor > major || (hostMajor === major && hostMinor >= minor);
}

/** Gate config with deferred Pi tools on; optionally with a top-level deny. */
function gateConfig(deferredPiTools: boolean, topLevelDeny: string[] = []): object {
  return {
    enabled: true,
    operatingMode: "execute",
    review: { activeReviewers: [], primaryEnabled: false, subtaskEnabled: false },
    execution: { deferredPiTools },
    ...(topLevelDeny.length > 0 ? { tools: { topLevelDeny, executorDeny: [] } } : {}),
  };
}

interface StartOptions extends Partial<Pick<NativeMcpFixtureOptions, "holdToolsList" | "witnessTool">> {
  topLevelDeny?: string[];
}

/**
 * Launch the real Pi 1.10+ host with the fresh candidate and the probe's
 * witness tool, gated exactly like the other real-host native suites (skip on
 * missing prerequisites, hard-fail under PI_REVIEW_GATE_REQUIRE_PI_HOST) and
 * additionally gated to the pending-namespace contract: hosts below 1.10 skip
 * (their behavior stays covered by the existing native suites).
 */
async function startPendingHost(
  t: TestContext,
  options: StartOptions,
): Promise<NativeMcpFixture | undefined> {
  const candidateEntry = process.env.PI_REVIEW_GATE_CANDIDATE_ENTRY;
  if (!candidateEntry) {
    skipOrFail(t, "the pending-namespace regression requires PI_REVIEW_GATE_CANDIDATE_ENTRY pointing to the freshly compiled candidate src/index.js");
    return undefined;
  }
  const resolvedCandidate = resolvePath(candidateEntry);
  assert.notEqual(resolvedCandidate, resolvePath(process.cwd(), "dist", "src", "index.js"),
    "this suite must not silently exercise the checkout's live dist/");

  const fixtureOptions: NativeMcpFixtureOptions = {
    candidateEntry: resolvedCandidate,
    timeouts: TIMEOUTS,
    gateConfig: gateConfig(true, options.topLevelDeny ?? []),
    witnessTool: options.witnessTool ?? true,
    ...(options.holdToolsList ? { holdToolsList: true } : {}),
  };
  const prerequisites = describeFixturePrerequisites(fixtureOptions);
  if (!prerequisites.ok) {
    skipOrFail(t, `pending-namespace prerequisites unavailable: ${prerequisites.problems.join("; ")}`);
    return undefined;
  }
  const hostVersion = prerequisites.host?.version ?? "";
  if (!versionAtLeast(hostVersion, 1, 10)) {
    t.skip(`the pending-namespace contract requires Pi >= 1.10; resolved host is ${hostVersion || "?"} (older hosts stay covered by the existing native suites)`);
    return undefined;
  }

  const fixture = createNativeMcpFixture(fixtureOptions);
  t.after(async () => {
    if (fixture.paths?.scratch) await fixture.dispose();
  });
  await fixture.start();
  await initSyntheticGitProject(fixture);
  const initialized = await fixture.waitForServerLog((event) => event.event === "initialize");
  assert.ok(initialized, "the real Pi MCP client should connect to the anonymized fixture server");
  return fixture;
}

/** The candidate's review-window checkpoint path needs a real, disposable Git baseline before turns. */
async function initSyntheticGitProject(fixture: NativeMcpFixture): Promise<void> {
  const { project, scratch } = fixture.paths;
  const hooks = join(scratch, "pending-git-hooks");
  const template = join(scratch, "pending-git-template");
  const globalConfig = join(scratch, "pending-empty-gitconfig");
  const xdgConfig = join(scratch, "pending-xdg-config");
  await Promise.all([
    mkdir(hooks, { recursive: true }),
    mkdir(template, { recursive: true }),
    mkdir(xdgConfig, { recursive: true }),
    writeFile(globalConfig, "", "utf8"),
  ]);
  const env: NodeJS.ProcessEnv = {};
  for (const name of ["PATH", "LANG", "LC_ALL", "TMPDIR", "TMP", "TEMP", "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT"]) {
    if (process.env[name] !== undefined) env[name] = process.env[name];
  }
  Object.assign(env, {
    HOME: scratch,
    USERPROFILE: scratch,
    XDG_CONFIG_HOME: xdgConfig,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: globalConfig,
  });
  const git = (args: string[]): void => {
    execFileSync("git", ["-c", `core.hooksPath=${hooks}`, ...args], {
      cwd: project,
      env,
      stdio: "ignore",
      timeout: 10_000,
    });
  };
  git(["init", "--quiet", `--template=${template}`]);
  git(["config", "user.name", "Pi pending-namespace fixture"]);
  git(["config", "user.email", "pi-pending-namespace@example.invalid"]);
  git(["add", ".pi/mcp.json"]);
  git(["-c", "commit.gpgSign=false", "commit", "--no-gpg-sign", "--quiet", "-m", "synthetic pending-namespace baseline"]);
}

function collectTypedRecords(value: unknown, result: FixtureEvent[] = []): FixtureEvent[] {
  if (Array.isArray(value)) {
    for (const item of value) collectTypedRecords(item, result);
  } else if (typeof value === "object" && value !== null) {
    const record = value as FixtureEvent;
    if (typeof record.type === "string") result.push(record);
    for (const nested of Object.values(record)) collectTypedRecords(nested, result);
  }
  return result;
}

/** Require a real root tool execution and its actual Pi result; scripted provider intent alone is not evidence. */
function rootToolResult(fixture: NativeMcpFixture, toolName: string, isError?: boolean): FixtureEvent {
  const rootRecords = collectTypedRecords(fixture.sessionEvents).filter((event) =>
    event.toolName === toolName && event.parentToolCallId == null,
  );
  assert.ok(
    rootRecords.some((event) => event.type === "tool_execution_start"),
    `Pi should report the attempted root call to ${toolName}; observed ${JSON.stringify(rootRecords)}`,
  );
  const ended = rootRecords.filter((event) => event.type === "tool_execution_end").at(-1);
  assert.ok(ended, `Pi should report the root result for ${toolName}; observed ${JSON.stringify(rootRecords)}`);
  if (isError !== undefined) {
    assert.equal(ended.isError === true, isError, `unexpected ${toolName} result: ${JSON.stringify(ended)}`);
  }
  return ended;
}

function resultText(event: FixtureEvent): string {
  const result = (event.result ?? event) as { content?: Array<{ text?: string }> };
  return (result.content ?? []).map((block) => block.text ?? "").join("\n");
}

async function waitForProbeJournalEvent(
  fixture: NativeMcpFixture,
  predicate: (event: FixtureEvent) => boolean,
  timeoutMs: number,
): Promise<FixtureEvent> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const found = fixture.readProbeJournal().find(predicate);
    if (found) return found;
    if (Date.now() >= deadline) throw new Error(`probe journal event did not appear within ${timeoutMs}ms`);
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));
  }
}

function entryFor(dump: ProbeDump, name: string): NonNullable<ProbeDump["allTools"]>[number] {
  const entry = dump.allTools?.find((tool) => tool.name === name);
  assert.ok(entry, `Pi's real getAllTools() registry should contain ${name}: ${JSON.stringify(dump.allTools)}`);
  return entry;
}

function pendingNamespace(dump: ProbeDump): string | undefined {
  return (dump.pendingNamespaces ?? []).find(
    (name): name is string => typeof name === "string" && name.includes(DEFAULT_SERVER_NAME),
  );
}

test("real 1.10 host: a codemode script runs eligible work while the MCP namespace is pending, then its namespaced call succeeds on release (#1014)", { timeout: 240_000 }, async (t) => {
  const fixture = await startPendingHost(t, { holdToolsList: true, witnessTool: true });
  if (!fixture) return;

  // Pi 1.10 declares the held server's namespace pending: connected, no tools
  // registered, and pi.getPendingNamespaces() actually reports it.
  const pending = await fixture.waitForRegisteredTools([], (dump) => pendingNamespace(dump) !== undefined);
  const namespace = pendingNamespace(pending);
  assert.ok(namespace, `Pi's own getPendingNamespaces() must list the held server: ${JSON.stringify(pending.pendingNamespaces)}`);
  assert.equal(pending.allTools?.some((tool) => tool.name.startsWith("mcp__")), false,
    "no MCP tool is registered while the fixture server holds tools/list");
  assert.ok(pending.activeTools?.includes(CODEMODE), "deferred ON keeps the native codemode tool active for the script");
  assert.ok(pending.activeTools?.includes(WITNESS_TOOL) || pending.allTools?.some((tool) => tool.name === WITNESS_TOOL),
    "the witness tool is registered before the script starts");

  // The script: FIRST nested statement = already-registered witness tool
  // (eligible work); SECOND = the pending namespace's tool, which must wait.
  const script = [
    `const witness = await tools.${WITNESS_TOOL}({ phase: ${JSON.stringify(WITNESS_PHASE)} });`,
    `const echo = await tools.${SERVER_ECHO}({ message: "after-namespace-ready" });`,
    "return JSON.stringify({ witness, echo });",
  ].join("\n");
  await fixture.setTurnScript([
    { codemode: script },
    { text: "pending-namespace-witness settled" },
  ]);
  const turn = fixture.promptTurn("Run the pending-namespace witness script.");
  let marker: FixtureEvent;
  let reconciled: ProbeDump;
  try {
    // The eligible first call completed while the namespace was still pending.
    const markerFound = await waitForProbeJournalEvent(fixture, (event) =>
      event.event === "witness_executed" && event.phase === WITNESS_PHASE, 60_000);
    marker = markerFound;
    const mid = await fixture.probeDump();
    assert.equal(mid.allTools?.some((tool) => tool.name === SERVER_ECHO), false,
      "the namespaced tool is still unregistered after the script's first call completed");
    assert.equal(pendingNamespace(mid), namespace, "the namespace is still pending when the script reaches its namespaced call");

    // Release the owned barrier: the real pipeline registers the tools.
    await fixture.releaseToolsListHold();
    const reconciledFound = await fixture.waitForRegisteredTools([SERVER_ECHO, SERVER_COUNTER]);
    reconciled = reconciledFound;
    const echoEntry = entryFor(reconciled, SERVER_ECHO);
    assert.equal(echoEntry.exposure, "deferred", "the MCP tool registers with the codemode-server default exposure");
    assert.equal(echoEntry.namespace, namespace,
      "the registered tool's namespace is exactly the namespace that was pending (live reconciliation)");
    assert.equal(pendingNamespace(reconciled), undefined, "the namespace stops being pending once its tools are registered");

    await turn;
  } catch (error) {
    turn.catch(() => undefined);
    throw error;
  }

  // The namespaced call actually executed: real root result plus the server's
  // own tools/call instrumentation, in that order after the witness marker.
  const codemodeResult = rootToolResult(fixture, CODEMODE, false);
  const text = resultText(codemodeResult);
  assert.ok(text.includes(`witness-ok:${WITNESS_PHASE}`), `the script's eligible call ran: ${text}`);
  assert.ok(text.includes("echo:after-namespace-ready"), `the pending namespaced call succeeded through the real MCP pipeline: ${text}`);
  const serverEvents = await fixture.readServerEvents();
  const holdReleased = serverEvents.find((event) => event.event === "hold_released");
  assert.ok(holdReleased, "the fixture server journaled the barrier release");
  const echoCall = serverEvents.find((event) => event.event === "tool_call" && event.tool === "echo");
  assert.ok(echoCall, `the server received the script's tools/call: ${JSON.stringify(serverEvents.map((event) => event.event))}`);
  assert.equal((echoCall.arguments as { message?: unknown } | undefined)?.message, "after-namespace-ready");
  assert.ok(Number(marker.ts) <= Number(holdReleased.ts),
    "the witness marker precedes the barrier release: the eligible call ran while the namespace was pending");
  assert.equal(await fixture.readCounter(), 0, "only the witnessed calls touched the server");

  // The native 1.10 reachesTools contract, read from Pi's real registry entry:
  // [] for an empty input AND for a nonempty script naming a tool.
  const codemodeEntry = entryFor(reconciled, CODEMODE);
  assert.deepEqual(codemodeEntry.reachesTools, [], `native codemode reachesTools({}) must be [] on Pi ${fixture.host.version}`);
  assert.deepEqual(codemodeEntry.reachesToolsScript, [],
    `native codemode reachesTools({code: <nonempty script>}) must be [] on Pi ${fixture.host.version}: scripts wait for pending namespaces themselves`);

  // The Review Gate-owned tool_search loader keeps the builtin's "all" reach
  // contract (recognition metadata for Pi 1.2+); a different contract from
  // native codemode, and provenance shows this is the candidate's loader, not
  // Pi's builtin. Review Gate registers no codemode replacement.
  const loader = entryFor(reconciled, TOOL_SEARCH);
  assert.equal(loader.reachesTools, "all", "the Review Gate tool_search loader keeps the builtin 'all' reach contract");
  assert.equal(loader.reachesToolsScript, "all", "the loader's reach is 'all' for the same nonempty-script input");
  assert.notEqual(loader.sourceInfo?.source, "builtin",
    `the registered tool_search is the candidate-owned loader, not Pi's builtin: ${JSON.stringify(loader.sourceInfo)}`);
});

test("real 1.10 host: denied and unavailable nested calls fail bounded with zero server effect, without gaining access (#1014)", { timeout: 240_000 }, async (t) => {
  const fixture = await startPendingHost(t, { witnessTool: true, topLevelDeny: [SERVER_COUNTER] });
  if (!fixture) return;

  const inventory = await fixture.waitForRegisteredTools([SERVER_ECHO, SERVER_COUNTER]);
  assert.ok(pendingNamespace(inventory) === undefined, "no namespace is pending once the unheld server has registered its tools");

  // Denied: Review Gate's settings top-level deny blocks the nested script
  // call through the real guard — enforcement, not absence.
  const deniedScript = [
    '// @options: {"timeout_ms": 45000}',
    `const outcome = await tools.${SERVER_COUNTER}({}).then(() => "ran", (error) => "blocked:" + String(error && error.message ? error.message : error));`,
    "return outcome;",
  ].join("\n");
  await fixture.setTurnScript([
    { codemode: deniedScript },
    { text: "pending-namespace-denial settled" },
  ]);
  await fixture.promptTurn("Attempt the Review Gate-denied MCP tool from a codemode script.");
  const deniedResult = rootToolResult(fixture, CODEMODE, false);
  const deniedText = resultText(deniedResult);
  assert.ok(deniedText.includes("blocked:"), `the scripted call must reject, not run: ${deniedText}`);
  assert.match(deniedText, /cannot bypass|Top-level tools/, `the real Review Gate guard attributes the block: ${deniedText}`);
  const afterDenial = await fixture.probeDump();
  assert.ok(afterDenial.allTools?.some((tool) => tool.name === SERVER_COUNTER),
    "the denied tool is still registered: the block is enforcement, not name absence");
  assert.deepEqual((await fixture.readServerEvents()).filter((event) => event.event === "tool_call"), [],
    "the denied nested call must not reach MCP tools/call");
  assert.equal(await fixture.readCounter(), 0, "the denied nested call must have no counter side effect");

  // Unavailable: the native config seam disables the server and a fresh
  // session re-reads it; the same name now fails bounded and stays inert.
  await fixture.setServerEnabled(false);
  await fixture.restartSession();
  await fixture.ensureScriptedModel();
  const missing = await fixture.probeDump();
  assert.equal(missing.allTools?.some((tool) => tool.name.startsWith("mcp__")), false,
    "the disabled server registers no tools in the fresh session");
  assert.equal(pendingNamespace(missing), undefined, "a disabled server declares no pending namespace");

  const missingScript = [
    '// @options: {"timeout_ms": 45000}',
    `return await tools.${SERVER_ECHO}({ message: "unavailable-attempt" });`,
  ].join("\n");
  await fixture.setTurnScript([
    { codemode: missingScript },
    { text: "pending-namespace-unavailable settled" },
  ]);
  await fixture.promptTurn("Attempt the unavailable MCP tool from a codemode script.");
  // Pi's native codemode proxy rejects the missing name before any nested
  // call exists: the script itself fails bounded (no tool call was made),
  // which is the real unavailable control — not merely an absent registry name.
  const missingResult = rootToolResult(fixture, CODEMODE, true);
  const missingText = resultText(missingResult);
  assert.match(missingText, /does not exist|no such tool|not found/i,
    `Pi answers the missing name directly: ${missingText}`);
  assert.ok(!missingText.includes("echo:unavailable-attempt"),
    `the unavailable script's marker is never produced: ${missingText}`);

  const serverEvents = await fixture.readServerEvents();
  assert.equal(serverEvents.filter((event) => event.event === "server_start").length, 1,
    "the disabled server was never respawned for the unavailable attempt");
  assert.deepEqual(serverEvents.filter((event) => event.event === "tool_call"), [],
    "neither the denied nor the unavailable attempt reached MCP tools/call");
  assert.equal(await fixture.readCounter(), 0, "neither attempt produced a server side effect");
});
