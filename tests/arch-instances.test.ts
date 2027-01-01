import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  InstanceManager,
  type InstancePty,
  type InstanceStatusHandlers,
  type NativeMcpLaneActivityContribution,
  type NativeMcpLaneRunScope,
  type NativeReviewBackgroundReading,
  type NativeReviewCoordinatorHandle,
  type NativeReviewLaneOwner,
} from "../src/session-host/instances";
import {
  InstanceProcess,
  type InstanceProcessEvents,
  type InstanceProcessPhase,
  type InstanceProcessStopRequest,
} from "../src/session-host/instance-process";
import {
  NativeProviderLaunchOwner,
  type NativeProviderLaunchRow,
  type NativeProviderLaunchRun,
} from "../src/session-host/native-provider-launch";
import type { NativeReviewSourceHandlers } from "../src/session-host/broker";
import type { OwnedCodexBackendLease, OwnedCodexBackendReady } from "../src/session-host/native-codex-backend";
import type { NativeHookEvent } from "../src/session-host/native-hook-protocol";
import type { OwnedNativeCodexBackendResource } from "../src/session-host/native-provider-launch";
import type { PreparedNativeReviewCheckpoint } from "../src/session-host/native-review-checkpoint";
import { ManagedReviewContinuations } from "../src/session-host/native-review-continuations";
import {
  NativeReviewEvidenceOwner,
  type NativeReviewCodexRoot,
  type NativeReviewManagedConversation,
  type NativeReviewRun,
  type NativeReviewRunFacts,
} from "../src/session-host/native-review-evidence-owner";
import type { NativeReviewRequest, NativeReviewToolObservation } from "../src/session-host/native-review-hook-protocol";
import { parentReviewForRun } from "../src/session-host/native-parent-review";
import { PiConversationOwnership, type PiConversationReport } from "../src/session-host/pi-conversation-ownership";
import {
  SavedConversationMutations,
  type SavedConversationMutationHost,
} from "../src/session-host/saved-conversation-mutations";
import {
  admitSavedSession,
  listSavedSessions,
  type OwnedLiveSession,
  type SavedSessionAdmission,
  type SavedSessionCatalog,
  type SavedSessionRow,
} from "../src/session-host/saved-sessions";
import { disposeInstanceManager } from "./helpers/dispose-instance-manager";

/**
 * Owner tests for the Pi conversation ledger, the guarded Saved transactions, and the
 * per-incarnation process owner. The process cases use a fake PTY and a mocked clock, and
 * pass the platform explicitly, so both signal policies run on every host.
 * The ledger cases need no process, file, or clock. The transaction cases use real
 * branded catalogs over an owned temporary directory with fake mutation handoffs,
 * so the real `trash` binary is never reached.
 */

const ALREADY_OPEN = { message: "session-host: the saved conversation is already open in this host" };

/** Absolute on the host platform; the ledger never reads it. */
function conversationFile(name: string): string {
  return join(tmpdir(), `${name}.jsonl`);
}

/** The ledger only ever copies the id and file out of a receipt. */
function receipt(sessionId: string, file = conversationFile(sessionId)): SavedSessionAdmission {
  return { agentDir: "", file, sessionId, cwd: "", workspace: "", dev: 0n, ino: 0n };
}

function reported(sessionId: string, epoch: number, extra: Record<string, unknown> = {}): PiConversationReport {
  return { kind: "reported", value: { sessionId, epoch, name: `Named ${sessionId}`, ...extra } };
}

function makeLedger(): { ledger: PiConversationOwnership; live: Set<string> } {
  const live = new Set<string>();
  return { ledger: new PiConversationOwnership((rowId) => live.has(rowId)), live };
}

test("conversation ledger refuses an epoch regression and a different id at the same epoch, then recovers", () => {
  const { ledger, live } = makeLedger();
  const view = ledger.enroll("row", receipt("a"));
  live.add("row");
  assert.deepEqual(ledger.observe("row", reported("a", 5, { currentFile: conversationFile("a") })), {
    kind: "bound", name: "Named a", previousKnownId: undefined, held: false, restored: true, changed: true,
  });

  assert.deepEqual(ledger.observe("row", reported("a", 4)), { kind: "unavailable", reason: "stale", lostId: "a" });
  assert.equal(view.current, null, "a regression revokes the current conversation");
  assert.equal(view.last?.epoch, 5, "the accepted tuple still decides the order");
  assert.deepEqual(ledger.observe("row", reported("b", 5)), { kind: "unavailable", reason: "stale", lostId: undefined },
    "another conversation needs a strictly newer epoch, and nothing was current to lose");
  assert.equal(view.knownId, "a", "a stale id never replaces the fence");
  assert.equal(ledger.hasReservation("row"), true, "a stale id never supersedes the reservation");

  assert.deepEqual(ledger.observe("row", reported("a", 5)), {
    kind: "bound", name: "Named a", previousKnownId: "a", held: false, restored: false, changed: false,
  }, "the same conversation at its own epoch is a recovery");
  assert.deepEqual(ledger.observe("row", reported("b", 6)), {
    kind: "bound", name: "Named b", previousKnownId: "a", held: true, restored: false, changed: true,
  });
  assert.equal(view.knownId, "b");
});

test("conversation ledger separates an omitted conversation from a null and an invalid one", () => {
  const { ledger, live } = makeLedger();
  const view = ledger.enroll("row");
  live.add("row");
  const bind = (): void => {
    ledger.observe("row", reported("a", 1, { currentFile: conversationFile("a") }));
    assert.deepEqual(ledger.ownedSessions(), [{ kind: "current", id: "a", file: conversationFile("a") }]);
  };

  bind();
  assert.deepEqual(ledger.observe("row", { kind: "omitted" }), { kind: "file-revoked" });
  assert.equal(view.current?.sessionId, "a", "an older reporter keeps the displayed conversation");
  assert.deepEqual(ledger.ownedSessions(), [{ kind: "current", id: "a" }], "but not its file evidence");

  const losses = [
    [null, "missing"],
    [undefined, "invalid"],
    [{ sessionId: "a", epoch: 0, name: "Named a" }, "invalid"],
    [{ sessionId: "a", epoch: 2, name: " padded " }, "invalid"],
  ] as const;
  for (const [value, reason] of losses) {
    bind();
    assert.deepEqual(ledger.observe("row", { kind: "reported", value }), { kind: "unavailable", reason, lostId: "a" });
    assert.equal(view.current, null);
    assert.equal(view.last?.sessionId, "a");
    assert.deepEqual(ledger.ownedSessions(), [{ kind: "current" }, { kind: "known-id", id: "a" }],
      "the live child stays listed as unknown beside its retained fence");
  }

  bind();
  assert.equal(ledger.disconnect("row"), "a");
  assert.equal(ledger.disconnect("row"), undefined, "a second disconnect loses nothing");
  assert.equal(view.knownId, "a", "the fence survives a disconnect");
});

test("conversation ledger keeps saved evidence for the same conversation only and never exposes the file", () => {
  const { ledger } = makeLedger();
  const view = ledger.enroll("row");
  ledger.observe("row", reported("a", 1, { persistence: "saved", currentFile: conversationFile("a") }));
  ledger.observe("row", reported("a", 2, { persistence: "unsaved" }));
  assert.equal(view.current?.persistence, "saved");
  ledger.observe("row", { kind: "reported", value: null });
  ledger.observe("row", reported("a", 2));
  assert.equal(view.current?.persistence, "saved", "the evidence survives a loss of the same conversation");
  ledger.observe("row", reported("b", 3, { persistence: "unsaved", currentFile: conversationFile("b") }));
  assert.deepEqual(view.current, { sessionId: "b", epoch: 3, name: "Named b", persistence: "unsaved" });
  assert.deepEqual(view.last, view.current);
  assert.throws(() => { (view as { current: unknown }).current = null; }, TypeError);
  assert.throws(() => { (view.current as { epoch: number }).epoch = 9; }, TypeError);
});

test("conversation ledger fences duplicates by reservation or live conversation and releases each exactly", () => {
  const { ledger, live } = makeLedger();
  ledger.enroll("saved", receipt("a"));
  assert.throws(() => ledger.assertAvailable(receipt("a", conversationFile("elsewhere"))), ALREADY_OPEN);
  assert.throws(() => ledger.assertAvailable(receipt("other", conversationFile("a"))), ALREADY_OPEN);
  ledger.assertAvailable(receipt("b"));

  // A native /new moves the child to b: a is free again and b is fenced by id.
  live.add("saved");
  ledger.observe("saved", reported("a", 1));
  ledger.observe("saved", reported("b", 2));
  assert.equal(ledger.hasReservation("saved"), false);
  ledger.assertAvailable(receipt("a"));
  assert.throws(() => ledger.assertAvailable(receipt("b")), ALREADY_OPEN);
  ledger.disconnect("saved");
  assert.throws(() => ledger.assertAvailable(receipt("b")), ALREADY_OPEN, "a lost reporter frees nothing");
  live.delete("saved");
  ledger.assertAvailable(receipt("b"));

  // A reservation outlives an unknown child and is released only on request.
  ledger.enroll("pending", receipt("c"));
  ledger.releaseReservation("saved");
  assert.throws(() => ledger.assertAvailable(receipt("c")), ALREADY_OPEN);
  ledger.releaseReservation("pending");
  ledger.releaseReservation("pending");
  assert.equal(ledger.hasReservation("pending"), false);
  ledger.assertAvailable(receipt("c"));
});

test("conversation ledger census follows enrolment order and adds one unknown entry for deletion", () => {
  const { ledger, live } = makeLedger();
  ledger.enroll("first", receipt("a"));
  ledger.enroll("second");
  ledger.enroll("third", receipt("c"));
  ledger.enroll("exited");
  ledger.observe("exited", reported("x", 1));
  for (const row of ["third", "second", "first"]) live.add(row);
  ledger.observe("second", reported("b", 1, { currentFile: conversationFile("b") }));
  ledger.observe("first", reported("a", 1, { currentFile: conversationFile("a") }));
  ledger.disconnect("first");

  const owned: OwnedLiveSession[] = [
    { kind: "reservation", id: "a", file: conversationFile("a") },
    { kind: "current" },
    { kind: "known-id", id: "a" },
    { kind: "current", id: "b", file: conversationFile("b") },
    { kind: "reservation", id: "c", file: conversationFile("c") },
    { kind: "current" },
  ];
  assert.deepEqual(ledger.ownedSessions(), owned);
  assert.deepEqual(ledger.deletionSessions(), [...owned, {}], "two unknown children add one unknown entry");
  live.delete("first");
  live.delete("third");
  assert.deepEqual(ledger.deletionSessions(), [
    { kind: "reservation", id: "a", file: conversationFile("a") },
    { kind: "current", id: "b", file: conversationFile("b") },
    { kind: "reservation", id: "c", file: conversationFile("c") },
  ], "pending reservations count without a process");
});

