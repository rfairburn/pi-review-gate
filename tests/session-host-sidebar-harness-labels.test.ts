/**
 * #1132: a live card's status line names its harness (`Pi`, `Codex`, `Claude`)
 * where it used to say `agent`.
 *
 * Everything is read from the ACTUAL rendered rows. The name comes only from the
 * row's typed backend; a remote row on a channel that could not report one keeps
 * the generic unpainted `agent`; the name is never bold and never changes a state
 * colour; and no card gains a row, a cell of width, or loses status text to the
 * one cell `Claude` is longer than `agent`.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { visibleWidth } from "pi-session-host-tui";
import { SidebarController, type SidebarItem } from "../src/session-host/sidebar";
import type { SessionBackend } from "../src/session-host/session-backend";
import type { RemoteSessionMetadata } from "../src/session-host/network/roster-metadata";
import type { PeerUiHost, PeerUiSnapshot } from "../src/session-host/peer-ui-protocol";

const SGR_PATTERN = /\x1b\[[0-9;]*m/g;
const TOGGLE = "\x1b[1;3D";
const BACKENDS: readonly SessionBackend[] = ["pi", "codex", "claude"];
const NAMES = { pi: "Pi", codex: "Codex", claude: "Claude" } as const;

/** Exact generated SGR parameters, restated as literals rather than read from the palette. */
const SGR = {
  dark: {
    canvas: "38;2;222;224;225;49",
    label: { pi: "38;2;167;152;215", codex: "38;2;93;179;186", claude: "38;2;222;141;90" },
    running: "1;38;2;104;183;141",
    waiting: "1;38;2;205;154;34",
    idle: "38;2;157;165;169",
    unknown: "38;2;126;136;142",
  },
  light: {
    canvas: "38;2;59;63;65;49",
    label: { pi: "38;2;116;89;180", codex: "38;2;40;122;129", claude: "38;2;164;84;23" },
    running: "1;38;2;51;126;88",
    waiting: "1;38;2;143;104;2",
    idle: "38;2;103;113;118",
    unknown: "38;2;135;144;149",
  },
} as const;

const STATES = {
  running: { busy: true, pendingInput: false },
  waiting: { busy: false, pendingInput: true },
  idle: { busy: false, pendingInput: false, activeTasks: 0, activeShells: 0 },
  unknown: { busy: null, pendingInput: null },
} as const;

function item(overrides: Partial<SidebarItem> & { id: string }): SidebarItem {
  return {
    label: `row-${overrides.id}`,
    workspace: "/ws",
    agentDir: "/agents",
    lifecycle: "alive",
    busy: false,
    pendingInput: false,
    inputSurface: false,
    activity: [],
    ...overrides,
  };
}

function remoteRow(overrides: Partial<RemoteSessionMetadata> & { id: string }): RemoteSessionMetadata {
  return {
    label: `row-${overrides.id}`,
    workspace: "/remote/ws",
    lifecycle: "alive",
    hasLiveProcess: true,
    busy: false,
    pendingInput: false,
    inputSurface: false,
    activity: [],
    nativeSession: null,
    backgroundTasks: null,
    backgroundShells: null,
    activeTasks: null,
    activeShells: null,
    ...overrides,
  };
}

function snapshot(roster: PeerUiHost["roster"]): PeerUiSnapshot {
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
    hosts: [{
      id: "h1",
      label: "studio",
      host: "10.0.0.5",
      port: 8443,
      state: "connected",
      fingerprint: null,
      message: null,
      reconnectSuppressed: false,
      previouslyConnected: true,
      roster,
    }],
    trustedPeers: [],
    consents: [],
    notice: null,
  };
}

function controllerWith(options: {
  readonly items?: readonly SidebarItem[];
  readonly roster?: PeerUiHost["roster"];
  readonly theme?: "dark" | "light";
}): SidebarController {
  const controller = new SidebarController({ initialVisible: false, theme: options.theme ?? "dark" });
  controller.updateItems(options.items ?? []);
  if (options.roster !== undefined) controller.setPeerUiSnapshot(snapshot(options.roster));
  controller.handleInput(TOGGLE);
  assert.equal(controller.focus, "sidebar");
  return controller;
}

const plain = (line: string): string => line.replace(SGR_PATTERN, "");

