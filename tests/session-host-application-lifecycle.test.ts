/**
 * What the instance manager tells the application log about a session's life:
 * creation, start, attachment, identity, status causes, failure, and exit.
 *
 * Every child is a fake PTY and every provider observation is delivered by the
 * test, so each case runs unchanged on Linux, macOS, and Windows. No provider
 * binary runs and no log file is written here.
 */
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { applicationId, observeApplicationEvents, type ObservedEvent } from "../src/session-host/application-events";
import {
  InstanceManager,
  type CreateInstanceOptions,
  type InstanceManagerOptions,
  type InstancePty,
  type InstanceSpawnDescriptor,
  type InstanceStatusHandlers,
  type InstanceStatusRegistration,
  type InstanceStatusUpdate,
  type NativeMcpLaneOwner,
  type NativeMcpLaneRunScope,

  type NativeStatusObserverContext,
} from "../src/session-host/instances";
import { NativeClaudeDaemonRestoreError } from "../src/session-host/native-cli-launch";
import type { NativeMcpLaunchOutcome } from "../src/session-host/native-mcp-launch-prep";
import type { NativeMcpToolEndpoint } from "../src/session-host/native-mcp-stdio";
import { ProfileRegistry } from "../src/session-host/profiles";
import { applicationStatus as cardStatus } from "../src/session-host/sidebar";
import type { NativeCliBackend } from "../src/session-host/session-backend";
import { disposeInstanceManager } from "./helpers/dispose-instance-manager";

const FIRST = "1d6f2b9e-3c4a-4e5f-9a0b-1c2d3e4f5a6b";
const SECOND = "8e7d6c5b-4a39-4281-b7c6-d5e4f3a2b1c0";
/** Text that reaches the manager and must never reach the log. */
const PRIVATE = "private-payload";

class FakePty implements InstancePty {
  readonly pid = 940_000;
  readonly cols: number;
  readonly rows: number;
  exited = false;
  readonly #data: ((data: string) => void)[] = [];
  readonly #exit: ((event: { exitCode: number }) => void)[] = [];
  readonly #error: ((error: Error) => void)[] = [];

  constructor(descriptor: InstanceSpawnDescriptor) {
    this.cols = descriptor.cols;
    this.rows = descriptor.rows;
  }