test("conversation ledger forgets a row while its retained view stays readable", () => {
  const { ledger, live } = makeLedger();
  const view = ledger.enroll("row", receipt("a"));
  live.add("row");
  assert.throws(() => ledger.enroll("row"), /already owned/);
  assert.equal(ledger.hasReservation("row"), true, "a refused enrolment changes nothing");
  ledger.observe("row", reported("a", 1));
  ledger.forget("row");
  assert.equal(view.current?.sessionId, "a");
  assert.deepEqual(ledger.deletionSessions(), []);
  ledger.assertAvailable(receipt("a"));
  ledger.releaseReservation("row");
  assert.equal(ledger.hasReservation("row"), false);
  assert.throws(() => ledger.observe("row", reported("a", 2)), /owns no Pi conversation/);
  assert.throws(() => ledger.disconnect("row"), /owns no Pi conversation/);
  assert.equal(view.last?.epoch, 1, "a late observation of a removed row changes nothing");
});

interface SavedFixture {
  readonly root: string;
  readonly agentDir: string;
  readonly workspace: string;
  readonly catalog: SavedSessionCatalog;
  row(id: string): SavedSessionRow;
}

async function withSavedFixture(ids: readonly string[], body: (fixture: SavedFixture) => Promise<void>): Promise<void> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "arch-inst-")));
  try {
    const agentDir = join(root, "agent");
    const workspace = join(root, "workspace");
    const project = join(agentDir, "sessions", "proj");
    mkdirSync(project, { recursive: true });
    mkdirSync(workspace);
    const sessions = ids.map((id) => ({ id, cwd: workspace, path: join(project, `${id}.jsonl`) }));
    for (const session of sessions) writeHeader(session.path, session.id, workspace);
    const catalog = await listSavedSessions({ agentDir, listAll: async () => sessions });
    await body({
      root, agentDir, workspace, catalog,
      row: (id) => {
        const row = catalog.rows.find((candidate) => candidate.id === id);
        assert.ok(row, `catalog lists ${id}`);
        return row;
      },
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function writeHeader(file: string, id: string, cwd: string): void {
  writeFileSync(file, `${JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-01-01T00:00:00.000Z", cwd })}\n`, "utf8");
}

function makeMutations(overrides: Partial<SavedConversationMutationHost> = {}): {
  ledger: PiConversationOwnership; live: Set<string>; mutations: SavedConversationMutations;
} {
  const { ledger, live } = makeLedger();
  const mutations = new SavedConversationMutations({
    census: ledger,
    isAvailable: () => true,
    launch: async () => assert.fail("no launch was expected"),
    launchReady: () => true,
    mutationAdapters: () => ({
      spawnSync: (() => assert.fail("no trash was expected")) as never,
      unlink: () => assert.fail("no unlink was expected"),
    }),
    ...overrides,
  });
  return { ledger, live, mutations };
}

test("guarded Resume reads availability and ownership after the guard and hands off in the same synchronous stretch", () =>
  withSavedFixture(["a", "b"], async ({ catalog, row }) => {
    let available = true;
    const launched: SavedSessionAdmission[] = [];
    const { ledger, mutations } = makeMutations({
      isAvailable: () => available,
      launch: (admission) => {
        launched.push(admission);
        ledger.assertAvailable(admission);
        ledger.enroll("resumed", admission);
        return Promise.resolve("resumed");
      },
    });
    let guards = 0;
    const allow = (): boolean => { guards += 1; return true; };

    assert.deepEqual(await mutations.resume(catalog, { ...row("a") }, allow), { status: "refused", reason: "unknown-row" });
    assert.equal(guards, 0, "a forged row is refused before the guard is asked");
    assert.deepEqual(await mutations.resume(catalog, row("a"), () => { throw new Error("guard"); }),
      { status: "refused", reason: "not-authorized" });
    assert.deepEqual(await mutations.resume(catalog, row("a"), () => { available = false; return true; }),
      { status: "refused", reason: "unavailable" }, "a guard that stops the host is caught");
    available = true;
    assert.deepEqual(await mutations.resume(catalog, row("a"), () => { ledger.enroll("guard", receipt("a", row("a").file)); return true; }),
      { status: "refused", reason: "known-owned-duplicate" }, "a reservation the guard made is caught");
    assert.equal(launched.length, 0);

    const resumed = mutations.resume(catalog, row("b"), allow);
    assert.equal(ledger.hasReservation("resumed"), true, "the reservation exists before anything yields");
    assert.deepEqual(await resumed, { status: "started", id: "resumed" });
    assert.equal(guards, 1);
    assert.deepEqual(launched.map((admission) => admission.file), [row("b").file]);
  }));

test("guarded Resume reports every accepted launch truthfully and never as a refusal", () =>
  withSavedFixture(["a"], async ({ catalog, row }) => {
    const outcome = async (overrides: Partial<SavedConversationMutationHost>): Promise<unknown> =>
      makeMutations({ launch: async () => "id", ...overrides }).mutations.resume(catalog, row("a"), () => true);

    const holder = makeLedger().ledger;
    holder.enroll("holder", receipt("a"));
    assert.deepEqual(await outcome({ launch: async (admission) => { holder.assertAvailable(admission); return "id"; } }),
      { status: "duplicate" }, "the ledger's own refusal is recognized");
    assert.deepEqual(await outcome({ launch: async () => { throw new Error("synthetic"); } }), { status: "failed" });
    assert.deepEqual(await outcome({ launchReady: () => false }), { status: "not-ready" });
    let available = true;
    assert.deepEqual(await outcome({
      isAvailable: () => available,
      launch: async () => { available = false; return "id"; },
      launchReady: () => assert.fail("a stopping host claims no row"),
    }), { status: "unknown" });
  }));

test("guarded Delete revalidates ownership and identity before the unlink fallback", () =>
  withSavedFixture(["bound", "swapped", "revoked", "deleted"], async ({ catalog, row, workspace }) => {
    const unlinked: string[] = [];
    let trash = (_file: string): void => undefined;
    const { ledger, live, mutations } = makeMutations({
      mutationAdapters: () => ({
        spawnSync: ((_command: string, args: readonly string[]) => { trash(args[0]!); return { status: 1, stderr: "" }; }) as never,
        unlink: (file) => { unlinked.push(file); unlinkSync(file); },
      }),
    });
    ledger.enroll("row");
    live.add("row");
    assert.deepEqual(mutations.delete(catalog, row("bound"), () => true), { status: "refused", reason: "unknown-live-binding" });
    ledger.observe("row", reported("unrelated", 1, { currentFile: conversationFile("unrelated") }));

    trash = (file) => { ledger.observe("row", reported("bound", 2, { currentFile: file })); };
    assert.deepEqual(mutations.delete(catalog, row("bound"), () => true),
      { status: "unconfirmed", trashInvoked: true, unlinkInvoked: false, fallbackRefusal: "known-owned-duplicate" },
      "a conversation opened during trash is never unlinked");

    trash = (file) => { writeHeader(`${file}.new`, "swapped", workspace); renameSync(`${file}.new`, file); };
    assert.deepEqual(mutations.delete(catalog, row("swapped"), () => true),
      { status: "unconfirmed", trashInvoked: true, unlinkInvoked: false, fallbackRefusal: "replaced-file" });

    let authorized = true;
    trash = () => { authorized = false; };
    assert.deepEqual(mutations.delete(catalog, row("revoked"), () => authorized),
      { status: "unconfirmed", trashInvoked: true, unlinkInvoked: false, fallbackRefusal: "not-authorized" });
    assert.deepEqual(unlinked, []);

    trash = () => undefined;
    assert.deepEqual(mutations.delete(catalog, row("deleted"), () => true), { status: "deleted", method: "unlink" });
    assert.deepEqual(unlinked, [row("deleted").file]);
    for (const id of ["bound", "swapped", "revoked"]) assert.equal(existsSync(row(id).file), true);
  }));

/** The smallest owned child the manager can wire: silent until told to exit. */
class SilentPty implements InstancePty {
  readonly pid = 1;
  readonly cols = 80;
  readonly rows = 24;
  #exit: ((event: { exitCode: number }) => void) | undefined;
  onData(): { dispose(): void } { return { dispose: () => undefined }; }
  onExit(listener: (event: { exitCode: number }) => void): { dispose(): void } {
    this.#exit = listener;
    return { dispose: () => { this.#exit = undefined; } };
  }
  on(): void {}
  removeListener(): void {}
  write(): void {}
  resize(): void {}
  pause(): void {}
  resume(): void {}
  kill(): void { this.exit(); }
  exit(): void { this.#exit?.({ exitCode: 0 }); }
}

test("the manager posts a reservation before its first callback and releases it with the child's exit", () =>
  withSavedFixture(["a"], async ({ root, agentDir, workspace, catalog, row }) => {
    const admitted = admitSavedSession(catalog, row("a"));
    if (admitted.status !== "admitted") throw new Error(admitted.reason);
    const options = { workspace: admitted.admission.workspace, savedSession: admitted.admission };
    const packageRoot = join(root, "package");
    for (const file of [
      "dist/src/index.js", "dist/src/session-host/reporter.js", "dist/src/session-host/bootstrap-preload.js",
      "skills/pi-review-gate-orchestrator/SKILL.md", "skills/pi-review-gate-orchestrator/references/recovery.md",
      "skills/pi-review-gate-execution/SKILL.md", "skills/pi-review-gate-research/SKILL.md",
      "skills/pi-review-gate-completion/SKILL.md",
    ]) {
      const path = join(packageRoot, ...file.split("/"));
      mkdirSync(join(path, ".."), { recursive: true });
      writeFileSync(path, "// Synthetic inert fixture.\n", "utf8");
    }
    const piExecutable = join(root, "mock-pi");
    writeFileSync(piExecutable, "#!/usr/bin/env node\n", { encoding: "utf8", mode: 0o755 });

    const ptys: SilentPty[] = [];
    const handlers: InstanceStatusHandlers[] = [];
    const events: string[] = [];
    let onChange = (): void => undefined;
    const manager = new InstanceManager({
      packageRoot, piExecutable,
      env: { PATH: process.env.PATH, HOME: root, USERPROFILE: root, PI_CODING_AGENT_DIR: agentDir },
      statusRegistrar: {
        register: (instanceId, instanceHandlers) => {
          handlers.push(instanceHandlers);
          return {
            bootstrap: { version: 1, socketPath: join(root, "s"), token: "synthetic-token", instanceId, generation: "g" },
            release: () => { events.push(`release:${manager.ownedLiveSessions().length}`); },
          };
        },
      },
      ptyFactory: () => { const pty = new SilentPty(); ptys.push(pty); return pty; },
      onChange: () => onChange(),
    });
    try {
      let nested: Promise<unknown> | undefined;
      onChange = () => { nested ??= manager.create(options).then(() => "created", (error: Error) => error.message); };
      const id = await manager.create(options);
      onChange = () => undefined;
      assert.equal(await nested, ALREADY_OPEN.message, "a create from the row's own first callback is fenced");
      assert.deepEqual(manager.list().map((view) => [view.id, view.lifecycle]), [[id, "alive"]]);
      const reservation = { kind: "reservation", id: "a", file: row("a").file };
      assert.deepEqual(manager.ownedLiveSessions(), [reservation, { kind: "current" }]);

      const status = { busy: null, pendingInput: null, inputSurface: false, activity: [] };
      handlers[0]!.onStatus({ ...status, nativeSession: { sessionId: "a", epoch: 2, name: "Named a", currentFile: row("a").file } });
      assert.equal(manager.list()[0]!.label, "Named a");
      assert.equal("currentFile" in manager.list()[0]!.nativeSession!, false);
      handlers[0]!.onStatus({ ...status, nativeSession: { sessionId: "b", epoch: 2, name: "Named b" } });
      const lost = manager.list()[0]!;
      assert.equal(lost.nativeSession, null);
      assert.equal(lost.lastNativeSession?.sessionId, "a");
      assert.notEqual(lost.label, "Named b", "a stale conversation never names the row");

      onChange = () => { events.push(`changed:${manager.ownedLiveSessions().length}`); };
      ptys[0]!.exit();
      assert.deepEqual(events.slice(0, 2), ["release:1", "changed:0"],
        "the reservation outlives the registration release and is gone before observers run");
      assert.equal(manager.closeExited(id), true);
      onChange = () => undefined;
      const reopened = await manager.create({ ...options, workspace: realpathSync(workspace) });
      assert.equal(manager.list().find((view) => view.id === reopened)?.lifecycle, "alive");
    } finally {
      onChange = () => undefined;
      await disposeInstanceManager(manager);
    }
  }));

type ProcessExit = { exitCode: number; signal?: number };

/** A PTY that does only what a case tells it to, and records what its owner did to it. */
class ControlledPty implements InstancePty {
  readonly pid = 1;
  readonly cols = 80;
  readonly rows = 24;
  readonly calls: string[] = [];
  readonly exitListeners = new Set<(event: ProcessExit) => void>();
  readonly outputListeners = new Set<(data: string) => void>();
  readonly errorListeners = new Set<(error: Error) => void>();
  /** Every listener ever attached, as a callback already queued by a source would hold it. */
  readonly everAttached: { exit: ((event: ProcessExit) => void)[]; output: ((data: string) => void)[] } = { exit: [], output: [] };
  exitDuring: "exit" | "error" | "output" | undefined;
  failExitSubscription = false;
  onKill: (signal: string | undefined) => void = () => undefined;

  onData(listener: (data: string) => void): { dispose(): void } {
    this.outputListeners.add(listener);
    this.everAttached.output.push(listener);
    if (this.exitDuring === "output") this.exit(3);
    return { dispose: () => { this.outputListeners.delete(listener); } };
  }
  onExit(listener: (event: ProcessExit) => void): { dispose(): void } {
    if (this.failExitSubscription) throw new Error("synthetic exit subscription failure");
    this.exitListeners.add(listener);
    this.everAttached.exit.push(listener);
    if (this.exitDuring === "exit") this.exit(3);
    return { dispose: () => { this.exitListeners.delete(listener); } };
  }
  on(_event: "error", listener: (error: Error) => void): void {
    this.errorListeners.add(listener);
    if (this.exitDuring === "error") this.exit(3);
  }
  removeListener(_event: "error", listener: (error: Error) => void): void { this.errorListeners.delete(listener); }
  write(data: string | Buffer): void { this.calls.push(`write:${data}`); }
  resize(cols: number, rows: number): void { this.calls.push(`resize:${cols}x${rows}`); }
  pause(): void { this.calls.push("pause"); }
  resume(): void { this.calls.push("resume"); }
  kill(...args: string[]): void {
    this.calls.push(args.length === 0 ? "kill" : `kill:${args[0]}`);
    this.onKill(args[0]);
  }
  exit(exitCode: number): void { for (const listener of [...this.exitListeners]) listener({ exitCode }); }
  output(data: string): void { for (const listener of [...this.outputListeners]) listener(data); }
  error(code?: string): void {
    for (const listener of [...this.errorListeners]) listener(Object.assign(new Error("synthetic"), code === undefined ? {} : { code }));
  }
}

/** Record every event the owner reports, in order. */
function recordedEvents(trace: string[], exit: Partial<InstanceProcessEvents["exit"]> = {}): InstanceProcessEvents {
  const step = (name: keyof InstanceProcessEvents["exit"]) => (): void => { trace.push(name); exit[name]?.(); };
  return {
    onOutput: (data) => { trace.push(`output:${data}`); },
    onReadError: () => { trace.push("read-error"); },
    onStopUnconfirmed: (durationMs) => { trace.push(durationMs >= 0 ? "unconfirmed" : "invalid-duration"); },
    exit: { withdraw: step("withdraw"), finish: step("finish"), release: step("release"), report: step("report") },
  };
}

const EXIT_STEPS = ["withdraw", "finish", "release", "report"];

/** Let every settled promise and native immediate run; the mocked clock does not move. */
function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function attachedProcess(platform: NodeJS.Platform = "linux"): { owner: InstanceProcess; pty: ControlledPty; trace: string[] } {
  const owner = new InstanceProcess(platform);
  const pty = new ControlledPty();
  const trace: string[] = [];
  owner.attach(pty, recordedEvents(trace));
  owner.openOutput();
  return { owner, pty, trace };
}

test("process owner takes one child, ever, and a restart is a fresh owner the old child cannot reach", async () => {
  const owner = new InstanceProcess("linux");
  assert.equal(owner.phase(), "unattached");
  assert.throws(() => owner.write("early"), /unattached; write is not available/);
  const first = new ControlledPty();
  const firstTrace: string[] = [];
  owner.attach(first, recordedEvents(firstTrace));
  owner.openOutput();
  assert.equal(owner.phase(), "live");

  const second = new ControlledPty();
  assert.throws(() => owner.attach(second, recordedEvents(firstTrace)), /already attached/);
  assert.equal(second.exitListeners.size, 0, "a refused child is never observed");
  assert.throws(() => owner.release(), /live instance process cannot be released/);
  owner.write("a");
  owner.resize(100, 40);
  owner.pause();
  owner.resume();
  assert.deepEqual(first.calls, ["write:a", "resize:100x40", "pause", "resume"], "a refused release changes nothing");

  first.exit(7);
  assert.equal(owner.phase(), "exited");
  for (const operation of [() => owner.write("late"), () => owner.resize(1, 1), () => owner.pause(), () => owner.resume()]) {
    assert.throws(operation, /instance process is exited/);
  }
  owner.release();
  owner.release();
  assert.equal(owner.phase(), "released");
  assert.equal(owner.exitCode, 7, "the observed exit outlives the handle");
  assert.equal(await owner.waitForExit(1_000), true);
  assert.throws(() => owner.attach(second, recordedEvents(firstTrace)), /already attached/, "an owner is never reused");

  const restarted = new InstanceProcess("linux");
  const secondTrace: string[] = [];
  restarted.attach(second, recordedEvents(secondTrace));
  restarted.openOutput();
  for (const late of first.everAttached.exit) late({ exitCode: 99 });
  for (const late of first.everAttached.output) late("late");
  assert.deepEqual(firstTrace, EXIT_STEPS, "callbacks the old child had queued report nothing");
  assert.equal(owner.exitCode, 7);
  assert.deepEqual([restarted.phase(), restarted.exitCode, restarted.forceAttempted, restarted.startedStop()],
    ["live", undefined, false, undefined]);
  second.output("b");
  assert.deepEqual(secondTrace, ["output:b"]);
  assert.equal(first.calls.length, 4, "the old child received nothing after its exit");
});

test("process owner settles one exit in order: withdraw, code, finish, subscriptions, release, waiters, report", async () => {
  const owner = new InstanceProcess("linux");
  const pty = new ControlledPty();
  const trace: string[] = [];
  const facts = (name: string) => (): void => {
    trace.push(`${owner.phase()}:${owner.exitCode}:${pty.exitListeners.size}${pty.outputListeners.size}`);
    if (name === "report") queueMicrotask(() => trace.push("after-report"));
  };
  owner.attach(pty, recordedEvents(trace, {
    withdraw: facts("withdraw"), finish: facts("finish"), release: facts("release"), report: facts("report"),
  }));
  owner.openOutput();
  void owner.waitForExit(1_000).then((exited) => trace.push(`waiter:${exited}`));
  pty.exit(0);
  assert.deepEqual(trace, [
    "withdraw", "exited:undefined:11",
    "finish", "exited:0:11",
    "release", "exited:0:00",
    "report", "exited:0:00",
  ]);
  await settle();
  assert.deepEqual(trace.slice(8), ["waiter:true", "after-report"], "waiters are answered before the exit is reported");
  assert.equal(pty.errorListeners.size, 0);

  const unusable = attachedProcess();
  unusable.pty.exit(Number.NaN);
  assert.deepEqual([unusable.owner.phase(), unusable.owner.exitCode], ["exited", undefined], "an unusable code is no code");
});

test("process owner keeps no subscription when the child exits while one is being registered", async () => {
  for (const exitDuring of ["exit", "error", "output"] as const) {
    const owner = new InstanceProcess("linux");
    const pty = new ControlledPty();
    pty.exitDuring = exitDuring;
    const trace: string[] = [];
    owner.attach(pty, recordedEvents(trace));
    owner.openOutput();
    await settle();
    assert.deepEqual([owner.phase(), owner.exitCode], ["exited", 3], exitDuring);
    assert.deepEqual(trace, EXIT_STEPS, exitDuring);
    assert.deepEqual([pty.exitListeners.size, pty.errorListeners.size, pty.outputListeners.size], [0, 0, 0], exitDuring);
    assert.equal(pty.everAttached.output.length, exitDuring === "output" ? 1 : 0, "a finished child is not read");
  }

  const removed = new InstanceProcess("linux");
  const pty = new ControlledPty();
  pty.exitDuring = "exit";
  removed.attach(pty, recordedEvents([], { report: () => removed.release() }));
  assert.equal(removed.phase(), "released", "the row may be removed before attach returns");
  assert.equal(pty.exitListeners.size, 0);
  removed.openOutput();
  assert.equal(pty.errorListeners.size, 0);
});

test("process owner keeps a child whose wiring failed until its own exit", async () => {
  const owner = new InstanceProcess("linux");
  const pty = new ControlledPty();
  const trace: string[] = [];
  pty.failExitSubscription = true;
  assert.throws(() => owner.attach(pty, recordedEvents(trace)), /synthetic exit subscription failure/);
  assert.equal(owner.phase(), "live", "the handle was recorded before it was observed");
  owner.retainExitOnly();
  assert.equal(owner.phase(), "live", "a second refusal still holds the child");
  pty.failExitSubscription = false;
  owner.retainExitOnly();
  owner.retainExitOnly();
  assert.equal(pty.everAttached.exit.length, 1, "the exit is subscribed once");
  pty.exit(1);
  assert.deepEqual(trace, EXIT_STEPS);

  const partial = attachedProcess();
  partial.owner.retainExitOnly();
  await settle();
  assert.deepEqual([partial.pty.exitListeners.size, partial.pty.errorListeners.size, partial.pty.outputListeners.size], [1, 1, 0]);
  const closed = attachedProcess();
  closed.owner.closeOutput();
  closed.pty.output("unread");
  closed.pty.error();
  closed.pty.exit(0);
  assert.deepEqual(closed.trace, ["read-error", ...EXIT_STEPS], "a closed output still contains errors and proves the exit");

  const silent = new ControlledPty();
  Object.assign(silent, { on: undefined });
  const unreadable = new InstanceProcess("linux");
  unreadable.attach(silent, recordedEvents([]));
  assert.throws(() => unreadable.openOutput(), /error event subscription is unavailable/);
  assert.equal(unreadable.phase(), "live");
});

test("process owner reports unexpected read errors and ignores the ones a closing terminal raises", () => {
  const { pty, trace } = attachedProcess();
  for (const benign of ["EAGAIN", "EIO", "errno 5"]) pty.error(benign);
  assert.deepEqual(trace, []);
  pty.error("EBADF");
  pty.error();
  assert.deepEqual(trace, ["read-error", "read-error"]);
});

test("process owner escalates on POSIX, reports an unconfirmed stop, and still settles on a late exit", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { owner, pty, trace } = attachedProcess();
  const stop = owner.stop({ graceMs: 100, killMs: 50 });
  assert.deepEqual(pty.calls, ["kill:SIGTERM"], "without public control the signal is sent in the same turn");
  assert.equal(owner.startedStop(), stop);
  assert.equal(owner.stop({ graceMs: 1, killMs: 1 }), stop, "a repeated stop joins the first and its windows");
  t.mock.timers.tick(99);
  await settle();
  assert.equal(owner.forceAttempted, false);
  t.mock.timers.tick(1);
  await settle();
  assert.deepEqual(pty.calls, ["kill:SIGTERM", "kill:SIGKILL"]);
  assert.equal(owner.forceAttempted, true);
  assert.deepEqual(trace, [], "a signal is never an exit");
  t.mock.timers.tick(50);
  assert.equal(await stop, false);
  assert.deepEqual(trace, ["unconfirmed"]);
  assert.equal(owner.phase(), "live", "a stop that proved nothing releases nothing");
  assert.equal(owner.stop({ graceMs: 1, killMs: 1 }), stop, "a finished stop is never repeated");

  pty.exit(137);
  assert.deepEqual(trace, ["unconfirmed", ...EXIT_STEPS]);
  assert.equal(await owner.stop({ graceMs: 1, killMs: 1 }), true, "the child's own exit settles it");
  assert.deepEqual(pty.calls, ["kill:SIGTERM", "kill:SIGKILL"]);
  assert.equal(owner.forceAttempted, true, "the escalation stays on record");
});

test("process owner contains a throwing signal and accepts an exit at any point of the ladder", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const exitOn of ["SIGTERM", "SIGKILL"]) {
    const { owner, pty, trace } = attachedProcess();
    pty.onKill = (signal) => {
      if (signal === exitOn) pty.exit(0);
      throw new Error("synthetic kill failure");
    };
    const stop = owner.stop({ graceMs: 10, killMs: 10 });
    t.mock.timers.tick(10);
    assert.equal(await stop, true, exitOn);
    assert.equal(owner.forceAttempted, exitOn === "SIGKILL");
    assert.deepEqual(trace, EXIT_STEPS);
  }
});

test("process owner treats a public shutdown answer as an acknowledgement, never as the exit", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const refusals: Record<string, InstanceProcessStopRequest["shutdownControl"]> = {
    absent: () => undefined,
    refused: () => async () => false,
    rejected: () => async () => { throw new Error("synthetic"); },
    threw: () => () => { throw new Error("synthetic"); },
  };
  for (const [name, shutdownControl] of Object.entries(refusals)) {
    const { owner, pty } = attachedProcess();
    const stop = owner.stop({ graceMs: 100, killMs: 50, shutdownControl });
    await settle();
    assert.deepEqual(pty.calls, ["kill:SIGTERM"], `${name} control falls back at once`);
    pty.exit(0);
    assert.equal(await stop, true);
  }

  const accepted = attachedProcess();
  const acceptedStop = accepted.owner.stop({ graceMs: 100, killMs: 50, shutdownControl: () => async () => true });
  await settle();
  t.mock.timers.tick(99);
  await settle();
  assert.deepEqual(accepted.pty.calls, [], "an accepted request gets the whole grace window");
  t.mock.timers.tick(1);
  await settle();
  assert.deepEqual(accepted.pty.calls, ["kill:SIGKILL"]);
  accepted.pty.exit(0);
  assert.equal(await acceptedStop, true);

  const hung = attachedProcess();
  const hungStop = hung.owner.stop({ graceMs: 100, killMs: 50, shutdownControl: () => () => new Promise<boolean>(() => undefined) });
  t.mock.timers.tick(49);
  await settle();
  assert.deepEqual(hung.pty.calls, []);
  t.mock.timers.tick(1);
  await settle();
  assert.deepEqual(hung.pty.calls, ["kill:SIGTERM"], "a hung request leaves half the grace window to the signal");
  hung.pty.exit(0);
  assert.equal(await hungStop, true);

  const exits = attachedProcess();
  assert.equal(await exits.owner.stop({
    graceMs: 100, killMs: 50, shutdownControl: () => async () => { exits.pty.exit(0); return false; },
  }), true, "an exit inside the request wins over its refusal");
  assert.deepEqual(exits.pty.calls, []);

  const preflighted = attachedProcess();
  const preflightedStop = preflighted.owner.stop({
    graceMs: 100, killMs: 50, alreadyRequested: true, shutdownControl: () => assert.fail("the child was already asked"),
  });
  await settle();
  assert.deepEqual(preflighted.pty.calls, []);
  preflighted.pty.exit(0);
  assert.equal(await preflightedStop, true);
});

test("process owner never signals a Windows child before the forced no-argument kill", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const shutdownControl of [undefined, () => async () => false, () => () => new Promise<boolean>(() => undefined)]) {
    const { owner, pty, trace } = attachedProcess("win32");
    pty.onKill = () => pty.exit(1);
    const stop = owner.stop({ graceMs: 100, killMs: 50, shutdownControl });
    await settle();
    t.mock.timers.tick(99);
    await settle();
    assert.deepEqual(pty.calls, []);
    t.mock.timers.tick(1);
    assert.equal(await stop, true);
    assert.deepEqual(pty.calls, ["kill"], "the handle's own forced operation takes no signal");
    assert.equal(owner.forceAttempted, true);
    assert.deepEqual(trace, EXIT_STEPS);
  }
});

