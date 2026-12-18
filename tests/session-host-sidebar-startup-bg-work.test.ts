/**
 * #841 and #1180: the startup card and the background-only `bg work` status are
 * the same on every harness, on a local card and a projected remote card alike.
 *
 * Everything is read from the ACTUAL rendered rows. Both are presentation only:
 * titles, input, counts, activity, card height, lifecycle failures, and the
 * stop/remove gate keep stating exactly what the row reported.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { visibleWidth } from "pi-session-host-tui";
import type { NativeStatusSupportMap } from "../src/session-host/native-status";
import type { RemoteSessionMetadata } from "../src/session-host/network/roster-metadata";
import type { PeerUiHost, PeerUiSnapshot } from "../src/session-host/peer-ui-protocol";
import type { SessionBackend } from "../src/session-host/session-backend";
import { SidebarController, type SidebarAction, type SidebarItem } from "../src/session-host/sidebar";

const SGR_PATTERN = /\x1b\[[0-9;]*m/g;
const TOGGLE = "\x1b[1;3D";
const BACKENDS: readonly SessionBackend[] = ["pi", "codex", "claude"];
const NAMES = { pi: "Pi", codex: "Codex", claude: "Claude" } as const;
/** Exact generated SGR parameters, restated as literals rather than read from the palette. */
const SGR = {
  dark: {
    canvas: "38;2;222;224;225;49",
    label: { pi: "38;2;167;152;215", codex: "38;2;93;179;186", claude: "38;2;222;141;90" },
    starting: "1;38;2;105;173;208",
    bgWork: "1;38;2;105;173;208",
  },
  light: {
    canvas: "38;2;59;63;65;49",
    label: { pi: "38;2;116;89;180", codex: "38;2;40;122;129", claude: "38;2;164;84;23" },
    // Light's existing `starting` is unbolded; `bg work` is bold in both.
    starting: "38;2;47;120;153",
    bgWork: "1;38;2;47;120;153",
  },
} as const;
const ALL_SUPPORTED: NativeStatusSupportMap = {
  agent: "supported", input: "supported", tasks: "supported", shells: "supported", activity: "supported",
};

type Facts = Partial<Pick<SidebarItem, "label" | "lifecycle" | "busy" | "pendingInput" | "inputSurface"
  | "activeTasks" | "activeShells" | "backgroundTasks" | "backgroundShells" | "activity" | "exitCode"
  | "nativeSession" | "statusSupport">>;
type Surface = "local" | "remote";

/** A hosted provider row declares its applicability; a Pi row never does. */
function identity(backend: SessionBackend): Pick<SidebarItem, "backend" | "statusSupport"> {
  return backend === "pi" ? {} : { backend, statusSupport: ALL_SUPPORTED };
}

function peerSnapshot(rows: readonly RemoteSessionMetadata[], backendReported: boolean): PeerUiSnapshot {
  const roster: PeerUiHost["roster"] = { state: "current", rows, backendReported };
  return {
    revision: 1,
    status: "ready",
    settings: {
      hostingEnabled: false, bindHost: "127.0.0.1", bindPort: 8443, autoReconnect: false,
      bellEnabled: true, viewerNativeInputEnabled: true, remoteHistoryDeleteEnabled: true,
    },
    identityFingerprint: "SHA256:local-identity",
    listener: { state: "off", host: null, port: null, message: null },
    hosts: [{
      id: "h1", label: "studio", host: "10.0.0.5", port: 8443, state: "connected", fingerprint: null,
      message: null, reconnectSuppressed: false, previouslyConnected: true, roster,
    }],
    trustedPeers: [],
    consents: [],
    notice: null,
  };
}

/** One card on one surface; `draw` updates that same row and returns its raw rows. */
function card(surface: Surface, backend: SessionBackend, options: {
  readonly theme?: "dark" | "light";
  readonly cols?: number;
  readonly backendReported?: boolean;
} = {}): (facts: Facts) => string[] {
  const controller = new SidebarController({ initialVisible: false, theme: options.theme ?? "dark" });
  controller.handleInput(TOGGLE);
  return (facts) => {
    const row = {
      id: "row", label: "row", workspace: "/ws", lifecycle: "alive" as const, hasLiveProcess: true,
      busy: null, pendingInput: null, inputSurface: false, activity: [], nativeSession: null,
      backgroundTasks: null, backgroundShells: null, activeTasks: null, activeShells: null,
      ...identity(backend), ...facts,
    };
    if (surface === "local") controller.updateItems([{ ...row, agentDir: "/agents" }]);
    else controller.setPeerUiSnapshot(peerSnapshot([row], options.backendReported ?? true));
    const lines = controller.renderRoster(options.cols ?? 35, 40).lines;
    const end = lines.findIndex((line) => plain(line).includes("Saved conversations"));
    assert.ok(end > 1, JSON.stringify(lines.map(plain)));
    // Drop the pane header, and a remote card's one extra owner-host row.
    const drawn = lines.slice(1, end);
    if (surface === "remote") assert.equal(plain(drawn.splice(1, 1)[0]!).trimEnd(), "  host studio");
    return drawn;
  };
}

