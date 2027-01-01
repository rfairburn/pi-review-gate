/**
 * Owner tests for the optional exchanges that ride one roster channel (#796).
 *
 * The exchange cases drive the Review-settings or the Saved owner alone, with a
 * scripted authority and send slot, so every callback can revoke, resubscribe, or
 * reenter at the exact point under test. The binding cases drive the real host over a
 * channel whose writes settle one at a time, which pins the order every frame
 * family gets on the one shared slot. Nothing here waits on a clock, and no
 * socket, process, or file is touched.
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test, { type TestContext } from "node:test";
import type { NativeInstanceView } from "../src/session-host/instances";
import type { PeerByteChannel, PeerChannelClose } from "../src/session-host/network/channel";
import {
  REVIEW_SETTINGS_EMPTY_SHA256,
  type OwnerReviewSettingsFacts,
  type OwnerReviewSettingsGuard,
  type OwnerReviewSettingsRequest,
  type ReviewSettingsOperation,
} from "../src/session-host/network/peer-review-settings";
import type {
  OwnerSavedAuthorizationGuard,
  OwnerSavedCatalogView,
  OwnerSavedEntry,
} from "../src/session-host/network/peer-saved";
import { createRosterBridgeHost } from "../src/session-host/network/roster-bridge-host";
import {
  OwnerReviewSettingsExchange,
  captureReviewSettingsProviders,
} from "../src/session-host/network/roster-bridge-host-review-settings";
import type { RosterExchangeAuthority, RosterExchangeSlot } from "../src/session-host/network/roster-bridge-host-exchange";
import { OwnerSavedExchange, captureSavedProviders } from "../src/session-host/network/roster-bridge-host-saved";
import {
  ROSTER_BRIDGE_MAJOR,
  ROSTER_BRIDGE_MINOR,
  ROSTER_BRIDGE_REQUIRED_CAPABILITY,
  ROSTER_BRIDGE_REVIEW_SETTINGS_CAPABILITY,
  ROSTER_BRIDGE_SAVED_CAPABILITY,
  ROSTER_BRIDGE_SERVICE,
  decodeRosterBridgeFrame,
  encodeRosterBridgeFrame,
  resolveRosterBridgeBounds,
  type RosterBridgeBounds,
  type RosterBridgeFrame,
  type RosterBridgeReviewSettingsBeginFrame,
  type RosterBridgeReviewSettingsChunkFrame,
  type RosterBridgeReviewSettingsEndFrame,
  type RosterBridgeSavedRequestFrame,
} from "../src/session-host/network/roster-bridge-protocol";

const RUN = "run-1";
const PEER = Object.freeze({ keyId: "viewer-key", fingerprint: "synthetic-viewer" });
const json = (value: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(value));
const SETTINGS = json({ a: 1 });
/** Two 16 KiB-bounded fragments, so its transfer is begin, chunk, chunk, end. */
const LARGE = json({ catalog: "c".repeat(20 * 1024) });
const PAYLOAD_TYPES = [
  "review_settings_payload_begin",
  "review_settings_payload_chunk",
  "review_settings_payload_chunk",
  "review_settings_payload_end",
];

/** Let every already queued continuation run; no time passes. */
const settleMicrotasks = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

function begin(
  sequence: number,
  operation: ReviewSettingsOperation = "load",
  overrides: Partial<RosterBridgeReviewSettingsBeginFrame> = {},
): RosterBridgeReviewSettingsBeginFrame {
  return {
    type: "review_settings_begin",
    requestId: String(sequence),
    hostRunId: RUN,
    operation,
    sequence,
    bytes: operation === "load" ? 0 : SETTINGS.length,
    sha256: operation === "load"
      ? REVIEW_SETTINGS_EMPTY_SHA256
      : createHash("sha256").update(SETTINGS).digest("hex"),
    ...overrides,
  };
}

function chunk(sequence: number, index = 0): RosterBridgeReviewSettingsChunkFrame {
  return {
    type: "review_settings_chunk",
    requestId: String(sequence),
    index,
    data: Buffer.from(SETTINGS).toString("base64"),
  };
}

function end(sequence: number, chunks = 1): RosterBridgeReviewSettingsEndFrame {
  return { type: "review_settings_end", requestId: String(sequence), chunks };
}

function refused(sequence: number, reason: string): unknown {
  return { type: "review_settings_result", requestId: String(sequence), outcome: { kind: "refused", reason } };
}

function accepted(sequence: number): unknown {
  return { type: "review_settings_result", requestId: String(sequence), outcome: { kind: "accepted" } };
}

/** One provider invocation that answers only when the test says so. */
interface Invocation {
  readonly request: OwnerReviewSettingsRequest;
  readonly guard: OwnerReviewSettingsGuard;
  answer(facts: OwnerReviewSettingsFacts): Promise<void>;
  fail(): Promise<void>;
}

function heldProvider() {
  const calls: Invocation[] = [];
  const handle = (request: OwnerReviewSettingsRequest, guard: OwnerReviewSettingsGuard) =>
    new Promise<OwnerReviewSettingsFacts>((resolve, reject) => {
      calls.push({
        request,
        guard,
        answer: (facts) => {
          resolve(facts);
          return settleMicrotasks();
        },
        fail: () => {
          reject(new Error("provider failed"));
          return settleMicrotasks();
        },
      });
    });
  return { calls, handle };
}

/** The facts and the one send slot any exchange may ask its binding for, all scriptable. */
function channelHarness() {
  const frames: RosterBridgeFrame[] = [];
  const diagnostics: string[] = [];
  const asked: string[] = [];
  const state = {
    live: true,
    granted: true,
    run: RUN as string | null,
    published: true,
    sending: false,
    aborted: false,
    /** Owner code running inside the next authorizer callout. */
    onAuthorize: null as (() => void) | null,
  };
  let settled: ((written: boolean) => "resume" | "abort-channel") | null = null;
  let served: { hasWork(subscribed: boolean): boolean; serve(): "yielded" | "continue" } | null = null;
  const bindingAuthorized = (): boolean => {
    if (!state.live) return false;
    const granted = state.granted;
    const hook = state.onAuthorize;
    state.onAuthorize = null;
    hook?.();
    return granted && state.live;
  };
  const authority: RosterExchangeAuthority = {
    bindingLive: () => state.live,
    bindingAuthorized: () => {
      asked.push("bindingAuthorized");
      return bindingAuthorized();
    },
    runCurrent: (hostRunId) => {
      asked.push("runCurrent");
      return state.run === hostRunId;
    },
    runAuthorized: (hostRunId) => {
      asked.push("runAuthorized");
      return state.run === hostRunId && bindingAuthorized() && state.run === hostRunId;
    },
    publishedRun: () => (state.published ? state.run : null),
  };
  const slot: RosterExchangeSlot = {
    busy: () => state.sending,
    send: (bytes, onSettled) => {
      assert.equal(state.sending, false, "one frame holds the slot at a time");
      state.sending = true;
      settled = onSettled;
      frames.push(decodeRosterBridgeFrame(bytes));
    },
    wake: () => pump(),
  };
  function pump(): void {
    while (served !== null && !state.sending && state.live && served.hasWork(state.run !== null)) {
      if (served.serve() === "yielded") return;
    }
  }
  /** Settle the one outstanding write exactly as the binding does. */
  function settle(written = true): void {
    const onSettled = settled;
    assert.ok(onSettled, "a write is outstanding");
    settled = null;
    state.sending = false;
    if (onSettled(written) === "resume") pump();
    else state.aborted = true;
  }
  return {
    authority,
    slot,
    state,
    frames,
    diagnostics,
    asked,
    pump,
    settle,
    /** The exchange whose work this channel's slot serves. */
    attach<Exchange extends NonNullable<typeof served>>(exchange: Exchange): Exchange {
      served = exchange;
      return exchange;
    },
    settleAll(): void {
      while (settled !== null) settle();
    },
    /** Another family takes the free slot. */
    occupy(): void {
      assert.equal(state.sending, false);
      state.sending = true;
      settled = () => "resume";
    },
  };
}

/** The Review-settings owner on a scripted channel, with its own two facts. */
function exchangeHarness(bounds: Partial<RosterBridgeBounds> = {}) {
  const provider = heldProvider();
  const channel = channelHarness();
  const { asked } = channel;
  const state = Object.assign(channel.state, {
    generation: 1,
    enabled: true,
    /** Owner code running inside the next opt-in callout. */
    onExposed: null as (() => void) | null,
  });
  const exchange = channel.attach(new OwnerReviewSettingsExchange(
    {
      handle: provider.handle,
      exposed: () => {
        asked.push("exposed");
        const enabled = state.enabled;
        const hook = state.onExposed;
        state.onExposed = null;
        hook?.();
        return enabled;
      },
    },
    {
      ...channel.authority,
      peerKey: PEER,
      generation: () => {
        asked.push("generation");
        return state.generation;
      },
    },
    channel.slot,
    resolveRosterBridgeBounds(bounds),
    (code) => channel.diagnostics.push(code),
  ));
  return {
    ...channel,
    exchange,
    state,
    calls: provider.calls,
    /** End the subscription and start another of the same run. */
    resubscribe(): void {
      exchange.retireSubscription();
      state.generation += 2;
    },
    /** Send one complete save and let it reach the provider. */
    async save(sequence: number): Promise<void> {
      assert.equal(exchange.accept(begin(sequence, "save")), "handled");
      assert.equal(exchange.accept(chunk(sequence)), "handled");
      assert.equal(exchange.accept(end(sequence)), "handled");
      await settleMicrotasks();
    },
    async load(sequence: number): Promise<void> {
      assert.equal(exchange.accept(begin(sequence)), "handled");
      await settleMicrotasks();
    },
  };
}

/** Replace the global timer pair, so a deadline passes only when a test fires it. */
function fakeTimers(t: TestContext) {
  const pending = new Map<object, { readonly run: () => void; readonly ms: number }>();
  t.mock.method(globalThis, "setTimeout", ((run: () => void, ms: number) => {
    const handle = { unref: () => handle };
    pending.set(handle, { run, ms });
    return handle;
  }) as unknown as typeof setTimeout);
  t.mock.method(globalThis, "clearTimeout", ((handle: object) => {
    pending.delete(handle);
  }) as unknown as typeof clearTimeout);
  return {
    deadlines: () => [...pending.values()].map((timer) => timer.ms),
    fire(): void {
      const due = [...pending.values()];
      pending.clear();
      for (const timer of due) timer.run();
    },
  };
}

