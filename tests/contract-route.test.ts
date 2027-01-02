/**
 * #796: the owner contract of a Windows managed Claude route
 * (src/session-host/native-windows-claude-managed-route.ts), from admission
 * through lane binding to publication.
 *
 * Portable: the state root and executable are Windows spellings handled only
 * lexically, the workspace is absolute on the running host, and the store, job read, image observation, wait, and lanes are synthetic. One ordered event
 * log shows what each transition did, and what a refusal did not do. No process,
 * provider, filesystem entry, or permission helper is touched.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { resolve, win32 } from "node:path";
import test from "node:test";

import {
  NATIVE_CLAUDE_ATTACH_ROUTE_DIRNAME,
  type NativeClaudeAttachRoute,
  type NativeClaudeAttachRouteInput,
  type NativeClaudeAttachSeed,
} from "../src/session-host/native-claude-attach-routing-store";
import { isNativeConversationId } from "../src/session-host/native-conversation";
import { NATIVE_HOOK_BOOTSTRAP_ENV, type NativeHookBootstrap } from "../src/session-host/native-hook-protocol";
import type { NativeMcpBootstrap } from "../src/session-host/native-mcp-protocol";
import type { NativeReviewBootstrap } from "../src/session-host/native-review-hook-protocol";
import {
  createWindowsClaudeManagedRoutes,
  type PendingWindowsClaudeLaunch,
  type WindowsClaudeAttachRouteStore,
  type WindowsClaudeImageFingerprint,
  type WindowsClaudeJobReader,
  type WindowsClaudeManagedRouteAdmission,
  type WindowsClaudeManagedRouteRequest,
  type WindowsClaudePreparedLanes,
  type WindowsClaudeSlotCheck,
} from "../src/session-host/native-windows-claude-managed-route";

const STATE_ROOT = String.raw`C:\Users\dev\AppData\Local\pi-review-gate\session-host`;
/** The store admits only a path that is absolute on the host running this test. */
const WORKSPACE = resolve("/work/project");
const FILE = String.raw`C:\Users\dev\.local\bin\claude.exe`;
const SLOT = "slot-796";
const LAUNCH_ID = "0123456789abcdef0123456789abcdef";
const SAVED_UUID = "0f8fad5b-d9cb-469f-a165-70867728950e";
const OWNER_UUID = "6a1f3e2d-4b5c-4d6e-8f70-819a2b3c4d5e";
const OTHER_UUID = "7b2f4e3d-5c6d-4e7f-9a81-92ab3c4d5e6f";
const GENERATION = "22222222-2222-4222-8222-222222222222";
const OLD_GENERATION = "88888888-8888-4888-8888-888888888888";
const SOCKET = "/tmp/prg-synthetic-status-broker.sock";
const SELECTOR = "a1b2c3d4";
const PID = 4242;
const SEED: NativeClaudeAttachSeed = Object.freeze({
  version: 1, launchId: LAUNCH_ID, secret: "d4".repeat(32), createdAt: "2026-12-04T00:00:00.000Z",
});
const SEED_PATH = win32.join(STATE_ROOT, NATIVE_CLAUDE_ATTACH_ROUTE_DIRNAME, `${LAUNCH_ID}.seed.json`);
const CANDIDATE = Object.freeze({
  sessionId: SAVED_UUID, endpoint: "\\\\.\\pipe\\LOCAL\\prg-synthetic-daemon-inbox", hookToken: "synthetic-daemon-token-0123456789",
});
const IMAGE: WindowsClaudeImageFingerprint = Object.freeze({ dev: 1n, ino: 2n, size: 3n, mtimeNs: 4n, ctimeNs: 5n });

const statusBootstrap = (overrides: Partial<NativeHookBootstrap> = {}): NativeHookBootstrap => ({
  version: 1, socketPath: SOCKET, generation: GENERATION, instanceId: "11111111-1111-4111-8111-111111111111",
  backend: "claude", token: "a1".repeat(32), ...overrides,
});
const mcpBootstrap = (overrides: Partial<NativeMcpBootstrap> = {}): NativeMcpBootstrap => ({
  version: 1, type: "native_mcp_bootstrap", socketPath: SOCKET, generation: GENERATION,
  instanceId: "44444444-4444-4444-8444-444444444444", backend: "claude", token: "b2".repeat(32), claudeContinuity: true, ...overrides,
} as NativeMcpBootstrap);
const reviewBootstrap = (overrides: Partial<NativeReviewBootstrap> = {}): NativeReviewBootstrap => ({
  version: 1, socketPath: SOCKET, generation: GENERATION, instanceId: "55555555-5555-4555-8555-555555555555",
  backend: "claude", token: "c3".repeat(32), ...overrides,
});

/** The route a previous host published for the saved slot, with that generation's bootstraps. */
function savedRoute(overrides: Partial<NativeClaudeAttachRoute> = {}): NativeClaudeAttachRoute {
  return {
    version: 1, launchId: LAUNCH_ID, revision: 3, updatedAt: "2026-12-04T00:00:00.000Z",
    launchSecretSha256: createHash("sha256").update(`pi-review-gate-native-claude-attach-seed:v1\n${SEED.secret}`).digest("hex"),
    workspace: WORKSPACE, slotId: SLOT, providerConversationId: SAVED_UUID, ownerConversationId: OWNER_UUID,
    mcpBootstrap: mcpBootstrap({ generation: OLD_GENERATION, token: "e5".repeat(32) }),
    statusBootstrap: statusBootstrap({ generation: OLD_GENERATION, token: "f6".repeat(32), claudeStatusLineOrdering: true }),
    reviewBootstrap: reviewBootstrap({ generation: OLD_GENERATION, token: "a7".repeat(32) }),
    windowsDaemonInbox: { ...CANDIDATE },
    ...overrides,
  };
}