test("process owner settles a companion inside the same stop and needs both proofs", async () => {
  const companion = (unsettled: boolean, answer: Promise<boolean>, calls: string[]) => ({
    unsettled, retire: () => { calls.push("retire"); return answer; },
  });
  const both = attachedProcess();
  let finish = (_settled: boolean): void => undefined;
  const pending = new Promise<boolean>((resolve) => { finish = resolve; });
  const stop = both.owner.stop({ graceMs: 1_000, killMs: 1_000, companion: companion(true, pending, both.pty.calls) });
  assert.equal(both.owner.stop({
    graceMs: 1, killMs: 1, companion: { unsettled: true, retire: () => assert.fail("a joined stop retires nothing") },
  }), stop);
  assert.deepEqual(both.pty.calls, ["retire", "kill:SIGTERM"]);
  let answered = false;
  void stop.then(() => { answered = true; });
  both.pty.exit(0);
  await settle();
  assert.equal(answered, false, "the child's exit says nothing about its companion");
  finish(true);
  assert.equal(await stop, true);

  const lost = attachedProcess();
  const lostStop = lost.owner.stop({ graceMs: 1_000, killMs: 1_000, companion: companion(true, Promise.resolve(false), []) });
  lost.pty.exit(0);
  assert.equal(await lostStop, false);

  const exited = attachedProcess();
  exited.pty.exit(0);
  const afterExit: string[] = [];
  assert.equal(exited.owner.phase(), "exited");
  assert.equal(await exited.owner.stop({
    graceMs: 1, killMs: 1, companion: companion(true, Promise.resolve(true), afterExit),
    shutdownControl: () => assert.fail("an exited child needs no shutdown request"),
  }), true);
  assert.deepEqual(afterExit, ["retire"]);

  const childless = new InstanceProcess("linux");
  const calls: string[] = [];
  assert.equal(await childless.stop({ graceMs: 1, killMs: 1, companion: companion(false, pending, calls) }), true);
  assert.deepEqual([calls, childless.startedStop()], [[], undefined], "nothing owned starts no stop");
  assert.equal(await childless.stop({ graceMs: 1, killMs: 1, companion: companion(true, Promise.resolve(true), calls) }), true);
  assert.deepEqual(calls, ["retire"]);
  assert.equal(childless.phase(), "unattached");
});