// ------------------------------------------------------------ the exchange

test("review settings exchange: the provider pair is captured whole or refused", () => {
  const { handle } = heldProvider();
  const exposed = () => true;
  assert.equal(captureReviewSettingsProviders(undefined, undefined), null);
  assert.deepEqual(captureReviewSettingsProviders(handle, exposed), { handle, exposed });
  const expected = {
    name: "TypeError",
    message: "roster metadata host requires a Review-settings provider and a live remote opt-in together",
  };
  assert.throws(() => captureReviewSettingsProviders(handle, undefined), expected);
  assert.throws(() => captureReviewSettingsProviders(undefined, exposed), expected);
});

test("review settings exchange: admission and the full proof ask for live facts in a fixed order", async () => {
  const h = exchangeHarness();
  h.exchange.accept(begin(1));
  const proof = [
    "generation", "runAuthorized", "exposed", "bindingAuthorized", "generation", "runCurrent",
  ];
  assert.deepEqual(h.asked, ["generation", "bindingAuthorized", "runCurrent", "exposed", ...proof]);
  assert.equal(h.calls.length, 0, "the provider is reached from a detached continuation");
  h.asked.length = 0;
  await settleMicrotasks();
  assert.deepEqual(h.asked, proof, "one last proof precedes the invocation");
  assert.deepEqual(h.calls[0].request, { kind: "load", hostRunId: RUN, peerKey: PEER });
  h.asked.length = 0;
  assert.equal(h.calls[0].guard(), true);
  assert.deepEqual(h.asked, proof, "the provider's own guard is the same proof");
});

test("review settings exchange: a same-run resubscribe keeps the provider slot and drops the old answer", async () => {
  const h = exchangeHarness();
  await h.load(1);
  assert.equal(h.calls.length, 1);
  h.resubscribe();
  assert.equal(h.calls[0].guard(), false, "the old guard is pinned to the retired lifetime");

  await h.load(2);
  assert.deepEqual(h.frames, [refused(2, "busy")]);
  h.settleAll();

  await h.calls[0].answer({ kind: "accepted", payload: LARGE });
  assert.equal(h.frames.length, 1, "nothing is written for the retired request");

  await h.load(3);
  assert.equal(h.calls.length, 2);
  await h.calls[1].answer({ kind: "accepted", payload: LARGE });
  h.settleAll();
  assert.deepEqual(h.frames.slice(1).map((frame) => frame.type), PAYLOAD_TYPES);
  assert.ok(h.frames.slice(1).every((frame) => "requestId" in frame && frame.requestId === "3"));
});

test("review settings exchange: a denied begin consumes its sequence", async () => {
  const h = exchangeHarness();
  h.state.granted = false;
  await h.load(4);
  assert.deepEqual(h.diagnostics, ["review_settings_refused"]);
  h.state.granted = true;
  await h.load(4);
  await h.load(3);
  assert.equal(h.calls.length, 0);
  assert.deepEqual(h.frames, [], "a replayed or older request is answered with silence");
  await h.load(5);
  assert.equal(h.calls.length, 1);
});

test("review settings exchange: a begin belongs to the lifetime that was current before the authorizer ran", async () => {
  const h = exchangeHarness();
  h.state.onAuthorize = () => h.resubscribe();
  await h.load(1);
  assert.equal(h.calls.length, 0);
  assert.deepEqual(h.frames, []);
  assert.deepEqual(h.diagnostics, ["review_settings_refused"]);
});

test("review settings exchange: a nested begin admitted inside a callout is not displaced by the outer one", async () => {
  const h = exchangeHarness();
  h.state.onExposed = () => h.exchange.accept(begin(2));
  await h.load(1);
  assert.deepEqual(h.calls.length, 1);
  assert.deepEqual(h.diagnostics, ["review_settings_accepted", "review_settings_refused"]);
  await h.calls[0].answer({ kind: "refused", reason: "unavailable" });
  assert.deepEqual(h.frames, [refused(2, "unavailable")]);
});

type Harness = ReturnType<typeof exchangeHarness>;

/** Every way the live proof can be lost, and how a later request regains it. */
const LOSSES: readonly { readonly name: string; lose(h: Harness): void }[] = [
  { name: "grant revoked", lose: (h) => { h.state.granted = false; } },
  { name: "opt-in withdrawn", lose: (h) => { h.state.enabled = false; } },
  { name: "run replaced", lose: (h) => { h.exchange.retireSubscription(); h.state.run = "run-2"; h.state.generation += 2; } },
  { name: "resubscribed in the authorizer", lose: (h) => { h.state.onAuthorize = () => h.resubscribe(); } },
  { name: "resubscribed in the opt-in", lose: (h) => { h.state.onExposed = () => h.resubscribe(); } },
];

async function assertNextLoadIsServed(h: Harness, sequence: number): Promise<void> {
  Object.assign(h.state, { granted: true, enabled: true, run: RUN });
  const before = h.calls.length;
  await h.load(sequence);
  assert.equal(h.calls.length, before + 1, "the request slot was released");
}

for (const loss of LOSSES) {
  test(`review settings exchange: ${loss.name} stops the request at every stage`, async () => {
    // Between admission and the detached invocation.
    const early = exchangeHarness();
    early.exchange.accept(begin(1));
    loss.lose(early);
    await settleMicrotasks();
    assert.equal(early.calls.length, 0);
    assert.deepEqual(early.frames, []);
    await assertNextLoadIsServed(early, 2);

    // Between two fragments of a save: the rest drains harmlessly.
    const assembling = exchangeHarness();
    assembling.exchange.accept(begin(1, "save"));
    loss.lose(assembling);
    assert.equal(assembling.exchange.accept(chunk(1)), "handled");
    assert.equal(assembling.exchange.accept(end(1)), "handled");
    await settleMicrotasks();
    assert.equal(assembling.calls.length, 0);
    assert.deepEqual(assembling.frames, []);
    await assertNextLoadIsServed(assembling, 2);

    // While the provider runs.
    const completing = exchangeHarness();
    await completing.load(1);
    loss.lose(completing);
    await completing.calls[0].answer({ kind: "accepted", payload: LARGE });
    assert.deepEqual(completing.frames, []);
    await assertNextLoadIsServed(completing, 2);

    // While a fixed result waits for the slot.
    const waiting = exchangeHarness();
    await waiting.save(1);
    waiting.occupy();
    await waiting.calls[0].answer({ kind: "accepted" });
    loss.lose(waiting);
    waiting.settle();
    assert.deepEqual(waiting.frames, []);
    await assertNextLoadIsServed(waiting, 2);

    // Before each single payload frame, including the first and the last.
    for (let written = 0; written < PAYLOAD_TYPES.length; written += 1) {
      const sending = exchangeHarness();
      await sending.load(1);
      sending.occupy();
      await sending.calls[0].answer({ kind: "accepted", payload: LARGE });
      for (let index = 0; index < written; index += 1) sending.settle();
      loss.lose(sending);
      sending.settle();
      assert.deepEqual(sending.frames.map((frame) => frame.type), PAYLOAD_TYPES.slice(0, written));
      assert.equal(sending.diagnostics.includes("review_settings_payload_sent"), false);
      assert.equal(sending.exchange.hasWork(true), false);
      await assertNextLoadIsServed(sending, 2);
    }
  });
}

test("review settings exchange: a duplicate begin is refused while assembling and silent once invoked", async () => {
  const h = exchangeHarness();
  h.exchange.accept(begin(1, "save"));
  h.exchange.accept(begin(1, "save"));
  assert.deepEqual(h.frames, [refused(1, "duplicate")]);
  h.settleAll();
  assert.equal(h.exchange.accept(chunk(1)), "handled");
  assert.equal(h.exchange.accept(end(1)), "handled");
  await settleMicrotasks();
  assert.equal(h.calls.length, 0, "the aborted payload never dispatches");

  await h.save(2);
  assert.deepEqual(h.calls.map((call) => call.request.payload), [SETTINGS]);
  h.exchange.accept(begin(2, "save"));
  assert.equal(h.exchange.accept(end(2)), "handled", "a repeated end is a late fragment");
  assert.equal(h.frames.length, 1);
  await h.calls[0].answer({ kind: "accepted" });
  assert.deepEqual(h.frames.slice(1), [accepted(2)]);
});

test("review settings exchange: late fragments of a refused or expired save are ignored, unknown ones are not", async (t) => {
  const timers = fakeTimers(t);
  const h = exchangeHarness({ createResultTimeoutMs: 220 });
  h.state.enabled = false;
  h.exchange.accept(begin(1, "save"));
  assert.deepEqual(h.frames, [refused(1, "policy")]);
  h.settleAll();
  assert.equal(h.exchange.accept(chunk(1)), "handled");
  assert.equal(h.exchange.accept(end(1)), "handled");

  h.state.enabled = true;
  h.exchange.accept(begin(2, "save"));
  assert.deepEqual(timers.deadlines(), [220]);
  timers.fire();
  assert.equal(h.exchange.accept(chunk(2)), "handled");
  assert.equal(h.exchange.accept(end(2)), "handled");
  await settleMicrotasks();
  assert.equal(h.calls.length, 0);
  assert.equal(h.frames.length, 1, "an expired assembly fabricates no answer");

  assert.equal(h.exchange.accept(chunk(99)), "violation");
  assert.equal(h.exchange.accept(end(99)), "violation");
  await h.save(3);
  assert.equal(h.calls.length, 1, "the expired assembly released the request slot");
});

test("review settings exchange: only the eight newest discarded saves are remembered", () => {
  const h = exchangeHarness();
  h.state.enabled = false;
  for (let sequence = 1; sequence <= 9; sequence += 1) h.exchange.accept(begin(sequence, "save"));
  // Discarding a remembered id again keeps its place instead of renewing it.
  h.exchange.accept(begin(2, "save"));
  assert.equal(h.exchange.accept(chunk(1)), "violation");
  assert.equal(h.exchange.accept(chunk(2)), "handled");
  h.exchange.accept(begin(10, "save"));
  assert.equal(h.exchange.accept(chunk(2)), "violation");
  assert.equal(h.exchange.accept(chunk(3)), "handled");
});