type Job = Awaited<ReturnType<WindowsClaudeJobReader>>;
const live = (overrides: { sessionId?: string; workspace?: string; pid?: number; selector?: string } = {}): Job => ({
  outcome: "exact-live-job", sessionId: overrides.sessionId ?? SAVED_UUID, workspace: overrides.workspace ?? WORKSPACE,
  selector: { kind: "short-id", value: overrides.selector ?? SELECTOR }, pid: overrides.pid ?? PID,
  providerStatus: "idle", providerState: "done",
});
const ENDED: Job = { outcome: "no-matching-live-job", reason: "exact-job-not-live" };
const INTERACTIVE: Job = { outcome: "exact-interactive-session", sessionId: SAVED_UUID, workspace: WORKSPACE };

class RestoreFailure extends Error {
  constructor(readonly reason: string) { super(reason); }
}
const restoreRefusal = (reason: string) => (error: unknown): boolean => {
  assert.ok(error instanceof RestoreFailure, String(error));
  assert.equal(error.reason, reason);
  return true;
};
const freshRefusal = (reason: string) => (error: unknown): boolean => {
  assert.ok(error instanceof Error && !(error instanceof RestoreFailure));
  assert.ok(error.message.endsWith(
    `the managed Windows Claude attach route could not be established, so this fresh launch is refused rather than started without it: ${reason}`), error.message);
  return true;
};

interface Publication { kind: "write" | "rearm"; input: NativeClaudeAttachRouteInput; fenced: boolean; arity: number }

/**
 * One host: a store over one mutable committed route that, like the real one,
 * lets an earlier queued publication finish, loads the prior route, and runs the
 * caller's check inside the same turn before it commits; plus the job answers in
 * order (the last one repeats). `on` runs at the start of a named event.
 */
function host(options: {
  route?: NativeClaudeAttachRoute;
  jobs?: readonly (Job | "throw")[];
  on?: (event: string, state: { route?: NativeClaudeAttachRoute }, occurrence: number) => void;
  omit?: readonly ("readSeed" | "readRoute" | "rearmRoute")[];
  store?: Partial<WindowsClaudeAttachRouteStore>;
} = {}) {
  const events: string[] = [];
  const publications: Publication[] = [];
  const jobRequests: Parameters<WindowsClaudeJobReader>[0][] = [];
  const state: { route?: NativeClaudeAttachRoute } = { route: options.route };
  const event = (name: string): void => {
    events.push(name);
    options.on?.(name, state, events.filter((entry) => entry === name).length);
  };
  const turn = async (kind: Publication["kind"], input: NativeClaudeAttachRouteInput, rest: readonly (WindowsClaudeSlotCheck | undefined)[]): Promise<boolean> => {
    event(`turn:${kind}`);
    try {
      await rest[0]?.();
    } catch {
      event(`refused:${kind}`);
      return false;
    }
    publications.push({ kind, input: structuredClone(input), fenced: rest[0] !== undefined, arity: 4 + rest.length });
    event(`commit:${kind}`);
    return true;
  };
  const store: WindowsClaudeAttachRouteStore = {
    seedPath: (stateRoot, launchId) => win32.join(stateRoot, NATIVE_CLAUDE_ATTACH_ROUTE_DIRNAME, `${launchId}.seed.json`),
    createSeed: async () => { event("seed:create"); return { status: "created", seed: SEED }; },
    readSeed: async () => { event("seed:read"); return { status: "loaded", seed: SEED }; },
    readRoute: async () => {
      event("route:read");
      return state.route === undefined ? { status: "absent" } : { status: "loaded", route: structuredClone(state.route) };
    },
    writeRoute: async (_root, _seed, input, _storage, ...rest: [WindowsClaudeSlotCheck?]) =>
      await turn("write", input, rest) ? { status: "published", revision: 1 } : { status: "failed", reason: "publication-failed" },
    rearmRoute: async (_root, _seed, input, _storage, ...rest: [WindowsClaudeSlotCheck?]) => {
      if (!await turn("rearm", input, rest)) return { status: "failed", reason: "publication-failed" };
      const prior = state.route;
      const revision = (prior?.revision ?? 0) + 1;
      if (prior !== undefined) {
        state.route = { ...prior, ...structuredClone(input), ownerConversationId: input.ownerConversationId ?? input.providerConversationId, revision };
      }
      return { status: "published", revision, windowsDaemonInbox: prior?.windowsDaemonInbox === undefined ? "absent" : "preserved" };
    },
    ...options.store,
  };
  for (const member of options.omit ?? []) delete store[member];
  const jobs = options.jobs ?? [];
  const routes = createWindowsClaudeManagedRoutes({
    store,
    readAgentJob: async (request) => {
      jobRequests.push(request);
      event("job");
      const answer = jobs[Math.min(jobRequests.length, jobs.length) - 1];
      if (answer === undefined || answer === "throw") throw new Error("synthetic inventory failure");
      return answer;
    },
    restoreFailure: (reason) => new RestoreFailure(reason),
  });
  return { routes, events, publications, jobRequests, state };
}

function request(overrides: Partial<WindowsClaudeManagedRouteRequest> = {},
  target: Partial<WindowsClaudeManagedRouteRequest["target"]> = {}): WindowsClaudeManagedRouteRequest {
  return {
    target: {
      file: FILE, workspace: WORKSPACE, plainDefault: true, env: { PATH: "synthetic" },
      stillResolves: async () => true, fingerprint: async () => IMAGE, ...target,
    },
    routing: { stateRoot: STATE_ROOT, slotId: SLOT },
    statusBootstrap: statusBootstrap(), mcpBootstrap: mcpBootstrap(), reviewBootstrap: reviewBootstrap(),
    ...overrides,
  };
}
const savedRequest = (overrides: Partial<WindowsClaudeManagedRouteRequest> = {},
  target: Partial<WindowsClaudeManagedRouteRequest["target"]> = {}): WindowsClaudeManagedRouteRequest =>
  request({ routing: { stateRoot: STATE_ROOT, slotId: SLOT, launchId: LAUNCH_ID }, resumeConversationId: SAVED_UUID, ...overrides }, target);