test("process owner answers an expired wait once and leaves later waits to the exit", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { owner, pty } = attachedProcess();
  const brief = owner.waitForExit(10);
  const patient = owner.waitForExit(1_000);
  t.mock.timers.tick(10);
  assert.equal(await brief, false);
  assert.equal(owner.phase(), "live", "a timeout is not an exit");
  pty.exit(0);
  assert.equal(await patient, true);
});

test("launch cleanup reads only the settlement phase before it releases a child's files", () => {
  const unexpected = (): never => assert.fail("launch cleanup asks the manager nothing else");
  const launches = new NativeProviderLaunchOwner<NativeProviderLaunchRow, NativeProviderLaunchRun>({
    isStopping: unexpected, isDisposed: unexpected, isCurrentRow: unexpected, shutdownNotice: unexpected,
    refusesOpaqueDescriptor: unexpected, retireRun: unexpected, rootToolEvidence: unexpected,
    onBackendReady: unexpected, onBackendSettled: unexpected,
  }, undefined);
  const releasedIn = (phase: InstanceProcessPhase, attachedRoute: boolean): string[] => {
    const released: string[] = [];
    const hook = (): Promise<never> => { released.push("hook"); return new Promise(() => undefined); };
    const prompt = (): Promise<boolean> => { released.push("prompt"); return Promise.resolve(true); };
    const run: NativeProviderLaunchRun = {
      reviewRequested: false, retired: true, abandoned: false, artifactsReleased: false,
      mcpLane: { revoked: true, claudeContinuity: { monitoringDaemon: true, forks: new Map() } },
      lease: { root: null, cleanup: hook },
    };
    launches.releaseSettled({
      id: "row", workspace: "", process: { phase: () => phase },
      ...(attachedRoute ? { claudeAttachRouting: {} } : {}),
      nativeInitialPrompt: { lease: { instruction: "", filePath: "", cleanup: prompt }, abandoned: false, released: false },
    }, run);
    return released;
  };
  assert.deepEqual(releasedIn("unattached", false), ["hook"], "a prompt waits for a child or an abandoned launch");
  assert.deepEqual(releasedIn("live", false), []);
  assert.deepEqual(releasedIn("exited", false), ["hook", "prompt"]);
  assert.deepEqual(releasedIn("exited", true), ["prompt"], "a background job may still read the hook files");
  assert.deepEqual(releasedIn("released", true), ["hook"], "removing the row ends that wait");
});

