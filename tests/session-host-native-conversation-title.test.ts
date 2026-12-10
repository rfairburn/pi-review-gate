/**
 * Focused component coverage for the EPHEMERAL provider conversation TITLE lane in
 * `InstanceManager` (issue #690).
 *
 * EVIDENCE SCOPE: synthetic PTYs, an injected test launch provider, a synthetic
 * registrar shaped like the broker's `registerNativeHookSource`, and a synthetic
 * observer that only calls the owner-private channels it was handed. Nothing here
 * runs a real Claude or Codex binary, reads provider state, or proves that a real
 * provider emits any particular title field; the provider-side semantics are pinned
 * in the Claude acquisition, Codex RPC, Codex status, and owned-status suites. What
 * this file pins is the manager's side of the settled contract: attribution,
 * ephemerality, and bounded display of an exact provider title without persistence.
 */

import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  InstanceManager,
  type CreateInstanceOptions,
  type InstancePty,
  type InstanceSpawnDescriptor,
  type InstanceStatusHandlers,
  type InstanceStatusRegistration,
  type NativeCliLaunchDescriptor,
  type NativeCliLaunchRequest,
  type NativeHookSourceRegistrar,
  type NativeStatusObserver,
  type NativeStatusObserverContext,
  type StatusRegistrar,
} from "../src/session-host/instances";
import type { NativeCliBackend } from "../src/session-host/session-backend";
import { MAX_NATIVE_SESSION_NAME_LENGTH, MAX_SESSION_SPAWN_TITLE_BYTES } from "../src/session-host/protocol";
import type { NativeHookSourceHandlers } from "../src/session-host/broker";

const UUID_B = "1d6f2b9e-3c4a-4e5f-9a0b-1c2d3e4f5a6b";
const UUID_C = "8e7d6c5b-4a39-4281-b7c6-d5e4f3a2b1c0";
const TITLE = "Investigate the flaky census";

class SpyPty implements InstancePty {
  static #nextPid = 960_000;
  readonly pid: number;
  cols: number;
  rows: number;
  exited = false;
  readonly #exitListeners: ((event: { exitCode: number; signal?: number }) => void)[] = [];

  constructor(descriptor: InstanceSpawnDescriptor) {
    this.pid = SpyPty.#nextPid += 1;
    this.cols = descriptor.cols;
    this.rows = descriptor.rows;
  }