type Prepared<Lane, Key extends PropertyKey> = Extract<Lane, Record<Key, "prepared">>;
type HookLane = Prepared<NonNullable<WindowsClaudePreparedLanes["hook"]>, "observation">;
type McpLane = Prepared<NonNullable<WindowsClaudePreparedLanes["mcp"]>, "mcp">;
type ReviewLane = Prepared<NonNullable<WindowsClaudePreparedLanes["review"]>, "review">;
const lease = { root: null, cleanup: async () => { throw new Error("the route owner releases no lease"); } };
const hookLane = (overrides: Partial<HookLane> = {}): HookLane =>
  ({ observation: "prepared", backend: "claude", route: "claude-settings-file", args: [], environment: {}, lease, ...overrides }) as unknown as HookLane;
const mcpLane = (overrides: Record<string, unknown> = {}): McpLane =>
  ({ mcp: "prepared", backend: "claude", route: "claude-mcp-config", placement: "claude-tui", serverName: "synthetic", args: [], lease, ...overrides }) as unknown as McpLane;
const reviewLane = (overrides: Partial<ReviewLane> = {}): ReviewLane =>
  ({ review: "prepared", backend: "claude", route: "claude-plugin-dir", args: [], environment: {}, lease, ...overrides }) as unknown as ReviewLane;
const lanes = (overrides: Partial<WindowsClaudePreparedLanes> = {}): WindowsClaudePreparedLanes =>
  ({ hook: hookLane(), mcp: mcpLane(), review: reviewLane(), ...overrides });

async function pendingOf(admission: Promise<WindowsClaudeManagedRouteAdmission> | undefined): Promise<PendingWindowsClaudeLaunch> {
  const admitted = await admission;
  assert.equal(admitted?.outcome, "pending");
  return admitted!.outcome === "pending" ? admitted!.launch : assert.fail();
}
async function attachOf(admission: Promise<WindowsClaudeManagedRouteAdmission> | undefined) {
  const admitted = await admission;
  assert.equal(admitted?.outcome, "attach");
  return admitted!.outcome === "attach" ? admitted! : assert.fail();
}
const commits = (events: readonly string[]): string[] => events.filter((event) => event.startsWith("commit:"));

/* --------------------------------------------------------------- admission */

test("a store seam with missing or malformed members is refused when the owner is created", () => {
  const create = (store: unknown) => () => createWindowsClaudeManagedRoutes({
    store: store as WindowsClaudeAttachRouteStore, readAgentJob: async () => ENDED, restoreFailure: (reason) => new RestoreFailure(reason),
  });
  const required = { seedPath: () => undefined, createSeed: async () => undefined, writeRoute: async () => undefined };
  for (const store of [null, "store", {}, { ...required, writeRoute: 1 }]) assert.throws(create(store), /must provide seedPath, createSeed, and writeRoute/u);
  for (const member of ["readSeed", "readRoute", "rearmRoute"]) {
    assert.throws(create({ ...required, [member]: null }), /saved-slot reads and rearm must be functions or absent/u, member);
  }
  assert.doesNotThrow(create(required));
  assert.doesNotThrow(create(undefined));
});

test("a launch that keeps its unrouted path is not admitted, and nothing is read for it", () => {
  const { routes, events } = host();
  assert.equal(routes.admit(request({}, { plainDefault: false })), undefined, "a configured target");
  assert.equal(routes.admit(request({}, { file: String.raw`C:\npm\claude.cmd` })), undefined, "a batch shim");
  assert.equal(routes.admit(request({ routing: { stateRoot: STATE_ROOT, slotId: SLOT, launchId: LAUNCH_ID } })), undefined,
    "a saved launch id without an exact resume");
  assert.deepEqual(events, []);
});

test("an inadequate request is refused before any store or job operation, typed by whether it reopens a saved slot", async () => {
  const cases: ReadonlyArray<readonly [string, Partial<WindowsClaudeManagedRouteRequest>, Partial<WindowsClaudeManagedRouteRequest["target"]>?]> = [
    ["the attach routing must name one exact state root and roster slot", { routing: null }],
    ["the attach routing must name one exact state root and roster slot", { routing: { stateRoot: STATE_ROOT, slotId: "bad\nslot" } }],
    ["the attach routing must name one exact state root and roster slot", { routing: { stateRoot: STATE_ROOT, slotId: "s".repeat(129) } }],
    ["the state root cannot carry an exact route locator", { routing: { stateRoot: "relative", slotId: SLOT } }],
    ["the workspace cannot be bound to a route", {}, { workspace: `${WORKSPACE}\nproject` }],
    ["an explicit Claude status bootstrap is required", { statusBootstrap: undefined }],
    ["an explicit Claude status bootstrap is required", { statusBootstrap: statusBootstrap({ backend: "codex" }) }],
    ["an explicit Claude MCP continuity bootstrap is required", { mcpBootstrap: undefined }],
    ["every bootstrap must belong to one broker endpoint and generation", { mcpBootstrap: mcpBootstrap({ generation: OLD_GENERATION }) }],
    ["every bootstrap must belong to one broker endpoint and generation", { reviewBootstrap: reviewBootstrap({ socketPath: "/tmp/prg-other.sock" }) }],
  ];
  for (const [reason, overrides, target] of cases) {
    const { routes, events } = host();
    await assert.rejects(async () => routes.admit(request(overrides, target)), freshRefusal(reason), reason);
    await assert.rejects(async () => routes.admit(request({ ...overrides, resumeConversationId: SAVED_UUID }, target)),
      restoreRefusal("managed-route-unavailable"), reason);
    assert.deepEqual(events, [], reason);
  }
  const { routes, events } = host();
  await assert.rejects(async () => routes.admit(savedRequest({ routing: { stateRoot: STATE_ROOT, slotId: SLOT, launchId: "../escape" } })),
    restoreRefusal("managed-route-unavailable"));
  assert.deepEqual(events, [], "a malformed launch id is never looked up");
});