test("review settings exchange: a malformed transfer is a violation that reaches no provider", async () => {
  const h = exchangeHarness();
  assert.equal(h.exchange.accept(begin(1, "load", { requestId: "2" })), "violation");

  h.exchange.accept(begin(1, "save"));
  assert.equal(h.exchange.accept(chunk(1, 1)), "violation", "out of order");
  h.exchange.accept(begin(2, "save", { sha256: REVIEW_SETTINGS_EMPTY_SHA256 }));
  h.exchange.accept(chunk(2));
  assert.equal(h.exchange.accept(end(2)), "violation", "wrong digest");
  h.exchange.accept(begin(3, "save"));
  h.exchange.accept(chunk(3));
  assert.equal(h.exchange.accept(end(3, 2)), "violation", "wrong count");
  const text = Buffer.from("not json");
  h.exchange.accept(begin(4, "save", {
    bytes: text.length,
    sha256: createHash("sha256").update(text).digest("hex"),
  }));
  h.exchange.accept({ type: "review_settings_chunk", requestId: "4", index: 0, data: text.toString("base64") });
  assert.equal(h.exchange.accept(end(4)), "violation", "not JSON");
  await settleMicrotasks();
  assert.equal(h.calls.length, 0);
  await h.load(5);
  assert.equal(h.calls.length, 1);
});

test("review settings exchange: answers are served result, refusal, policy, then payload", async () => {
  const saving = exchangeHarness();
  await saving.save(1);
  saving.occupy();
  saving.exchange.markPolicyStale();
  saving.exchange.accept(begin(2));
  saving.exchange.accept(begin(3));
  await saving.calls[0].answer({ kind: "accepted" });
  saving.settleAll();
  assert.deepEqual(saving.frames, [
    accepted(1),
    refused(2, "busy"),
    { type: "review_settings_policy", hostRunId: RUN, enabled: true },
  ]);
  assert.deepEqual(saving.diagnostics, [
    "review_settings_accepted",
    "review_settings_refused",
    "review_settings_refused",
    "review_settings_reply_dropped",
    "review_settings_policy_sent",
  ], "only one refusal waits; the next one is dropped");

  const loading = exchangeHarness();
  await loading.load(1);
  loading.occupy();
  await loading.calls[0].answer({ kind: "accepted", payload: LARGE });
  loading.exchange.markPolicyStale();
  loading.exchange.accept(begin(2));
  loading.settleAll();
  assert.deepEqual(loading.frames.map((frame) => frame.type), [
    "review_settings_result", "review_settings_policy", ...PAYLOAD_TYPES,
  ]);
  assert.equal(loading.diagnostics.at(-1), "review_settings_payload_sent");
});

test("review settings exchange: the request slot frees at handoff, before the write settles", async () => {
  const h = exchangeHarness();
  await h.save(1);
  await h.calls[0].answer({ kind: "accepted" });
  assert.equal(h.state.sending, true);
  await h.load(2);
  assert.equal(h.calls.length, 2, "a handed-off result no longer occupies the request slot");

  await h.calls[1].answer({ kind: "accepted", payload: LARGE });
  for (let index = 0; index < 3; index += 1) h.settle();
  assert.equal(h.frames.at(-1)?.type, "review_settings_payload_chunk");
  await h.load(3);
  assert.equal(h.calls.length, 2, "a payload still being written does occupy it");
  h.settle();
  assert.deepEqual(h.frames.at(-1), refused(3, "busy"));
  h.settle();
  assert.equal(h.frames.at(-1)?.type, "review_settings_payload_end");
  await h.load(4);
  assert.equal(h.calls.length, 3);
  h.settle();
  assert.equal(h.diagnostics.at(-1), "review_settings_payload_sent");
});

test("review settings exchange: a slot claimed inside a callout leaves the queued frame for later", async () => {
  const h = exchangeHarness();
  await h.save(1);
  h.state.onAuthorize = () => {
    // The completion proof passes; the next callout is the one at the write.
    h.state.onAuthorize = () => {
      h.state.onAuthorize = () => h.occupy();
    };
  };
  await h.calls[0].answer({ kind: "accepted" });
  assert.deepEqual(h.frames, []);
  h.settle();
  assert.deepEqual(h.frames, [accepted(1)]);

  const loading = exchangeHarness();
  await loading.load(1);
  await loading.calls[0].answer({ kind: "accepted", payload: LARGE });
  loading.state.onExposed = () => loading.occupy();
  loading.settle();
  assert.equal(loading.frames.length, 1);
  loading.settleAll();
  assert.deepEqual(loading.frames.map((frame) => frame.type), PAYLOAD_TYPES, "no frame is lost or repeated");
});

test("review settings exchange: a policy re-notified inside the opt-in read publishes only the newer value", () => {
  const h = exchangeHarness();
  h.state.onExposed = () => {
    h.state.enabled = false;
    h.exchange.markPolicyStale();
    h.pump();
  };
  h.exchange.markPolicyStale();
  h.pump();
  h.settleAll();
  assert.deepEqual(h.frames, [{ type: "review_settings_policy", hostRunId: RUN, enabled: false }]);
  assert.deepEqual(h.diagnostics, ["review_settings_policy_sent"]);

  // The newer value is the one already described, so the nested read writes
  // nothing; the older outer value must still not be published after it.
  const back = exchangeHarness();
  back.exchange.markPolicyStale();
  back.pump();
  back.settle();
  back.state.enabled = false;
  back.state.onExposed = () => {
    back.state.enabled = true;
    back.exchange.markPolicyStale();
    back.pump();
  };
  back.exchange.markPolicyStale();
  back.pump();
  assert.deepEqual(back.frames, [{ type: "review_settings_policy", hostRunId: RUN, enabled: true }]);
});

test("review settings exchange: a policy waits for a published run, repeats nothing, and survives a busy slot or lost write", () => {
  const h = exchangeHarness();
  const notify = (): void => {
    h.exchange.markPolicyStale();
    h.pump();
  };
  const policy = (enabled: boolean) => ({ type: "review_settings_policy", hostRunId: RUN, enabled });
  h.state.published = false;
  notify();
  assert.deepEqual(h.frames, []);
  h.state.published = true;
  notify();
  h.settle();
  notify();
  assert.deepEqual(h.frames, [policy(true)], "an unchanged value is not described again");

  h.state.enabled = false;
  h.state.onExposed = () => h.occupy();
  notify();
  assert.equal(h.frames.length, 1);
  h.settle();
  assert.deepEqual(h.frames.slice(1), [policy(false)]);
  h.settle(false);
  assert.equal(h.state.aborted, false);
  notify();
  assert.deepEqual(h.frames.slice(2), [policy(false)], "a description that was never written is not remembered");
  h.settle();
  h.resubscribe();
  notify();
  assert.deepEqual(h.frames.slice(3), [policy(false)], "a new subscription is told again");
});

test("review settings exchange: a receipt is fitted to the frame and keeps the exact total", async () => {
  const ids = Array.from({ length: 12 }, (_unused, index) => `task-${index}-${"x".repeat(80)}`);
  const h = exchangeHarness({ maxFrameBytes: 600, maxPageBytes: 600 });
  await h.save(1);
  await h.calls[0].answer({ kind: "accepted", receipt: { disabledTaskIds: ids, additionalDisabledCount: 5 } });
  const frame = h.frames[0];
  assert.ok(frame.type === "review_settings_result" && frame.outcome.kind === "accepted" && frame.outcome.receipt);
  const { disabledTaskIds, additionalDisabledCount } = frame.outcome.receipt;
  assert.ok(disabledTaskIds.length > 0 && disabledTaskIds.length < ids.length);
  assert.deepEqual(disabledTaskIds, ids.slice(0, disabledTaskIds.length));
  assert.equal(disabledTaskIds.length + additionalDisabledCount, 17);
  const oneMore: RosterBridgeFrame = {
    ...frame,
    outcome: {
      kind: "accepted",
      receipt: {
        disabledTaskIds: ids.slice(0, disabledTaskIds.length + 1),
        additionalDisabledCount: additionalDisabledCount - 1,
      },
    },
  };
  assert.throws(() => encodeRosterBridgeFrame(
    oneMore, resolveRosterBridgeBounds({ maxFrameBytes: 600, maxPageBytes: 600 }),
  ), "the largest fitting list is used");

  // Not even a count fits: a confirmed auto-disable is never reported as clean.
  const tiny = exchangeHarness({ maxFrameBytes: 100, maxPageBytes: 100 });
  await tiny.save(1);
  await tiny.calls[0].answer({ kind: "accepted", receipt: { disabledTaskIds: ids, additionalDisabledCount: 0 } });
  assert.deepEqual(tiny.frames, []);
  await assertNextLoadIsServed(tiny, 2);
});

test("review settings exchange: provider facts that do not answer the operation are unknown", async () => {
  const unknown = (sequence: number) => ({
    type: "review_settings_result", requestId: String(sequence), outcome: { kind: "unknown" },
  });
  const h = exchangeHarness();
  await h.load(1);
  await h.calls[0].answer({ kind: "accepted" });
  h.settle();
  await h.save(2);
  await h.calls[1].answer({ kind: "accepted", payload: SETTINGS });
  h.settle();
  await h.load(3);
  await h.calls[2].fail();
  h.settle();
  await h.load(4);
  await h.calls[3].answer({ kind: "refused", reason: "unavailable" });
  h.settle();
  assert.deepEqual(h.frames, [unknown(1), unknown(2), unknown(3), refused(4, "unavailable")]);
});