const plain = (line: string): string => line.replace(SGR_PATTERN, "");
const text = (lines: readonly string[]): string[] => lines.map((line) => plain(line).trimEnd());

/** Every harness on both surfaces. */
function everyCard(run: (backend: SessionBackend, surface: Surface, where: string) => void): void {
  for (const backend of BACKENDS) {
    for (const surface of ["local", "remote"] as const) run(backend, surface, `${surface} ${backend}`);
  }
}

/** The caption each harness's manager row carries before any title is known. */
const untitled = (backend: SessionBackend): string => backend === "pi" ? "(session starting)" : NAMES[backend];

test("a starting card names its harness, keeps real facts, and follows the title and the end of startup", () => {
  everyCard((backend, surface, where) => {
    const name = NAMES[backend];
    const draw = card(surface, backend);
    assert.deepEqual(text(draw({ label: untitled(backend), lifecycle: "starting" })),
      [name, `  ${name} starting | input unknown`, "  bg tasks unknown | shells unknown", "", ""], where);
    // Facts observed during startup are drawn as reported, never forced unknown.
    const observed: Facts = {
      lifecycle: "starting", busy: false, pendingInput: true, activeTasks: 2, activeShells: 0,
      activity: ["Loading tools"],
    };
    assert.deepEqual(text(draw({ label: untitled(backend), ...observed })),
      [name, `  ${name} starting | input pending`, "  bg tasks 2 | shells 0", "    Loading tools", ""], where);
    // A title may arrive before startup ends...
    const titled: Facts = backend === "pi"
      ? { label: "Real title", nativeSession: { sessionId: "session-1", epoch: 1, name: "Real title" } }
      : { label: "Real title" };
    assert.deepEqual(text(draw({ ...titled, ...observed })).slice(0, 2),
      ["Real title", `  ${name} starting | input pending`], where);
    // ...or after it: the normal status replaces `starting` either way.
    const ready: Facts = {
      busy: false, pendingInput: false, activeTasks: 0, activeShells: 0, activity: ["Ready"],
    };
    const settled = [`  ${name} idle | input none`, "  bg tasks 0 | shells 0", "    Ready", ""];
    assert.deepEqual(text(draw({ label: untitled(backend), ...ready })), [name, ...settled], where);
    assert.deepEqual(text(draw({ ...titled, ...ready })), ["Real title", ...settled], where);
  });
});

test("a live Pi row whose reporter names no conversation yet is titled Pi; a finished one keeps its caption", () => {
  for (const surface of ["local", "remote"] as const) {
    const draw = card(surface, "pi");
    const label = "(session name unavailable)";
    for (const lifecycle of ["starting", "alive"] as const) {
      assert.equal(text(draw({ label, lifecycle }))[0], "Pi", `${surface} ${lifecycle}`);
    }
    for (const lifecycle of ["exited", "error"] as const) {
      assert.deepEqual(text(draw({ label, lifecycle, exitCode: 2 })).slice(0, 2),
        [label, `  ${lifecycle} (code 2)`], `${surface} ${lifecycle}`);
    }
  }
});