/* ------------------------------------------------ native review evidence owner */

// The cases below run the real owner over fake row facts, a fake registrar, and a fake
// coordinator. No process, provider, or broker is involved.

const REVIEW_ROW = "abc";
const REVIEW_THREAD = "11111111-1111-4111-8111-111111111111";
const OTHER_THREAD = "22222222-2222-4222-8222-222222222222";
const HOST_SERVER = `pi_review_gate_${"0".repeat(32)}`;
const FOREIGN_SERVER = `pi_review_gate_${"f".repeat(32)}`;
const RETIRED_LANE = /this run's native review lane is retired/;

type ReviewBackend = "claude" | "codex";
type ReviewCall = Parameters<NativeReviewCoordinatorHandle["onReviewRequest"]>;
type ReviewFacts = { -readonly [Key in keyof NativeReviewRunFacts]: NativeReviewRunFacts[Key] };

/** Nothing exists at these paths, so removing this checkpoint is a no-op. */
function absentCheckpoint(backend: ReviewBackend): PreparedNativeReviewCheckpoint {
  const at = (name: string) => ({ path: join(tmpdir(), "arch-review-absent", name), dev: 0n, ino: 0n });
  const leaf = at("leaf");
  return {
    checkpoint: { path: leaf.path, chain: [at("agent"), at("state"), at("reviews"), leaf], sentinel: at("sentinel") },
    ...(backend === "codex" ? { codexHookDirectory: at("codex-hook") } : {}),
    consumed: false,
  };
}

/** A real checkpoint tree with its recorded identities, as the launch path prepares it. */
function ownedCheckpoint(root: string, name: string): PreparedNativeReviewCheckpoint {
  const identity = (path: string) => {
    const { dev, ino } = lstatSync(path, { bigint: true });
    return { path, dev, ino };
  };
  const levels = [root, join(root, "state"), join(root, "state", "reviews"), join(root, "state", "reviews", name)];
  mkdirSync(levels[3]!, { recursive: true });
  const sentinel = join(levels[3]!, "sentinel");
  writeFileSync(sentinel, "");
  return {
    checkpoint: { path: levels[3]!, chain: levels.map(identity), sentinel: identity(sentinel) },
    consumed: false,
  };
}

function withReviewRoot(body: (root: string) => Promise<void>): Promise<void> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "arch-rev-")));
  return body(root).finally(() => rmSync(root, { recursive: true, force: true }));
}

/** One owned Codex backend whose relay root and turn readers a case sets directly. */
class FakeCodexBackend {
  root: (NativeReviewCodexRoot & { readonly phase: "bound" | "candidate"; readonly turnId?: string }) | undefined;
  activity: unknown;
  ended = false;
  readonly turns = new Map<string, AbortController>();
  readonly resource: OwnedNativeCodexBackendResource;
  readonly ready: OwnedCodexBackendReady;

  constructor(generation = 0) {
    const identity = { leaseId: `lease-${generation}`, generation };
    const current = (): unknown => {
      const root = this.root;
      if (root === undefined) return { phase: "empty" };
      return root.phase === "bound"
        ? { phase: "bound", rootThreadId: root.threadId, rootTurnId: root.turnId }
        : { phase: "candidate", candidateThreadId: root.threadId };
    };
    this.resource = {
      rowId: REVIEW_ROW, identity, controller: new AbortController(), cancel: Promise.resolve(), resolveCancel: () => undefined,
      lease: { identity, status: () => ({ phase: this.ended ? "exited" : "ready" }) } as unknown as OwnedCodexBackendLease,
      observationSource: { tuiRootFacts: { current } } as unknown as NonNullable<OwnedNativeCodexBackendResource["observationSource"]>,
      ready: true, settled: false, observationDelivered: false, retired: false,
    };
    this.ready = {
      tuiRootCallbackFacts: {
        reviewTurnSignal: (threadId: string, turnId: string) => this.turns.get(`${threadId}/${turnId}`)?.signal,
        callbackFacts: () => this.activity === undefined ? null : { threadId: this.root?.threadId, activity: this.activity },
      },
    } as unknown as OwnedCodexBackendReady;
  }

  startTurn(turnId: string): AbortController {
    const controller = new AbortController();
    this.turns.set(`${this.root?.threadId}/${turnId}`, controller);
    return controller;
  }
}

/** One run's review lane with every fact the manager would answer. */
class ReviewHarness {
  readonly trace: string[] = [];
  readonly requests: ReviewCall[] = [];
  readonly notes: unknown[][] = [];
  readonly facts: ReviewFacts;
  current = true;
  managed: NativeReviewManagedConversation | undefined;
  codex: FakeCodexBackend | undefined;
  workspaceProved = true;
  published: NativeMcpLaneActivityContribution = { status: "none" };
  readCurrent: () => Promise<NativeMcpLaneActivityContribution> = async () => this.published;
  handle: NativeReviewCoordinatorHandle;
  create: (input: Parameters<NativeReviewLaneOwner["create"]>[0]) => NativeReviewCoordinatorHandle | undefined = () => this.handle;
  register: (bootstrap: unknown) => unknown = (bootstrap) => ({ bootstrap, release: () => { this.trace.push("release"); } });
  disposal: Promise<unknown> = Promise.resolve();
  input!: Parameters<NativeReviewLaneOwner["create"]>[0];
  handlers!: NativeReviewSourceHandlers;
  readonly owner: NativeReviewEvidenceOwner;
  readonly run: NativeReviewRun;

  constructor(readonly backend: ReviewBackend) {
    this.facts = {
      backend, workspace: "workspace", hostDisposed: false, admissionOpen: true, inputAdmissible: true,
      captureCurrent: true, provedConversationId: REVIEW_THREAD, codexBackendGeneration: 1,
    };
    const note = (name: string) => (...values: unknown[]): void => { this.notes.push([name, ...values]); };
    this.handle = {
      onReviewRequest: async (...call) => { this.requests.push(call); return { action: "allow", reason: "reviewed" }; },
      noteToolActivity: note("activity"),
      noteToolObservation: note("observation"),
      noteToolObservationGap: note("gap"),
      noteAcceptedUserSteer: note("steer"),
      notePeerMessage: note("peer"),
      dispose: () => { this.trace.push("dispose"); return this.disposal; },
    };
    this.owner = new NativeReviewEvidenceOwner({
      lanes: { create: (input) => { this.input = input; return this.create(input); } },
      registrar: {
        registerNativeHookSource: () => assert.fail("the status source is not this owner's"),
        registerNativeReviewSource: (instanceId, registered, handlers) => {
          this.handlers = handlers;
          return this.register({
            version: 1, socketPath: `/synthetic/native/${instanceId}.sock`, generation: REVIEW_THREAD,
            instanceId, backend: registered, token: "a".repeat(64),
          }) as never;
        },
      },
      managedServerName: HOST_SERVER,
      managedWork: {
        published: () => this.published, readCurrent: () => this.readCurrent(), landingConflicts: () => ["conflict"],
      },
      codexRoot: (resource) => {
        assert.equal(resource, this.codex?.resource, "only the row's own backend is asked");
        return this.codex?.root;
      },
      codexBackendLive: (resource) => resource.ready && !resource.retired && !resource.settled && this.codex?.ended === false,
    });
    this.run = this.owner.openRun({
      rowId: REVIEW_ROW, backend, workspace: "workspace",
      scope: {
        current: () => this.current ? Object.freeze({ ...this.facts }) : undefined,
        managedConversation: () => this.managed,
        codexBackend: () => this.codex?.resource,
        codexWorkspaceProved: () => this.workspaceProved,
      },
    });
  }

  /** Arm the lane and accept the launch receipt that stages this backend's evidence hooks. */
  prepare(): this {
    assert.equal(this.run.arm(absentCheckpoint(this.backend)), true);
    this.run.launchOutcome(reviewReceipt(this.backend), true);
    assert.deepEqual(this.run.presentation(), { prepared: true, observed: false });
    return this;
  }