  onData(listener: (data: string) => void): { dispose(): void } {
    this.#data.push(listener);
    return { dispose: () => undefined };
  }
  onExit(listener: (event: { exitCode: number }) => void): { dispose(): void } {
    this.#exit.push(listener);
    return { dispose: () => undefined };
  }
  on(_event: "error", listener: (error: Error) => void): void { this.#error.push(listener); }
  removeListener(): void { /* the fake outlives its listeners */ }
  write(): void { /* no case types */ }
  resize(): void { /* no case resizes */ }
  pause(): void { /* no case pauses */ }
  resume(): void { /* no case resumes */ }
  /** Any stop settles the child unless a case holds it, whatever the platform sends. */
  ignoresKill = false;
  kill(): void { if (!this.ignoresKill) this.emitExit(0); }

  emitData(data: string): void { for (const listener of this.#data) listener(data); }
  emitError(error: Error): void { for (const listener of this.#error) listener(error); }
  emitExit(exitCode: number): void {
    if (this.exited) return;
    this.exited = true;
    for (const listener of this.#exit) listener({ exitCode });
  }
}

interface Harness {
  readonly root: string;
  readonly workspace: string;
  readonly manager: InstanceManager;
  readonly ptys: FakePty[];
  readonly observers: NativeStatusObserverContext[];
  readonly events: ObservedEvent[];
  /** The Pi reporter's callbacks, as the broker would call them. */
  reporter?: InstanceStatusHandlers;
  activity?: InstanceStatusRegistration["requestActivity"];
}

async function withHarness(
  body: (harness: Harness) => Promise<void>,
  options: Partial<InstanceManagerOptions> = { applicationStatus: cardStatus },
): Promise<void> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "prg-app-life-")));
  const packageRoot = join(root, "package");
  const file = (...parts: string[]): string => {
    const path = join(root, ...parts);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, "// Synthetic fixture; never executed.\n", "utf8");
    return path;
  };
  file("package", "dist", "src", "index.js");
  file("package", "dist", "src", "session-host", "reporter.js");
  file("package", "dist", "src", "session-host", "bootstrap-preload.js");
  file("package", "skills", "pi-review-gate-orchestrator", "references", "recovery.md");
  for (const skill of ["orchestrator", "execution", "research", "completion"]) {
    file("package", "skills", `pi-review-gate-${skill}`, "SKILL.md");
  }
  const piExecutable = file("bin", "mock-pi");
  writeFileSync(piExecutable, "#!/usr/bin/env node\n// Synthetic fixture; never executed.\n", "utf8");
  chmodSync(piExecutable, 0o755);
  // The workspace name is private: no record may carry it.
  const workspace = join(root, `workspace-${PRIVATE}`);
  const home = join(root, "home");
  const stateRoot = join(root, "state");
  for (const dir of [workspace, home, stateRoot]) mkdirSync(dir, { recursive: true });

  const ptys: FakePty[] = [];
  const observers: NativeStatusObserverContext[] = [];
  const events: ObservedEvent[] = [];
  const manager = new InstanceManager({
    packageRoot,
    piExecutable,
    nativeSetup: false,
    profileRegistry: new ProfileRegistry({ stateRoot }),
    args: [],
    env: { PATH: process.env.PATH ?? "", HOME: home, USERPROFILE: home },
    statusRegistrar: {
      register: (instanceId, handlers) => {
        harness.reporter = handlers;
        return {
          bootstrap: {
            version: 1, socketPath: `/synthetic/pi/${instanceId}.sock`,
            token: randomBytes(32).toString("hex"), instanceId, generation: randomUUID(),
          },
          release: () => undefined,
          ...(harness.activity === undefined ? {} : { requestActivity: harness.activity }),
        };
      },
    },
    nativeCliLaunch: (backend, request) => ({
      file: `/synthetic/bin/${backend}`, args: [], env: { PATH: "", HOME: home }, cwd: request.workspace,
    }),
    nativeHookRegistrar: {
      registerNativeHookSource: (instanceId, backend) => ({
        bootstrap: {
          version: 1, socketPath: `/synthetic/native/${instanceId}.sock`, generation: randomUUID(),
          instanceId, backend, token: randomBytes(32).toString("hex"),
        },
        release: () => undefined,
      }),
    },
    nativeStatusObserverFactory: (context) => {
      observers.push(context);
      return { acceptHook: () => undefined, acceptFailure: () => undefined, dispose: () => undefined };
    },
    ptyFactory: (descriptor) => {
      const pty = new FakePty(descriptor);
      ptys.push(pty);
      return pty;
    },
    ...options,
  });
  const harness: Harness = { root, workspace, manager, ptys, observers, events };
  const unsubscribe = observeApplicationEvents((event) => { events.push(event); });
  try {
    await body(harness);
  } finally {
    unsubscribe();
    await disposeInstanceManager(manager);
    rmSync(root, { recursive: true, force: true });
  }
}

const start = (harness: Harness, backend?: NativeCliBackend, options: Partial<CreateInstanceOptions> = {}): Promise<string> =>
  harness.manager.create({ workspace: harness.workspace, ...(backend === undefined ? {} : { backend }), ...options });

/** Take the records written since the last call, in one comparable line each. */
function take(harness: Harness): string[] {
  return harness.events.splice(0).map((event) => [
    event.event, event.kind, event.previous === undefined ? undefined : `${event.previous}>${event.current}`,
    event.outcome, event.reason,
  ].filter((part) => part !== undefined).join(" "));
}

const idle = { busy: false, pendingInput: false, activeTasks: 0, activeShells: 0, activity: [PRIVATE] };

function piStatus(sessionId: string, epoch: number, facts: Partial<InstanceStatusUpdate> = {}): InstanceStatusUpdate {
  return {
    ...idle, inputSurface: false, backgroundTasks: 0, backgroundShells: 0,
    nativeSession: { sessionId, epoch, name: PRIVATE }, ...facts,
  };
}

function report(harness: Harness, update: InstanceStatusUpdate): void {
  assert.ok(harness.reporter, "a Pi row registers its reporter");
  harness.reporter.onStatus(update);
}

test("a Pi session logs waiting, the answer, and why its status then became unknown", async () => {
  await withHarness(async (harness) => {
    const id = await start(harness);
    assert.deepEqual(take(harness), [
      "session.create started create",
      "session.start succeeded launch",
      "status.change agent starting>unknown launch",
    ]);

    report(harness, piStatus(FIRST, 1));
    assert.deepEqual(take(harness), [
      "session.attach connected reporter",
      "session.identity accepted reporter",
      "status.change agent unknown>idle reporter",
      "status.change input unknown>clear reporter",
    ]);

    report(harness, piStatus(FIRST, 1, { inputSurface: true }));
    assert.deepEqual(take(harness), [
      "status.change agent idle>waiting reporter",
      "status.change input clear>pending input-surface",
    ]);
    report(harness, piStatus(FIRST, 1, { busy: true }));
    assert.deepEqual(take(harness), [
      "status.change agent waiting>running reporter",
      "status.change input pending>clear reporter",
    ]);

    // The reporter still reports, but no longer knows whether input is open.
    report(harness, piStatus(FIRST, 1, { pendingInput: null }));
    const lost = [...harness.events];
    assert.deepEqual(take(harness), [
      "status.change agent running>unknown input-unknown",
      "status.change input clear>unknown reporter",
    ]);
    assert.equal(lost[0]!.revision, 4, "both records name the observation that caused them");
    assert.equal(lost[1]!.revision, 4);
    for (const event of lost) {
      assert.equal(event.backend, "pi");
      assert.equal(event.sessionId, applicationId(id));
      assert.equal(event.conversationId, applicationId(FIRST));
    }

    report(harness, piStatus(FIRST, 1));
    take(harness);
    report(harness, piStatus(FIRST, 1));
    assert.deepEqual(take(harness), [], "an unchanged status writes nothing");
    report(harness, piStatus(FIRST, 1, { activeTasks: null }));
    assert.deepEqual(take(harness), ["status.change agent idle>unknown counts-unknown"]);
    report(harness, piStatus(FIRST, 1, { busy: true }));
    take(harness);
    report(harness, piStatus(FIRST, 1, { busy: null }));
    assert.deepEqual(take(harness), ["status.change agent running>unknown busy-unknown"]);
  });
});

test("a Pi reporter that disconnects, reconnects, and changes conversation says so", async () => {
  await withHarness(async (harness) => {
    await start(harness);
    report(harness, piStatus(FIRST, 1));
    take(harness);

    harness.reporter!.onDisconnect();
    const lost = harness.events.find((event) => event.event === "session.identity");
    assert.equal(lost?.previousId, applicationId(FIRST));
    assert.equal(lost?.conversationId, undefined, "a lost identity is not stated as current");
    assert.deepEqual(take(harness), [
      "session.attach disconnected disconnected",
      "session.identity unavailable disconnected",
      "status.change agent idle>unknown disconnected",
      "status.change input clear>unknown disconnected",
    ]);

    harness.reporter!.onReconnect?.();
    assert.deepEqual(take(harness), ["session.attach recovered reconnected"]);
    report(harness, piStatus(FIRST, 1));
    assert.deepEqual(take(harness), [
      "session.identity recovered recovery",
      "status.change agent unknown>idle reporter",
      "status.change input unknown>clear reporter",
    ]);

    report(harness, piStatus(SECOND, 2));
    const changed = harness.events.find((event) => event.event === "session.identity");
    assert.equal(changed?.previousId, applicationId(FIRST));
    assert.equal(changed?.conversationId, applicationId(SECOND));
    assert.deepEqual(take(harness), ["session.identity changed identity-change"]);

    // An observation of the older conversation arrives late.
    report(harness, piStatus(FIRST, 1));
    assert.deepEqual(take(harness), ["session.identity unavailable stale"]);
  });
});

test("a refresh that times out is the logged cause of an unknown status", async () => {
  await withHarness(async (harness) => {
    let answer: "complete" | "timeout" = "complete";
    harness.activity = async () => ({ status: answer }) as never;
    const id = await start(harness);
    report(harness, piStatus(FIRST, 1));
    take(harness);
    answer = "timeout";
    assert.equal(await harness.manager.refreshActivity(id), "timeout");
    assert.deepEqual(take(harness), ["status.change agent idle>unknown timeout activity-refresh"]);
  });
});

for (const backend of ["claude", "codex"] as const) {
  test(`a ${backend} session logs attachment, observed status, identity, and the loss of its observer`, async () => {
    await withHarness(async (harness) => {
      const id = await start(harness, backend);
      const observer = harness.observers[0]!;
      assert.deepEqual(take(harness), [
        "session.create started create",
        "session.start succeeded launch",
        "status.change agent starting>unknown launch",
      ]);

      assert.equal(observer.emitConversationIdentity?.(FIRST), true);
      assert.equal(observer.emitConversationIdentity?.(FIRST), true);
      assert.deepEqual(take(harness), ["session.identity accepted native-observation"]);

      observer.emit({ ...idle, pendingInput: true });
      assert.deepEqual(take(harness), [
        "session.attach connected native-observation",
        "status.change agent unknown>waiting native-observation",
        "status.change input unknown>pending native-observation",
      ]);
      observer.emit({ ...idle, pendingInput: null });
      const lost = [...harness.events];
      assert.deepEqual(take(harness), [
        "status.change agent waiting>unknown input-unknown",
        "status.change input pending>unknown native-observation",
      ]);
      for (const event of lost) {
        assert.equal(event.backend, backend);
        assert.equal(event.sessionId, applicationId(id));
        assert.equal(event.conversationId, applicationId(FIRST));
      }

      assert.equal(observer.emitConversationIdentity?.(SECOND), true);
      const changed = harness.events.find((event) => event.event === "session.identity");
      assert.equal(changed?.previousId, applicationId(FIRST));
      assert.equal(changed?.conversationId, applicationId(SECOND));
      assert.deepEqual(take(harness), ["session.identity changed identity-change"]);

      observer.emit(idle);
      take(harness);
      assert.equal(harness.manager.nativeStatusCapture(id)?.invalidate().accepted, true);
      assert.deepEqual(take(harness), [
        "session.attach disconnected observer-lost",
        "session.identity unavailable observer-lost",
        "status.change agent idle>unknown observer-lost",
        "status.change input clear>unknown observer-lost",
      ]);
    });
  });
}

test("a session holding managed work still logs the lost observer as the cause", async () => {
  let endpoint: NativeMcpToolEndpoint | undefined;
  let changed: ((run: NativeMcpLaneRunScope) => void) | undefined;
  let run: NativeMcpLaneRunScope | undefined;
  let notifiedOnAbort = 0;
  const lane: NativeMcpLaneOwner = {
    serverName: `pi_review_gate_${"0".repeat(32)}`,
    registrar: {
      registerNativeMcpSource: (instanceId, source, registered) => {
        endpoint = registered;
        return {
          bootstrap: {
            version: 1, type: "native_mcp_bootstrap", socketPath: `/synthetic/mcp/${instanceId}.sock`,
            generation: randomUUID(), instanceId, backend: source, token: randomBytes(32).toString("hex"),
          },
          release: () => undefined,
        };
      },
    },
    delegate: {
      // The real lane withdraws its census, and says so, inside the run's own abort.
      listTools: async (context) => {
        const held = context.run;
        assert.ok(held);
        run = held;
        held.signal.addEventListener("abort", () => { notifiedOnAbort += 1; changed?.(held); }, { once: true });
        return [];
      },
      callTool: async () => undefined,
    },
    activity: {
      contributionFor: (held) => held.signal.aborted ? { status: "unknown" } : { status: "known", count: 1 },
      subscribe: (listener) => { changed = listener; return () => { changed = undefined; }; },
    },
  };
  await withHarness(async (harness) => {
    const id = await start(harness, "claude");
    const observer = harness.observers[0]!;
    assert.equal(observer.emitConversationIdentity?.(FIRST), true);
    assert.equal(observer.emit(idle).accepted, true);
    await endpoint!.listTools({ signal: new AbortController().signal });
    assert.ok(run, "the lane call proves this run and holds it");
    take(harness);

    assert.equal(harness.manager.nativeStatusCapture(id)?.invalidate().accepted, true);
    assert.equal(notifiedOnAbort, 1, "the lane reported its own change during the invalidation");
    const revisions = harness.events.filter((event) => event.event === "status.change").map((event) => event.revision);
    assert.deepEqual(take(harness), [
      "session.attach disconnected observer-lost",
      "session.identity unavailable observer-lost",
      "status.change agent idle>unknown observer-lost",
      "status.change input clear>unknown observer-lost",
    ]);
    assert.deepEqual(revisions, [2, 2], "both records carry the revision of the loss itself");
  }, {
    applicationStatus: cardStatus,
    nativeMcpLane: lane,
    nativeCliLaunch: (source, request) => ({
      file: `/synthetic/bin/${source}`, args: [], env: { PATH: "" }, cwd: request.workspace,
      nativeMcp: {
        mcp: "prepared", backend: source, route: "claude-mcp-config-file",
        placement: "claude-tui", serverName: request.nativeMcp?.serverName, args: [],
        lease: { root: "/synthetic/mcp", bootstrapFile: "/synthetic/mcp/bootstrap.json", cleanup: async () => ({ removed: true }) },
      } as unknown as NativeMcpLaunchOutcome,
    }),
  });
});

test("a restored conversation is told apart from a different one", async () => {
  await withHarness(async (harness) => {
    await start(harness, "claude", { nativeResumeConversationId: FIRST });
    assert.equal(take(harness)[0], "session.create started restore");
    const observer = harness.observers[0]!;
    assert.equal(observer.emitConversationIdentity?.(SECOND), false);
    assert.equal(harness.events[0]?.level, "debug", "a refused identity may repeat, so it is debug detail");
    assert.deepEqual(take(harness), ["session.identity rejected identity-change"]);
    assert.equal(observer.emitConversationIdentity?.(FIRST), true);
    assert.deepEqual(take(harness), ["session.identity accepted restore"]);
    assert.equal(observer.emitConversationIdentity?.(null), true);
    assert.deepEqual(take(harness), ["session.identity unavailable lost"]);
  });
});

test("exits keep their code and say whether the host asked for them", async () => {
  await withHarness(async (harness) => {
    for (const [exitCode, outcome] of [[0, "succeeded"], [7, "failed"]] as const) {
      await start(harness, "codex");
      take(harness);
      harness.ptys.at(-1)!.emitExit(exitCode);
      const exit = harness.events[0]!;
      assert.equal(exit.exitCode, exitCode);
      assert.equal(exit.level, outcome === "failed" ? "error" : "info");
      assert.ok(exit.durationMs !== undefined && exit.durationMs >= 0);
      assert.deepEqual(take(harness), [`session.exit ${outcome} exit`, "status.change agent unknown>exited exit"]);
    }

    const id = await start(harness);
    take(harness);
    const stopping = harness.manager.stop(id, { confirmed: true });
    harness.ptys.at(-1)!.emitExit(0);
    assert.equal((await stopping).status, "exited");
    assert.deepEqual(take(harness), ["session.exit cancelled user", "status.change agent unknown>exited exit"]);
  });
});

test("a stop the child outlives is logged as a timeout, and its later exit as forced", async () => {
  await withHarness(async (harness) => {
    const id = await start(harness);
    take(harness);
    const pty = harness.ptys[0]!;
    pty.ignoresKill = true;
    assert.deepEqual((await harness.manager.shutdown({ graceMs: 20, killMs: 20 })).remainingIds, [id]);
    assert.ok(harness.events[0]!.durationMs! >= 20, "the logged wait is the measured one");
    assert.deepEqual(take(harness), ["session.exit timeout shutdown"]);
    pty.emitExit(9);
    assert.deepEqual(take(harness), ["session.exit aborted shutdown", "status.change agent unknown>exited exit"]);
  });
});

test("a failed terminal read is logged before the exit it causes", async () => {
  await withHarness(async (harness) => {
    await start(harness);
    take(harness);
    harness.ptys[0]!.emitError(new Error(PRIVATE));
    harness.ptys[0]!.emitExit(1);
    assert.deepEqual(take(harness), [
      "status.change agent unknown>error failed read-failed",
      "session.exit failed error",
    ]);
  });
});

test("a launch that never starts logs a closed cause", async () => {
  await withHarness(async (harness) => {
    await start(harness, "claude");
    assert.equal(harness.events[1]?.level, "error");
    assert.deepEqual(take(harness), [
      "session.create started create",
      "session.start failed conflict",
      "status.change agent starting>error conflict",
    ]);
  }, {
    applicationStatus: cardStatus,
    nativeCliLaunch: () => { throw new NativeClaudeDaemonRestoreError("interactive-session-open"); },
  });
  await withHarness(async (harness) => {
    await start(harness);
    assert.deepEqual(take(harness), [
      "session.create started create",
      "session.start failed launch",
      "status.change agent starting>error launch",
    ]);
  }, { applicationStatus: cardStatus, ptyFactory: () => { throw new Error(PRIVATE); } });
});

test("a host that shuts down during a launch logs a cancellation, not a failure", async () => {
  let release = (): void => undefined;
  const held = new Promise<never>((_resolve, reject) => { release = () => reject(new Error(PRIVATE)); });
  await withHarness(async (harness) => {
    const launch = start(harness, "codex");
    await new Promise<void>((resolve) => setImmediate(resolve));
    await harness.manager.shutdown({ graceMs: 25, killMs: 25 });
    await launch;
    release();
    assert.deepEqual(take(harness), [
      "session.create started create",
      "session.start cancelled shutdown",
      "status.change agent starting>error shutdown",
    ]);
  }, { applicationStatus: cardStatus, nativeCliLaunch: () => held });
});

test("without a classifier, or with a broken one, sessions run and lifecycle outcomes remain", async () => {
  await withHarness(async (harness) => {
    await start(harness);
    harness.ptys[0]!.emitExit(0);
    assert.deepEqual(take(harness), [
      "session.create started create",
      "session.start succeeded launch",
      "status.change agent starting>alive launch",
      "session.exit succeeded exit",
      "status.change agent alive>exited exit",
    ]);
  }, {});
  await withHarness(async (harness) => {
    const id = await start(harness);
    report(harness, piStatus(FIRST, 1, { busy: true }));
    assert.equal(harness.manager.list().find((row) => row.id === id)?.busy, true);
    harness.ptys[0]!.emitExit(0);
    assert.deepEqual(take(harness), [
      "session.create started create",
      "session.start succeeded launch",
      "session.attach connected reporter",
      "session.identity accepted reporter",
      "session.exit succeeded exit",
    ]);
  }, { applicationStatus: () => { throw new Error(PRIVATE); } });
});

test("terminal output is never classified and no private text or raw id is logged", async () => {
  let reads = 0;
  await withHarness(async (harness) => {
    const id = await start(harness);
    report(harness, piStatus(FIRST, 1));
    const before = reads;
    for (let line = 0; line < 50; line += 1) harness.ptys[0]!.emitData(`${PRIVATE} ${line}\r\n`);
    await harness.manager.surface(id)?.flush();
    assert.equal(reads, before, "output alone never reads the row's status");

    harness.reporter!.onDisconnect();
    harness.ptys[0]!.emitExit(3);
    assert.ok(harness.events.length > 8);
    const log = JSON.stringify(harness.events);
    for (const secret of [PRIVATE, harness.root, harness.workspace, id, FIRST]) {
      assert.equal(log.includes(JSON.stringify(secret).slice(1, -1)), false, `the log must not contain ${secret}`);
    }
  }, { applicationStatus: (view) => { reads += 1; return cardStatus(view); } });
});