test("review settings exchange: a lost answer resumes the channel, a lost payload frame aborts it", async () => {
  const h = exchangeHarness();
  await h.save(1);
  await h.calls[0].answer({ kind: "accepted" });
  h.exchange.markPolicyStale();
  h.settle(false);
  assert.equal(h.diagnostics.at(-1), "review_settings_policy_sent");
  assert.deepEqual(h.frames.map((frame) => frame.type), ["review_settings_result", "review_settings_policy"]);
  h.settle();

  await h.load(2);
  await h.calls[1].answer({ kind: "accepted", payload: LARGE });
  h.exchange.markPolicyStale();
  h.settle(false);
  assert.equal(h.state.aborted, true);
  assert.equal(h.diagnostics.at(-1), "send_failed");
  assert.equal(h.frames.at(-1)?.type, "review_settings_payload_begin");

  // A write that belongs to a retired transfer only frees the slot.
  const retired = exchangeHarness();
  await retired.load(1);
  await retired.calls[0].answer({ kind: "accepted", payload: LARGE });
  retired.resubscribe();
  retired.settle(false);
  assert.equal(retired.state.aborted, false);
  assert.equal(retired.diagnostics.includes("send_failed"), false);
});

test("review settings exchange: a waiting refusal outlives its subscription but not the channel", () => {
  const h = exchangeHarness();
  h.occupy();
  h.exchange.accept(begin(1, "load", { hostRunId: "run-0" }));
  h.exchange.retireSubscription();
  h.state.run = null;
  assert.equal(h.exchange.hasWork(false), true);
  h.settle();
  assert.deepEqual(h.frames, [refused(1, "stale")]);

  h.exchange.accept(begin(2));
  assert.equal(h.exchange.hasWork(false), true);
  h.exchange.dispose();
  assert.equal(h.exchange.hasWork(true), false);
});

test("review settings exchange: dispose clears the assembly deadline and drops late provider answers", async (t) => {
  const timers = fakeTimers(t);
  const assembling = exchangeHarness();
  assembling.exchange.accept(begin(1, "save"));
  assert.equal(timers.deadlines().length, 1);
  assembling.exchange.dispose();
  assert.deepEqual(timers.deadlines(), []);

  const running = exchangeHarness();
  await running.load(1);
  running.exchange.markPolicyStale();
  running.exchange.dispose();
  running.state.live = false;
  const before = [...running.diagnostics];
  assert.equal(running.calls[0].guard(), false);
  await running.calls[0].answer({ kind: "accepted", payload: LARGE });
  assert.deepEqual(running.frames, []);
  assert.deepEqual(running.diagnostics, before);
  assert.equal(running.exchange.hasWork(true), false);
});

// ------------------------------------------------------ the Saved exchange

type SavedReadType = "saved_list_request" | "saved_search_request" | "saved_window_request";

const savedEntry = (id: string, caption = id): OwnerSavedEntry => ({
  entryId: `entry-${id}`, sessionId: `session-${id}`, file: `/saved/${id}.json`, caption, cwd: "/workspace",
});
const ENTRIES = ["a", "b", "c"].map((id) => savedEntry(id));
const WINDOW = Object.freeze({
  kind: "window", hostRunId: RUN, catalogId: "catalog-1", resultId: "result-1",
  total: ENTRIES.length, issueCount: 0, offset: 0, entries: ENTRIES,
});
/** The three entries one page each. */
const WINDOW_TYPES = ["saved_window_begin", "saved_window_page", "saved_window_page", "saved_window_page", "saved_window_end"];

function read(sequence: number, type: SavedReadType = "saved_list_request", hostRunId = RUN): RosterBridgeSavedRequestFrame {
  const common = { requestId: `saved-${sequence}`, hostRunId, offset: 0, count: 3, sequence };
  if (type === "saved_list_request") return { type, ...common, query: "" };
  if (type === "saved_search_request") return { type, ...common, catalogId: "catalog-1", query: " exact " };
  return { type, ...common, catalogId: "catalog-1", resultId: "result-1" };
}

const TARGET = { catalogId: "catalog-1", resultId: "result-1", entryId: "entry-a" };

function resume(sequence: number, hostRunId = RUN): RosterBridgeSavedRequestFrame {
  return { type: "saved_resume_request", requestId: `saved-${sequence}`, hostRunId, ...TARGET, sequence };
}

function remove(sequence: number, confirmed = true): RosterBridgeSavedRequestFrame {
  return { type: "saved_delete_request", requestId: `saved-${sequence}`, hostRunId: RUN, ...TARGET, confirmed, sequence };
}

type SavedAnswer = "saved_window_result" | "saved_resume_result" | "saved_delete_result";

const savedResult = (type: SavedAnswer, sequence: number, outcome: unknown): unknown =>
  ({ type, requestId: `saved-${sequence}`, outcome });
const savedRefusal = (type: SavedAnswer, sequence: number, reason: string): unknown =>
  savedResult(type, sequence, { kind: "refused", reason });
const savedPolicy = (deleteExposed: boolean): unknown => ({ type: "saved_policy", hostRunId: RUN, deleteExposed });

const STARTED = Object.freeze({ kind: "started", hostRunId: RUN, rowId: "row-1" });
const DELETED = Object.freeze({ kind: "deleted", method: "trash" });

/** One view call that answers only when the test says so. */
interface SavedCall {
  readonly operation: "list" | "search" | "window" | "resume" | "remove";
  readonly request: unknown;
  /** Present for reads only: a resume or delete is never given one. */
  readonly signal: AbortSignal | null;
  readonly guard: OwnerSavedAuthorizationGuard;
  answer(facts: unknown): Promise<void>;
  fail(): Promise<void>;
}

function heldView(calls: SavedCall[], onDispose: () => void = () => undefined): OwnerSavedCatalogView {
  const hold = (
    operation: SavedCall["operation"], request: unknown, signal: AbortSignal | null, guard: OwnerSavedAuthorizationGuard,
  ) => new Promise<never>((resolve, reject) => {
    calls.push({
      operation,
      request,
      signal,
      guard,
      answer: (facts) => {
        resolve(facts as never);
        return settleMicrotasks();
      },
      fail: () => {
        reject(new Error("view failed"));
        return settleMicrotasks();
      },
    });
  });
  return {
    list: (request, signal, guard) => hold("list", request, signal, guard),
    search: (request, signal, guard) => hold("search", request, signal, guard),
    window: (request, signal, guard) => hold("window", request, signal, guard),
    resume: (request, guard) => hold("resume", request, null, guard),
    remove: (request, guard) => hold("remove", request, null, guard),
    dispose: onDispose,
  };
}

/** The Saved owner on a scripted channel. */
function savedHarness(bounds: Partial<RosterBridgeBounds> = {}) {
  const channel = channelHarness();
  const { asked } = channel;
  const calls: SavedCall[] = [];
  /** Every view the factory created, in order, with how often it was released. */
  const views: { disposals: number }[] = [];
  const state = Object.assign(channel.state, {
    exposed: true as unknown,
    /** Owner code running inside the next policy or factory callout. */
    onExposed: null as (() => void) | null,
    onCreate: null as (() => void) | null,
  });
  const exchange = channel.attach(new OwnerSavedExchange(
    {
      createView: () => {
        asked.push("createView");
        const view = { disposals: 0 };
        views.push(view);
        const hook = state.onCreate;
        state.onCreate = null;
        hook?.();
        return heldView(calls, () => { view.disposals += 1; });
      },
      deleteExposed: () => {
        asked.push("deleteExposed");
        const exposed = state.exposed;
        const hook = state.onExposed;
        state.onExposed = null;
        hook?.();
        return exposed as boolean;
      },
    },
    channel.authority,
    channel.slot,
    resolveRosterBridgeBounds({ maxRowsPerPage: 1, ...bounds }),
    (code) => channel.diagnostics.push(code),
  ));
  return {
    ...channel,
    exchange,
    state,
    calls,
    views,
    /** Admit one request and let it reach the view. */
    async request(frame: RosterBridgeSavedRequestFrame): Promise<void> {
      exchange.accept(frame);
      await settleMicrotasks();
    },
  };
}

type SavedHarness = ReturnType<typeof savedHarness>;

/** A later request reaches the view, so nothing still holds the one operation. */
async function assertNextSavedIsServed(h: SavedHarness, sequence: number): Promise<void> {
  Object.assign(h.state, { granted: true, run: RUN });
  const before = h.calls.length;
  await h.request(resume(sequence));
  assert.equal(h.calls.length, before + 1, "the one operation was released");
}

test("saved exchange: the provider pair is captured whole or refused", () => {
  const createView = () => heldView([]);
  const deleteExposed = () => true;
  assert.equal(captureSavedProviders(undefined, undefined), null);
  assert.deepEqual(captureSavedProviders(createView, deleteExposed), { createView, deleteExposed });
  const expected = {
    name: "TypeError",
    message: "roster metadata host requires a Saved view factory and a live delete policy together",
  };
  assert.throws(() => captureSavedProviders(createView, undefined), expected);
  assert.throws(() => captureSavedProviders(undefined, deleteExposed), expected);
});

test("saved exchange: each request reaches exactly its own view operation through one lazy view", async () => {
  const h = savedHarness();
  assert.equal(h.views.length, 0);
  const catalog = { hostRunId: RUN, catalogId: "catalog-1" };
  const unknown = { kind: "unknown" };
  const cases = [
    [read(1), "list", { hostRunId: RUN, query: "", offset: 0, count: 3 }],
    [read(2, "saved_search_request"), "search", { ...catalog, query: " exact ", offset: 0, count: 3 }],
    [read(3, "saved_window_request"), "window", { ...catalog, resultId: "result-1", offset: 0, count: 3 }],
    [resume(4), "resume", { hostRunId: RUN, ...TARGET }],
    [remove(5, false), "remove", { hostRunId: RUN, ...TARGET, confirmed: false }],
  ] as const;
  for (const [frame, operation, request] of cases) {
    await h.request(frame);
    const call = h.calls.at(-1);
    assert.ok(call);
    assert.equal(call.operation, operation);
    assert.deepEqual(call.request, request);
    assert.equal(Object.isFrozen(call.request), true);
    assert.equal(call.signal === null, operation === "resume" || operation === "remove");
    await call.answer(unknown);
    h.settle();
  }
  assert.equal(h.views.length, 1);
  assert.deepEqual(h.frames, [
    ...[1, 2, 3].map((sequence) => savedResult("saved_window_result", sequence, unknown)),
    savedResult("saved_resume_result", 4, unknown),
    savedResult("saved_delete_result", 5, unknown),
  ]);
});