test("a seed that cannot be created or carried refuses the fresh launch before any lane", async () => {
  for (const createSeed of [
    async () => ({ status: "refused", reason: "invalid-state-root" }) as const,
    async () => { throw new Error("synthetic store failure"); },
  ]) {
    await assert.rejects(async () => host({ store: { createSeed } }).routes.admit(request()),
      freshRefusal("the private route seed could not be created"));
  }
  // The admission probe passes; only the created seed's own spelling is uncarriable.
  const seedPath = (stateRoot: string, launchId: string): string | undefined => launchId === LAUNCH_ID
    ? "relative.seed.json" : win32.join(stateRoot, NATIVE_CLAUDE_ATTACH_ROUTE_DIRNAME, `${launchId}.seed.json`);
  await assert.rejects(async () => host({ store: { seedPath } }).routes.admit(request()),
    freshRefusal("the created seed cannot be carried as an exact route locator"));
});

/* ------------------------------------------------------------ fresh launch */

test("a fresh launch settles its seed first, binds one new conversation, and publishes exactly that conversation last", async () => {
  const { routes, events, publications } = host();
  const launch = await pendingOf(routes.admit(request({ statusBootstrap: statusBootstrap({ claudeStatusLineOrdering: true }) })));
  assert.equal(launch.seedPath, SEED_PATH);
  assert.equal(launch.resumes, false);
  assert.deepEqual(events, ["seed:create"]);
  const bound = launch.bindLanes(lanes());
  assert.ok(isNativeConversationId(bound.conversationId));
  assert.deepEqual(events, ["seed:create"], "binding publishes nothing");
  const route = await bound.publish({ reviewCarried: true });
  assert.deepEqual(events, ["seed:create", "turn:write", "commit:write"]);
  // The request's own ordering claim is never trusted: this lane prepared no status line.
  assert.deepEqual(publications, [{ kind: "write", fenced: false, arity: 4, input: {
    workspace: WORKSPACE, slotId: SLOT, providerConversationId: bound.conversationId,
    statusBootstrap: statusBootstrap(), mcpBootstrap: mcpBootstrap(), reviewBootstrap: reviewBootstrap(),
  } }]);
  assert.equal(route.conversationId, bound.conversationId);
  assert.equal(route.launchId, LAUNCH_ID);
  assert.equal(route.windowsManaged, true);
  assert.equal(route.attached, false);
  assert.equal(route.reviewPrepared, true);
  assert.equal("statusLinePrepared" in route, false);
  assert.equal(await route.refresh(bound.conversationId, new AbortController().signal), undefined, "it claims no daemon status");
});

test("the initial route describes the final descriptor: its status line, and only a review lane that is still carried", async () => {
  const { routes, publications } = host();
  const bound = (await pendingOf(routes.admit(request()))).bindLanes(lanes({ hook: hookLane({ claudeStatusLinePrepared: true }) }));
  const route = await bound.publish({ reviewCarried: false });
  assert.equal(publications[0]!.input.statusBootstrap.claudeStatusLineOrdering, true);
  assert.equal("reviewBootstrap" in publications[0]!.input, false, "a lane dropped after binding is not published");
  assert.equal(route.statusLinePrepared, true);
  assert.equal("reviewPrepared" in route, false);
});

test("a lane that is not route-only refuses the binding, typed for a resume, and publishes nothing", async () => {
  const inline = { [NATIVE_HOOK_BOOTSTRAP_ENV]: "inline" };
  const inherited: Record<string, string> = Object.create(inline);
  const cases: ReadonlyArray<readonly [string, Partial<WindowsClaudePreparedLanes>]> = [
    ["the status hooks could not be prepared with the route locator", { hook: undefined }],
    ["the status hooks could not be prepared with the route locator", { hook: hookLane({ environment: inline }) }],
    ["the status hooks could not be prepared with the route locator", { hook: hookLane({ environment: inherited }) }],
    ["the MCP relay could not be prepared with the route locator", { mcp: undefined }],
    ["the MCP relay could not be prepared with the route locator", { mcp: mcpLane({ placement: "codex-owned-backend" }) }],
    ["the MCP relay could not be prepared with the route locator", { mcp: mcpLane({ lease: { ...lease, bootstrapFile: "inline.json" } }) }],
    ["the review lane could not be prepared with the route locator", { review: reviewLane({ environment: inline }) }],
    ["the review lane could not be prepared with the route locator", { review: reviewLane({ route: "codex-owned-backend-config" }) }],
  ];
  for (const [reason, overrides] of cases) {
    const fresh = host();
    const launch = await pendingOf(fresh.routes.admit(request()));
    assert.throws(() => launch.bindLanes(lanes(overrides)), freshRefusal(reason), reason);
    assert.throws(() => launch.bindLanes(lanes()), /already bound/u, "a refused binding is never retried");
    assert.deepEqual(fresh.publications, []);
    const resumed = host({ route: savedRoute(), jobs: [ENDED] });
    const resume = await pendingOf(resumed.routes.admit(savedRequest()));
    assert.throws(() => resume.bindLanes(lanes(overrides)), restoreRefusal("managed-route-unavailable"), reason);
    assert.deepEqual(resumed.publications, []);
  }
  // The review lane is optional: its ordinary decline still binds.
  const { routes } = host();
  const declined = lanes({ review: { review: "unavailable", backend: "claude", reason: "artifact-staging-failed" } });
  assert.ok((await pendingOf(routes.admit(request()))).bindLanes(declined).conversationId);
});