/** The raw status row of one card: directly below a local title, two rows below a remote one. */
function statusRow(controller: SidebarController, id: string, offset: 1 | 2, cols = 60): string {
  const lines = controller.renderRoster(cols, 60).lines;
  const title = lines.findIndex((line) => plain(line).trimEnd() === `row-${id}`);
  assert.ok(title >= 0, `the ${id} card is drawn with its unchanged title`);
  return lines[title + offset] ?? "";
}

test("the three harnesses are named together on their own local status rows", () => {
  const controller = controllerWith({
    items: [
      item({ id: "a", backend: "claude", busy: true }),
      item({ id: "b", backend: "codex", activeTasks: 0, activeShells: 0 }),
      // An ordinary Pi row carries no backend at all.
      item({ id: "c", busy: true, pendingInput: true }),
    ],
  });
  controller.select("a");
  assert.deepEqual(["a", "b", "c"].map((id) => plain(statusRow(controller, id, 1)).trimEnd()), [
    "> Claude running | input none",
    "  Codex idle | input none",
    "  Pi running | input pending",
  ]);
});

test("the name comes from the typed backend, never from a title or an activity", () => {
  const controller = controllerWith({
    items: [item({ id: "x", label: "Claude", activity: ["Codex"], nativeSession: null, busy: true })],
  });
  const lines = controller.renderRoster(60, 30).lines.map((line) => plain(line).trimEnd());
  assert.equal(lines[lines.indexOf("Claude") + 1], "  Pi running | input none");
});

test("local and remote rows paint the exact unbolded name and the unchanged state value", () => {
  for (const theme of ["dark", "light"] as const) {
    const sgr = SGR[theme];
    const ground = `\x1b[0m\x1b[${sgr.canvas}m`;
    for (const backend of BACKENDS) {
      for (const state of Object.keys(STATES) as (keyof typeof STATES)[]) {
        const facts = { ...STATES[state], ...(backend === "pi" ? {} : { backend }) };
        const local = statusRow(controllerWith({ theme, items: [item({ id: "x", ...facts })] }), "x", 1);
        const expected = `${ground}  \x1b[${sgr.label[backend]}m${NAMES[backend]}${ground} `
          + `\x1b[${sgr[state]}m${state}${ground} | input `;
        assert.ok(local.startsWith(expected), `${theme} ${backend} ${state}: ${JSON.stringify(local)}`);
        const remote = statusRow(controllerWith({
          theme,
          roster: { state: "current", rows: [remoteRow({ id: "x", ...facts })], backendReported: true },
        }), "x", 2);
        assert.equal(remote, local, `${theme} ${backend} ${state}: a remote card paints exactly the local row`);
      }
    }
  }
});

test("a remote row is generic exactly when its channel could not report a backend, current or stale", () => {
  const ground = `\x1b[0m\x1b[${SGR.dark.canvas}m`;
  const rows = [remoteRow({ id: "x", busy: true }), remoteRow({ id: "y", busy: true, backend: "claude" })];
  for (const state of ["current", "stale"] as const) {
    // Negotiated (`true`) and an older DTO (absent) both mean an absent backend is Pi.
    for (const reported of [{ backendReported: true }, {}]) {
      const controller = controllerWith({ roster: { state, rows, ...reported } });
      assert.equal(plain(statusRow(controller, "x", 2)).trimEnd(), "  Pi running | input none");
      assert.equal(plain(statusRow(controller, "y", 2)).trimEnd(), "  Claude running | input none");
    }
    const generic = statusRow(controllerWith({
      roster: { state, rows: rows.slice(0, 1), backendReported: false },
    }), "x", 2);
    assert.ok(generic.startsWith(`${ground}  agent \x1b[${SGR.dark.running}mrunning${ground} | input `),
      `${state}: the generic label is unpainted: ${JSON.stringify(generic)}`);
  }
});