test("saved exchange: admission asks for live facts in a fixed order and re-proves before the view", async () => {
  const h = savedHarness();
  h.exchange.accept(remove(1));
  assert.deepEqual(h.asked, [
    "bindingAuthorized", "runCurrent",
    "deleteExposed", "bindingAuthorized", "runCurrent",
    "createView", "bindingAuthorized", "runCurrent",
  ]);
  assert.equal(h.calls.length, 0, "the view is reached from a detached continuation");
  h.asked.length = 0;
  await settleMicrotasks();
  assert.deepEqual(h.asked, ["runAuthorized"]);
  h.asked.length = 0;
  assert.equal(h.calls[0].guard(), true);
  assert.deepEqual(h.asked, ["runAuthorized"], "the guard never re-reads the delete preference");
});

test("saved exchange: an unauthorized request leaves its sequence unused; every answered one consumes it", async () => {
  const h = savedHarness();
  h.state.granted = false;
  await h.request(read(4));
  assert.deepEqual(h.frames, []);
  assert.deepEqual(h.diagnostics, ["saved_refused"]);
  h.state.granted = true;
  await h.request(read(4));
  assert.equal(h.calls.length, 1);
  await h.calls[0].answer({ kind: "unavailable" });
  h.settle();

  await h.request(read(4));
  h.settle();
  await h.request(resume(5, "run-0"));
  h.settle();
  await h.request(resume(5));
  h.settle();
  assert.deepEqual(h.frames.slice(1), [
    savedRefusal("saved_window_result", 4, "duplicate"),
    savedRefusal("saved_resume_result", 5, "stale"),
    savedRefusal("saved_resume_result", 5, "duplicate"),
  ]);
  assert.equal(h.calls.length, 1);
});

test("saved exchange: a newer read supersedes an older read at every stage", async () => {
  // While the view runs: its signal fires and its late answer matches nothing.
  const running = savedHarness();
  await running.request(read(1));
  await running.request(read(2));
  assert.equal(running.calls[0].signal?.aborted, true);
  running.asked.length = 0;
  assert.equal(running.calls[0].guard(), false);
  assert.deepEqual(running.asked, [], "a superseded read asks the authorizer nothing");
  assert.equal(running.calls[1].signal?.aborted, false);
  await running.calls[0].answer(WINDOW);
  assert.deepEqual(running.frames, []);

  // Before the view was reached at all.
  const early = savedHarness();
  early.exchange.accept(read(1));
  early.exchange.accept(read(2));
  await settleMicrotasks();
  assert.equal(early.calls.length, 1);

  // While its fixed result waits for the slot.
  const waiting = savedHarness();
  await waiting.request(read(1));
  waiting.occupy();
  await waiting.calls[0].answer({ kind: "unavailable" });
  await waiting.request(read(2));
  waiting.settle();
  assert.deepEqual(waiting.frames, []);

  // While its window is being written: no further frame of it is sent.
  const sending = savedHarness();
  await sending.request(read(1));
  await sending.calls[0].answer(WINDOW);
  sending.settle();
  await sending.request(read(2));
  sending.settle();
  const superseded = sending.frames.splice(0);
  assert.deepEqual(superseded.map((frame) => frame.type), WINDOW_TYPES.slice(0, 2));

  for (const h of [running, early, waiting, sending]) {
    await h.calls.at(-1)?.answer(WINDOW);
    h.settleAll();
    assert.deepEqual(h.frames.map((frame) => frame.type), WINDOW_TYPES);
    assert.ok(h.frames.every((frame) => "requestId" in frame && frame.requestId === "saved-2"));
  }
});

test("saved exchange: nothing displaces an accepted resume or delete", async () => {
  for (const frame of [resume(1), remove(1)]) {
    const type = frame.type === "saved_resume_request" ? "saved_resume_result" : "saved_delete_result";
    const facts = frame.type === "saved_resume_request" ? STARTED : DELETED;
    const h = savedHarness();
    await h.request(frame);
    // The collision is answered before the run or the delete policy is consulted.
    h.asked.length = 0;
    await h.request(read(2, "saved_list_request", "run-0"));
    h.settle();
    await h.request(resume(3, "run-0"));
    h.settle();
    await h.request(remove(4));
    h.settle();
    assert.deepEqual([...new Set(h.asked)], ["bindingAuthorized"]);
    h.occupy();
    await h.calls[0].answer(facts);
    // Its result waits for the slot and still holds the one operation.
    await h.request(read(5));
    h.settleAll();
    assert.deepEqual(h.frames, [
      savedRefusal("saved_window_result", 2, "busy"),
      savedRefusal("saved_resume_result", 3, "busy"),
      savedRefusal("saved_delete_result", 4, "busy"),
      savedResult(type, 1, facts),
      savedRefusal("saved_window_result", 5, "busy"),
    ]);
    assert.equal(h.calls.length, 1);
  }

  // A pending read is not displaced by a mutation either.
  const reading = savedHarness();
  await reading.request(read(1));
  await reading.request(resume(2));
  assert.deepEqual(reading.frames, [savedRefusal("saved_resume_result", 2, "busy")]);
  assert.equal(reading.calls[0].signal?.aborted, false);
});

test("saved exchange: an operation admitted inside a callout is never displaced by the outer request", async () => {
  // The abort listener of the superseded read admits a resume.
  const aborting = savedHarness();
  await aborting.request(read(1));
  aborting.calls[0].signal?.addEventListener("abort", () => aborting.exchange.accept(resume(3)));
  await aborting.request(read(2));
  assert.deepEqual(aborting.frames, [savedRefusal("saved_window_result", 2, "busy")]);
  assert.deepEqual(aborting.calls.map((call) => call.operation), ["list", "resume"]);

  // The delete policy read admits a list: the delete never supersedes it.
  const deciding = savedHarness();
  deciding.state.onExposed = () => deciding.exchange.accept(read(2));
  await deciding.request(remove(1));
  assert.deepEqual(deciding.frames, [savedRefusal("saved_delete_result", 1, "busy")]);
  assert.deepEqual(deciding.calls.map((call) => call.operation), ["list"]);
  assert.equal(deciding.calls[0].signal?.aborted, false);

  // The authorizer inside a read's own guard admits a newer read.
  const guarding = savedHarness();
  await guarding.request(read(1));
  guarding.state.onAuthorize = () => guarding.exchange.accept(read(2));
  assert.equal(guarding.calls[0].guard(), false);

  // The abort listener withdraws the grant: nothing is admitted or written.
  const revoking = savedHarness();
  await revoking.request(read(1));
  revoking.calls[0].signal?.addEventListener("abort", () => { revoking.state.granted = false; });
  await revoking.request(read(2));
  assert.equal(revoking.calls.length, 1);
  assert.deepEqual(revoking.frames, []);
  assert.equal(revoking.diagnostics.at(-1), "saved_refused");
});

test("saved exchange: delete exposure is decided once, at admission", async () => {
  const h = savedHarness();
  for (const [index, exposed] of [false, undefined, 1].entries()) {
    h.state.exposed = exposed;
    await h.request(remove(index + 1));
    h.settle();
  }
  h.state.onExposed = () => { throw new Error("policy failed"); };
  h.state.exposed = true;
  await h.request(remove(4));
  h.settle();
  assert.deepEqual(h.frames, [1, 2, 3, 4].map((sequence) => savedRefusal("saved_delete_result", sequence, "policy")));
  assert.equal(h.views.length, 0);

  await h.request(remove(5));
  h.state.exposed = false;
  assert.equal(h.calls[0].guard(), true);
  await h.calls[0].answer(DELETED);
  assert.deepEqual(h.frames.at(-1), savedResult("saved_delete_result", 5, DELETED), "a completed deletion is reported");
  h.settle();

  // The policy callback is owner code: what it changed is re-proved first.
  h.state.exposed = true;
  h.state.onExposed = () => { h.state.run = "run-2"; };
  await h.request(remove(6));
  assert.deepEqual(h.frames.at(-1), savedRefusal("saved_delete_result", 6, "stale"));
  h.settle();
  h.state.run = RUN;
  h.state.onExposed = () => { h.state.granted = false; };
  const written = h.frames.length;
  await h.request(remove(7));
  assert.equal(h.frames.length, written);
  assert.equal(h.calls.length, 1);
});

test("saved exchange: an unusable factory refuses the request and may be asked again", async () => {
  const calls: SavedCall[] = [];
  const channel = channelHarness();
  const created: (() => OwnerSavedCatalogView)[] = [
    () => { throw new Error("factory failed"); },
    () => ({ list: () => undefined }) as never,
    () => heldView(calls),
  ];
  const exchange = channel.attach(new OwnerSavedExchange(
    { createView: () => created.shift()!(), deleteExposed: () => true },
    channel.authority, channel.slot, resolveRosterBridgeBounds(), () => undefined,
  ));
  for (const sequence of [1, 2, 3]) {
    exchange.accept(read(sequence));
    await settleMicrotasks();
    if (sequence < 3) channel.settle();
  }
  assert.deepEqual(channel.frames, [1, 2].map((sequence) => savedRefusal("saved_window_result", sequence, "admission")));
  assert.equal(calls.length, 1);
});

test("saved exchange: the factory may reenter or retire the exchange, and only one view is ever kept", async () => {
  const nested = savedHarness();
  nested.state.onCreate = () => nested.exchange.accept(read(2));
  await nested.request(read(1));
  // The nested request installed its view first; the outer one is released.
  assert.deepEqual(nested.views.map((view) => view.disposals), [1, 0]);
  assert.equal(nested.calls.length, 1, "the outer read supersedes the nested one on the kept view");
  nested.exchange.disposeView();
  nested.exchange.disposeView();
  assert.deepEqual(nested.views.map((view) => view.disposals), [1, 1]);

  const retired = savedHarness();
  retired.state.onCreate = () => {
    retired.exchange.endDelivery();
    retired.state.live = false;
    retired.exchange.disposeView();
  };
  await retired.request(read(1));
  assert.deepEqual(retired.views.map((view) => view.disposals), [1]);
  assert.equal(retired.calls.length, 0);
  retired.state.live = true;
  await retired.request(read(2));
  assert.equal(retired.views.length, 1, "no view is created after the channel's was disposed");
  assert.deepEqual(retired.frames, [savedRefusal("saved_window_result", 2, "admission")]);
});