test("a refused or failed initial publication refuses the launch, and one seed is never published twice", async () => {
  for (const writeRoute of [
    async () => ({ status: "refused", reason: "invalid-route" }) as const,
    async () => { throw new Error("synthetic store failure"); },
  ]) {
    const bound = (await pendingOf(host({ store: { writeRoute } }).routes.admit(request()))).bindLanes(lanes());
    await assert.rejects(bound.publish({ reviewCarried: true }), freshRefusal("the initial route could not be published"));
  }
  const { routes, publications } = host();
  const bound = (await pendingOf(routes.admit(request()))).bindLanes(lanes());
  await bound.publish({ reviewCarried: true });
  await assert.rejects(bound.publish({ reviewCarried: true }), /already published/u);
  assert.equal(publications.length, 1);
});

test("a hosted route republishes through the preserving rearm, writes only a well-formed new candidate, and refuses a POSIX inbox", async () => {
  const { routes, publications } = host();
  const bound = (await pendingOf(routes.admit(request()))).bindLanes(lanes());
  const route = await bound.publish({ reviewCarried: true });
  publications.length = 0;
  const candidate = { ...CANDIDATE, sessionId: bound.conversationId };
  assert.equal(await route.publish(OTHER_UUID, resolve(`/work/transcripts/${OTHER_UUID}.jsonl`), undefined, OWNER_UUID), true);
  assert.equal(await route.publish(bound.conversationId, undefined, undefined, undefined, candidate), true);
  assert.equal(await route.publish(bound.conversationId, undefined, { socketPath: SOCKET, hookToken: "x" }), false);
  const accessor = { ...candidate };
  Object.defineProperty(accessor, "hookToken", { get: () => assert.fail("a candidate getter must never run") });
  assert.equal(await route.publish(bound.conversationId, undefined, undefined, undefined, accessor), false);
  assert.deepEqual(publications.map(({ kind, fenced, arity }) => [kind, fenced, arity]), [["rearm", false, 4], ["write", false, 4]]);
  assert.equal(publications[0]!.input.providerConversationId, OTHER_UUID);
  assert.equal(publications[0]!.input.ownerConversationId, OWNER_UUID);
  assert.equal("windowsDaemonInbox" in publications[0]!.input, false);
  assert.deepEqual(publications[1]!.input.windowsDaemonInbox, candidate);

  const plain = host({ omit: ["rearmRoute"] });
  const unpreserved = await (await pendingOf(plain.routes.admit(request()))).bindLanes(lanes()).publish({ reviewCarried: true });
  assert.equal(await unpreserved.publish(OTHER_UUID), true);
  assert.deepEqual(plain.publications.map(({ kind }) => kind), ["write", "write"], "a store without a rearm republishes candidate-free");
});

/* ------------------------------------------------------------- live attach */

test("an exact live job is rearmed under its own seed, re-proved, and read back, with no lane, seed, or plain write", async () => {
  const { routes, events, publications, jobRequests } = host({ route: savedRoute(), jobs: [live()] });
  const { route, selector, compatibility } = await attachOf(routes.admit(savedRequest()));
  const READ = ["seed:read", "route:read"];
  assert.deepEqual(events, [
    ...READ, "job", ...READ, "turn:rearm", ...READ, "commit:rearm", "job", ...READ,
  ], "the slot is re-read before the rearm and inside its turn, the job after it, and the committed route last");
  assert.deepEqual(publications, [{ kind: "rearm", fenced: true, arity: 5, input: {
    workspace: WORKSPACE, slotId: SLOT, providerConversationId: SAVED_UUID, ownerConversationId: OWNER_UUID,
    // Current credentials, with the daemon's own ordering fact.
    statusBootstrap: statusBootstrap({ claudeStatusLineOrdering: true }), mcpBootstrap: mcpBootstrap(), reviewBootstrap: reviewBootstrap(),
  } }]);
  assert.equal(selector, SELECTOR);
  assert.equal(compatibility, undefined);
  assert.equal(route.attached, true);
  assert.equal(route.conversationId, SAVED_UUID);
  assert.equal(route.ownerConversationId, OWNER_UUID);
  assert.deepEqual(route.windowsDaemonInbox, CANDIDATE);
  assert.ok(jobRequests.every(({ file, workspace, sessionId, signal }) =>
    file === FILE && workspace === WORKSPACE && sessionId === SAVED_UUID && signal === undefined));
});

test("an attached route reports status only for its own UUID, selector, and daemon PID", async () => {
  const signal = new AbortController().signal;
  const answers = [live({ pid: PID + 1 }), live({ selector: "ffffffff" }), ENDED, "throw"] as const;
  const { routes, jobRequests } = host({ route: savedRoute(), jobs: [live(), live(), live(), ...answers] });
  const { route } = await attachOf(routes.admit(savedRequest()));
  assert.equal(await route.refresh(OTHER_UUID, signal), undefined);
  assert.equal(jobRequests.length, 2, "another conversation is never queried");
  assert.equal(await route.refresh(SAVED_UUID, signal), "idle");
  assert.equal(jobRequests.at(-1)!.signal, signal);
  for (const _answer of answers) assert.equal(await route.refresh(SAVED_UUID, signal), undefined);
});