  /** A prepared Codex lane on a ready backend bound to `REVIEW_THREAD`. */
  prepareCodex(): FakeCodexBackend {
    const codex = new FakeCodexBackend();
    codex.root = { phase: "bound", threadId: REVIEW_THREAD, selection: 0, connectionId: "connection" };
    this.codex = codex;
    this.prepare();
    this.run.codexBackendReady(codex.resource, codex.ready);
    this.run.captureActivated();
    return codex;
  }

  async request(values: Partial<NativeReviewRequest> = {}, signal = new AbortController().signal): Promise<ReviewCall | undefined> {
    const before = this.requests.length;
    await this.handlers.onReviewRequest(
      { backend: this.backend, event: "Stop", sessionId: REVIEW_THREAD, turnId: "turn", ...values }, signal);
    return this.requests[before];
  }
}

function reviewReceipt(backend: ReviewBackend, route = backend === "claude" ? "claude-plugin-dir" : "codex-owned-backend-config"): unknown {
  return { nativeReview: { review: "prepared", backend, route, lease: { cleanup: async () => undefined } } };
}

function managedRun(signal = new AbortController().signal): NativeMcpLaneRunScope {
  return Object.freeze({ signal, isCurrent: () => !signal.aborted });
}

function claudeHook(values: Record<string, unknown>): NativeHookEvent {
  return { backend: "claude", session_id: REVIEW_THREAD, ...values } as unknown as NativeHookEvent;
}

test("review owner carries its own parsed bootstrap and retires in order: release, dispose, directory", () =>
  withReviewRoot(async (root) => {
    const harness = new ReviewHarness("claude");
    let settleDisposal = (): void => undefined;
    harness.disposal = new Promise<void>((resolve) => { settleDisposal = resolve; });
    let reads = 0;
    harness.register = (bootstrap) => ({
      get bootstrap() { reads += 1; return bootstrap; },
      release: () => { harness.trace.push("release"); throw new Error("synthetic release failure"); },
    });
    assert.equal(harness.run.launchOption(), undefined, "an unarmed run changes no launch");
    const prepared = ownedCheckpoint(root, "leaf");
    assert.equal(harness.run.arm(prepared), true);
    assert.equal(harness.input.checkpointAgentDir, prepared.checkpoint.path);
    assert.equal(harness.input.recovery?.agentDir, root);
    assert.equal(harness.run.launchOption()?.bootstrap.instanceId, REVIEW_ROW);
    harness.run.launchOption();
    assert.equal(reads, 1, "the foreign registration is read once");
    assert.equal(harness.run.arm(ownedCheckpoint(root, "second")), false, "a run arms one lane");
    harness.current = false;
    assert.equal(harness.run.launchOption(), undefined, "a run that is not current carries nothing");
    await assert.rejects(harness.request(), RETIRED_LANE);
    harness.current = true;

    harness.run.retire();
    harness.run.retire();
    assert.deepEqual(harness.trace, ["release", "dispose"], "retirement is synchronous and happens once");
    await assert.rejects(harness.request(), RETIRED_LANE);
    assert.equal(harness.requests.length, 0);
    let waited = false;
    const waiting = harness.owner.waitForDisposals().then(() => { waited = true; });
    await settle();
    assert.equal(waited, false);
    assert.equal(existsSync(prepared.checkpoint.path), true, "the coordinator may still use its directory");
    settleDisposal();
    await waiting;
    assert.equal(existsSync(prepared.checkpoint.path), false);
    assert.equal(existsSync(join(root, "state", "reviews", "second")), true, "a refused checkpoint stays the caller's");
  }));

test("review owner contains every arming failure and gives the checkpoint back exactly once", () =>
  withReviewRoot(async (root) => {
    const cases: readonly (readonly [name: string, backend: ReviewBackend, trace: readonly string[], change: (harness: ReviewHarness) => void])[] = [
      ["declined", "claude", [], (harness) => { harness.create = () => undefined; }],
      ["threw", "claude", [], (harness) => { harness.create = () => { throw new Error("synthetic"); }; }],
      ["no-hook-directory", "codex", ["dispose"], () => undefined],
      ["unusable", "claude", ["dispose"], (harness) => {
        harness.handle = Object.defineProperty({ ...harness.handle }, "noteToolActivity", { get: () => { throw new Error("synthetic"); } });
      }],
      ["registrar-threw", "claude", ["dispose"], (harness) => { harness.register = () => { throw new Error("synthetic"); }; }],
      ["no-registration", "claude", ["dispose"], (harness) => { harness.register = () => null; }],
      ["foreign", "claude", ["release", "dispose"], (harness) => {
        const { register } = harness;
        harness.register = (bootstrap) => register({ ...bootstrap as object, instanceId: "def" });
      }],
      ["cross-backend", "claude", ["release", "dispose"], (harness) => {
        const { register } = harness;
        harness.register = (bootstrap) => register({ ...bootstrap as object, backend: "codex" });
      }],
      ["unreadable", "claude", ["release", "dispose"], (harness) => {
        harness.register = () => ({
          get bootstrap() { throw new Error("synthetic"); }, release: () => { harness.trace.push("release"); },
        });
      }],
    ];
    for (const [name, backend, trace, change] of cases) {
      const harness = new ReviewHarness(backend);
      harness.disposal = Promise.reject(new Error("synthetic disposal failure"));
      harness.disposal.catch(() => undefined);
      change(harness);
      const prepared = ownedCheckpoint(root, name);
      assert.equal(harness.run.arm(prepared), true, name);
      assert.deepEqual(harness.trace, trace, name);
      assert.equal(existsSync(prepared.checkpoint.path), trace.includes("dispose"), `${name}: removal waits for a disposal only`);
      assert.equal(harness.run.launchOption(), undefined, name);
      await harness.owner.waitForDisposals();
      assert.equal(existsSync(prepared.checkpoint.path), false, name);
      harness.run.retire();
      assert.deepEqual(harness.trace, trace, `${name}: nothing is left to retire`);
    }
  }));

test("review owner accepts evidence hooks only from this launch's own receipt and drops the lane without one", () => {
  const ended: readonly unknown[] = [
    undefined, {}, { nativeReview: { review: "unavailable", backend: "claude", reason: "synthetic" } },
    { nativeReview: { review: "prepared", backend: "claude", route: "claude-plugin-dir" } },
  ];
  for (const descriptor of ended) {
    const harness = new ReviewHarness("claude");
    harness.run.arm(absentCheckpoint("claude"));
    harness.run.launchOutcome(descriptor, true);
    assert.deepEqual(harness.trace, ["release", "dispose"]);
  }
  const unproved: readonly (readonly [descriptor: unknown, requested: boolean])[] = [
    [reviewReceipt("claude"), false],
    [reviewReceipt("codex"), true],
    [reviewReceipt("claude", "codex-owned-backend-config"), true],
  ];
  for (const [descriptor, requested] of unproved) {
    const harness = new ReviewHarness("claude");
    harness.run.arm(absentCheckpoint("claude"));
    harness.run.launchOutcome(descriptor, requested);
    assert.deepEqual(harness.trace, [], "a prepared outcome keeps the lane");
    assert.deepEqual(harness.run.presentation(), { prepared: false, observed: false });
  }

  const late = new ReviewHarness("claude");
  late.run.arm(absentCheckpoint("claude"));
  late.current = false;
  late.run.launchOutcome(undefined, true);
  assert.deepEqual(late.trace, [], "an answer for a run that is not current decides nothing");

  const attached = new ReviewHarness("claude");
  attached.run.claudeAttachPrepared(true);
  attached.run.arm(absentCheckpoint("claude"));
  attached.run.claudeAttachPrepared(false);
  assert.equal(attached.run.presentation().prepared, false);
  attached.run.claudeAttachPrepared(true);
  assert.equal(attached.run.presentation().prepared, true, "an attached job keeps its original hooks");
});

test("review owner grades a Claude request by its receipt and the run's status capture", async () => {
  const harness = new ReviewHarness("claude");
  harness.run.arm(absentCheckpoint("claude"));
  const signal = new AbortController().signal;
  const contextOnly = await harness.request({}, signal);
  assert.equal(contextOnly?.[1], signal, "the broker's own signal is forwarded");
  assert.deepEqual(contextOnly?.slice(2), [undefined, undefined], "without evidence hooks nothing is claimed");
  assert.deepEqual(harness.run.presentation(), { prepared: false, observed: false }, "an unprepared lane is never shown as observed");

  harness.run.launchOutcome(reviewReceipt("claude"), true);
  assert.deepEqual(harness.run.presentation(), { prepared: true, observed: true });
  assert.equal((await harness.request())?.[2], true);
  harness.facts.captureCurrent = false;
  assert.equal((await harness.request())?.[2], "unproved", "a lost observer generation proves no capture");
  harness.run.retire();
  assert.deepEqual(harness.run.presentation(), { prepared: false, observed: false });
});