test("saved exchange: a read ends with its subscription and cannot answer the next one of the same run", async () => {
  const h = savedHarness();
  await h.request(read(1));
  h.exchange.retireSubscription();
  assert.equal(h.calls[0].signal?.aborted, true);
  assert.equal(h.calls[0].guard(), false);
  await h.calls[0].answer(WINDOW);
  assert.equal(h.frames.length, 0);
  assert.equal(h.exchange.hasWork(true), false);
  await h.request(read(1));
  assert.deepEqual(h.frames, [savedRefusal("saved_window_result", 1, "duplicate")], "the sequence outlives it");
  h.settle();

  // A window already being written stops, and its lost write is not the channel's loss.
  await h.request(read(2));
  await h.calls[1].answer(WINDOW);
  h.exchange.retireSubscription();
  h.settle(false);
  assert.equal(h.state.aborted, false);
  assert.equal(h.frames.at(-1)?.type, "saved_window_begin");
  await assertNextSavedIsServed(h, 3);
});

test("saved exchange: an accepted mutation outlives its subscription and answers only under its own run", async () => {
  // Resubscribed to the same run while it ran, and while its result waited.
  const running = savedHarness();
  await running.request(resume(1));
  running.exchange.retireSubscription();
  assert.equal(running.calls[0].guard(), true);
  await running.request(read(2));
  running.settle();
  await running.calls[0].answer(STARTED);
  const waiting = savedHarness();
  await waiting.request(remove(1));
  waiting.occupy();
  await waiting.calls[0].answer(DELETED);
  waiting.exchange.retireSubscription();
  waiting.settle();
  assert.deepEqual(running.frames, [
    savedRefusal("saved_window_result", 2, "busy"), savedResult("saved_resume_result", 1, STARTED),
  ]);
  assert.deepEqual(waiting.frames, [savedResult("saved_delete_result", 1, DELETED)]);

  // No subscription, or one of another run: withheld, and never replayed later.
  for (const run of [null, "run-2"]) {
    const h = savedHarness();
    await h.request(resume(1));
    h.exchange.retireSubscription();
    h.state.run = run;
    assert.equal(h.calls[0].guard(), false);
    await h.calls[0].answer(STARTED);
    assert.deepEqual(h.frames, []);
    assert.equal(h.diagnostics.at(-1), "saved_refused");
    assert.equal(h.exchange.hasWork(true), false);
    await assertNextSavedIsServed(h, 2);
  }
});

const SAVED_LOSSES: readonly { readonly name: string; lose(h: SavedHarness): void }[] = [
  { name: "grant revoked", lose: (h) => { h.state.granted = false; } },
  { name: "run replaced", lose: (h) => { h.exchange.retireSubscription(); h.state.run = "run-2"; } },
  { name: "resubscribed in the authorizer", lose: (h) => { h.state.onAuthorize = () => h.exchange.retireSubscription(); } },
];

for (const loss of SAVED_LOSSES) {
  test(`saved exchange: ${loss.name} stops a read at every stage`, async () => {
    const early = savedHarness();
    early.exchange.accept(read(1));
    loss.lose(early);
    await settleMicrotasks();
    assert.equal(early.calls.length, 0);
    assert.deepEqual(early.frames, []);
    await assertNextSavedIsServed(early, 2);

    const completing = savedHarness();
    await completing.request(read(1));
    loss.lose(completing);
    await completing.calls[0].answer(WINDOW);
    assert.deepEqual(completing.frames, []);
    await assertNextSavedIsServed(completing, 2);

    const waiting = savedHarness();
    await waiting.request(read(1));
    waiting.occupy();
    await waiting.calls[0].answer({ kind: "unavailable" });
    loss.lose(waiting);
    waiting.settle();
    assert.deepEqual(waiting.frames, []);
    await assertNextSavedIsServed(waiting, 2);

    for (let written = 0; written < WINDOW_TYPES.length; written += 1) {
      const sending = savedHarness();
      await sending.request(read(1));
      sending.occupy();
      await sending.calls[0].answer(WINDOW);
      for (let index = 0; index < written; index += 1) sending.settle();
      loss.lose(sending);
      sending.settle();
      assert.deepEqual(sending.frames.map((frame) => frame.type), WINDOW_TYPES.slice(0, written));
      assert.equal(sending.diagnostics.includes("saved_window_sent"), false);
      assert.equal(sending.exchange.hasWork(true), false);
      await assertNextSavedIsServed(sending, 2);
    }
  });
}

test("saved exchange: a run replaced without a retirement is answered stale", async () => {
  const h = savedHarness();
  await h.request(read(1));
  h.state.run = "run-2";
  await h.calls[0].answer(WINDOW);
  assert.deepEqual(h.frames, [savedRefusal("saved_window_result", 1, "stale")]);
});

test("saved exchange: answers are served result, refusal, policy, then window", async () => {
  const resuming = savedHarness();
  await resuming.request(resume(1));
  resuming.occupy();
  resuming.exchange.markPolicyStale();
  resuming.exchange.accept(read(2));
  resuming.exchange.accept(read(3));
  await resuming.calls[0].answer(STARTED);
  resuming.settleAll();
  assert.deepEqual(resuming.frames, [
    savedResult("saved_resume_result", 1, STARTED),
    savedRefusal("saved_window_result", 2, "busy"),
    savedPolicy(true),
  ]);
  assert.deepEqual(resuming.diagnostics, [
    "saved_accepted", "saved_refused", "saved_refused", "saved_reply_dropped", "saved_policy_sent",
  ], "only one refusal waits; the next one is dropped");

  const listing = savedHarness();
  await listing.request(read(1));
  listing.occupy();
  await listing.calls[0].answer(WINDOW);
  listing.exchange.markPolicyStale();
  listing.exchange.accept(resume(2));
  listing.settleAll();
  assert.deepEqual(listing.frames.map((frame) => frame.type), ["saved_resume_result", "saved_policy", ...WINDOW_TYPES]);
  assert.equal(listing.diagnostics.at(-1), "saved_window_sent");
});

test("saved exchange: the one operation frees at handoff, before the write settles", async () => {
  const h = savedHarness();
  await h.request(resume(1));
  await h.calls[0].answer(STARTED);
  assert.equal(h.state.sending, true);
  await h.request(read(2));
  assert.equal(h.calls.length, 2);
  await h.calls[1].answer(WINDOW);
  for (let index = 0; index < 4; index += 1) h.settle();
  assert.equal(h.frames.at(-1)?.type, "saved_window_page");
  await h.request(resume(3));
  assert.equal(h.calls.length, 2, "a window still being written occupies it");
  h.settle();
  assert.deepEqual(h.frames.at(-1), savedRefusal("saved_resume_result", 3, "busy"));
  h.settle();
  assert.equal(h.frames.at(-1)?.type, "saved_window_end");
  await h.request(resume(4));
  assert.equal(h.calls.length, 3);
  h.settle();
  assert.equal(h.diagnostics.at(-1), "saved_window_sent");
});

test("saved exchange: a slot claimed inside the authorizer leaves the queued frame for later", async () => {
  const h = savedHarness();
  await h.request(resume(1));
  h.state.onAuthorize = () => h.occupy();
  await h.calls[0].answer(STARTED);
  assert.deepEqual(h.frames, []);
  h.settle();
  assert.deepEqual(h.frames, [savedResult("saved_resume_result", 1, STARTED)]);

  const listing = savedHarness();
  await listing.request(read(1));
  await listing.calls[0].answer(WINDOW);
  listing.state.onAuthorize = () => listing.occupy();
  listing.settle();
  assert.equal(listing.frames.length, 1);
  listing.settleAll();
  assert.deepEqual(listing.frames.map((frame) => frame.type), WINDOW_TYPES, "no frame is lost or repeated");
});

test("saved exchange: a policy re-notified inside its own read publishes only the newer value", () => {
  const h = savedHarness();
  h.state.onExposed = () => {
    h.state.exposed = false;
    h.exchange.markPolicyStale();
    h.pump();
  };
  h.exchange.markPolicyStale();
  h.pump();
  h.settleAll();
  assert.deepEqual(h.frames, [savedPolicy(false)]);
  assert.deepEqual(h.diagnostics, ["saved_policy_sent"]);

  // The newer value is already described, so the nested read writes nothing; the
  // older outer value must still not follow it.
  h.state.exposed = true;
  h.state.onExposed = () => {
    h.state.exposed = false;
    h.exchange.markPolicyStale();
    h.pump();
  };
  h.exchange.markPolicyStale();
  h.pump();
  assert.deepEqual(h.frames, [savedPolicy(false)]);
});

test("saved exchange: a policy waits for a published run, repeats nothing, and survives a busy slot or lost write", () => {
  const h = savedHarness();
  const notify = (): void => {
    h.exchange.markPolicyStale();
    h.pump();
  };
  h.state.published = false;
  notify();
  assert.deepEqual(h.frames, []);
  h.state.published = true;
  notify();
  h.settle();
  notify();
  assert.deepEqual(h.frames, [savedPolicy(true)], "an unchanged value is not described again");

  h.state.exposed = false;
  h.state.onExposed = () => h.occupy();
  notify();
  assert.equal(h.frames.length, 1);
  h.settle();
  h.settle(false);
  assert.equal(h.state.aborted, false);
  notify();
  assert.deepEqual(h.frames.slice(1), [savedPolicy(false), savedPolicy(false)], "an unwritten description is not remembered");
  h.settle();

  // A notification still waiting when the subscription ends is answered by the next.
  h.exchange.markPolicyStale();
  h.exchange.retireSubscription();
  h.pump();
  assert.deepEqual(h.frames.slice(3), [savedPolicy(false)], "a new subscription is told again");
});