test("Pi's empty-conversation caption, reported or literally stored, draws Pi on the card only", () => {
  const caption = "(no messages)";
  const reported: Facts = { label: caption, nativeSession: { sessionId: "session-1", epoch: 1, name: caption } };
  for (const surface of ["local", "remote"] as const) {
    const draw = card(surface, "pi");
    assert.deepEqual(text(draw({ ...reported, busy: false, pendingInput: false, activeTasks: 0, activeShells: 0, activity: ["Ready"] })),
      ["Pi", "  Pi idle | input none", "  bg tasks 0 | shells 0", "    Ready", ""], surface);
    assert.equal(text(draw({ label: caption }))[0], "Pi", `${surface}: a label-only row reads the same`);
    const literal = "(session starting)";
    assert.equal(text(draw({ label: literal, nativeSession: { sessionId: "session-1", epoch: 1, name: literal } }))[0], literal);
    for (const lifecycle of ["exited", "error"] as const) {
      assert.deepEqual(text(draw({ ...reported, lifecycle, exitCode: 2 })).slice(0, 2),
        ["Pi", `  ${lifecycle} (code 2)`], `${surface} ${lifecycle}`);
    }
    // Only the exact caption is a missing title.
    for (const name of ["(No messages)", "(no messages) notes", "no messages"]) {
      assert.equal(text(draw({ label: name }))[0], name, surface);
    }
    // It is Pi's caption: a provider's own title is never replaced by it.
    assert.equal(text(card(surface, "claude")({ label: caption }))[0], caption, surface);
  }
  assert.equal(text(card("remote", "pi", { backendReported: false })({ label: caption }))[0], caption,
    "an unreported harness is never called Pi");
});

test("the card title leaves the reported Pi name intact for Edit and for the row itself", () => {
  const name = "(no messages)";
  const actions: SidebarAction[] = [];
  const controller = new SidebarController({ initialVisible: false, onAction: (action) => actions.push(action) });
  const nativeSession = { sessionId: "session-1", epoch: 1, name };
  controller.updateItems([{
    id: "row", label: name, workspace: "/ws", agentDir: "/agents", lifecycle: "alive", hasLiveProcess: true,
    busy: false, pendingInput: false, inputSurface: false, activity: [], nativeSession,
  }]);
  controller.handleInput(TOGGLE);
  controller.select("row");
  assert.ok(text(controller.renderRoster(35, 40).lines).includes("Pi"));
  assert.equal(controller.items[0]?.label, name);
  assert.deepEqual(controller.items[0]?.nativeSession, nativeSession);
  assert.equal(controller.openEdit({ id: "row", nativeSession, currentName: name }), true);
  assert.ok(text(controller.renderForm(80, 30).lines).some((line) => line.includes(name)),
    "Edit still shows the actual current name");
});

test("a failed start keeps its failure status and never reads starting", () => {
  everyCard((backend, surface, where) => {
    const draw = card(surface, backend);
    draw({ label: untitled(backend), lifecycle: "starting" });
    const title = backend === "pi" ? "Pi" : `${NAMES[backend]} (unavailable)`;
    assert.deepEqual(text(draw({ label: untitled(backend), lifecycle: "error", exitCode: 1, activity: ["spawn failed"] })),
      [title, "  error (code 1)", "  bg tasks unknown | shells unknown", "    spawn failed", ""], where);
  });
});

test("a remote row with an unreported harness is never called Pi", () => {
  const draw = card("remote", "pi", { backendReported: false });
  assert.deepEqual(text(draw({ label: "(session starting)", lifecycle: "starting" })).slice(0, 2),
    ["(session starting)", "  agent starting | input unknown"]);
});

test("starting reuses its existing style and bg work is bold blue, beside the unchanged harness colour", () => {
  for (const theme of ["dark", "light"] as const) {
    const sgr = SGR[theme];
    const ground = `\x1b[0m\x1b[${sgr.canvas}m`;
    everyCard((backend, surface, where) => {
      const draw = card(surface, backend, { theme });
      const prefix = `${ground}  \x1b[${sgr.label[backend]}m${NAMES[backend]}${ground} `;
      const starting = draw({ lifecycle: "starting" })[1]!;
      assert.ok(starting.startsWith(`${prefix}\x1b[${sgr.starting}mstarting${ground} | input `),
        `${theme} ${where}: ${JSON.stringify(starting)}`);
      const work = draw({ busy: false, pendingInput: false, activeTasks: 1, activeShells: 0 })[1]!;
      assert.ok(work.startsWith(`${prefix}\x1b[${sgr.bgWork}mbg work${ground} | input `),
        `${theme} ${where}: ${JSON.stringify(work)}`);
    });
  }
});

test("an active foreground reads running, then bg work until both counts are zero, then idle", () => {
  everyCard((backend, surface, where) => {
    const draw = card(surface, backend);
    const steps: ReadonlyArray<readonly [busy: boolean, tasks: number, shells: number, status: string]> = [
      [true, 0, 0, "running"],
      [true, 2, 1, "running"],
      [false, 2, 1, "bg work"],
      [false, 0, 1, "bg work"],
      [false, 1, 0, "bg work"],
      [false, 0, 0, "idle"],
      [false, 0, 1, "bg work"],
      [true, 0, 1, "running"],
      [false, 0, 0, "idle"],
    ];
    for (const [busy, tasks, shells, status] of steps) {
      const activity = busy ? "Working" : "Ready";
      assert.deepEqual(
        text(draw({ busy, pendingInput: false, activeTasks: tasks, activeShells: shells, activity: [activity] })),
        ["row", `  ${NAMES[backend]} ${status} | input none`, `  bg tasks ${tasks} | shells ${shells}`, `    ${activity}`, ""],
        `${where} busy=${busy} ${tasks}/${shells}`);
    }
  });
});