test("review owner keeps root tool activity and restricted evidence, and contains a throwing coordinator", () => {
  const harness = new ReviewHarness("claude").prepare();
  harness.run.noteClaudeHook(claudeHook({ hook_event_name: "PreToolUse", tool_name: "Bash" }));
  harness.run.noteClaudeHook(claudeHook({ hook_event_name: "PostToolUse", tool_name: "Bash", agent_id: "child" }));
  harness.run.noteClaudeHook(claudeHook({ hook_event_name: "PostToolUse", tool_name: "" }));
  harness.run.noteClaudeHook(claudeHook({ hook_event_name: "PostToolUse", tool_name: "Read" }));
  harness.run.noteClaudeHook(claudeHook({ hook_event_name: "PostToolUseFailure", tool_name: "Bash" }));
  harness.run.noteCodexRootTool(REVIEW_THREAD, "shell");
  assert.deepEqual(harness.notes.splice(0), [
    ["activity", REVIEW_THREAD, { toolName: "Read", completion: "succeeded" }],
    ["activity", REVIEW_THREAD, { toolName: "Bash", completion: "failed" }],
  ]);

  const observation = (server: string): NativeReviewToolObservation => ({
    sessionId: REVIEW_THREAD, turnId: "turn", toolId: "tool",
    call: { phase: "tool_call", toolName: `mcp__${server}__SubtasksStart`, summary: "private", candidatePaths: [], riskSignals: [] },
  });
  harness.handlers.onToolObservation?.(observation(HOST_SERVER));
  harness.handlers.onToolObservation?.(observation(FOREIGN_SERVER));
  assert.deepEqual(harness.notes.splice(0), [
    ["observation", observation(HOST_SERVER)],
    ["observation", { sessionId: REVIEW_THREAD, turnId: "turn", toolId: "tool", incomplete: true }],
  ], "another server's payload never reaches the coordinator");
  harness.facts.backend = "codex";
  harness.handlers.onToolObservation?.(observation(HOST_SERVER));
  harness.facts.backend = "claude";
  harness.current = false;
  harness.handlers.onToolObservation?.(observation(HOST_SERVER));
  assert.deepEqual(harness.notes, []);
  harness.current = true;

  const owns = (): boolean => true;
  harness.run.notePeerMessage(REVIEW_THREAD, "hello", owns);
  assert.deepEqual(harness.notes.splice(0), [["peer", REVIEW_THREAD, "hello", owns]]);
  const fail = (): never => { throw new Error("synthetic"); };
  Object.assign(harness.handle, { noteToolActivity: fail, noteToolObservation: fail });
  harness.run.noteClaudeHook(claudeHook({ hook_event_name: "PostToolUse", tool_name: "Read" }));
  harness.handlers.onToolObservation?.(observation(HOST_SERVER));
  harness.run.retire();
  harness.run.notePeerMessage(REVIEW_THREAD, "late", owns);
  assert.deepEqual(harness.notes, []);

  const codex = new ReviewHarness("codex").prepare();
  assert.equal(codex.handlers.onToolObservation, undefined, "only Claude sends private tool observations");
  codex.run.noteClaudeHook(claudeHook({ hook_event_name: "PostToolUse", tool_name: "Read", backend: "codex" }));
  codex.run.noteCodexRootTool("", "shell");
  codex.run.noteCodexRootTool(REVIEW_THREAD, "shell");
  codex.current = false;
  codex.run.noteCodexRootTool(REVIEW_THREAD, "late");
  assert.deepEqual(codex.notes, [["activity", REVIEW_THREAD, { toolName: "shell" }]], "a start claims no outcome");
});

test("review owner grants a Codex turn exact scope only while its turn, capture, and backend all live", async () => {
  const exact = async (): Promise<{ harness: ReviewHarness; codex: FakeCodexBackend; turn: AbortController; isLive: () => boolean; signal: AbortSignal }> => {
    const harness = new ReviewHarness("codex");
    const codex = harness.prepareCodex();
    const turn = codex.startTurn("turn");
    const scope = (await harness.request())?.[2];
    assert.ok(typeof scope === "object", "the strict turn signal grants exact scope");
    assert.equal(scope.isLive(), true);
    return { harness, codex, turn, isLive: () => scope.isLive(), signal: scope.signal };
  };
  const aborts: readonly ((fixture: Awaited<ReturnType<typeof exact>>) => void)[] = [
    ({ turn }) => turn.abort(),
    ({ harness }) => harness.run.captureLost(),
    ({ codex }) => codex.resource.controller.abort(),
    ({ harness }) => harness.run.retire(),
  ];
  for (const abort of aborts) {
    const fixture = await exact();
    abort(fixture);
    assert.equal(fixture.signal.aborted, true);
    assert.equal(fixture.isLive(), false);
  }
  const losses: readonly ((fixture: Awaited<ReturnType<typeof exact>>) => void)[] = [
    ({ harness }) => { harness.current = false; },
    ({ harness }) => { harness.facts.captureCurrent = false; },
    ({ harness }) => { harness.facts.inputAdmissible = false; },
    ({ harness }) => { harness.codex = new FakeCodexBackend(1); },
    ({ codex }) => { codex.ended = true; },
  ];
  for (const lose of losses) {
    const fixture = await exact();
    lose(fixture);
    assert.equal(fixture.signal.aborted, false);
    assert.equal(fixture.isLive(), false, "ownership is read again at every boundary");
  }

  const { harness } = await exact();
  harness.run.captureLost();
  harness.run.captureActivated();
  assert.equal((await harness.request())?.[2], "unproved", "a lost capture is never restored");

  const replaced = new ReviewHarness("codex");
  replaced.prepareCodex();
  const successor = new FakeCodexBackend(1);
  successor.root = { phase: "bound", threadId: REVIEW_THREAD, selection: 0 };
  successor.startTurn("turn");
  replaced.codex = successor;
  assert.equal((await replaced.request())?.[2], "unproved", "another backend's readers never answer for this one");
  replaced.run.codexBackendReady(successor.resource, successor.ready);
  assert.equal(typeof (await replaced.request())?.[2], "object");
});

test("review owner lets a Codex prompt arm provisionally only on its own thread", async () => {
  const harness = new ReviewHarness("codex");
  const codex = harness.prepareCodex();
  const scopeOf = async (values: Partial<NativeReviewRequest>): Promise<unknown> => (await harness.request(values))?.[2];
  assert.equal(await scopeOf({ event: "UserPromptSubmit" }), "provisional");
  assert.equal(await scopeOf({ event: "Stop" }), "unproved", "a finished turn needs its own proof");
  codex.root = { phase: "bound", threadId: REVIEW_THREAD, selection: 0, turnId: "turn" };
  assert.equal(await scopeOf({ event: "UserPromptSubmit" }), "unproved", "a root already on this turn lost its signal");
  codex.root = { phase: "candidate", threadId: REVIEW_THREAD, selection: 0 };
  assert.equal(await scopeOf({ event: "UserPromptSubmit" }), "provisional");
  harness.facts.captureCurrent = false;
  assert.equal(await scopeOf({ event: "UserPromptSubmit" }), "unproved");

  const unready = new ReviewHarness("codex").prepare();
  assert.deepEqual((await unready.request({ event: "UserPromptSubmit" }))?.slice(2), ["unproved", undefined],
    "a run without a backend keeps the unproved path and no turn fence");
});

test("review owner routes a Codex request by the relay's selected thread, at receipt and at every later fence", async () => {
  const harness = new ReviewHarness("codex");
  const codex = harness.prepareCodex();
  const bound = codex.root!;
  const signal = new AbortController().signal;
  assert.deepEqual(await harness.handlers.onReviewRequest({ backend: "codex", event: "Stop", sessionId: OTHER_THREAD }, signal), { action: "allow" });
  assert.equal(harness.requests.length, 0, "another conversation never reaches this run's coordinator");

  const conflicts = (await harness.request())?.[3];
  assert.ok(conflicts);
  assert.equal(conflicts(), false);
  codex.root = { ...bound, selection: 1 };
  assert.equal(conflicts(), true, "a reselected thread is a new epoch");
  codex.root = { ...bound, threadId: OTHER_THREAD };
  assert.equal(conflicts(), true);
  codex.root = undefined;
  assert.equal(conflicts(), true, "losing an observed selection is a conflict");
  assert.equal(await harness.request(), undefined, "and so is a request that arrives without one");

  const unnamed = new ReviewHarness("codex");
  const silent = unnamed.prepareCodex();
  silent.root = undefined;
  const call = await unnamed.request();
  assert.equal(call?.[2], "unproved", "a source that never names a root keeps the unproved path");
  assert.equal(call?.[3]?.(), false);
});

test("review owner decides which live Codex turn conflicts with a request", async () => {
  const harness = new ReviewHarness("codex");
  const codex = harness.prepareCodex();
  const bound = codex.root!;
  const prompt = (await harness.request({ event: "UserPromptSubmit" }))?.[3];
  const stop = (await harness.request())?.[3];
  assert.ok(prompt && stop);

  codex.activity = { state: "busy", turnId: "turn" };
  assert.deepEqual([stop(), stop("turn")], [false, false]);
  codex.activity = { state: "busy", turnId: "other" };
  assert.deepEqual([stop(), stop("turn")], [true, true]);
  codex.activity = { state: "idle", lastTurnId: "turn" };
  assert.deepEqual([stop(), prompt()], [false, true], "a prompt whose turn already ended arms nothing");
  assert.deepEqual([stop("turn"), stop("turn", true), stop("earlier")], [false, true, true]);
  codex.activity = undefined;
  assert.deepEqual([stop(), stop("turn")], [false, true], "an unknown activity protects only a named turn");

  codex.root = { ...bound, turnId: "other" };
  const other = codex.startTurn("other");
  assert.equal(stop(), true, "another proved live turn on this root");
  other.abort();
  assert.equal(stop(), false);
  codex.root = bound;
  harness.facts.inputAdmissible = false;
  assert.deepEqual([stop(), stop("turn")], [false, true]);
  harness.facts.inputAdmissible = true;
  harness.run.codexBackendReady(codex.resource, {
    tuiRootCallbackFacts: { callbackFacts: () => { throw new Error("synthetic"); } },
  } as unknown as OwnedCodexBackendReady);
  assert.deepEqual([stop(), stop("turn")], [false, true], "an unreadable answer protects only a named turn");
});

