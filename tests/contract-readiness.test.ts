import assert from "node:assert/strict";
import test from "node:test";

import type { NativeInstanceView } from "../src/session-host/instances";
import {
  RowReplacementReadinessOwner,
  rowReplacementReadiness,
  type RowReplacementReadinessHost,
  type RowReplacementReadinessRequest,
} from "../src/session-host/row-replacement-readiness";

function replacementView(
  id: string,
  overrides: Partial<NativeInstanceView> = {},
): NativeInstanceView {
  return {
    id,
    label: "replacement",
    workspace: "/workspace",
    agentDir: "/agent",
    lifecycle: "alive",
    hasLiveProcess: true,
    busy: null,
    pendingInput: null,
    inputSurface: false,
    activity: [],
    nativeSession: { sessionId: "conversation", epoch: 1, name: "Native" },
    ...overrides,
  };
}

function pendingView(id: string): NativeInstanceView {
  return replacementView(id, { nativeSession: null });
}

function readyView(id: string, sessionId = "conversation"): NativeInstanceView {
  return replacementView(id, {
    nativeSession: { sessionId, epoch: 1, name: `Native ${sessionId}` },
  });
}

interface NativeProof {
  readonly proved: boolean;
  readonly conversationId?: string;
}

/** A live row/proof source; the owner never receives a row snapshot to cache. */
class Fixture {
  readonly rows = new Map<string, NativeInstanceView>();
  readonly proofs = new Map<string, NativeProof>();
  readonly host: RowReplacementReadinessHost;
  readonly owner: RowReplacementReadinessOwner;
  shutdown = false;
  reads = 0;

  constructor(deadlineMs = 1_000) {
    this.host = {
      manager: {
        hasProvedNativeConversation: (id) => this.proofs.get(id)?.proved === true,
        readNativeConversationIdentity: (id) => {
          const conversationId = this.proofs.get(id)?.conversationId;
          return conversationId === undefined ? undefined : { conversationId };
        },
      },
      readRow: (id) => {
        this.reads += 1;
        return this.rows.get(id);
      },
    };
    this.owner = new RowReplacementReadinessOwner({
      host: this.host,
      shutdownRequested: () => this.shutdown,
      deadlineMs,
    });
  }
}

function piRequest(id: string, expectedSessionId?: string): RowReplacementReadinessRequest {
  return {
    id,
    backend: "pi",
    ...(expectedSessionId === undefined ? {} : { expectedSessionId }),
  };
}

test("Pi readiness requires a live row and an exact valid current identity", () => {
  assert.equal(rowReplacementReadiness(readyView("row"), "conversation"), "ready");
  assert.equal(rowReplacementReadiness(readyView("row"), undefined), "ready");
  assert.equal(rowReplacementReadiness(readyView("row"), "different"), "failed");
  assert.equal(rowReplacementReadiness(pendingView("row"), "conversation"), "pending");
  assert.equal(rowReplacementReadiness(undefined, "conversation"), "failed");
  assert.equal(rowReplacementReadiness(replacementView("row", {
    lifecycle: "starting",
    hasLiveProcess: false,
    nativeSession: null,
  }), "conversation"), "pending");
  assert.equal(rowReplacementReadiness(replacementView("row", {
    lifecycle: "exited",
    hasLiveProcess: false,
  }), "conversation"), "failed");
  assert.equal(rowReplacementReadiness(replacementView("row", {
    lifecycle: "error",
    hasLiveProcess: false,
  }), "conversation"), "failed");
});

test("slot readiness uses the captured manager and propagates a failed final listing", async (t) => {
  const fixture = new Fixture();
  t.after(() => fixture.owner.settle("failed"));
  const request = piRequest("ready", "conversation");
  let reads = 0;
  const manager = {
    list() {
      if (++reads === 1) return [readyView("ready")];
      throw new Error("listing failed");
    },
  };
  assert.equal(await fixture.owner.wait(request, manager), "ready");
  assert.throws(() => fixture.owner.read(request, manager), /listing failed/);
  assert.equal(reads, 2);
});

test("an immediate wait settles from the live row and contains a throwing metadata read", async (t) => {
  const fixture = new Fixture();
  t.after(() => fixture.owner.settle("failed"));
  fixture.rows.set("ready", readyView("ready"));
  assert.equal(await fixture.owner.wait(piRequest("ready", "conversation")), "ready");

  const throwing = pendingView("throwing");
  Object.defineProperty(throwing, "nativeSession", {
    enumerable: true,
    get: () => { throw new Error("synthetic metadata failure"); },
  });
  fixture.rows.set("throwing", throwing);
  assert.equal(await fixture.owner.wait(piRequest("throwing")), "failed");
});

