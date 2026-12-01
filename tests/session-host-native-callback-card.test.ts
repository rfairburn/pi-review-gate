/**
 * #822: the per-row callback-delivery state on a session card, its strict
 * reader, and its negotiated roster field.
 *
 * The card shows `callbacks down` (then `down · N missed`) as one extra line
 * directly under the background counts, at their indent, so the card's own
 * activity rows and the gap after the card are unchanged. The value takes the
 * same `statusError` role as a 7+ activity count. The roster field is carried
 * only for a peer that negotiated `roster-callback-health-v1`.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { visibleWidth } from "pi-session-host-tui";
import {
  SidebarController,
  type SidebarAction,
  type SidebarItem,
} from "../src/session-host/sidebar";
import {
  nativeCallbackDeliveryCardValue,
  readNativeCallbackDelivery,
} from "../src/session-host/native-callback-delivery-state";
import {
  parseRemoteSessionMetadata,
  toRemoteSessionMetadata,
  type RemoteSessionMetadata,
} from "../src/session-host/network/roster-metadata";
import {
  ROSTER_BRIDGE_CALLBACK_HEALTH_CAPABILITY,
  ROSTER_BRIDGE_KNOWN_OPTIONAL_CAPABILITIES,
} from "../src/session-host/network/roster-bridge-protocol";
import type { NativeInstanceView } from "../src/session-host/instances";
import type { PeerUiHost, PeerUiSnapshot } from "../src/session-host/peer-ui-protocol";

const SGR = /\x1b\[[0-9;]*m/g;
const ALT_LEFT = "\x1b[1;3D";

function controller(): SidebarController {
  return new SidebarController({
    workspaceBasePath: "/prg-callback-card-test-missing-workspace",
    initialVisible: false,
    onAction: (_action: SidebarAction) => {},
  });
}

function nativeItem(overrides: Partial<SidebarItem> & { id: string }): SidebarItem {
  return {
    label: "Claude Code",
    backend: "claude",
    workspace: "/srv/app",
    agentDir: "",
    lifecycle: "alive",
    hasLiveProcess: true,
    busy: true,
    pendingInput: false,
    inputSurface: false,
    activeTasks: 2,
    activeShells: 0,
    activity: ["Ready"],
    nativeSession: null,
    ...overrides,
  };
}

const focused = new WeakSet<SidebarController>();

function render(sidebar: SidebarController, cols = 35, rows = 30): { raw: string[]; text: string[] } {
  if (!focused.has(sidebar)) {
    sidebar.handleInput(ALT_LEFT);
    focused.add(sidebar);
  }
  const raw = sidebar.renderRoster(cols, rows).lines;
  const text = raw.map((line) => line.replace(SGR, "").trimEnd());
  for (const line of text) assert.ok(visibleWidth(line) <= cols, `row wider than pane: ${line}`);
  return { raw, text };
}

test("#822 the state reader accepts exactly one closed shape and never throws", () => {
  assert.deepEqual(readNativeCallbackDelivery(undefined), { status: "absent" });
  assert.deepEqual(readNativeCallbackDelivery({ state: "degraded", undelivered: 0 }), { status: "valid", value: { state: "degraded", undelivered: 0 } });
  assert.deepEqual(readNativeCallbackDelivery({ state: "degraded", undelivered: 12 }), { status: "valid", value: { state: "degraded", undelivered: 12 } });
  for (const bad of [
    null, 0, "degraded", [], { state: "degraded" }, { state: "ok", undelivered: 0 },
    { state: "degraded", undelivered: -1 }, { state: "degraded", undelivered: 1.5 },
    { state: "degraded", undelivered: Number.MAX_SAFE_INTEGER + 1 }, { state: "degraded", undelivered: 0, reason: "x" },
    Object.create({ state: "degraded", undelivered: 0 }) as unknown,
  ]) {
    assert.deepEqual(readNativeCallbackDelivery(bad), { status: "invalid" }, JSON.stringify(bad));
  }
  const hostile = { get state(): string { throw new Error("boom"); }, undelivered: 0 };
  assert.deepEqual(readNativeCallbackDelivery(hostile), { status: "invalid" });
  assert.equal(nativeCallbackDeliveryCardValue({ state: "degraded", undelivered: 0 }), "down");
  assert.equal(nativeCallbackDeliveryCardValue({ state: "degraded", undelivered: 2 }), "down · 2 missed");
  assert.equal(nativeCallbackDeliveryCardValue({ state: "degraded", undelivered: 123_456 }), "down · 9999+ missed");
});

test("#822 a degraded local card shows the line under its counts, keeps its activity row and the gap, and paints it like 7+", () => {
  const sidebar = controller();
  sidebar.updateItems([
    nativeItem({ id: "row-a", callbackDelivery: { state: "degraded", undelivered: 2 } }),
    nativeItem({ id: "row-b", label: "Codex", backend: "codex", activeTasks: 7 }),
  ]);
  const { raw, text } = render(sidebar);
  const a = text.indexOf("Claude Code");
  assert.ok(a >= 0, JSON.stringify(text));
  assert.deepEqual(text.slice(a, a + 7), [
    "Claude Code",
    text[a + 1],
    "  bg tasks 2 | shells 0",
    "  callbacks down · 2 missed",
    "    Ready",
    "",
    "Codex",
  ], "the line sits inside the card; the gap after the card stays");
  // The value is painted with the same role as a 7+ count; the label is not painted.
  const callbackRaw = raw[a + 3]!;
  const sevenRaw = raw[text.indexOf("Codex") + 2]!;
  const valueSgr = /callbacks (\x1b\[[0-9;]*m)down/.exec(callbackRaw)?.[1];
  const sevenSgr = /bg tasks (\x1b\[[0-9;]*m)7/.exec(sevenRaw)?.[1];
  assert.ok(valueSgr !== undefined && sevenSgr !== undefined, `${JSON.stringify(callbackRaw)} / ${JSON.stringify(sevenRaw)}`);
  assert.equal(valueSgr, sevenSgr, "the same red as a 7+ activity count");
});

test("#822 a card with no state, a malformed state, or a cleared state is unchanged", () => {
  const plain = controller();
  plain.updateItems([nativeItem({ id: "row-a" }), nativeItem({ id: "row-b", label: "Codex", backend: "codex" })]);
  const baseline = render(plain).text;
  assert.equal(baseline.some((line) => line.includes("callbacks")), false);

  const malformed = controller();
  malformed.updateItems([
    nativeItem({ id: "row-a", callbackDelivery: { state: "degraded", undelivered: -3 } as never }),
    nativeItem({ id: "row-b", label: "Codex", backend: "codex" }),
  ]);
  assert.deepEqual(render(malformed).text, baseline, "a malformed state only hides the line");

  const cleared = controller();
  cleared.updateItems([nativeItem({ id: "row-a", callbackDelivery: { state: "degraded", undelivered: 0 } }), nativeItem({ id: "row-b", label: "Codex", backend: "codex" })]);
  assert.ok(render(cleared).text.includes("  callbacks down"));
  cleared.updateItems([nativeItem({ id: "row-a" }), nativeItem({ id: "row-b", label: "Codex", backend: "codex" })]);
  assert.deepEqual(render(cleared).text, baseline, "recovery returns the card to normal");
});

function remoteRow(overrides: Partial<RemoteSessionMetadata> & { id: string }): RemoteSessionMetadata {
  return {
    label: "owner row",
    workspace: "/owner/work",
    lifecycle: "alive",
    hasLiveProcess: true,
    busy: true,
    pendingInput: false,
    inputSurface: false,
    activity: ["Ready"],
    nativeSession: null,
    backgroundTasks: null,
    backgroundShells: null,
    activeTasks: 1,
    activeShells: 0,
    ...overrides,
  };
}

function snapshot(rows: readonly RemoteSessionMetadata[]): PeerUiSnapshot {
  const host: PeerUiHost = {
    id: "h1",
    label: "studio",
    host: "10.0.0.5",
    port: 8443,
    state: "connected",
    fingerprint: null,
    message: null,
    reconnectSuppressed: false,
    previouslyConnected: true,
    roster: { state: "current", rows, hostRunId: "run-alpha:1" },
  };
  return {
    revision: 1,
    status: "ready",
    settings: {
      hostingEnabled: false,
      bindHost: "127.0.0.1",
      bindPort: 8443,
      autoReconnect: false,
      bellEnabled: true,
      viewerNativeInputEnabled: true,
      remoteHistoryDeleteEnabled: true,
    },
    identityFingerprint: "SHA256:local-identity",
    listener: { state: "off", host: null, port: null, message: null },
    hosts: [host],
    trustedPeers: [],
    consents: [],
    notice: null,
  };
}

test("#822 a remote card shows the owner's degraded state the same way", () => {
  const sidebar = controller();
  sidebar.updateItems([]);
  sidebar.setPeerUiSnapshot(snapshot([
    remoteRow({ id: "r-a", label: "owner claude", callbackDelivery: { state: "degraded", undelivered: 1 } }),
    remoteRow({ id: "r-b", label: "owner codex" }),
  ]));
  const { text } = render(sidebar, 35, 40);
  const a = text.indexOf("owner claude");
  assert.ok(a >= 0, JSON.stringify(text));
  assert.equal(text[a + 3], "  bg tasks 1 | shells 0");
  assert.equal(text[a + 4], "  callbacks down · 1 missed");
  assert.equal(text[a + 5], "    Ready");
  assert.equal(text[a + 6], "");
  assert.equal(text[a + 7], "owner codex");
  const b = text.indexOf("owner codex");
  assert.equal(text.slice(b, b + 7).some((line) => line.includes("callbacks")), false);
});

function ownerView(overrides: Partial<NativeInstanceView> = {}): NativeInstanceView {
  return {
    id: "row-a",
    label: "Claude Code",
    backend: "claude",
    workspace: "/srv/app",
    agentDir: "/private/agent",
    lifecycle: "alive",
    hasLiveProcess: true,
    busy: true,
    pendingInput: false,
    inputSurface: false,
    nativeSession: null,
    activity: ["Ready"],
    activeTasks: 1,
    activeShells: 0,
    ...overrides,
  } as NativeInstanceView;
}

test("#822 the roster field rides only a negotiated lane and is strictly decoded", () => {
  assert.equal(ROSTER_BRIDGE_CALLBACK_HEALTH_CAPABILITY, "roster-callback-health-v1");
  assert.ok(ROSTER_BRIDGE_KNOWN_OPTIONAL_CAPABILITIES.includes(ROSTER_BRIDGE_CALLBACK_HEALTH_CAPABILITY));
  const degraded = ownerView({ callbackDelivery: { state: "degraded", undelivered: 2 } });
  const legacy = toRemoteSessionMetadata(degraded);
  assert.equal("callbackDelivery" in legacy, false, "an un-negotiated peer gets the exact legacy row");
  const negotiated = toRemoteSessionMetadata(degraded, { callbackDelivery: true });
  assert.deepEqual(negotiated.callbackDelivery, { state: "degraded", undelivered: 2 });
  assert.equal("agentDir" in negotiated, false, "nothing private rides along");
  assert.equal("callbackDelivery" in toRemoteSessionMetadata(ownerView(), { callbackDelivery: true }), false, "a healthy row omits it");

  // The viewer's strict decoder round-trips a valid state and refuses a malformed one.
  assert.deepEqual(parseRemoteSessionMetadata(JSON.parse(JSON.stringify(negotiated)))?.callbackDelivery, { state: "degraded", undelivered: 2 });
  const malformed = { ...JSON.parse(JSON.stringify(negotiated)), callbackDelivery: { state: "degraded", undelivered: "2" } };
  assert.equal(parseRemoteSessionMetadata(malformed), null, "a malformed state is a malformed row, never a guess");
  const extra = { ...JSON.parse(JSON.stringify(negotiated)), callbackDelivery: { state: "degraded", undelivered: 2, reason: "unbound" } };
  assert.equal(parseRemoteSessionMetadata(extra), null, "no reason code or other key can ride along");
});