test("review owner binds Codex tool evidence to one backend launch and re-proves it on every note", () => {
  const binding = (codex: FakeCodexBackend) => ({ identity: codex.resource.identity, generation: 0, resource: codex.resource });
  const unprepared = new ReviewHarness("codex");
  unprepared.run.arm(absentCheckpoint("codex"));
  assert.equal(unprepared.run.codexToolEvidence(binding(new FakeCodexBackend())), undefined);
  const closing = new ReviewHarness("codex").prepare();
  closing.facts.admissionOpen = false;
  assert.equal(closing.run.codexToolEvidence(binding(new FakeCodexBackend())), undefined);

  const harness = new ReviewHarness("codex");
  const codex = harness.prepareCodex();
  // The launch owner fills in the resource after it created the sink.
  const launch: { identity: OwnedNativeCodexBackendResource["identity"]; generation: number; resource?: OwnedNativeCodexBackendResource } = {
    identity: codex.resource.identity, generation: 0,
  };
  const sink = harness.run.codexToolEvidence(launch);
  assert.ok(sink);
  assert.equal(sink.managedServerName, HOST_SERVER);
  const observation = { sessionId: REVIEW_THREAD, turnId: "turn", toolId: "tool" };
  const noteAll = (): unknown[] => {
    sink.noteToolObservation(observation);
    sink.noteAcceptedUserSteer?.(REVIEW_THREAD, "turn");
    sink.noteEvidenceGap?.({ sessionId: REVIEW_THREAD, turnId: "turn", reason: "history-full", count: 1 });
    return harness.notes.splice(0).map(([name]) => name);
  };
  assert.deepEqual(noteAll(), [], "a backend the row does not retain yet proves nothing");
  launch.resource = codex.resource;
  assert.deepEqual(noteAll(), ["observation", "steer", "gap"]);
  const losses: readonly (readonly [lose: () => void, restore: () => void])[] = [
    [() => { harness.current = false; }, () => { harness.current = true; }],
    [() => { harness.facts.admissionOpen = false; }, () => { harness.facts.admissionOpen = true; }],
    [() => { harness.facts.captureCurrent = false; }, () => { harness.facts.captureCurrent = true; }],
    [() => { harness.facts.codexBackendGeneration = 2; }, () => { harness.facts.codexBackendGeneration = 1; }],
    [() => { harness.codex = new FakeCodexBackend(); }, () => { harness.codex = codex; }],
    [() => { codex.resource.ready = false; }, () => { codex.resource.ready = true; }],
    [() => { codex.ended = true; }, () => { codex.ended = false; }],
  ];
  for (const [lose, restore] of losses) {
    lose();
    assert.deepEqual(noteAll(), []);
    restore();
  }

  for (const [reason, turnId, forwarded] of [
    ["provisional-overflow", undefined, false], ["provisional-overflow", "turn", true],
    ["stream-closed", undefined, true], ["foreign-source", "turn", false], ["retired-turn", "turn", false],
  ] as const) {
    sink.noteEvidenceGap?.({ sessionId: REVIEW_THREAD, ...(turnId === undefined ? {} : { turnId }), reason, count: 1 });
    assert.deepEqual(harness.notes.splice(0), forwarded ? [["gap", REVIEW_THREAD, turnId]] : [], `${reason} ${turnId}`);
  }
  sink.noteEvidenceGap?.({ reason: "history-full", count: 1 });
  assert.deepEqual(harness.notes, [], "a gap never guesses a conversation");

  const { noteToolObservation } = harness.handle;
  harness.handle.noteToolObservation = () => { throw new Error("synthetic"); };
  sink.noteToolObservation(observation);
  assert.deepEqual(harness.notes.splice(0), [["gap", REVIEW_THREAD, "turn"]], "an undelivered observation is disclosed as a gap");
  Object.defineProperty(harness.handle, "noteToolObservation", { get: () => { harness.run.retire(); return noteToolObservation; } });
  sink.noteToolObservation(observation);
  assert.deepEqual(harness.notes, [], "a lane that retired while the method was read receives nothing");
  assert.deepEqual(noteAll(), []);
});

test("review owner verifies a recovered conversation from live proof and forgets it when it ends", () => {
  const claude = new ReviewHarness("claude");
  let early: boolean | undefined;
  claude.create = (input) => { early = input.recovery?.verified(REVIEW_THREAD); return claude.handle; };
  claude.run.arm(absentCheckpoint("claude"));
  assert.equal(early, false, "nothing is verified before the lane exists");
  const verified = (sessionId = REVIEW_THREAD): boolean | undefined => claude.input.recovery?.verified(sessionId);
  assert.equal(verified(), true);
  assert.equal(verified(OTHER_THREAD), false);
  const losses: readonly Partial<ReviewFacts>[] = [
    { backend: "codex" }, { workspace: "moved" }, { captureCurrent: false }, { inputAdmissible: false }, { provedConversationId: undefined },
  ];
  for (const loss of losses) {
    const held = { ...claude.facts };
    Object.assign(claude.facts, loss);
    assert.equal(verified(), false, JSON.stringify(Object.keys(loss)));
    Object.assign(claude.facts, held);
  }
  const end = (values: Record<string, unknown>, held = REVIEW_THREAD): void =>
    claude.run.noteClaudeSessionEnd(claudeHook({ hook_event_name: "SessionEnd", reason: "other", ...values }), held);
  end({ reason: "clear" });
  end({ reason: "resume" });
  end({ agent_id: "child" });
  end({ hook_event_name: "Stop" });
  end({}, OTHER_THREAD);
  assert.equal(verified(), true, "none of these ends the held conversation");
  end({});
  assert.equal(verified(), false, "the row keeps an ended id only to restart it");
  claude.run.conversationAccepted();
  assert.equal(verified(), true);
  claude.run.retire();
  assert.equal(verified(), false);

  const harness = new ReviewHarness("codex");
  const codex = harness.prepareCodex();
  const recovered = (): boolean | undefined => harness.input.recovery?.verified(REVIEW_THREAD);
  const bound = codex.root!;
  assert.equal(recovered(), true);
  harness.workspaceProved = false;
  assert.equal(recovered(), false);
  harness.workspaceProved = true;
  codex.root = { phase: "bound", threadId: REVIEW_THREAD, selection: 0 };
  assert.equal(recovered(), false, "a root without its connection is no proof");
  codex.root = { ...bound, threadId: OTHER_THREAD };
  assert.equal(recovered(), false, "the accepted id outlives a dropped connection");
  codex.root = bound;
  codex.ended = true;
  assert.equal(recovered(), false);
});

test("review owner re-proves the observer and conversation after every asynchronous read", async () => {
  const harness = new ReviewHarness("claude").prepare();
  const unknown = { tasks: null, shells: null };
  let answer = (_reading: NativeReviewBackgroundReading): void => undefined;
  const observer = {
    readReviewBackground: () => new Promise<NativeReviewBackgroundReading>((resolve) => { answer = resolve; }),
    confirmQueuedReviewPrompt: async () => true,
  };
  const read = (): Promise<unknown> => Promise.resolve(harness.input.backgroundCensus?.({ sessionId: REVIEW_THREAD }));
  assert.equal(await read(), undefined, "no observer has no facts yet");
  harness.facts.observer = observer;
  const held = read();
  answer({ tasks: 1, shells: 0 });
  assert.deepEqual(await held, { tasks: 1, shells: 0 });
  const replaced = read();
  harness.facts.observer = { ...observer };
  answer({ tasks: 1, shells: 0 });
  assert.deepEqual(await replaced, unknown);
  harness.facts.observer = { readReviewBackground: () => Promise.reject(new Error("synthetic")) };
  assert.deepEqual(await read(), unknown);

  const confirm = (): Promise<boolean> | undefined => harness.input.confirmQueuedReviewPrompt?.(REVIEW_THREAD, "previous", "next", "prompt");
  harness.facts.observer = observer;
  assert.equal(await confirm(), true);
  const moved = confirm();
  harness.facts.provedConversationId = OTHER_THREAD;
  assert.equal(await moved, false, "the conversation moved during the read");
  harness.current = false;
  assert.deepEqual(await read(), unknown);
});

test("review owner counts managed work for the served conversation only and versions every rise", async () => {
  const harness = new ReviewHarness("claude").prepare();
  const census = (sessionId = REVIEW_THREAD): Promise<number | null> | undefined => harness.input.managedTaskCensus?.(sessionId);
  const revision = (): string | undefined => harness.input.managedTaskRevision?.(REVIEW_THREAD);
  assert.deepEqual([await census(), revision()], [0, "0"], "no lane holds no work");
  harness.managed = { conversationId: REVIEW_THREAD };
  assert.equal(await census(), 0, "a lane that proved no call holds no work");

  const controller = new AbortController();
  const run = managedRun(controller.signal);
  harness.managed = { conversationId: "owner", providerId: REVIEW_THREAD, runScope: run };
  harness.published = { status: "known", count: 2 };
  assert.deepEqual([await census(), await census("owner"), await census(OTHER_THREAD)], [2, 2, 0]);
  assert.equal(await census(""), null);
  assert.equal(revision(), "0", "binding a lane is not a change");
  const revisions: (string | undefined)[] = [];
  for (const published of [
    { status: "known", count: 1 }, { status: "known", count: 1 }, { status: "known", count: 2 }, { status: "known", count: 0 },
    { status: "unknown" }, { status: "unknown" }, { status: "known", count: 1 },
  ] as const) {
    harness.published = published;
    harness.owner.managedWorkChanged(run);
    revisions.push(revision());
  }
  assert.deepEqual(revisions, ["1:1", "1:1", "1:2", "1:2", "1:3", "1:3", "1:4"], "only a rise or a loss of knowledge counts");

  harness.published = { status: "unknown" };
  assert.equal(await census(), null);
  const changes: readonly (readonly [change: () => void, restore: () => void])[] = [
    [() => { harness.managed = { conversationId: REVIEW_THREAD, runScope: managedRun() }; },
      () => { harness.managed = { conversationId: REVIEW_THREAD, runScope: run }; }],
    [() => { harness.current = false; }, () => { harness.current = true; }],
    [() => { harness.facts.hostDisposed = true; }, () => { harness.facts.hostDisposed = false; }],
  ];
  for (const [change, restore] of changes) {
    harness.readCurrent = async () => { change(); return { status: "known", count: 1 }; };
    assert.equal(await census(), null, "a count read across an ownership change is unknown");
    restore();
  }

  assert.deepEqual(harness.input.landingConflicts?.(REVIEW_THREAD), [], "an unjoined run has no parent review");
  const parent = {} as ReturnType<NonNullable<NativeReviewCoordinatorHandle["parentReview"]>>;
  const serves = (): boolean => true;
  harness.handle.parentReview = (asked) => { assert.equal(asked, serves); return parent; };
  harness.run.joinManagedRun(run, serves);
  assert.equal(parentReviewForRun(run), parent);
  assert.deepEqual(harness.input.landingConflicts?.(REVIEW_THREAD), ["conflict"]);
  ManagedReviewContinuations.forRun(run)?.expect({
    customType: "pi-review-subtask-event", kind: "completion", taskId: "task", content: "done",
  } as Parameters<ManagedReviewContinuations["expect"]>[0])?.placed("turn");
  assert.deepEqual(harness.input.pendingTaskResults?.(REVIEW_THREAD), ["task"]);
  assert.equal(revision(), "1:4:1");
  const aborted = new AbortController();
  aborted.abort();
  await harness.request({ promptId: "turn" }, aborted.signal);
  assert.deepEqual(harness.input.pendingTaskResults?.(REVIEW_THREAD), ["task"], "an abandoned request settles no result");
  await harness.request({ promptId: "turn" });
  assert.deepEqual(harness.input.pendingTaskResults?.(REVIEW_THREAD), []);
  controller.abort();
  assert.deepEqual(harness.input.landingConflicts?.(REVIEW_THREAD), [], "an ended scope owes nothing");

  harness.run.retire();
  const late = managedRun();
  harness.run.joinManagedRun(late, serves);
  assert.equal(parentReviewForRun(late), undefined);
  assert.equal(ManagedReviewContinuations.forRun(late), undefined);
});