  onData(_listener: (data: string) => void): { dispose(): void } { return { dispose: () => undefined }; }
  onExit(listener: (event: { exitCode: number; signal?: number }) => void): { dispose(): void } {
    this.#exitListeners.push(listener);
    return { dispose: () => undefined };
  }
  on(_eventName: "error", _listener: (error: Error) => void): void { /* unused */ }
  removeListener(_eventName: "error", _listener: (error: Error) => void): void { /* unused */ }
  write(_data: string | Buffer): void { /* unused */ }
  resize(_cols: number, _rows: number): void { /* unused */ }
  pause(): void { /* unused */ }
  resume(): void { /* unused */ }
  kill(signal?: string): void {
    if (!this.exited && (signal ?? "SIGHUP") === "SIGTERM") this.emitExit(15);
  }
  emitExit(exitCode: number): void {
    if (this.exited) return;
    this.exited = true;
    for (const listener of [...this.#exitListeners]) listener({ exitCode });
  }
}

class RecordingPiRegistrar implements StatusRegistrar {
  register(instanceId: string, _handlers: InstanceStatusHandlers): InstanceStatusRegistration {
    return {
      bootstrap: {
        version: 1,
        socketPath: `/synthetic/pi/${instanceId}.sock`,
        token: randomBytes(32).toString("hex"),
        instanceId,
        generation: randomUUID(),
      },
      release: () => undefined,
    };
  }
}

class SpyObserver implements NativeStatusObserver {
  preactivationIdentity: boolean | undefined;
  preactivationTitle: boolean | undefined;
  constructor(readonly context: NativeStatusObserverContext) {}
  acceptHook(): void { /* unused */ }
  acceptFailure(): void { /* unused */ }
  dispose(): void { /* unused */ }
  identity(value: string | null): boolean {
    const emit = this.context.emitConversationIdentity;
    assert.ok(emit, "the production manager always supplies the identity channel");
    return emit(value);
  }
  title(conversationId: string, title: string | null): boolean {
    const emit = this.context.emitConversationTitle;
    assert.ok(emit, "the production manager always supplies the title channel");
    return emit(conversationId, title);
  }
}

interface Harness {
  root: string;
  workspace: string;
  manager: InstanceManager;
  observers: SpyObserver[];
  spawned: SpyPty[];
  providerCalls: NativeCliLaunchRequest[];
  changes: string[];
}

function makeHarness(label: string): Harness {
  const root = realpathSync(mkdtempSync(join(tmpdir(), `prg-native-title-${label}-`)));
  const packageRoot = join(root, "package");
  mkdirSync(join(packageRoot, "dist", "src", "session-host"), { recursive: true });
  writeFileSync(join(packageRoot, "dist", "src", "index.js"), "// Synthetic fixture; never executed.\n", "utf8");
  writeFileSync(join(packageRoot, "dist", "src", "session-host", "reporter.js"), "// Synthetic fixture.\n", "utf8");
  writeFileSync(join(packageRoot, "dist", "src", "session-host", "bootstrap-preload.js"), "// Synthetic fixture.\n", "utf8");
  const piExecutable = join(root, "bin", "mock-pi");
  mkdirSync(join(piExecutable, ".."), { recursive: true });
  writeFileSync(piExecutable, "#!/usr/bin/env node\n// Synthetic inert fixture.\n", "utf8");
  chmodSync(piExecutable, 0o755);
  const home = join(root, "home");
  const agentDir = join(root, "agent");
  const workspace = join(root, "workspace");
  for (const dir of [home, agentDir, workspace]) mkdirSync(dir, { recursive: true });

  const observers: SpyObserver[] = [];
  const spawned: SpyPty[] = [];
  const providerCalls: NativeCliLaunchRequest[] = [];
  const changes: string[] = [];
  const handlers = new Map<string, NativeHookSourceHandlers>();

  const manager = new InstanceManager({
    packageRoot,
    piExecutable,
    statusRegistrar: new RecordingPiRegistrar(),
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, PI_CODING_AGENT_DIR: agentDir },
    args: [],
    onChange: (id) => changes.push(id),
    nativeCliLaunch: (backend: NativeCliBackend, request): NativeCliLaunchDescriptor => {
      providerCalls.push({ ...request, env: {} });
      return {
        file: `/synthetic/bin/${backend}`,
        args: ["--interactive"],
        env: { PATH: "/synthetic/bin", HOME: home },
        cwd: request.workspace,
      };
    },
    nativeHookRegistrar: {
      registerNativeHookSource: (instanceId, backend, sourceHandlers) => {
        handlers.set(instanceId, sourceHandlers);
        return {
          bootstrap: {
            version: 1,
            socketPath: `/synthetic/native/${instanceId}.sock`,
            generation: randomUUID(),
            instanceId,
            backend,
            token: randomBytes(32).toString("hex"),
          },
          release: () => {
            handlers.delete(instanceId);
          },
        };
      },
    } satisfies NativeHookSourceRegistrar,
    nativeStatusObserverFactory: (context: NativeStatusObserverContext) => {
      const observer = new SpyObserver(context);
      // Before the run's capture exists, neither private channel claims anything.
      observer.preactivationIdentity = context.emitConversationIdentity?.(UUID_B);
      observer.preactivationTitle = context.emitConversationTitle?.(UUID_B, TITLE);
      observers.push(observer);
      return observer;
    },
    ptyFactory: (descriptor) => {
      const pty = new SpyPty(descriptor);
      spawned.push(pty);
      return pty;
    },
  });
  return { root, workspace, manager, observers, spawned, providerCalls, changes };
}

async function withHarness(label: string, body: (harness: Harness) => Promise<void>): Promise<void> {
  const harness = makeHarness(label);
  try {
    await body(harness);
  } finally {
    await harness.manager.dispose();
    rmSync(harness.root, { recursive: true, force: true });
  }
}

function lastObserver(harness: Harness): SpyObserver {
  const observer = harness.observers.at(-1);
  assert.ok(observer);
  return observer;
}

function labelOf(harness: Harness, id: string): string | undefined {
  return harness.manager.list().find((row) => row.id === id)?.label;
}

function changesFor(harness: Harness, id: string): number {
  return harness.changes.filter((changed) => changed === id).length;
}

/** Prove the row's conversation, then offer it its provider title. */
function adopt(observer: SpyObserver, conversationId = UUID_B, title = TITLE): boolean {
  assert.equal(observer.identity(conversationId), true);
  return observer.title(conversationId, title);
}

test("a proved provider title becomes the row's one published label, and never a new field", async () => {
  await withHarness("acquire", async (harness) => {
    const id = await harness.manager.create({ workspace: harness.workspace, backend: "claude" } as CreateInstanceOptions);
    const observer = lastObserver(harness);
    assert.equal(observer.preactivationIdentity, false, "a preactivation identity claims nothing");
    assert.equal(observer.preactivationTitle, false, "a preactivation title claims nothing");
    assert.equal(labelOf(harness, id), "Claude", "the provider label stands until the provider speaks");

    const before = changesFor(harness, id);
    assert.equal(observer.identity(UUID_B), true, "the identity publishes its own change");
    assert.equal(changesFor(harness, id), before + 1);
    assert.equal(observer.title(UUID_B, TITLE), true, "the title publishes its own change");
    assert.equal(labelOf(harness, id), TITLE, "the automatic title is the row's effective label");
    assert.equal(changesFor(harness, id), before + 2, "the ordinary change path publishes it");

    // A repeat is accepted but changes nothing; a rename updates the row.
    assert.equal(observer.title(UUID_B, TITLE), true);
    assert.equal(changesFor(harness, id), before + 2, "an unchanged title publishes nothing");
    assert.equal(observer.title(UUID_B, "Investigate the flaky census, take two"), true);
    assert.equal(labelOf(harness, id), "Investigate the flaky census, take two");

    // Nothing new is published: the view's field set is exactly what it was, and the
    // title is only ever in the ONE label field.
    const view = harness.manager.list().find((row) => row.id === id)!;
    assert.equal(Object.hasOwn(view, "nativeTitle"), false);
    assert.equal(Object.hasOwn(view, "conversationTitle"), false);
    assert.equal(Object.hasOwn(view, "caption"), false);
    assert.equal(view.nativeSession, null, "a provider title never becomes a Pi native tuple");
    assert.equal(JSON.stringify(harness.manager.nativeStatusCapture(id)).includes(TITLE), false,
      "a title never rides a status capture");

    // An explicit withdrawal returns the row to the provider default.
    assert.equal(observer.title(UUID_B, null), true);
    assert.equal(labelOf(harness, id), "Claude");
    assert.equal(observer.title(UUID_B, null), false, "nothing is held to withdraw");
  });
});

test("a Claude title equal to the provider label still notifies the owner and is readable as verified", async () => {
  await withHarness("claude-label-title", async (harness) => {
    const id = await harness.manager.create({ workspace: harness.workspace, backend: "claude" } as CreateInstanceOptions);
    const observer = lastObserver(harness);
    assert.equal(observer.identity(UUID_B), true);
    assert.equal(harness.manager.readVerifiedClaudeTitle(id), undefined, "no title is held before one is verified");
    const before = changesFor(harness, id);
    // The published label does not move, but the owner's private fallback must learn
    // that a fresh verified title now exists, with no unrelated update to carry it.
    assert.equal(observer.title(UUID_B, "Claude"), true);
    assert.equal(labelOf(harness, id), "Claude");
    assert.equal(changesFor(harness, id), before + 1, "first acquisition notifies even with an unchanged label");
    assert.deepEqual(harness.manager.readVerifiedClaudeTitle(id), { conversationId: UUID_B, label: "Claude" });
    assert.equal(observer.title(UUID_B, "Claude"), true);
    assert.equal(changesFor(harness, id), before + 1, "an unchanged repeat still publishes nothing");
    assert.equal(observer.title(UUID_B, null), true);
    assert.equal(changesFor(harness, id), before + 2, "losing the held title notifies the owner too");
    assert.equal(harness.manager.readVerifiedClaudeTitle(id), undefined);
    // A real title is readable only for the exact proved conversation, as its bounded label.
    assert.equal(observer.title(UUID_B, TITLE), true);
    assert.deepEqual(harness.manager.readVerifiedClaudeTitle(id), { conversationId: UUID_B, label: TITLE });
    assert.equal(observer.identity(UUID_C), true);
    assert.equal(harness.manager.readVerifiedClaudeTitle(id), undefined, "a rebind leaves no verified title");
  });
});

test("a Codex row never exposes a verified Claude title", async () => {
  await withHarness("codex-no-claude-title", async (harness) => {
    const id = await harness.manager.create({ workspace: harness.workspace, backend: "codex" } as CreateInstanceOptions);
    const observer = lastObserver(harness);
    adopt(observer);
    assert.equal(labelOf(harness, id), TITLE);
    assert.equal(harness.manager.readVerifiedClaudeTitle(id), undefined);
  });
});

test("attribution: a title belongs only to this row's current proved conversation", async () => {
  await withHarness("attribution", async (harness) => {
    const first = await harness.manager.create({ workspace: harness.workspace, backend: "codex", nativeCliTarget: "codex-work" } as CreateInstanceOptions);
    const firstObserver = lastObserver(harness);
    const second = await harness.manager.create({ workspace: harness.workspace, backend: "claude" } as CreateInstanceOptions);
    const secondObserver = lastObserver(harness);

    // No proved conversation yet: a title claims nothing at all.
    assert.equal(secondObserver.title(UUID_B, TITLE), false, "an unproved conversation cannot carry a title");
    assert.equal(labelOf(harness, second), "Claude");

    assert.equal(firstObserver.identity(UUID_B), true);
    assert.equal(firstObserver.title(UUID_B, TITLE), true);
    assert.equal(labelOf(harness, first), TITLE);
    assert.equal(labelOf(harness, second), "Claude", "one row's title never touches another row");

    // A title for a conversation this row does not have is refused.
    assert.equal(firstObserver.title(UUID_C, "Someone else's conversation"), false);
    assert.equal(labelOf(harness, first), TITLE);

    // A genuine rebind withdraws the previous conversation's title, and only the new
    // conversation's own title can name the row again.
    assert.equal(firstObserver.identity(UUID_C), true);
    assert.equal(labelOf(harness, first), "Codex", "the retired conversation's title is gone, not carried over");
    assert.equal(firstObserver.title(UUID_C, "Now it is this conversation"), true);
    assert.equal(labelOf(harness, first), "Now it is this conversation");

    // An explicit live identity loss clears the title the same way.
    assert.equal(firstObserver.identity(null), true);
    assert.equal(labelOf(harness, first), "Codex");
    assert.equal(firstObserver.title(UUID_C, "Stale after loss"), false, "no live proof, no title");
  });
});

test("staleness: a retired generation, a stopped run, or an exited row cannot write or clear a title", async () => {
  await withHarness("staleness", async (harness) => {
    const live = await harness.manager.create({ workspace: harness.workspace, backend: "claude" } as CreateInstanceOptions);
    const liveObserver = lastObserver(harness);
    adopt(liveObserver);
    assert.equal(labelOf(harness, live), TITLE);

    // Accepted invalidation loses the generation: its last title is withdrawn, and
    // its later callbacks claim nothing.
    const capture = harness.manager.nativeStatusCapture(live);
    assert.ok(capture);
    assert.equal(capture.invalidate().accepted, true);
    assert.equal(labelOf(harness, live), "Claude", "a lost generation cannot keep naming the row");
    assert.equal(liveObserver.title(UUID_B, "From a retired generation"), false);
    assert.equal(liveObserver.title(UUID_B, null), false, "a retired generation cannot withdraw either");
    assert.equal(labelOf(harness, live), "Claude");

    // A confirmed stop retires the run: no title can arrive afterwards.
    const stopped = await harness.manager.create({ workspace: harness.workspace, backend: "codex" } as CreateInstanceOptions);
    const stoppedObserver = lastObserver(harness);
    adopt(stoppedObserver);
    assert.equal(labelOf(harness, stopped), TITLE);
    const result = await harness.manager.stop(stopped, { confirmed: true });
    assert.equal(result.status, "exited");
    assert.equal(stoppedObserver.title(UUID_B, "After the stop"), false);
    assert.equal(stoppedObserver.title(UUID_B, null), false);

    // An exited row answers with what it has; nothing new is written to it.
    const exited = await harness.manager.create({ workspace: harness.workspace, backend: "claude" } as CreateInstanceOptions);
    const exitedObserver = lastObserver(harness);
    adopt(exitedObserver);
    harness.spawned.at(-1)!.emitExit(0);
    assert.equal(exitedObserver.title(UUID_B, "After the exit"), false);
  });
});

test("neither native provider adopts a configured label; Pi label behavior is unchanged", async () => {
  await withHarness("provider-only", async (harness) => {
    for (const [backend, fallback] of [["claude", "Claude"], ["codex", "Codex"]] as const) {
      const id = await harness.manager.create({ workspace: harness.workspace, backend, label: "Old host label" });
      const observer = lastObserver(harness);
      assert.equal(labelOf(harness, id), fallback);
      assert.deepEqual(harness.manager.readNativeConversationIdentity(id), { targetId: backend });
      assert.equal(adopt(observer), true);
      assert.equal(labelOf(harness, id), TITLE);
      assert.equal(observer.title(UUID_B, "Renamed by the provider"), true);
      assert.equal(labelOf(harness, id), "Renamed by the provider");
      assert.equal(observer.title(UUID_B, null), true);
      assert.equal(labelOf(harness, id), fallback, "no old host-label fallback");
    }
    const pi = await harness.manager.create({ workspace: harness.workspace, label: "Pi label" });
    assert.equal(labelOf(harness, pi), "Pi label");
    assert.equal(harness.manager.readNativeConversationIdentity(pi), undefined);
  });
});

test("validation: an unusable automatic title is refused whole, never clipped, and never reaches a Pi row", async () => {
  await withHarness("validation", async (harness) => {
    const id = await harness.manager.create({ workspace: harness.workspace, backend: "claude" } as CreateInstanceOptions);
    const observer = lastObserver(harness);
    assert.equal(observer.identity(UUID_B), true);

    for (const unusable of ["", "   ", " padded ", "two\nlines", "a\ttab", `nul\u0000`,
      "x".repeat(MAX_SESSION_SPAWN_TITLE_BYTES + 1)]) {
      assert.equal(observer.title(UUID_B, unusable), false, `${JSON.stringify(unusable.slice(0, 12))}… is refused`);
      assert.equal(labelOf(harness, id), "Claude", `nothing was written by ${JSON.stringify(unusable.slice(0, 12))}…`);
    }
    assert.equal(observer.title(UUID_B, TITLE), true);
    assert.equal(labelOf(harness, id), TITLE);

    // A malformed conversation id is refused the same way.
    assert.equal(observer.title("latest", "Foreign"), false);
    assert.equal(observer.title(`${UUID_B}x`, "Foreign"), false);

    const pi = await harness.manager.create({ workspace: harness.workspace } as CreateInstanceOptions);
    assert.equal(harness.manager.readNativeConversationIdentity(pi), undefined,
      "a Pi row has no native identity, and so no title subject either");
    assert.equal(harness.manager.list().find((row) => row.id === pi)?.label, "(session starting)");
  });
});

test("a provider title uses its own byte ceiling; only the published label is clipped", async () => {
  await withHarness("bounds", async (harness) => {
    const id = await harness.manager.create({ workspace: harness.workspace, backend: "claude" } as CreateInstanceOptions);
    const observer = lastObserver(harness);
    assert.equal(observer.identity(UUID_B), true);
    const long = "y".repeat(MAX_SESSION_SPAWN_TITLE_BYTES);
    const bounded = `${"y".repeat(MAX_NATIVE_SESSION_NAME_LENGTH - 1)}…`;
    assert.equal(observer.title(UUID_B, long), true);
    assert.equal(labelOf(harness, id), bounded);
    assert.equal(observer.title(UUID_B, `${long}y`), false);
    assert.equal(labelOf(harness, id), bounded, "a refused provider title changes nothing");
    const before = changesFor(harness, id);
    assert.equal(observer.title(UUID_B, `${long.slice(1)}z`), true, "the full provider observation still updates");
    assert.equal(changesFor(harness, id), before, "no redundant notice when the display projection is unchanged");

    // Non-ASCII is measured the same way the published label measures it: code points,
    // not UTF-16 units, so a title with astral and accented text is not refused for nothing.
    const glyph = String.fromCodePoint(0x1f524); // one code point, two UTF-16 units
    const accented = String.fromCodePoint(0xe9);
    const emoji = `${glyph} ${accented.repeat(MAX_NATIVE_SESSION_NAME_LENGTH - 3)}${glyph}`;
    assert.equal(Array.from(emoji).length, MAX_NATIVE_SESSION_NAME_LENGTH, "exactly the bound in code points");
    assert.ok(emoji.length > MAX_NATIVE_SESSION_NAME_LENGTH, "while its UTF-16 length is already over it");
    assert.equal(observer.title(UUID_B, emoji), true);
    assert.equal(labelOf(harness, id), emoji);
  });
});

test("ephemerality: an automatic title never reaches the restart identity or any persisted field", async () => {
  await withHarness("ephemeral", async (harness) => {
    const id = await harness.manager.create({ workspace: harness.workspace, backend: "claude", nativeCliTarget: "claude-a" } as CreateInstanceOptions);
    const observer = lastObserver(harness);
    adopt(observer);
    assert.equal(labelOf(harness, id), TITLE);

    // The only owner read is the restart identity, and it carries no title.
    const restart = harness.manager.readNativeConversationIdentity(id);
    assert.deepEqual(restart, { targetId: "claude-a", conversationId: UUID_B });
    assert.equal(JSON.stringify(restart).includes(TITLE), false);

    // Exit keeps the last presentation on the now-finished row, but the title
    // is not part of its restart identity and can no longer be changed.
    harness.spawned.at(-1)!.emitExit(0);
    assert.equal(harness.manager.readNativeConversationIdentity(id)?.conversationId, UUID_B);
    assert.equal(observer.title(UUID_B, "After the exit"), false);
    assert.doesNotMatch(JSON.stringify(harness.manager.list()), /nativeTitle|conversationTitle|autoTitle/);
  });
});

/**
 * #953 temporary startup diagnostic: the owner's own title facts on one traced row.
 * This pins what the real manager states during `create` itself — that the launch
 * armed no managed title route — and then the real decisions of its title fence:
 * refused before the run's capture exists, accepted for the proved conversation,
 * refused for a foreign one, and a withdrawal stated ONLY where a title the row
 * actually held is removed, so an unchanged "still no title" callback states
 * nothing. And a code is a code: never a title, a conversation id, or a path. The
 * row's own label behavior asserted here is the unchanged production behavior.
 */
test("the startup title trace states each decision with a fixed code and never the title", async () => {
  await withHarness("title-trace", async (harness) => {
    const events: [string, string][] = [];
    const allEvents: [string, string][] = [];
    const titleCodes = new Set<string>();
    const id = await harness.manager.create({
      workspace: harness.workspace,
      backend: "claude",
      claudeRestoreTrace: (stage, code) => {
        events.push([stage, code]);
        allEvents.push([stage, code]);
        if (stage === "title") titleCodes.add(code);
      },
    } as CreateInstanceOptions);
    const observer = lastObserver(harness);
    assert.equal(harness.manager.hasProvedNativeConversation?.(id), false,
      "nothing is proved yet, so every code below came from create itself");
    assert.deepEqual(events, [["title", "rejected"], ["title", "status-line-unarmed"]],
      "create states the refused pre-capture observation and that this launch armed no title route");
    events.length = 0;

    assert.equal(adopt(observer), true);
    assert.equal(labelOf(harness, id), TITLE);
    assert.deepEqual(events, [["resume-proof", "proved"], ["title", "accepted"]],
      "the proved conversation's title is stated as taken, right on the same row's proof");
    events.length = 0;

    assert.equal(observer.title(UUID_C, "Someone else's conversation"), false);
    assert.equal(observer.title(UUID_B, null), true);
    assert.equal(labelOf(harness, id), "Claude", "the withdrawal returns the provider label");
    assert.deepEqual(events, [["title", "rejected"], ["title", "title-withdrawn"]],
      "a foreign conversation's title is refused, and only the removal of a HELD title is stated");
    // An unchanged "still no title" callback after the withdrawal states nothing at all:
    // the row already has no title, so there is no decision to record.
    events.length = 0;
    assert.equal(observer.title(UUID_B, null), false, "nothing is held to withdraw");
    assert.deepEqual(events, [], "a callback that changes no title states no owner decision");

    assert.deepEqual([...titleCodes].sort(),
      ["accepted", "rejected", "status-line-unarmed", "title-withdrawn"],
      "the title stage emits only its fixed codes");
    const logged = JSON.stringify(allEvents);
    for (const secret of [TITLE, UUID_B, UUID_C, harness.workspace, harness.root]) {
      assert.ok(!logged.includes(secret), "no title text, conversation id, or path is ever a code");
    }
  });
});