test("a live job whose binding cannot be rearmed refuses before any publication", async () => {
  const { reviewBootstrap: _review, ...withoutReview } = savedRoute();
  const cases: ReadonlyArray<readonly [string, Parameters<typeof host>[0], WindowsClaudeManagedRouteRequest, string]> = [
    ["no stored route", { jobs: [live()] }, savedRequest(), "managed-route-unavailable"],
    ["another UUID's route", { route: savedRoute({ providerConversationId: OTHER_UUID }), jobs: [live()] }, savedRequest(), "managed-route-unavailable"],
    ["another secret's route", { route: savedRoute({ launchSecretSha256: "0".repeat(64) }), jobs: [live()] }, savedRequest(), "managed-route-unavailable"],
    ["a store without saved reads", { route: savedRoute(), jobs: [live()], omit: ["readSeed"] }, savedRequest(), "managed-route-unavailable"],
    ["a store without a rearm", { route: savedRoute(), jobs: [live()], omit: ["rearmRoute"] }, savedRequest(), "managed-route-unavailable"],
    ["a review lane the daemon lacks", { route: withoutReview, jobs: [live()] }, savedRequest(), "managed-route-unavailable"],
    ["a review lane this launch lacks", { route: savedRoute(), jobs: [live()] }, savedRequest({ reviewBootstrap: undefined }), "managed-route-unavailable"],
    ["a live job with no remembered launch", { jobs: [live()] }, request({ resumeConversationId: SAVED_UUID }), "managed-route-unavailable"],
    ["a job in another workspace", { route: savedRoute(), jobs: [live({ workspace: resolve("/work/other") })] }, savedRequest(), "inventory-unavailable"],
    ["a selector that is not a short id", { route: savedRoute(), jobs: [live({ selector: "--all" })] }, savedRequest(), "inventory-unavailable"],
    ["an unsettled version probe", { route: savedRoute(), jobs: [live()] },
      savedRequest({ probeInboxCompatibility: async () => ({ compatibility: "unsettled" }) }), "inventory-cleanup-unconfirmed"],
  ];
  for (const [label, options, launch, reason] of cases) {
    const { routes, events } = host(options);
    await assert.rejects(async () => routes.admit(launch), restoreRefusal(reason), label);
    assert.deepEqual(events.filter((event) => /^(?:turn|commit|seed:create)/u.test(event)), [], label);
  }
});

test("the attach carries a settled version receipt for the row that was asked about", async () => {
  const rows: string[] = [];
  const { routes } = host({ route: savedRoute(), jobs: [live()] });
  const admitted = await attachOf(routes.admit(savedRequest({
    probeInboxCompatibility: async (rowId) => { rows.push(rowId); return { compatibility: "verified", version: "2.1.336" }; },
  })));
  assert.deepEqual(rows, [statusBootstrap().instanceId]);
  assert.deepEqual(admitted.compatibility, { compatibility: "verified", version: "2.1.336" });
});

test("the rearm's in-turn check keeps what an earlier queued publication committed", async () => {
  for (const [label, change] of [
    ["a rebound UUID", { providerConversationId: OTHER_UUID }],
    ["a newer owner", { ownerConversationId: OTHER_UUID }],
    ["a newer transcript", { transcriptPath: resolve(`/work/transcripts/${SAVED_UUID}.jsonl`) }],
    ["a changed status line", { statusBootstrap: statusBootstrap({ generation: OLD_GENERATION }) }],
  ] as const) {
    const { routes, events, state } = host({ route: savedRoute(), jobs: [live()],
      on: (event, current) => { if (event === "turn:rearm") current.route = { ...current.route!, ...change }; } });
    await assert.rejects(async () => routes.admit(savedRequest()), restoreRefusal("managed-route-unavailable"), label);
    assert.deepEqual(commits(events), [], label);
    assert.equal(events.at(-1), "refused:rearm", label);
    assert.deepEqual(state.route, { ...savedRoute(), ...change }, label);
  }
  // A change that lands BEFORE the last re-read is not a conflict: the rearm carries it.
  const { routes, publications } = host({ route: savedRoute(), jobs: [live()],
    on: (event, current) => { if (event === "job") current.route = { ...current.route!, ownerConversationId: OTHER_UUID }; } });
  const { route } = await attachOf(routes.admit(savedRequest()));
  assert.equal(publications[0]!.input.ownerConversationId, OTHER_UUID);
  assert.equal(route.ownerConversationId, OTHER_UUID);
});

test("after the rearm a changed job, or a route that is not the committed revision, is never attached", async () => {
  for (const [label, second] of [
    ["another PID", live({ pid: PID + 1 })], ["another selector", live({ selector: "ffffffff" })], ["an ended job", ENDED], ["no answer", "throw"],
  ] as const) {
    const { routes, events } = host({ route: savedRoute(), jobs: [live(), second] });
    await assert.rejects(async () => routes.admit(savedRequest()), restoreRefusal("inventory-unavailable"), label);
    assert.equal(events.at(-1), "job", `${label}: nothing is read back`);
  }
  for (const [label, change] of [
    ["a later revision", { revision: 9 }],
    ["another generation's relay", { mcpBootstrap: mcpBootstrap({ token: "9".repeat(64) }) }],
    ["another generation's status", { statusBootstrap: statusBootstrap({ token: "9".repeat(64) }) }],
    ["another generation's review", { reviewBootstrap: reviewBootstrap({ token: "9".repeat(64) }) }],
    ["a candidate the receipt does not describe", { windowsDaemonInbox: undefined }],
    ["another conversation's candidate", { windowsDaemonInbox: { ...CANDIDATE, sessionId: OTHER_UUID } }],
  ] as const) {
    const { routes } = host({ route: savedRoute(), jobs: [live()],
      on: (event, current, occurrence) => { if (event === "job" && occurrence === 2) current.route = { ...current.route!, ...change }; } });
    await assert.rejects(async () => routes.admit(savedRequest()), restoreRefusal("managed-route-unavailable"), label);
  }
});

/* ------------------------------------------------------------- saved resume */