test("one positive count is enough beside a lost one, and a lost or not-applicable count is never work", () => {
  everyCard((backend, surface, where) => {
    const draw = card(surface, backend);
    const rest: Facts = { busy: false, pendingInput: false };
    const status = (facts: Facts): string | undefined => text(draw({ ...rest, ...facts }))[1];
    assert.equal(status({ activeTasks: null, activeShells: 1 }), `  ${NAMES[backend]} bg work | input none`, where);
    assert.equal(status({ activeTasks: 1, activeShells: null }), `  ${NAMES[backend]} bg work | input none`, where);
    // The existing lost-count readings: unknown for Pi, rest for a hosted provider.
    assert.equal(status({ activeTasks: null, activeShells: 0 }),
      `  ${NAMES[backend]} ${backend === "pi" ? "unknown" : "idle"} | input none`, where);
    if (backend === "pi") return;
    assert.equal(status({
      activeTasks: 1, activeShells: 0, statusSupport: { ...ALL_SUPPORTED, tasks: "unsupported" },
    }), `  ${NAMES[backend]} idle | input none`, where);
  });
});

test("an open input or an unobserved foreground is not background-only work and keeps its existing reading", () => {
  everyCard((backend, surface, where) => {
    const draw = card(surface, backend);
    const name = NAMES[backend];
    const status = (facts: Facts): string | undefined => text(draw(facts))[1];
    for (const [facts, zero, positive, input] of [
      [{ busy: false, pendingInput: true }, "waiting", "running", "pending"],
      [{ busy: false, pendingInput: false, inputSurface: true }, "waiting", "running", "pending"],
      [{ busy: false, pendingInput: null }, "unknown", "running", "unknown"],
      [{ busy: null, pendingInput: false }, "unknown", "running", "none"],
    ] as const) {
      assert.equal(status({ ...facts, activeTasks: 0, activeShells: 0 }), `  ${name} ${zero} | input ${input}`, where);
      assert.equal(status({ ...facts, activeTasks: 1, activeShells: 0 }), `  ${name} ${positive} | input ${input}`, where);
    }
  });
});

test("both new status words fit whole at the production card widths", () => {
  everyCard((backend, surface, where) => {
    for (const cols of [35, 34]) {
      const draw = card(surface, backend, { cols });
      for (const [facts, expected] of [
        [{ lifecycle: "starting" }, `  ${NAMES[backend]} starting | input unknown`],
        [{ busy: false, pendingInput: false, activeShells: 1 }, `  ${NAMES[backend]} bg work | input none`],
      ] as const) {
        const row = draw(facts)[1]!;
        assert.equal(plain(row).trimEnd(), expected, `${where} at ${cols}`);
        assert.equal(visibleWidth(plain(row)), cols, `${where} at ${cols}`);
      }
    }
  });
});

test("bg work grants no stop authority: the ownership counts alone still decide the confirmation", () => {
  for (const backend of BACKENDS) {
    for (const [owned, focus, stops] of [[1, "confirm", 0], [null, "confirm", 0], [0, "sidebar", 1]] as const) {
      const actions: SidebarAction[] = [];
      const controller = new SidebarController({ initialVisible: false, onAction: (action) => actions.push(action) });
      controller.updateItems([{
        id: "row", label: "row", workspace: "/ws", agentDir: "/agents", lifecycle: "alive", hasLiveProcess: true,
        busy: false, pendingInput: false, inputSurface: false, activity: ["Ready"], activeTasks: 1, activeShells: 0,
        backgroundTasks: owned, backgroundShells: 0, ...identity(backend),
      }]);
      controller.handleInput(TOGGLE);
      controller.select("row");
      assert.ok(text(controller.renderRoster(35, 40).lines).includes(`> ${NAMES[backend]} bg work | input none`));
      controller.handleInput("d");
      assert.equal(controller.focus, focus, `${backend} owned=${owned}`);
      assert.equal(actions.filter((action) => action.type === "stop-remove").length, stops, `${backend} owned=${owned}`);
    }
  }
});