test("saved exchange: facts that do not answer the request are unknown, and an unfit row is refused", async () => {
  const unknown = { kind: "unknown" };
  const wrong: readonly (readonly [SavedReadType, unknown])[] = [
    ["saved_list_request", { ...WINDOW, hostRunId: "run-2" }],
    ["saved_list_request", { ...WINDOW, offset: 1, entries: ENTRIES.slice(1) }],
    ["saved_list_request", { ...WINDOW, entries: ENTRIES.slice(1) }],
    ["saved_search_request", { ...WINDOW, catalogId: "catalog-2" }],
    ["saved_window_request", { ...WINDOW, resultId: "result-2" }],
    ["saved_list_request", { ...WINDOW, extra: true }],
    ["saved_list_request", STARTED],
  ];
  const h = savedHarness();
  let sequence = 0;
  const answer = async (frame: RosterBridgeSavedRequestFrame, facts: unknown): Promise<unknown> => {
    await h.request(frame);
    await h.calls.at(-1)?.answer(facts);
    const last = h.frames.at(-1);
    h.settle();
    return last;
  };
  for (const [type, facts] of wrong) {
    sequence += 1;
    assert.deepEqual(await answer(read(sequence, type), facts), savedResult("saved_window_result", sequence, unknown));
  }
  for (const facts of [{ ...STARTED, hostRunId: "run-2" }, DELETED, null]) {
    sequence += 1;
    assert.deepEqual(await answer(resume(sequence), facts), savedResult("saved_resume_result", sequence, unknown));
  }
  sequence += 1;
  assert.deepEqual(await answer(remove(sequence), STARTED), savedResult("saved_delete_result", sequence, unknown));
  sequence += 1;
  await h.request(remove(sequence));
  await h.calls.at(-1)?.fail();
  assert.deepEqual(h.frames.at(-1), savedResult("saved_delete_result", sequence, unknown));

  const small = savedHarness({ maxFrameBytes: 600, maxPageBytes: 600, maxSnapshotBytes: 600 });
  await small.request(read(1));
  await small.calls[0].answer({ ...WINDOW, total: 1, entries: [savedEntry("a", "x".repeat(2_000))] });
  assert.deepEqual(small.frames, [savedRefusal("saved_window_result", 1, "unrepresentable")]);
});

test("saved exchange: a lost answer resumes the channel, a lost window frame aborts it", async () => {
  const h = savedHarness();
  await h.request(resume(1));
  await h.calls[0].answer(STARTED);
  h.exchange.markPolicyStale();
  h.settle(false);
  assert.deepEqual(h.frames.map((frame) => frame.type), ["saved_resume_result", "saved_policy"]);
  assert.deepEqual(h.diagnostics, ["saved_accepted", "saved_reply_dropped", "saved_policy_sent"]);
  h.settle();

  await h.request(read(2));
  await h.calls[1].answer(WINDOW);
  h.exchange.markPolicyStale();
  h.settle(false);
  assert.equal(h.state.aborted, true);
  assert.equal(h.diagnostics.at(-1), "send_failed");
  assert.equal(h.frames.at(-1)?.type, "saved_window_begin");
  await assertNextSavedIsServed(h, 3);
});

test("saved exchange: ending delivery aborts a read, leaves a mutation running, and drops every answer", async () => {
  const reading = savedHarness();
  await reading.request(read(1));
  reading.exchange.endDelivery();
  assert.equal(reading.calls[0].signal?.aborted, true);

  const resuming = savedHarness();
  await resuming.request(resume(1));
  resuming.occupy();
  resuming.exchange.accept(read(2));
  resuming.exchange.markPolicyStale();
  resuming.exchange.endDelivery();
  assert.equal(resuming.exchange.hasWork(true), false);
  assert.equal(resuming.views[0].disposals, 0, "the view is released as its own step");
  resuming.exchange.disposeView();
  assert.equal(resuming.views[0].disposals, 1);
  const before = [...resuming.diagnostics];
  await resuming.calls[0].answer(STARTED);
  assert.deepEqual(resuming.frames, []);
  assert.deepEqual(resuming.diagnostics, before);

  // A fenced channel that has not ended delivery yet drops the answer and says so.
  const fenced = savedHarness();
  await fenced.request(remove(1));
  fenced.state.live = false;
  assert.equal(fenced.calls[0].guard(), false);
  await fenced.calls[0].answer(DELETED);
  assert.deepEqual(fenced.frames, []);
  assert.equal(fenced.diagnostics.at(-1), "saved_reply_dropped");
});

// -------------------------------------------------- the binding around it

/** The owner's end of one channel. Every owner write waits for the test. */
class HeldChannel implements PeerByteChannel {
  readonly lane = "app";
  readonly label = "synthetic-held";
  readonly peerKey = PEER;
  readonly bufferedAmount = 0;
  readonly sent: RosterBridgeFrame[] = [];
  closes = 0;
  readonly #writes: { resolve: () => void; reject: (error: Error) => void }[] = [];
  #handler: ((bytes: Buffer) => void) | null = null;
  #resolveClosed: (value: PeerChannelClose) => void = () => undefined;
  readonly closed = new Promise<PeerChannelClose>((resolve) => {
    this.#resolveClosed = resolve;
  });

  send(bytes: Uint8Array): Promise<void> {
    this.sent.push(decodeRosterBridgeFrame(Buffer.from(bytes)));
    return new Promise<void>((resolve, reject) => {
      this.#writes.push({ resolve, reject });
    });
  }

  close(): Promise<void> {
    this.closes += 1;
    this.#resolveClosed({ code: 1000, reason: "test" });
    return Promise.resolve();
  }

  onMessage(handler: (bytes: Buffer) => void): () => void {
    this.#handler = handler;
    return () => {
      this.#handler = null;
    };
  }

  /** Deliver one viewer frame. */
  write(frame: RosterBridgeFrame): void {
    this.#handler?.(encodeRosterBridgeFrame(frame));
  }

  /** Settle the oldest outstanding write, then let the owner take its next step. */
  settle(written = true): Promise<void> {
    const write = this.#writes.shift();
    assert.ok(write, "a write is outstanding");
    if (written) write.resolve();
    else write.reject(new Error("lost send"));
    return settleMicrotasks();
  }