test("the Network activity summary shares the identity rules as plain text", () => {
  for (const [roster, label] of [
    [{ backendReported: true, rows: [remoteRow({ id: "x", busy: true, backend: "claude" })] }, "Claude"],
    [{ backendReported: true, rows: [remoteRow({ id: "x", busy: true, backend: "codex" })] }, "Codex"],
    [{ backendReported: true, rows: [remoteRow({ id: "x", busy: true })] }, "Pi"],
    [{ rows: [remoteRow({ id: "x", busy: true })] }, "Pi"],
    [{ backendReported: false, rows: [remoteRow({ id: "x", busy: true })] }, "agent"],
  ] as const) {
    const controller = controllerWith({ roster: { state: "current", ...roster } });
    controller.openPeerMenu();
    const line = controller.renderForm(140, 30).lines.find((row) => plain(row).includes("row-x")) ?? "";
    assert.equal(plain(line).trimEnd(),
      `  - studio: row-x | ${label} running | input none | bg tasks unknown | shells unknown | /remote/ws`);
    assert.deepEqual([...new Set(line.match(SGR_PATTERN) ?? [])], ["\x1b[0m", `\x1b[${SGR.dark.canvas}m`],
      "no palette role reaches the summary");
  }
});

test("a narrow Claude row reclaims one separator cell and shows the same status text as `agent`", () => {
  const facts = { busy: true, pendingInput: true };
  const claude = controllerWith({ items: [item({ id: "x", backend: "claude", ...facts })] });
  // The exact boundary: the whole row is 32 cells, so 32 keeps ` | ` and 31 reclaims.
  for (const [cols, expected] of [
    [35, "  Claude running | input pending"],
    [32, "  Claude running | input pending"],
    [31, "  Claude running| input pending"],
    [30, "  Claude running| input pen..."],
  ] as const) {
    assert.equal(plain(statusRow(claude, "x", 1, cols)).trimEnd(), expected, `${cols} columns`);
  }

  // The text after the label, ignoring only the blanks around the separator.
  const statusText = (row: string, label: string): string => {
    const text = plain(row).trimEnd();
    assert.ok(text.startsWith(`  ${label} `), text);
    return text.slice(label.length + 3).replace(/ (?=\||\.\.\.$)/gu, "");
  };
  for (const state of Object.keys(STATES) as (keyof typeof STATES)[]) {
    const rows = (backend?: SessionBackend): RemoteSessionMetadata[] =>
      [remoteRow({ id: "x", ...STATES[state], ...(backend === undefined ? {} : { backend }) })];
    const generic = controllerWith({ roster: { state: "current", rows: rows(), backendReported: false } });
    const local = controllerWith({ items: [item({ id: "x", backend: "claude", ...STATES[state] })] });
    const remote = controllerWith({ roster: { state: "current", rows: rows("claude"), backendReported: true } });
    const codex = controllerWith({ items: [item({ id: "x", backend: "codex", ...STATES[state] })] });
    // From 19 columns up, every state word is drawn whole.
    for (let cols = 19; cols <= 40; cols += 1) {
      const baseline = statusRow(generic, "x", 2, cols);
      for (const row of [statusRow(local, "x", 1, cols), statusRow(remote, "x", 2, cols)]) {
        assert.equal(visibleWidth(plain(row)), cols, "the row never grows past its pane");
        assert.equal(statusText(row, "Claude"), statusText(baseline, "agent"), `${state} at ${cols} columns`);
      }
      // `Codex` is as long as `agent`: it never reclaims, and its row is the same row.
      assert.equal(plain(statusRow(codex, "x", 1, cols)), plain(baseline).replace("agent", "Codex"));
    }
  }
});

test("the harness name adds no row, changes no title, and leaves finished rows alone", () => {
  const draw = (backend?: SessionBackend): string[] => controllerWith({
    items: [
      item({ id: "a", ...(backend === undefined ? {} : { backend }), activity: ["one", "two"] }),
      item({ id: "b", ...(backend === undefined ? {} : { backend }), lifecycle: "exited", exitCode: 0 }),
      item({ id: "c", ...(backend === undefined ? {} : { backend }), lifecycle: "starting", busy: null }),
      item({ id: "d", ...(backend === undefined ? {} : { backend }), lifecycle: "exited" }),
    ],
  }).renderRoster(35, 60).lines;
  const pi = draw();
  for (const backend of ["codex", "claude"] as const) {
    const drawn = draw(backend);
    assert.equal(drawn.length, pi.length);
    assert.deepEqual(drawn.flatMap((line, index) => line === pi[index] ? [] : [plain(line).trimEnd()]),
      [`  ${NAMES[backend]} unknown | input none`, `  ${NAMES[backend]} starting | input none`],
      "only the live and starting rows' status lines differ");
  }
});