test("an ended job resumes its exact UUID under the original seed, and is proved ended again before the fenced write", async () => {
  const { routes, events, publications } = host({ route: savedRoute(), jobs: [ENDED] });
  const launch = await pendingOf(routes.admit(savedRequest()));
  assert.equal(launch.resumes, true);
  assert.equal(launch.seedPath, SEED_PATH);
  const READ = ["seed:read", "route:read"];
  assert.deepEqual(events, [...READ, "job"], "no new seed");
  const bound = launch.bindLanes(lanes());
  assert.equal(bound.conversationId, SAVED_UUID);
  const route = await bound.publish({ reviewCarried: true });
  assert.deepEqual(events.slice(3), ["job", ...READ, "turn:write", ...READ, "commit:write"]);
  assert.equal(publications[0]!.fenced, true);
  assert.equal(publications[0]!.input.providerConversationId, SAVED_UUID);
  assert.equal(publications[0]!.input.ownerConversationId, OWNER_UUID);
  assert.equal("windowsDaemonInbox" in publications[0]!.input, false, "an old candidate never enters a new process");
  assert.equal(route.attached, false);
  assert.equal(route.ownerConversationId, OWNER_UUID);
});

test("a resume carries an owner that changed during preparation, and refuses any change after its last check", async () => {
  const prepared = host({ route: savedRoute(), jobs: [ENDED] });
  const bound = (await pendingOf(prepared.routes.admit(savedRequest()))).bindLanes(lanes());
  prepared.state.route = savedRoute({ ownerConversationId: OTHER_UUID });
  const route = await bound.publish({ reviewCarried: true });
  assert.equal(route.ownerConversationId, OTHER_UUID);
  assert.equal(prepared.publications[0]!.input.ownerConversationId, OTHER_UUID);

  const rebound = host({ route: savedRoute(), jobs: [ENDED] });
  const late = (await pendingOf(rebound.routes.admit(savedRequest()))).bindLanes(lanes());
  rebound.state.route = savedRoute({ providerConversationId: OTHER_UUID });
  await assert.rejects(late.publish({ reviewCarried: true }), restoreRefusal("managed-route-unavailable"));
  assert.equal(rebound.events.includes("turn:write"), false, "a slot rebound before the write is never offered to the store");

  for (const change of [{ providerConversationId: OTHER_UUID }, { ownerConversationId: OTHER_UUID }]) {
    const queued = host({ route: savedRoute(), jobs: [ENDED],
      on: (event, current) => { if (event === "turn:write") current.route = { ...current.route!, ...change }; } });
    const last = (await pendingOf(queued.routes.admit(savedRequest()))).bindLanes(lanes());
    await assert.rejects(last.publish({ reviewCarried: true }), restoreRefusal("managed-route-unavailable"));
    assert.deepEqual(commits(queued.events), []);
  }
});

test("only a positive no-live-job answer resumes, both at admission and again at publication", async () => {
  const unknown: ReadonlyArray<readonly [Job | "throw", string]> = [
    ["throw", "inventory-unavailable"],
    [{ outcome: "unavailable", reason: "ambiguous-session" }, "inventory-unavailable"],
    [{ outcome: "unavailable", reason: "workspace-mismatch" }, "workspace-mismatch"],
    [INTERACTIVE, "inventory-unavailable"],
  ];
  for (const [answer, reason] of unknown) {
    const { routes, events } = host({ jobs: [answer] });
    await assert.rejects(async () => routes.admit(request({ resumeConversationId: SAVED_UUID })), restoreRefusal(reason));
    assert.deepEqual(events, ["job"], "no seed is created for an unproven slot");
  }
  for (const [answer, reason] of [...unknown, [live(), "inventory-unavailable"] as const]) {
    const { routes, publications } = host({ route: savedRoute(), jobs: [ENDED, answer] });
    const bound = (await pendingOf(routes.admit(savedRequest()))).bindLanes(lanes());
    await assert.rejects(bound.publish({ reviewCarried: true }), restoreRefusal(reason));
    assert.deepEqual(publications, [], "a job that became live is never switched to attach or overwritten");
  }
});

test("an exact UUID without a remembered launch gets a new seed only after its job is proved ended", async () => {
  const { routes, events, publications } = host({ jobs: [{ outcome: "no-matching-live-job", reason: "no-entry" }] });
  const launch = await pendingOf(routes.admit(request({ resumeConversationId: SAVED_UUID })));
  assert.deepEqual(events, ["job", "seed:create"]);
  const route = await launch.bindLanes(lanes()).publish({ reviewCarried: true });
  assert.deepEqual(events.slice(2), ["job", "turn:write", "commit:write"]);
  assert.equal(publications[0]!.fenced, false, "there is no saved binding to fence");
  assert.equal(route.conversationId, SAVED_UUID);
  assert.equal("ownerConversationId" in route, false);
});

/* ------------------------------------------------------------ restore wait */

/** A wait that probes until the conversation closes, with no clock. */
function waiting(signal: AbortSignal = new AbortController().signal) {
  const probes: (AbortSignal | undefined)[] = [];
  const restoreWait: NonNullable<WindowsClaudeManagedRouteRequest["restoreWait"]> = {
    signal,
    untilClosed: async (probe) => {
      for (;;) {
        probes.push(signal);
        const answer = await probe(signal);
        if (answer.outcome !== "exact-interactive-session") return answer;
      }
    },
  };
  return { restoreWait, probes };
}

test("a row that waited re-proves its slot and image around every later read and inside its write", async () => {
  const { routes, events, jobRequests } = host({ route: savedRoute(), jobs: [INTERACTIVE, INTERACTIVE, ENDED] });
  const wait = waiting();
  const launch = await pendingOf(routes.admit(savedRequest({ restoreWait: wait.restoreWait }, {
    stillResolves: async () => { events.push("resolve"); return true; },
    fingerprint: async () => { events.push("image"); return { ...IMAGE }; },
  })));
  const READ = ["seed:read", "route:read"];
  const IMAGE_CHECK = ["resolve", "image"];
  const DELAYED_READ = [...READ, ...IMAGE_CHECK, "job", ...IMAGE_CHECK];
  assert.deepEqual(events, [...READ, "image", "job", ...DELAYED_READ, ...DELAYED_READ], "the image is recorded before the first read");
  assert.equal(wait.probes.length, 2);
  events.length = 0;
  await launch.bindLanes(lanes()).publish({ reviewCarried: true });
  assert.deepEqual(events, [...DELAYED_READ, ...READ, "turn:write", ...READ, ...IMAGE_CHECK, "commit:write"]);
  assert.equal(jobRequests[0]!.signal, undefined);
  assert.ok(jobRequests.slice(1).every(({ signal }) => signal === wait.restoreWait.signal), "the final confirmation still ends with the row");
});