  async drain(): Promise<void> {
    while (this.#writes.length > 0) await this.settle();
  }

  types(): string[] {
    return this.sent.map((frame) => frame.type);
  }
}

function ownerRow(id: string): NativeInstanceView {
  return {
    id,
    label: `Row ${id}`,
    workspace: `/owner/work-${id}`,
    agentDir: "/owner/.pi/agent",
    lifecycle: "alive",
    busy: null,
    pendingInput: null,
    inputSurface: false,
    nativeSession: null,
    backgroundTasks: null,
    backgroundShells: null,
    activeTasks: null,
    activeShells: null,
    hasLiveProcess: true,
    activity: [],
  };
}

/** A catalog of three entries, answered in one window. */
function savedView(): OwnerSavedCatalogView {
  const window = async (request: { readonly hostRunId: string; readonly offset: number }) => ({
    ...WINDOW, hostRunId: request.hostRunId, offset: request.offset,
  });
  return {
    list: window,
    search: window,
    window,
    resume: async () => ({ kind: "unknown" as const }),
    remove: async () => ({ kind: "unknown" as const }),
    dispose: () => undefined,
  };
}

async function bindingHarness(
  t: TestContext,
  offered: readonly string[] = [ROSTER_BRIDGE_REVIEW_SETTINGS_CAPABILITY],
  createView: () => OwnerSavedCatalogView = savedView,
) {
  const channel = new HeldChannel();
  const provider = heldProvider();
  const diagnostics: string[] = [];
  const state = { enabled: true, revision: 1 };
  const snapshot = () => Object.freeze({
    hostRunId: RUN,
    revision: state.revision,
    rows: Object.freeze(["a", "b", "c"].map(ownerRow)),
  });
  let publish: (value: ReturnType<typeof snapshot>) => void = () => undefined;
  const host = createRosterBridgeHost({
    inventory: {
      watchInventory: (listener) => {
        publish = listener;
        return { snapshot: snapshot(), unsubscribe: () => undefined };
      },
    },
    authorizePeer: () => true,
    bounds: { maxRowsPerPage: 1 },
    onDiagnostic: (event) => diagnostics.push(event.code),
    savedCatalogView: createView,
    remoteHistoryDeleteExposed: () => false,
    reviewSettingsProvider: provider.handle,
    remoteReviewSettingsExposed: () => state.enabled,
  });
  host.attach(channel);
  t.after(async () => {
    await host.stopAll();
    await channel.close();
  });
  return {
    channel,
    host,
    state,
    calls: provider.calls,
    diagnostics,
    hello(): void {
      channel.write({
        type: "hello",
        service: ROSTER_BRIDGE_SERVICE,
        major: ROSTER_BRIDGE_MAJOR,
        minor: ROSTER_BRIDGE_MINOR,
        capabilities: [ROSTER_BRIDGE_REQUIRED_CAPABILITY, ...offered],
      });
    },
    emit(): void {
      state.revision += 1;
      publish(snapshot());
    },
    async subscribe(subscriptionId: string): Promise<void> {
      channel.write({ type: "subscribe", subscriptionId });
      await channel.drain();
    },
  };
}

async function readyBinding(t: TestContext, offered?: readonly string[], createView?: () => OwnerSavedCatalogView) {
  const h = await bindingHarness(t, offered, createView);
  h.hello();
  await h.channel.drain();
  await h.subscribe("sub-1");
  const published = h.channel.sent.length;
  return { ...h, since: () => h.channel.sent.slice(published), typesSince: () => h.channel.types().slice(published) };
}

test("review settings binding: the opt-in is described after the first complete snapshot only", async (t) => {
  const h = await bindingHarness(t);
  h.hello();
  await h.channel.drain();
  h.channel.write({ type: "subscribe", subscriptionId: "sub-1" });
  h.host.notifyReviewSettingsPolicy?.();
  await h.channel.drain();
  h.emit();
  await h.channel.drain();
  const snapshot = ["snapshot_begin", "snapshot_page", "snapshot_page", "snapshot_page", "snapshot_end"];
  assert.deepEqual(h.channel.types(), ["hello_ack", ...snapshot, "review_settings_policy", ...snapshot]);
});

test("review settings binding: roster, Saved, and Review-settings frames alternate on the one slot", async (t) => {
  const h = await readyBinding(t, [ROSTER_BRIDGE_SAVED_CAPABILITY, ROSTER_BRIDGE_REVIEW_SETTINGS_CAPABILITY]);
  // The first roster frame holds the slot while all three families queue work.
  h.emit();
  h.channel.write({
    type: "saved_list_request", requestId: "saved-1", hostRunId: RUN, query: "", offset: 0, count: 3, sequence: 1,
  });
  h.channel.write(begin(1));
  await settleMicrotasks();
  await h.calls[0].answer({ kind: "accepted", payload: LARGE });
  await h.channel.drain();
  assert.deepEqual(h.typesSince(), [
    "snapshot_begin", "review_settings_payload_begin", "saved_window_begin",
    "snapshot_page", "review_settings_payload_chunk", "saved_window_page",
    "snapshot_page", "review_settings_payload_chunk", "saved_window_page",
    "snapshot_page", "review_settings_payload_end", "saved_window_page",
    "snapshot_end", "saved_window_end",
  ]);
});

test("review settings binding: Saved and Review-settings frames alternate on an idle roster", async (t) => {
  const h = await readyBinding(t, [ROSTER_BRIDGE_SAVED_CAPABILITY, ROSTER_BRIDGE_REVIEW_SETTINGS_CAPABILITY]);
  h.channel.write({
    type: "saved_list_request", requestId: "saved-1", hostRunId: RUN, query: "", offset: 0, count: 3, sequence: 1,
  });
  h.channel.write(begin(1));
  await settleMicrotasks();
  await h.calls[0].answer({ kind: "accepted", payload: LARGE });
  await h.channel.drain();
  assert.deepEqual(h.typesSince(), [
    "saved_window_begin", "review_settings_payload_begin",
    "saved_window_page", "review_settings_payload_chunk",
    "saved_window_page", "review_settings_payload_chunk",
    "saved_window_page", "review_settings_payload_end",
    "saved_window_end",
  ]);
});

test("review settings binding: a same-run resubscribe keeps the provider slot occupied", async (t) => {
  const h = await readyBinding(t);
  h.channel.write(begin(1));
  await settleMicrotasks();
  assert.equal(h.calls.length, 1);
  h.channel.write({ type: "unsubscribe", subscriptionId: "sub-1" });
  await h.subscribe("sub-2");
  assert.equal(h.calls[0].guard(), false);
  assert.equal(h.channel.sent.at(-1)?.type, "review_settings_policy", "the new subscription is told the opt-in again");

  h.channel.write(begin(2));
  await h.channel.drain();
  await h.calls[0].answer({ kind: "accepted", payload: LARGE });
  await h.channel.drain();
  h.channel.write(begin(3));
  await settleMicrotasks();
  await h.calls[1].answer({ kind: "accepted", payload: LARGE });
  await h.channel.drain();
  const answers = h.since().filter((frame) =>
    frame.type.startsWith("review_settings_") && frame.type !== "review_settings_policy");
  assert.deepEqual(answers[0], refused(2, "busy"));
  assert.deepEqual(answers.slice(1).map((frame) => frame.type), PAYLOAD_TYPES);
  assert.ok(answers.slice(1).every((frame) => "requestId" in frame && frame.requestId === "3"));
});

test("review settings binding: a lost fixed answer resumes the channel", async (t) => {
  const h = await readyBinding(t);
  h.state.enabled = false;
  h.channel.write(begin(1));
  h.host.notifyReviewSettingsPolicy?.();
  const before = h.diagnostics.length;
  await h.channel.settle(false);
  await h.channel.drain();
  assert.deepEqual(h.typesSince(), ["review_settings_result", "review_settings_policy"]);
  assert.deepEqual(h.diagnostics.slice(before), ["review_settings_reply_dropped", "review_settings_policy_sent"]);
  assert.equal(h.channel.closes, 0);
});

test("review settings binding: a lost payload frame closes the channel ahead of every queued frame", async (t) => {
  const h = await readyBinding(t);
  h.channel.write(begin(1));
  await settleMicrotasks();
  await h.calls[0].answer({ kind: "accepted", payload: LARGE });
  // A roster snapshot and a refusal wait behind the payload frame that is lost.
  h.emit();
  h.channel.write(begin(2));
  const before = h.diagnostics.length;
  await h.channel.settle(false);
  assert.deepEqual(h.since().map((frame) => (frame.type === "error" ? frame.code : frame.type)),
    ["review_settings_payload_begin", "send_failed"]);
  assert.equal(h.channel.closes, 1);
  assert.deepEqual(h.diagnostics.slice(before), ["send_failed", "send_failed", "channel_closed"]);
});

test("review settings binding: a frame before hello or outside the negotiated set is a violation", async (t) => {
  const early = await bindingHarness(t);
  early.channel.write(begin(1));
  const legacy = await readyBinding(t, []);
  legacy.channel.write(begin(1));
  for (const h of [early, legacy]) {
    await settleMicrotasks();
    const last = h.channel.sent.at(-1);
    assert.ok(last?.type === "error" && last.code === "bad_frame");
    assert.equal(h.channel.closes, 1);
    assert.equal(h.diagnostics.includes("protocol_violation"), true);
    assert.equal(h.calls.length, 0);
  }
  assert.equal(legacy.channel.types().includes("review_settings_policy"), false);
});

/** A subscribed binding that negotiated Saved alone, over a view the test answers. */
async function savedBinding(t: TestContext) {
  const calls: SavedCall[] = [];
  /** What the owner had written when its view was released. */
  const disposedAfter: string[][] = [];
  let written = (): string[] => [];
  const h = await readyBinding(t, [ROSTER_BRIDGE_SAVED_CAPABILITY], () =>
    heldView(calls, () => disposedAfter.push(written())));
  written = () => h.channel.types();
  return { ...h, calls, disposedAfter };
}

test("saved binding: the delete policy is described after the first complete snapshot only", async (t) => {
  const h = await bindingHarness(t, [ROSTER_BRIDGE_SAVED_CAPABILITY]);
  h.hello();
  await h.channel.drain();
  h.channel.write({ type: "subscribe", subscriptionId: "sub-1" });
  h.host.notifySavedPolicy?.();
  await h.channel.drain();
  h.emit();
  await h.channel.drain();
  const snapshot = ["snapshot_begin", "snapshot_page", "snapshot_page", "snapshot_page", "snapshot_end"];
  assert.deepEqual(h.channel.types(), ["hello_ack", ...snapshot, "saved_policy", ...snapshot]);
  assert.deepEqual(h.channel.sent[6], savedPolicy(false));
});

test("saved binding: a waiting result goes ahead of a refusal, one per roster frame", async (t) => {
  const h = await savedBinding(t);
  h.channel.write(resume(1));
  await settleMicrotasks();
  h.emit();
  h.channel.write(read(2));
  await h.calls[0].answer(STARTED);
  await h.channel.drain();
  assert.deepEqual(h.typesSince(), [
    "snapshot_begin", "saved_resume_result", "snapshot_page", "saved_window_result",
    "snapshot_page", "snapshot_page", "snapshot_end",
  ]);
  assert.deepEqual(h.since()[1], savedResult("saved_resume_result", 1, STARTED));
  assert.deepEqual(h.since()[3], savedRefusal("saved_window_result", 2, "busy"));
});

test("saved binding: a same-run resubscribe ends a read and keeps a resume", async (t) => {
  const h = await savedBinding(t);
  const resubscribe = async (subscriptionId: string, next: string): Promise<void> => {
    h.channel.write({ type: "unsubscribe", subscriptionId });
    await h.subscribe(next);
  };
  h.channel.write(read(1));
  await settleMicrotasks();
  await resubscribe("sub-1", "sub-2");
  assert.equal(h.calls[0].signal?.aborted, true);
  assert.equal(h.calls[0].guard(), false);
  const before = h.channel.sent.length;
  await h.calls[0].answer(WINDOW);
  assert.equal(h.channel.sent.length, before, "the retired read writes nothing to the new subscription");

  h.channel.write(resume(2));
  await settleMicrotasks();
  await resubscribe("sub-2", "sub-3");
  assert.equal(h.calls[1].guard(), true);
  await h.calls[1].answer(STARTED);
  await h.channel.drain();
  assert.deepEqual(h.channel.sent.at(-1), savedResult("saved_resume_result", 2, STARTED));
  assert.equal(h.disposedAfter.length, 0, "one view serves every subscription of the channel");
});

test("saved binding: a stop tells the viewer first, then releases the view once", async (t) => {
  const h = await savedBinding(t);
  h.channel.write(read(1));
  await settleMicrotasks();
  await h.host.stopAll();
  assert.equal(h.calls[0].signal?.aborted, true);
  assert.equal(h.disposedAfter.length, 1);
  assert.equal(h.disposedAfter[0].at(-1), "error");
  const written = h.channel.sent.length;
  await h.calls[0].answer(WINDOW);
  h.channel.write(read(2));
  await h.channel.close();
  await settleMicrotasks();
  assert.equal(h.channel.sent.length, written);
  assert.equal(h.disposedAfter.length, 1);
});

test("saved binding: a lost window frame closes the channel ahead of every queued frame", async (t) => {
  const h = await savedBinding(t);
  h.channel.write(read(1));
  await settleMicrotasks();
  await h.calls[0].answer(WINDOW);
  h.emit();
  h.channel.write(resume(2));
  const before = h.diagnostics.length;
  await h.channel.settle(false);
  assert.deepEqual(h.since().map((frame) => (frame.type === "error" ? frame.code : frame.type)),
    ["saved_window_begin", "send_failed"]);
  assert.equal(h.channel.closes, 1);
  assert.deepEqual(h.diagnostics.slice(before), ["send_failed", "send_failed", "channel_closed"]);
  assert.equal(h.disposedAfter.length, 1);
});

test("saved binding: a frame before hello or outside the negotiated set is a violation", async (t) => {
  let views = 0;
  const createView = (): OwnerSavedCatalogView => {
    views += 1;
    return savedView();
  };
  const early = await bindingHarness(t, [ROSTER_BRIDGE_SAVED_CAPABILITY], createView);
  early.channel.write(read(1));
  const legacy = await readyBinding(t, [], createView);
  legacy.channel.write(read(1));
  for (const h of [early, legacy]) {
    await settleMicrotasks();
    const last = h.channel.sent.at(-1);
    assert.ok(last?.type === "error" && last.code === "bad_frame");
    assert.equal(h.channel.closes, 1);
  }
  assert.equal(views, 0);
  assert.equal(legacy.channel.types().includes("saved_policy"), false);
});