test("change events wake only their own id and revalidate a changed identity", async (t) => {
  const fixture = new Fixture();
  t.after(() => fixture.owner.settle("failed"));
  fixture.rows.set("first", pendingView("first"));
  fixture.rows.set("second", pendingView("second"));
  const first = fixture.owner.wait(piRequest("first", "first-expected"));
  const second = fixture.owner.wait(piRequest("second", "second-expected"));
  let secondSettled = false;
  void second.then(() => { secondSettled = true; });

  fixture.rows.set("first", readyView("first", "different"));
  fixture.owner.changed("first");
  assert.equal(await first, "failed", "a different current identity is not readiness");
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(secondSettled, false, "one row's event does not settle another row");

  fixture.rows.set("second", readyView("second", "second-expected"));
  fixture.owner.changed("second");
  assert.equal(await second, "ready");
});

test("registration precedes the initial read so synchronous reentrant readiness is not lost", async (t) => {
  const fixture = new Fixture(20);
  t.after(() => fixture.owner.settle("failed"));
  fixture.rows.set("row", pendingView("row"));
  let firstRead = true;
  fixture.host.readRow = (id) => {
    if (!firstRead) return fixture.rows.get(id);
    firstRead = false;
    const before = pendingView(id);
    fixture.rows.set(id, readyView(id, "expected"));
    fixture.owner.changed(id);
    // Return the old pending snapshot after the nested change. The registered
    // waiter must still observe the nested ready read and settle successfully.
    return before;
  };

  assert.equal(await fixture.owner.wait(piRequest("row", "expected")), "ready");
});

test("shutdown settlement is final and a wait registered after shutdown does not read", async (t) => {
  const fixture = new Fixture();
  t.after(() => fixture.owner.settle("failed"));
  fixture.rows.set("row", pendingView("row"));
  const request = piRequest("row");
  const pending = fixture.owner.wait(request);
  fixture.shutdown = true;
  fixture.owner.settle("failed");
  assert.equal(await pending, "failed");

  const reads = fixture.reads;
  assert.equal(await fixture.owner.wait(request), "failed");
  assert.equal(fixture.reads, reads, "shutdown is checked before the initial read or timer");

  fixture.rows.set("row", readyView("row"));
  fixture.owner.changed("row");
  assert.equal(fixture.reads, reads, "a settled waiter is no longer subscribed");
});

test("a synchronous shutdown during a read wins over the read's ready result", async (t) => {
  const fixture = new Fixture();
  t.after(() => fixture.owner.settle("failed"));
  fixture.host.readRow = () => {
    fixture.shutdown = true;
    fixture.owner.settle("failed");
    return readyView("row");
  };
  assert.equal(await fixture.owner.wait(piRequest("row")), "failed");
});

test("the deadline fails a pending wait and late changes cannot revive it", async (t) => {
  const fixture = new Fixture(0);
  t.after(() => fixture.owner.settle("failed"));
  fixture.rows.set("row", pendingView("row"));
  const result = fixture.owner.wait(piRequest("row"));
  assert.equal(await result, "failed");
  const reads = fixture.reads;
  fixture.rows.set("row", readyView("row"));
  fixture.owner.changed("row");
  assert.equal(fixture.reads, reads);
  assert.equal(await result, "failed");
});

test("native CLI readiness uses its own exact proof instead of the Pi nativeSession field", async (t) => {
  const fixture = new Fixture();
  t.after(() => fixture.owner.settle("failed"));
  const request: RowReplacementReadinessRequest = {
    id: "native",
    backend: "codex",
    expectedConversationId: "expected-native",
  };
  fixture.rows.set("native", replacementView("native", {
    backend: "codex",
    nativeSession: { sessionId: "pi-looking-value", epoch: 1, name: "Not proof" },
  }));
  const pending = fixture.owner.wait(request);
  let settled = false;
  void pending.then(() => { settled = true; });

  fixture.proofs.set("native", { proved: true, conversationId: "different-native" });
  fixture.owner.changed("native");
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(settled, false, "a different proved native identity remains pending");

  fixture.proofs.set("native", { proved: true, conversationId: "expected-native" });
  fixture.owner.changed("native");
  assert.equal(await pending, "ready");
});