test("a row that did not wait checks no image, and one without the opt-in records none", async () => {
  for (const [restoreWait, recorded] of [[waiting().restoreWait, 1], [undefined, 0]] as const) {
    let observed = 0;
    const { routes } = host({ route: savedRoute(), jobs: [ENDED] });
    const launch = await pendingOf(routes.admit(savedRequest({ ...(restoreWait === undefined ? {} : { restoreWait }) }, {
      stillResolves: async () => assert.fail("an ordinary restore never re-resolves its target"),
      fingerprint: async () => { observed += 1; return IMAGE; },
    })));
    await launch.bindLanes(lanes()).publish({ reviewCarried: true });
    assert.equal(observed, recorded);
  }
});

test("a replaced, rewritten, unreadable, or retargeted image answers nothing and starts nothing after a wait", async () => {
  const changed = (overrides: Partial<WindowsClaudeImageFingerprint>) => async () => ({ ...IMAGE, ...overrides });
  const cases: ReadonlyArray<readonly [string, Partial<WindowsClaudeManagedRouteRequest["target"]>]> = [
    ["a replaced file", { fingerprint: changed({ ino: 99n }) }],
    ["an in-place rewrite", { fingerprint: changed({ ctimeNs: 99n }) }],
    ["a missing file", { fingerprint: async () => undefined }],
    ["a retargeted command", { stillResolves: async () => false }],
  ];
  for (const [label, later] of cases) {
    // During the wait, and in the last confirmation before the write.
    for (const phase of ["wait", "publish"] as const) {
      let admitted = true;
      const { routes, publications } = host({ route: savedRoute(), jobs: [INTERACTIVE, ENDED],
        on: (event, _state, occurrence) => { if (phase === "wait" && event === "job" && occurrence === 2) admitted = false; } });
      const admission = routes.admit(savedRequest({ restoreWait: waiting().restoreWait }, {
        stillResolves: async () => admitted || later.stillResolves === undefined ? true : later.stillResolves(),
        fingerprint: async () => admitted || later.fingerprint === undefined ? IMAGE : later.fingerprint(),
      }));
      if (phase === "wait") {
        await assert.rejects(async () => admission, restoreRefusal("inventory-unavailable"), `${label} during the wait`);
      } else {
        const bound = (await pendingOf(admission)).bindLanes(lanes());
        admitted = false;
        await assert.rejects(bound.publish({ reviewCarried: true }), restoreRefusal("inventory-unavailable"), `${label} before the write`);
      }
      assert.deepEqual(publications, [], label);
    }
  }
});

test("an image replaced while a waited write is queued is refused inside that turn, with or without a saved binding", async () => {
  for (const saved of [true, false]) {
    let image = IMAGE;
    const { routes, events } = host({ ...(saved ? { route: savedRoute() } : {}), jobs: [INTERACTIVE, ENDED],
      on: (event) => { if (event === "turn:write") image = { ...IMAGE, size: 99n }; } });
    const { restoreWait } = waiting();
    const launch = await pendingOf(routes.admit((saved ? savedRequest : request)(
      { resumeConversationId: SAVED_UUID, restoreWait }, { fingerprint: async () => image })));
    await assert.rejects(launch.bindLanes(lanes()).publish({ reviewCarried: true }), restoreRefusal("managed-route-unavailable"));
    assert.equal(events.at(-1), "refused:write");
    assert.deepEqual(commits(events), []);
  }
});

test("a slot rebound during the wait, or a row stopped before its last confirmation, never resumes", async () => {
  const rebound = host({ route: savedRoute(), jobs: [INTERACTIVE, ENDED],
    on: (event, current) => { if (event === "job") current.route = savedRoute({ providerConversationId: OTHER_UUID }); } });
  await assert.rejects(async () => rebound.routes.admit(savedRequest({ restoreWait: waiting().restoreWait })), restoreRefusal("inventory-unavailable"));
  assert.equal(rebound.jobRequests.length, 1, "the rebound slot is refused before another query");

  const row = new AbortController();
  const stopped = host({ route: savedRoute(), jobs: [INTERACTIVE, ENDED] });
  const bound = (await pendingOf(stopped.routes.admit(savedRequest({ restoreWait: waiting(row.signal).restoreWait })))).bindLanes(lanes());
  row.abort();
  await assert.rejects(bound.publish({ reviewCarried: true }), restoreRefusal("inventory-unavailable"));
  assert.deepEqual(stopped.publications, []);
});

test("a conversation that became a live job during the wait runs the whole attach admission", async () => {
  const { routes, events } = host({ route: savedRoute(), jobs: [INTERACTIVE, live()] });
  const { route } = await attachOf(routes.admit(savedRequest({ restoreWait: waiting().restoreWait })));
  assert.equal(route.attached, true);
  assert.deepEqual(commits(events), ["commit:rearm"]);
});

test("a wait that ends by throwing reaches the caller unchanged and settles no seed", async () => {
  const expired = new Error("synthetic wait bound");
  const { routes, events } = host({ jobs: [INTERACTIVE] });
  await assert.rejects(async () => routes.admit(request({
    resumeConversationId: SAVED_UUID,
    restoreWait: { signal: new AbortController().signal, untilClosed: async () => { throw expired; } },
  })), (error) => error === expired);
  assert.deepEqual(events, ["job"]);
});
