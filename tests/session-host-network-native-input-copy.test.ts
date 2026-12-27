import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  opendirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  watch,
  writeFileSync,
  type Dirent,
  type FSWatcher,
} from "node:fs";
import { createRequire } from "node:module";
import { delimiter, dirname, join, relative } from "node:path";
import test, { after, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { visibleWidth } from "pi-session-host-tui";

import { createStatusBroker } from "../src/session-host/broker";
import { translateInput } from "../src/session-host/input";
import {
  DEFAULT_INSTANCE_COLS,
  DEFAULT_INSTANCE_ROWS,
  InstanceManager,
  type InstanceManagerOptions,
  type InstancePty,
  type NativeViewerInputResult,
} from "../src/session-host/instances";
import {
  type NativeClipboardEvent,
} from "../src/session-host/native-clipboard";
import {
  NATIVE_INPUT_VIEWER_MAX_PAYLOAD_BYTES,
} from "../src/session-host/native-input-origin";
import { createInMemoryDirectionalGrantStore, type PeerByteChannel } from "../src/session-host/network/index";
import {
  attachSessionContentViewer,
  type SessionContentViewer,
} from "../src/session-host/network/session-content-client";
import {
  createSessionContentHost,
  type SessionContentChannelBinding,
  type SessionContentHost,
  type SessionContentHostDiagnosticCode,
} from "../src/session-host/network/session-content-host";
import {
  DEFAULT_SESSION_CONTENT_BOUNDS,
  NATIVE_COPY_MAX_ENCODED_CHARS,
  NATIVE_TEXT_PASTE_MAX_BYTES,
  SESSION_CONTENT_NATIVE_INPUT_STARTUP_CAPABILITY,
  SESSION_CONTENT_NATIVE_IO_CAPABILITY,
  decodeSessionContentFrame,
  isNativeIoNativeCliSource,
  isNativeIoStartupSource,
  nativeIoSourceEquals,
  type NativeIoCompletedCopy,
  type NativeIoInputSource,
  type NativeIoCopyEvent,
  type NativeIoSource,
  type SessionContentCopyBeginFrame,
  type SessionContentCopyChunkFrame,
  type SessionContentCopyEndFrame,
  type SessionContentFrame,
  type SessionContentHelloAckFrame,
  type SessionContentHelloFrame,
  type SessionContentInputBeginFrame,
  type SessionContentInputChunkFrame,
  type SessionContentInputEndFrame,
  type SessionContentInputFrame,
  type SessionContentSnapshot,
} from "../src/session-host/network/session-content-protocol";
import { createLocalOwningHostService, type OwningHostManager } from "../src/session-host/owning-host-service";
import { NativeAgentRegistry } from "../src/session-host/profiles";
import type { SessionHostBootstrap } from "../src/session-host/protocol";
import { admitSavedSession, listSavedSessions, type SavedSessionAdmission } from "../src/session-host/saved-sessions";
import { stripGeneratedSgr, type TerminalSurface } from "../src/session-host/terminal-surface";
import { skipOrFail } from "./bridge-fakes";
import { terminalInputModesAgree } from "./helpers/session-host-input-mode-precondition";
import { retainedFixtureBase } from "./helpers/scratch-fixture-base";
import { ChangeSignal, createSharedProductionCompile, makeNativeAgentRoot } from "./helpers/session-host-native-main-harness";
import { nodeOptionsRequire } from "./helpers/native-node-options-require";
import { findInstalledAgentDirs } from "./menu-tui-fakes";
import {
  deferred,
  newIdentity,
  startClient,
  startHost,
  withTimeout,
  type Deferred,
  type HostFixture,
} from "./session-host-network-helpers";
import { hasContent } from "./helpers/written-file";

/**
 * ONE lazily created production compile shared by the TWO pinned native cases in
 * this file and nothing else. Each case still exclusively stages a fresh
 * candidate package from its own case root with the unchanged copier, and
 * creating this handle performs no I/O, so a run in which both cases skip creates
 * no root.
 */
const sharedCompile = createSharedProductionCompile();

after(() => {
  sharedCompile.dispose();
});

function stageNetworkFixture(t: TestContext, prefix: string) {
  const root = realpathSync(mkdtempSync(join(retainedFixtureBase(), prefix)));
  const receipt = lstatSync(root, { bigint: true });
  const removeFixture = (): void => {
    const current = lstatSync(root, { bigint: true });
    if (!current.isDirectory() || current.dev !== receipt.dev || current.ino !== receipt.ino
      || realpathSync(root) !== root) {
      throw new Error(`fixture root ownership changed: ${root}`);
    }
    rmSync(root, { recursive: true, force: false });
  };
  let candidate: ReturnType<typeof sharedCompile.stageCandidate>;
  try {
    candidate = sharedCompile.stageCandidate(root);
  } catch (error) {
    throw new Error(`candidate staging did not confirm cleanup safety; evidence retained at ${root}`, { cause: error });
  }
  let runtimeOwnsCleanup = false;
  t.after(() => {
    if (runtimeOwnsCleanup) return;
    try {
      removeFixture();
    } catch (error) {
      const failure = new Error(`native network setup cleanup failed; evidence retained at ${root}`, { cause: error });
      console.error(failure);
      throw failure;
    }
  });
  return { root, candidate, removeFixture, handOffCleanup: () => { runtimeOwnsCleanup = true; } };
}

/**
 * Network native input and copy proof over the real TLS content lane.
 *
 * Proof level: SAME-HOST POSIX only. Everything below runs on one machine and
 * exercises, unmodified: the `/app` TLS listener and its WebSocket upgrade, the
 * pairing accept and the directional grant the content endpoint consults, both
 * in-memory TLS identities, ONE `createLocalOwningHostService` and its ONE
 * `InstanceManager` over a REAL owned PTY running the installed pinned native Pi bundled
 * CLI (the one audited release the pin selects), the manager's per-viewer input scope and
 * viewer-only copy sink,
 * and BOTH content endpoints. The conversation is a deliberately resumed saved
 * session admitted through the real public catalog, so no model, provider, API
 * key, or network request is involved in any leg. This is NOT a real physical
 * clipboard, NOT Windows ConPTY, NOT a mobile client, NOT a genuine
 * cross-machine deployment, and NOT a full Main / user-operator acceptance.
 * The viewer's `authorizeInput` seam here is an INDEPENDENT simulated written
 * snapshot commit maintained by this test itself, never a physical Main,
 * terminal, or UI certificate; native Pi's own written receipts are covered
 * separately by their own tests.
 *
 * What this case adds beyond the existing focused tests:
 *
 * - `session-host-network-session-content-integration.test.ts` owns the real
 *   transport and endpoint boundaries with a synthetic in-memory PTY. Here the
 *   same real transport and endpoints carry a REAL child's native input and
 *   native copy payload.
 * - `session-host-native-clipboard-saved-copy-origin.test.ts` owns local
 *   keystroke copy lineage against the real CLI. Here the same real producer is
 *   caused by a keystroke that arrived from the network viewer, crossed viewer
 *   -> atomic owner assembly -> whole viewer bridge -> the real child's stdin
 *   and editor, and its copy travels back only to that initiating viewer.
 *
 * Before ANY copy gesture this file requires a positive per-child attestation
 * written by this fixture's own `--require` preload: the OS clipboard native
 * module is blocked in that exact child pid (the `dlopen` hook is observed
 * installed) and every clipboard command resolves to this fixture's owned
 * recorder first on that child's PATH. An installed hook only attests that the
 * interception is in place, so the same child must also OBSERVE the block: its
 * own fixture `session_start` handler imports the exact resolved public pinned
 * `@earendil-works/pi-tui` module this package declares and calls exactly one
 * documented load-only public probe, `getNativeClipboard()`, which loads the addon but
 * does
 * not open a display and does not touch a clipboard. The probe never calls
 * `getText`, `getImage`, `getFilePaths`, or `setText`. It writes this child's own
 * pid- and nonce-scoped witness reporting `backendUnavailable: true`, and the
 * preload's persisted attestation must then name the exact platform native
 * basename its hook refused. A real backend object, a missing module, export, or
 * witness, or an unrecorded block fails before the key is sent, with no fallback
 * and no synthetic success, so no physical OS clipboard write is attempted and
 * no claim is made about one. Recording is inherited by the helper, so each
 * descendant attests in its own pid-scoped record and can never overwrite the
 * native child's record. The probe uses this repository's pinned public TUI
 * alias, while the native producer runs in the separately pinned bundled CLI.
 * Isolation is proved by the same child's process-wide addon block, not shared
 * module identity. The native producer and helper code are not modified.
 *
 * The copy payload is deliberately the full native producer bound: 75,000 ASCII
 * assistant bytes encode to exactly 100,000 base64 characters (the pinned Pi's OSC 52
 * limit), so the copy has to cross whole instead of being trimmed to a transport
 * message. The wire pages that canonical base64 STRING as ASCII bytes: the
 * header declares 100,000 bytes and four chunks (32,768, 32,768, 32,768, 1,696).
 * Joining the decoded wire pages yields the producer's original base64 string;
 * decoding that string then yields the exact 75,000 assistant bytes. The text
 * payload and producer bound are unchanged.
 *
 * The input legs reuse the existing public registered `/input-proof` command (the
 * same shape the routing test owns): the command turns the text the REAL child
 * received into a SHA-256 marker, so the independent digest is over the native
 * command's expanded text, not over recorded PTY bytes and not over any exported
 * transcript. Input bodies are the viewer's already-normalized packets; the owner
 * translates exactly once and the viewer never double-wraps.
 */

/**
 * The closed set of native Pi releases this hosted input/copy lane is audited for.
 * Additive and closed: an unlisted release is never admitted, whichever pin the operator
 * or CI states.
 */
const AUDITED_NATIVE_PI_VERSIONS: readonly string[] = Object.freeze(["1.6.1", "1.7.0", "1.8.0", "1.9.1", "1.10.0", "1.11.0", "1.12.0"]);

/** One exact stable `X.Y.Z` and nothing looser: no prefix, whitespace, prerelease or build suffix. */
function exactStablePiVersion(raw: string): string | undefined {
  return /^\d+\.\d+\.\d+$/.test(raw) ? raw : undefined;
}

/**
 * The release the canonical CI runtime manifest installs, read from that manifest so this
 * lane never carries a second copy of the pin that can go stale and contradict it.
 */
function canonicalNativePiVersion(): string | undefined {
  try {
    const manifest = JSON.parse(readFileSync(join(process.cwd(), "scripts", "ci", "pi-ui-runtime", "package.json"), "utf8")) as {
      dependencies?: Record<string, string>;
    };
    const declared = manifest.dependencies?.["@earendil-works/pi-coding-agent"];
    return typeof declared === "string" ? exactStablePiVersion(declared) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The exact installed native Pi release both native cases in this file require, selected
 * before any gesture and never relaxed afterwards: each case still demands that the
 * discovered installation's OWN manifest version equals this release, and the saved-session
 * catalog still receives it as `expectedPiVersion`.
 *
 * Selection is explicit and closed: `PI_REVIEW_GATE_EXPECT_PI_VERSION` — the operator pin
 * every other native lane already honours — wins; otherwise the release the canonical CI
 * runtime manifest installs is used. CI requires the exact 1.12.0 pin, while an
 * isolated compatibility run can still require an older audited release. A
 * malformed or unaudited pin is never a silent fallback: the case states that exact reason
 * through the existing skip-or-fail gate, so required-host mode fails on it instead of
 * running a runtime this lane was not audited for.
 *
 * Pi 1.6.1 was diffed against 1.6.0 for every surface this lane touches: the `emitOsc52` →
 * `copyToClipboard` producer pair and its 100,000-character encoded bound, the
 * `TuiAltScreen.copySelection` / `copyTextToClipboard` selection frames, the
 * `_InteractiveMode.handleCopyCommand` bundle alias, the key table (`app.message.copy` =
 * Ctrl+X, legacy F7), the clipboard-command set, the load-only `getNativeClipboard()` probe,
 * and the startup project-trust selector are unchanged. 1.6.1 adds `-t text/plain` to the
 * Linux Wayland `wl-copy` call only, which the owned recorder shim below ignores.
 *
 * Pi 1.7.0 was audited against 1.6.1 from its own published tarball and the matching
 * `@earendil-works/pi-tui@1.7.0` tarball, and every surface this lane depends on is
 * unchanged in it: `dist/utils/clipboard.js`, `clipboard-command.js` and `wsl.js` are
 * byte-identical (producer pair, the 100,000-character encoded bound, the clipboard-command
 * set and the `getNativeClipboard()` probe path), `dist/tui-alt-screen.js` and `dist/keys.js`
 * are byte-identical (selection frames and key table), `dist/core/keybindings.js` is
 * byte-identical (`app.message.copy` still Ctrl+X),
 * `dist/modes/interactive/components/trust-selector.js` and `dist/core/project-trust.js`
 * still spell the startup project-trust question below, and the package still declares
 * `bin.pi` as `dist/bundle/cli.js`.
 *
 * Pi 1.8.0 was audited against 1.7.0 from its own published tarball and the matching
 * `@earendil-works/pi-tui@1.8.0` tarball. `clipboard-command.js` is byte-identical and
 * `dist/utils/clipboard.js` now calls `isWSL(platform, env)`, which retains the existing
 * `/proc/version` fallback and adds `WSL_INTEROP` detection
 * (producer pair, the 100,000-character encoded bound, the clipboard-command set and the
 * `getNativeClipboard()` probe path unchanged), `dist/tui-alt-screen.js` is byte-identical
 * (selection frames), `dist/core/keybindings.js` differs only by that same `isWSL` refactor
 * (`app.message.copy` still Ctrl+X), `dist/modes/interactive/components/trust-selector.js`
 * and `dist/core/project-trust.js` still spell the startup project-trust question below,
 * and the package still declares `bin.pi` as `dist/bundle/cli.js`. The matching peer's
 * `dist/keys.js` now also drops C1 control codepoints during input parsing; that does not
 * touch the copy key table or the selection frames this lane exercises.
 *
 * Pi 1.9.1 was audited against 1.8.0 from its own published tarball and the matching
 * `@earendil-works/pi-tui@1.9.1` tarball. The verified parity is deliberately narrow — the
 * audited copy-path files, the shipped default key bindings, the startup project-trust
 * question, the saved-listing runtime, and the copy stack-frame names this lane reads:
 * `dist/utils/clipboard.js`, `clipboard-command.js` and `wsl.js` are
 * byte-identical (producer pair, the 100,000-character encoded bound, the clipboard-command
 * set and the `getNativeClipboard()` probe path); the peer's `dist/tui-alt-screen.js` and
 * `dist/keys.js` are byte-identical (selection frames and key table), and its `dist/colors.js`
 * is byte-identical too; `dist/core/keybindings.js` differs only by its keybindings-file
 * load-error diagnostics (`getLoadError()`), leaving the shipped default table byte-for-byte
 * the same (`app.message.copy` still Ctrl+X with legacy F7); on the STARTUP path
 * `dist/modes/interactive/components/trust-selector.js` and `dist/core/project-trust.js` are
 * byte-identical and still spell the startup project-trust question below; on the SAVED path
 * `dist/core/session-manager.js` and the public SDK entry (`exports["."]` → `dist/index.js`,
 * itself byte-identical) are byte-identical, so the saved-catalog still receives the same
 * `expectedPiVersion` runtime; the interactive-mode bundle chunk keeps the
 * `_InteractiveMode.handleCopyCommand` alias even though that chunk moved and its contents
 * changed (`chunk-F5RK6SS3.js` → `chunk-6RC3ZVZ7.js`); and the package still declares
 * `bin.pi` as `dist/bundle/cli.js`.
 *
 * What this audit does NOT claim unchanged: 1.9.1's interactive-mode code itself differs
 * (`dist/modes/interactive/interactive-mode.js` and therefore the bundle chunk contents),
 * notably a one-time first-run fullscreen animation that shows an overlay taking focus and
 * input. That is outside the copy-path parity above. Both disposable profiles start after
 * that intro; the project-trust selector in the startup leg still starts unanswered.
 * The published Pi 1.10.0 packages retain byte-identical clipboard, keybinding,
 * TUI selection/key/color, trust and saved SDK files compared with 1.9.1.
 * The CLI still declares `dist/bundle/cli.js` and bundles
 * `_InteractiveMode.handleCopyCommand` (now in `chunk-A6IMDCBN.js`).
 * The published Pi 1.11.0 packages retain byte-identical clipboard, keybinding,
 * TUI selection/key/color, trust and public SDK entry files compared with
 * 1.10.0, and still bundle `_InteractiveMode.handleCopyCommand` (now in
 * `chunk-MQWENWES.js`). `dist/core/session-manager.js` differs only by caching
 * the `getSessionName()` answer.
 * The published Pi 1.12.0 packages keep all of those files byte-identical to
 * 1.11.0's; the bundled `_InteractiveMode.handleCopyCommand` moved to
 * `chunk-I52WLI6L.js`.
 */
function selectAuditedNativePiVersion(): { readonly version: string } | { readonly reason: string } {
  const stated = process.env.PI_REVIEW_GATE_EXPECT_PI_VERSION?.trim();
  if (stated !== undefined && stated.length > 0) {
    const parsed = exactStablePiVersion(stated);
    if (parsed === undefined) {
      return { reason: `PI_REVIEW_GATE_EXPECT_PI_VERSION must state one exact stable Pi release (X.Y.Z), not ${JSON.stringify(stated)}` };
    }
    if (!AUDITED_NATIVE_PI_VERSIONS.includes(parsed)) {
      return { reason: `this lane is audited for Pi ${AUDITED_NATIVE_PI_VERSIONS.join(" or ")}, not the pinned Pi ${parsed}` };
    }
    return { version: parsed };
  }
  const canonical = canonicalNativePiVersion();
  if (canonical === undefined) {
    return { reason: "no exact canonical Pi pin in scripts/ci/pi-ui-runtime/package.json and no PI_REVIEW_GATE_EXPECT_PI_VERSION" };
  }
  if (!AUDITED_NATIVE_PI_VERSIONS.includes(canonical)) {
    return { reason: `the canonical CI Pi pin ${canonical} is not audited for this lane (${AUDITED_NATIVE_PI_VERSIONS.join(" or ")})` };
  }
  return { version: canonical };
}

/** The selected exact pin, or the reason neither native case may run. */
const NATIVE_PI_VERSION = selectAuditedNativePiVersion();

/**
 * The exact public `@earendil-works/pi-tui` release this package declares for its
 * `pi-session-host-tui` alias, read from this package's own manifest. That manifest is
 * the single canonical pin, so the public witness module this case imports is asserted
 * against the release the repository actually declares rather than a second copy of the
 * pin here that can go stale and then contradict it.
 */
function declaredTuiPin(): { name: string; version: string } {
  const specifier = (JSON.parse(readFileSync(join(process.cwd(), "package.json"), "utf8")) as {
    dependencies?: Record<string, string>;
  }).dependencies?.["pi-session-host-tui"];
  assert.equal(typeof specifier, "string", "the public TUI alias is declared as a dependency");
  const aliased = /^npm:(@[^/]+\/[^@]+)@(\d+\.\d+\.\d+)$/.exec(specifier as string);
  assert.ok(aliased, `the public TUI alias must declare one exact @earendil-works/pi-tui version: ${specifier}`);
  return { name: aliased![1]!, version: aliased![2]! };
}

/** The pinned Pi's documented default `app.message.copy` binding (Ctrl+X). */
const CTRL_X = "\x18";
/** Legacy F7 as the pinned Pi's own key table spells it. */
const F7 = "\x1b[18~";
/** Read-only owned shortcut proving Pi's editor is handling input after Ctrl+G. */
const EDITOR_READY_KEY = "\x1b[19~";
/** The documented copy command, as one already-normalized keyboard packet. */
const COPY_COMMAND = "/copy\r";
/** The public registered command this fixture adds for an independent digest. */
const PROOF_PREFIX = "/input-proof ";
/** The clipboard commands the pinned Pi may spawn; all must be owned recorders. */
const CLIPBOARD_COMMANDS = ["pbcopy", "xclip", "xsel", "wl-copy", "termux-clipboard-set"] as const;
const SAVED_SESSION_ID = "0672e0a1-4a1f-7c31-9b2a-1f4c9d0000c1";

/**
 * Where a drawn text run ENDS, in viewport frame cells.
 *
 * The native frame serializer emits a wide cell as one character and skips its
 * zero-width continuation, so a string index is not a frame column; both
 * offsets are measured with `visibleWidth`. The expectation comes from the
 * frame that actually shows the text, never from an assumed editor layout, so a
 * stale or invented cursor position cannot satisfy it.
 */
function drawnTextEnd(lines: readonly string[], text: string): { column: number; row: number } | undefined {
  for (let row = 0; row < lines.length; row += 1) {
    const index = lines[row]!.indexOf(text);
    if (index < 0) continue;
    return { column: visibleWidth(lines[row]!.slice(0, index)) + visibleWidth(text), row };
  }
  return undefined;
}

/**
 * Exactly 75,000 ASCII bytes of curated assistant text: a 13-byte head marker,
 * filler, and a 13-byte tail marker. 75,000 bytes is divisible by three, so the
 * canonical base64 form is exactly 100,000 characters with no padding - the full
 * native producer bound, not a transport message size.
 */
const ASSISTANT_TEXT = (() => {
  const head = "NETCOPY750-A ";
  const tail = " NETCOPY750-Z";
  const pattern = "0123456789abcdefghijklmnopqrstuvwxyz";
  const fillerLength = 75_000 - head.length - tail.length;
  const filler = pattern.repeat(Math.ceil(fillerLength / pattern.length)).slice(0, fillerLength);
  return `${head}${filler}${tail}`;
})();
/** Canonical base64 of the seeded assistant text; the producer emits exactly this. */
const ASSISTANT_ENCODED = Buffer.from(ASSISTANT_TEXT, "utf8").toString("base64");

const UNICODE_TEXT = "αβ café 雪 — ünïcödé NETINPUT-A";
const UNICODE_BODY = `${PROOF_PREFIX}${UNICODE_TEXT}`;
/**
 * Exactly one MiB of decoded paste text body: the unchanged native paste cap.
 * The body is the command prefix plus an ASCII payload, so the digest marker can
 * never be satisfied by a truncated body, a re-wrapped body, or a partial page.
 */
const BIG_PAYLOAD = "N".repeat(NATIVE_TEXT_PASTE_MAX_BYTES - PROOF_PREFIX.length);
const BIG_BODY = `${PROOF_PREFIX}${BIG_PAYLOAD}`;
/** The two canonical native bracketed-paste markers around one text body. */
const PASTE_WRAPPER_BYTES = 12;

interface Attestation {
  version: number;
  nonce: string;
  pid: number;
  armed: boolean;
  dlopenHook: boolean;
  resolved: Record<string, string | null>;
  blocked: string[];
  reason: string[];
}

interface ShortcutWitness {
  readonly pid?: number;
  readonly stage?: string;
  readonly failure?: string;
}

/**
 * This child's own record of the public load-only backend probe. `probe` is the
 * one documented export the fixture calls, and `backendUnavailable` is the exact
 * fact the pre-copy fence requires; `failure` is present only when the probe
 * could not establish that fact, which fails the case closed.
 */
interface BackendProof {
  version: number;
  nonce: string;
  pid: number;
  moduleUrl: string;
  probe: string;
  exportType: string;
  backendUnavailable: boolean;
  failure?: string;
}

/**
 * Transparent tap over one authenticated content-lane channel. It records every
 * frame the endpoint actually handed to its own socket, which is the wire this
 * case asserts about, and changes nothing. It is used on both sides: the owner's
 * tap observes viewport and copy frames, and the viewer's tap observes the input
 * pages this viewer really sent.
 */
class RecordingChannel implements PeerByteChannel {
  readonly frames: SessionContentFrame[] = [];
  readonly messageBytes: number[] = [];
  readonly #inner: PeerByteChannel;

  constructor(inner: PeerByteChannel) {
    this.#inner = inner;
  }

  get peerKey(): PeerByteChannel["peerKey"] {
    return this.#inner.peerKey;
  }

  get lane(): PeerByteChannel["lane"] {
    return this.#inner.lane;
  }

  get label(): PeerByteChannel["label"] {
    return this.#inner.label;
  }

  get bufferedAmount(): number {
    return this.#inner.bufferedAmount;
  }

  get closed(): PeerByteChannel["closed"] {
    return this.#inner.closed;
  }

  send(bytes: Uint8Array): Promise<void> {
    const copy = Buffer.from(bytes);
    this.frames.push(decodeSessionContentFrame(copy));
    this.messageBytes.push(copy.length);
    return this.#inner.send(copy);
  }

  close(): Promise<void> {
    return this.#inner.close();
  }

  onMessage(handler: (bytes: Buffer) => void): () => void {
    return this.#inner.onMessage(handler);
  }
}

const digest = (value: string): string => createHash("sha256").update(value, "utf8").digest("hex").slice(0, 16);

/** One owned PTY child of a case, recorded before any callback or await. */
interface OwnedPtyItem {
  handle: InstancePty;
  exited: boolean;
  raw: string;
  exitCode?: number;
  pid: number;
}

/** One owned native child together with its actual bootstrap and the host's own writes. */
interface OwnedChild {
  readonly item: OwnedPtyItem;
  readonly bootstrap: SessionHostBootstrap;
  readonly writes: Buffer[];
}

/** The public pinned `@lydell/node-pty` spawn surface every case drives. */
interface OwnedPtyModule {
  spawn(file: string, args: string[], options: Record<string, unknown>): InstancePty;
}

/**
 * Shared owned clipboard interception for every case in this file, written into
 * that case's own private root: the owned clipboard recorder, one PATH shim per
 * clipboard command resolving to it, and the owned `--require` preload that blocks
 * the OS clipboard native module and attests per process. The content is unchanged
 * from the original copy case; it is shared so no case carries a weaker copy.
 */
function installOwnedClipboardInterception(root: string, binDir: string): { helperLog: string; preload: string } {
  const helperLog = join(root, "helper.jsonl");
  const recorder = join(root, "clipboard-recorder.cjs");
  writeFileSync(recorder, `const fs=require('node:fs');const chunks=[];process.stdin.on('data',c=>chunks.push(c));process.stdin.on('end',()=>fs.appendFileSync(process.env.PRG_COPY_LOG,JSON.stringify(Buffer.concat(chunks).toString('utf8'))+'\\n'));`, { mode: 0o600, flag: "wx" });
  const quote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;
  // These are the ONLY clipboard commands reachable on the isolated PATH. The
  // native OS clipboard module is blocked in the child below, so no success path
  // can reach a physical clipboard, and nothing here reads one either.
  for (const name of CLIPBOARD_COMMANDS) {
    writeFileSync(join(binDir, name), `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(recorder)}\n`, { mode: 0o700, flag: "wx" });
  }
  // Owned preload: blocks the OS clipboard native module through process.dlopen
  // and records a positive per-process attestation of that interception plus the
  // child's own PATH resolution of every clipboard command. It carries no
  // bootstrap secret; `PRG_CLIP_ATTEST` is a path stem and each process appends
  // its own pid, because the preload is inherited by this child's descendants.
  const preload = join(root, "block-native-clipboard.cjs");
  writeFileSync(preload, `'use strict';
const fs=require('node:fs'),path=require('node:path');
const NATIVE=/(?:darwin|win32|linux)-platform(?:-x11)?\\.node$/;
const markerStem=process.env.PRG_CLIP_ATTEST||'';
const ownedBin=process.env.PRG_OWNED_BIN||'';
const nonce=process.env.PRG_CLIP_ATTEST_NONCE||'';
// One record per process. Descendants (the owned clipboard recorder included)
// inherit NODE_OPTIONS and therefore this preload, so each pid attests for
// itself and nothing can overwrite the native child's own interception record.
const markerPath=markerStem?markerStem+'.'+process.pid+'.json':'';
const COMMANDS=['pbcopy','xclip','xsel','wl-copy','termux-clipboard-set'];
const blocked=[];const reason=[];const resolved={};let armed=false;let hookInstalled=false;
function firstExecutable(name){
  for(const dir of (process.env.PATH||'').split(path.delimiter)){
    if(!dir)continue;
    const candidate=path.join(dir,name);
    try{const st=fs.lstatSync(candidate);if(!st.isFile())continue;fs.accessSync(candidate,fs.constants.X_OK);return candidate;}catch{continue;}
  }
  return null;
}
function write(){
  if(!markerPath)return;
  try{fs.writeFileSync(markerPath,JSON.stringify({version:1,nonce,pid:process.pid,armed,dlopenHook:hookInstalled,resolved,blocked,reason}));}catch{/* no attestation means the test refuses to copy */}
}
if(!ownedBin){armed=false;reason.push('missing-owned-bin');}
else{
  armed=true;
  for(const command of COMMANDS){
    const where=firstExecutable(command);
    resolved[command]=where;
    if(where!==path.join(ownedBin,command)){armed=false;reason.push('unresolved:'+command);}
  }
}
const dlopen=process.dlopen;
process.dlopen=function(mod,file,...rest){
  const target=String(file);
  if(NATIVE.test(target)){
    if(blocked.length<8)blocked.push(path.basename(target));
    write();
    throw new Error('owned fixture blocks the OS clipboard native module');
  }
  return dlopen.call(this,mod,target,...rest);
};
hookInstalled=process.dlopen!==dlopen;
write();
`, { mode: 0o600, flag: "wx" });
  return { helperLog, preload };
}

/**
 * Shared owned PTY factory: spawns the descriptor on a real owned PTY, records
 * ownership before any callback or await, and hands the manager a recording view
 * of the SAME handle whose writes are the wire each case asserts about. Unchanged
 * from the original copy case.
 */
function createOwnedPtyLauncher(
  pty: OwnedPtyModule,
  signal: ChangeSignal,
  owned: OwnedPtyItem[],
  children: OwnedChild[],
): NonNullable<InstanceManagerOptions["ptyFactory"]> {
  const spawn = (file: string, argv: string[], env: NodeJS.ProcessEnv, cwd: string): OwnedPtyItem => {
    const handle = pty.spawn(file, argv, {
      name: "xterm-ghostty", cols: DEFAULT_INSTANCE_COLS, rows: DEFAULT_INSTANCE_ROWS, cwd, env, encoding: "utf8",
    });
    const item: OwnedPtyItem = { handle, exited: false, raw: "", pid: handle.pid };
    owned.push(item); // ownership before any callback or await
    handle.onExit((event) => { item.exited = true; item.exitCode = event.exitCode; signal.notify(); });
    handle.onData((data) => { item.raw += data; signal.notify(); });
    return item;
  };
  return (descriptor) => {
    const frame = descriptor.env.PI_REVIEW_GATE_SESSION_HOST_BOOTSTRAP;
    if (frame === undefined) throw new Error("the opted-in launch must carry its one-shot bootstrap");
    const bootstrap = JSON.parse(frame) as SessionHostBootstrap;
    const item = spawn(descriptor.file, descriptor.args, descriptor.env, descriptor.cwd);
    const writes: Buffer[] = [];
    children.push({ item, bootstrap, writes });
    const handle = item.handle;
    // A recording view of the SAME owned handle: the host's writes are the wire
    // under test and nothing else about the child changes.
    return {
      get pid(): number { return handle.pid; },
      get cols(): number { return handle.cols; },
      get rows(): number { return handle.rows; },
      onData: (listener) => handle.onData(listener),
      onExit: (listener) => handle.onExit(listener),
      on: (event, listener) => handle.on?.(event, listener),
      removeListener: (event, listener) => handle.removeListener?.(event, listener),
      write: (data) => {
        // Record the exact BYTES at the PTY boundary: a string write is encoded
        // the way the real PTY encodes it, and a Buffer is copied unchanged. No
        // lossy round-trip through any other encoding.
        writes.push(typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data));
        signal.notify(); // test-side observation of the host's own write
        handle.write(data);
      },
      resize: (columns, rows) => handle.resize(columns, rows),
      kill: (sig) => handle.kill(sig),
      pause: () => handle.pause(),
      resume: () => handle.resume(),
    };
  };
}

/** One logical dispatch independently decoded from the child's own PTY stream. */
interface DispatchEntry {
  readonly payload: Buffer;
}

/** Independent observation of one child's own raw PTY write stream. */
interface DispatchLedger {
  readonly dispatches: Map<number, DispatchEntry>;
  /** Record every host write not yet recorded in this ledger. */
  drain(): void;
  /** Recorded writes whose bytes are exactly `wanted`. */
  viewerDispatchesOf(wanted: Buffer): number[];
  /** True when any recorded write contains `needle` anywhere in its bytes. */
  contains(needle: Buffer): boolean;
}

/**
 * Ledger of the host's recorded writes to one owned child. Input is raw, so one
 * logical dispatch is exactly one recorded write whose payload is the write
 * itself; the ledger invents no origin claim, no fragment, and no tuple, and
 * nothing is inferred from screen text.
 */
function createDispatchLedger(writes: readonly Buffer[]): DispatchLedger {
  let drainedThrough = 0;
  const dispatches = new Map<number, DispatchEntry>();
  const drain = (): void => {
    while (drainedThrough < writes.length) {
      const payload = writes[drainedThrough]!;
      dispatches.set(drainedThrough + 1, { payload });
      drainedThrough += 1;
    }
  };
  const viewerDispatchesOf = (wanted: Buffer): number[] => {
    drain();
    const ids: number[] = [];
    for (const [dispatchId, entry] of dispatches) {
      if (entry.payload.equals(wanted)) ids.push(dispatchId);
    }
    return ids;
  };
  const contains = (needle: Buffer): boolean => {
    drain();
    return [...dispatches.values()].some((entry) => entry.payload.includes(needle));
  };
  return { dispatches, drain, viewerDispatchesOf, contains };
}

test("network viewer native input and copy stay bound to the pinned native child and only that viewer",
  { timeout: 120_000 }, async (t) => {
    if (process.platform === "win32") { t.skip("native Windows sidebar acceptance remains experimental"); return; }
    if (process.env.PI_REVIEW_GATE_RUNTIME_ROLE) { t.skip("native primary-host proof cannot run in a delegated role"); return; }
    if (!("version" in NATIVE_PI_VERSION)) { skipOrFail(t, NATIVE_PI_VERSION.reason); return; }
    const piVersion = NATIVE_PI_VERSION.version;
    const packageRoot = findInstalledAgentDirs().find((path) => {
      try { return JSON.parse(readFileSync(join(path, "package.json"), "utf8")).version === piVersion; } catch { return false; }
    });
    if (!packageRoot) { skipOrFail(t, `installed native Pi ${piVersion} is required`); return; }
    const manifest = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")) as { bin: { pi: string } };
    const cli = realpathSync(join(packageRoot, manifest.bin.pi));
    assert.match(manifest.bin.pi, /dist\/bundle\/cli\.js$/, "exercise the actual package-declared bundled executable");
    const requireHere = createRequire(join(process.cwd(), "package.json"));
    const pty = requireHere("@lydell/node-pty") as { spawn(file: string, args: string[], options: Record<string, unknown>): InstancePty };

    // The pre-copy backend probe imports the EXACT public TUI alias this package
    // declares, resolved here before any owned child starts: the alias entry resolves
    // to its real package root, that package's name and version are asserted
    // positively against the alias pin this package declares, and the probe imports
    // that same package's resolved public entry, which exports the load-only
    // `getNativeClipboard()`. No private subpath is substituted. A resolution or
    // version mismatch fails this case closed instead of substituting a copied helper,
    // a private producer, or a synthetic "no backend" result.
    const tuiEntry = requireHere.resolve("pi-session-host-tui");
    const tuiPackageRoot = (() => {
      let cursor = dirname(tuiEntry);
      for (let depth = 0; depth < 8; depth += 1) {
        const manifestFile = join(cursor, "package.json");
        if (existsSync(manifestFile)) {
          const candidate = JSON.parse(readFileSync(manifestFile, "utf8")) as { name?: unknown };
          if (candidate.name === "@earendil-works/pi-tui") return cursor;
        }
        const parent = dirname(cursor);
        if (parent === cursor) break;
        cursor = parent;
      }
      return undefined;
    })();
    assert.ok(tuiPackageRoot,
      "the public pi-session-host-tui alias must resolve to one @earendil-works/pi-tui package");
    const tuiManifest = JSON.parse(readFileSync(join(tuiPackageRoot, "package.json"), "utf8")) as {
      name: string; version: string;
    };
    const declaredPin = declaredTuiPin();
    assert.equal(tuiManifest.name, declaredPin.name,
      "the public backend probe resolves the package the pi-session-host-tui alias names");
    assert.equal(tuiManifest.version, declaredPin.version,
      `the public backend probe is pinned to the exact @earendil-works/pi-tui ${declaredPin.version} this package declares`);
    const nativeTuiUrl = pathToFileURL(realpathSync(tuiEntry)).href;

    // The unchanged content/producer budgets this case must preserve. These are three
    // separate assertions because the resolved bounds object also carries identifier,
    // capability, and dimension ceilings that this case does not constrain here.
    assert.equal(DEFAULT_SESSION_CONTENT_BOUNDS.maxFrameBytes, 65_536,
      "the declared per-message bound is unchanged");
    assert.equal(DEFAULT_SESSION_CONTENT_BOUNDS.maxTransferBytes, 64 * 1024 * 1024,
      "the declared whole-transfer bound is unchanged");
    assert.equal(DEFAULT_SESSION_CONTENT_BOUNDS.maxChunkPayloadBytes, 32_768,
      "the declared raw chunk bound is unchanged");
    assert.equal(NATIVE_COPY_MAX_ENCODED_CHARS, 100_000, "the native copy producer bound is unchanged");
    assert.equal(NATIVE_TEXT_PASTE_MAX_BYTES, 1_048_576, "the native paste text-body cap is unchanged");
    assert.equal(NATIVE_INPUT_VIEWER_MAX_PAYLOAD_BYTES, NATIVE_TEXT_PASTE_MAX_BYTES + PASTE_WRAPPER_BYTES,
      "one viewer dispatch is the 1 MiB body plus exactly its two six-byte paste markers");
    assert.equal(Buffer.byteLength(ASSISTANT_TEXT, "utf8"), 75_000);
    assert.equal(ASSISTANT_ENCODED.length, NATIVE_COPY_MAX_ENCODED_CHARS);
    assert.equal(Buffer.byteLength(BIG_BODY, "utf8"), NATIVE_TEXT_PASTE_MAX_BYTES);

    const { root, candidate, removeFixture, handOffCleanup } = stageNetworkFixture(t, "prg-nn-");
    const binDir = join(root, "bin");
    const attestRoot = join(root, "attest");
    const workDir = join(root, "work");
    for (const name of ["home", "tmp", "broker"]) mkdirSync(join(root, name), { mode: 0o700 });
    for (const dir of [binDir, attestRoot, workDir]) mkdirSync(dir, { mode: 0o700 });
    // The one launch nonce every owned attestation and witness in this case is scoped by.
    const nonce = "net-native";
    const agentDir = makeNativeAgentRoot(root, { deferredPiTools: false });
    const signal = new ChangeSignal();
    // The shared owned interception: recorder, PATH shims, and blocking preload.
    const { helperLog, preload } = installOwnedClipboardInterception(root, binDir);
    const decoy = Buffer.from("NETDECOY").toString("base64");
    // Witness for the decoy attempt, written by the fixture's own shortcut callback
    // inside this child. Without it, "no copy" could be satisfied by a keystroke that
    // never reached a handler at all; with it, the typed refusal asserted below can
    // only be a refusal of a write that was actually issued.
    const shortcutWitness = join(root, "shortcut-witness.json");
    const editorReadyWitness = join(root, "editor-ready.json");
    const commandWitness = join(root, "input-command-receipts.jsonl");
    type CommandReceipt = { pid: number; digest: string; bytes: number };
    /**
     * Split the receipt witness into records. An append the parent caught mid-write is
     * reported as `complete: false` rather than thrown, so a poll can never turn a
     * torn last line into an unrelated JSON error that masks the real failure.
     */
    const parseReceipts = (text: string): { receipts: CommandReceipt[]; complete: boolean } => {
      const receipts: CommandReceipt[] = [];
      let complete = true;
      for (const line of text.split("\n")) {
        if (line.length === 0) continue;
        try { receipts.push(JSON.parse(line) as CommandReceipt); }
        catch { complete = false; }
      }
      return { receipts, complete };
    };
    /** Polling read: an in-progress append is simply "not yet", never an exception. */
    const commandReceipts = (): CommandReceipt[] => existsSync(commandWitness)
      ? parseReceipts(readFileSync(commandWitness, "utf8")).receipts
      : [];
    /**
     * Final audit, taken once the owned child has shut down: every byte the witness
     * holds must be a complete record. A torn or corrupt record fails here instead of
     * being silently dropped from the ordered audit.
     */
    const commandReceiptAudit = (): CommandReceipt[] => {
      assert.ok(existsSync(commandWitness), "the command receipt witness exists at all");
      const { receipts, complete } = parseReceipts(readFileSync(commandWitness, "utf8"));
      assert.ok(complete, "every command receipt in the witness is a complete record");
      return receipts;
    };
    /**
     * The editor-readiness receipt, or `undefined` while it is absent or not yet
     * completely visible. The child publishes it by rename, so a partial record should
     * never exist; if one somehow persists, the bounded wait expires and says so
     * instead of an unreadable-file assertion.
     */
    const readEditorReady = (): unknown => {
      if (!existsSync(editorReadyWitness)) return undefined;
      try { return JSON.parse(readFileSync(editorReadyWitness, "utf8")) as unknown; }
      catch { return undefined; }
    };
    const readShortcutWitness = (): ShortcutWitness | null => {
      if (!existsSync(shortcutWitness)) return null;
      try { return JSON.parse(readFileSync(shortcutWitness, "utf8")) as ShortcutWitness; }
      catch { return { stage: "unreadable" }; }
    };
    // The pre-copy public backend witness: this fixture's own `session_start`
    // handler writes one pid-scoped record of the load-only public probe, so the
    // fence can require that THIS child observed the absence of a native backend
    // before any copy gesture exists. The stem carries this launch's nonce.
    const backendProofStem = join(root, `${nonce}.native-backend-probe`);
    // The decoy is a native Pi extension SHORTCUT, not a command: the pinned Pi calls a
    // registered shortcut handler synchronously from the editor's input handling, so
    // the raw OSC 52 write is issued inside the framed dispatch for this exact viewer
    // keystroke. The public `/input-proof` command digests the text the real child
    // actually received; `/proof-exit` ends the owned child.
    const fixture = join(root, "network-native-proof.cjs");
    writeFileSync(fixture, `const fs=require('node:fs');
const witness=${JSON.stringify(shortcutWitness)};
const editorReady=${JSON.stringify(editorReadyWitness)};
const commandWitness=${JSON.stringify(commandWitness)};
const backendProof=${JSON.stringify(backendProofStem)};
const backendModule=${JSON.stringify(nativeTuiUrl)};
const backendNonce=${JSON.stringify(nonce)};
module.exports=pi=>{
// The public no-write isolation probe. It imports the exact resolved public pinned
// TUI module and calls ONLY the documented load-only getNativeClipboard(), which
// loads the addon without opening a display. It never calls getText/getImage/
// getFilePaths/setText, so it performs no physical clipboard read or write; the
// blocked native addon is what isolates the child. A backend object, a missing
// export, or a throw is recorded, never retried, and fails the test closed.
pi.on('session_start',async()=>{
const record={version:1,nonce:backendNonce,pid:process.pid,moduleUrl:backendModule,probe:'getNativeClipboard',exportType:'missing',backendUnavailable:false};
try{
const loaded=await import(backendModule);
const probe=loaded.getNativeClipboard;
record.exportType=typeof probe;
if(typeof probe!=='function')throw new Error('the pinned public module exports no getNativeClipboard');
record.backendUnavailable=probe()==null;
}catch(error){record.failure=String(error&&error.message||error);}
try{const target=backendProof+'.'+process.pid+'.json';const staging=target+'.staging';fs.writeFileSync(staging,JSON.stringify(record),{mode:0o600});fs.renameSync(staging,target);}catch{/* a missing witness fails the test closed before any copy */}
});
pi.registerShortcut('f7',{description:'Raw OSC 52 decoy issued from the input-shortcut callback',handler:()=>{
fs.writeFileSync(witness,JSON.stringify({pid:process.pid,stage:'entered'}));
let failure;
try{process.stdout.write('\\x1b]52;c;${decoy}\\x07');}catch(error){failure=String(error&&error.message||error);}
fs.writeFileSync(witness,JSON.stringify(failure===undefined?{pid:process.pid,stage:'wrote'}:{pid:process.pid,stage:'threw',failure}));
}});
pi.registerShortcut('f8',{description:'Observe the returned native editor without modifying it',handler:(ctx)=>{
const draft=ctx.ui.getEditorText();
const record={pid:process.pid,nonce:backendNonce,digest:require('node:crypto').createHash('sha256').update(draft,'utf8').digest('hex'),bytes:Buffer.byteLength(draft,'utf8')};
// Published by rename from a unique owned staging sibling: the parent's watcher can see
// this path the instant it is created, so a half-written receipt must never be visible.
const staging=editorReady+'.'+process.pid+'.staging';
fs.writeFileSync(staging,JSON.stringify(record),{mode:0o600});
fs.renameSync(staging,editorReady);
}});
pi.registerCommand('input-proof',{description:'Digest the owned input bytes',handler:async(input)=>{
const digest=require('node:crypto').createHash('sha256').update(input,'utf8').digest('hex');
fs.appendFileSync(commandWitness,JSON.stringify({pid:process.pid,digest,bytes:Buffer.byteLength(input,'utf8')})+'\\n',{mode:0o600});
pi.sendMessage({customType:'input-proof',content:'INPUTNET:'+digest,display:true});
}});
pi.registerCommand('proof-exit',{description:'Exit owned fixture',handler:async(_,ctx)=>ctx.shutdown()});
};`, { mode: 0o600, flag: "wx" });

    // One owned saved conversation in the current public session-file shape: the
    // assistant text already exists, so no model, provider, credential, or network
    // request happens in any leg. The header cwd is the exact owned workspace the
    // host later admits, and the host resumes with `--session <file>`.
    const workspace = realpathSync(workDir);
    const project = join(agentDir, "sessions", `--${workspace.replace(/[^a-zA-Z0-9]/g, "-")}--`);
    mkdirSync(project, { recursive: true, mode: 0o700 });
    const stamp = new Date(Date.UTC(2026, 0, 4, 5, 6, 7)).toISOString();
    const stampName = stamp.replaceAll(":", "-").replace(".", "-");
    const sessionFile = join(project, `${stampName}_${SAVED_SESSION_ID}.jsonl`);
    const entries: unknown[] = [
      { type: "session", version: 3, id: SAVED_SESSION_ID, cwd: workspace, timestamp: stamp },
      { type: "session_info", id: `${SAVED_SESSION_ID}-name`, parentId: null, name: "Owned network native proof", timestamp: stamp },
      { type: "message", id: `${SAVED_SESSION_ID}-user`, parentId: `${SAVED_SESSION_ID}-name`, timestamp: stamp,
        message: { role: "user", content: [{ type: "text", text: "synthetic saved prompt" }], timestamp: Date.parse(stamp) } },
      // A well-formed pinned-Pi assistant message: the native copy path reads its last
      // text block and nothing here contacts a model, provider, or network.
      { type: "message", id: `${SAVED_SESSION_ID}-assistant`, parentId: `${SAVED_SESSION_ID}-user`, timestamp: stamp,
        message: {
          role: "assistant", api: "synthetic-api", provider: "synthetic-provider", model: "synthetic-model",
          stopReason: "stop", responseId: `${SAVED_SESSION_ID}-response`, thinkingLevel: "off",
          content: [{ type: "text", text: ASSISTANT_TEXT }], timestamp: Date.parse(stamp),
          usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 3,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        } },
    ];
    writeFileSync(sessionFile, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`, { mode: 0o600, flag: "wx" });

    const common: NodeJS.ProcessEnv = {
      PATH: [binDir, dirname(process.execPath), "/usr/bin", "/bin"].join(delimiter),
      NODE_PATH: [join(process.cwd(), "node_modules"), dirname(dirname(packageRoot)), join(packageRoot, "node_modules")].join(delimiter),
      HOME: join(root, "home"), TMPDIR: join(root, "tmp"), PI_CODING_AGENT_DIR: agentDir,
      PI_OFFLINE: "1", PI_TELEMETRY: "0", LANG: "C.UTF-8", LC_ALL: "C.UTF-8",
      TERM: "xterm-ghostty", TERM_PROGRAM: "ghostty", DISPLAY: ":synthetic-recording-only",
      NODE_OPTIONS: nodeOptionsRequire(preload), PRG_COPY_LOG: helperLog, PRG_OWNED_BIN: binDir,
      PRG_CLIP_ATTEST: join(attestRoot, nonce), PRG_CLIP_ATTEST_NONCE: nonce,
    };
    // A generic non-Node configured editor: accept a fixed synthetic byte count
    // into Pi's own filename argument, recording the same bytes before exit. No
    // Node input shim can mask framing leakage, and no editor executable name is
    // part of the product handoff. Existing test cleanup owns the native child.
    const externalEditor = join(root, "network-owned-editor");
    // The pinned native runtime splits the configured editor command on spaces, so
    // the owned editor is configured relative to the child's owned workspace.
    const configuredExternalEditor = relative(workspace, externalEditor);
    const externalReceipt = join(root, "external-editor-bytes");
    const externalBody = "NETEDIT499-λ-雪";
    const externalDraft = `/input-proof ${externalBody}`;
    const shellQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;
    /*
     * Generic cursor evidence for the configured non-Vim editor. Absolute CUP
     * placement and DECTCEM cursor-show are ordinary VT sequences ANY configured
     * editor may emit, so the remote display-seam cursor observations below never
     * depend on editor-specific strings. The gate leaf only lets this test choose
     * WHEN the editor performs its own cursor navigation; it never changes the
     * bytes the editor consumes or writes back, and the host never forces a
     * cursor visible or draws a substitute for one.
     */
    const externalCursorGate = join(root, "network-editor-cursor-gate");
    const editorCursorHome = { column: 4, row: 2 };
    const editorCursorMoved = { column: 8, row: 5 };
    writeFileSync(externalEditor, `#!/bin/sh
/bin/stty raw -echo
printf '\\033[2J\\033[H\\033[?25hEDITOR499_READY'
printf '\\033[3;5H'
waited=0
while [ ! -f ${shellQuote(externalCursorGate)} ] && [ "$waited" -lt 200 ]; do /bin/sleep 0.1; waited=$((waited+1)); done
if [ ! -f ${shellQuote(externalCursorGate)} ]; then exit 18; fi
printf '\\033[6;9H'
/bin/dd bs=1 count=${Buffer.byteLength(externalDraft, "utf8")} of="$1" 2>/dev/null
status=$?
if [ "$status" -ne 0 ]; then exit "$status"; fi
/bin/cp "$1" ${shellQuote(externalReceipt)}
`, { mode: 0o700, flag: "wx" });
    // Pi's own default copy-on-select is pinned off so no mouse gesture can copy
    // anything implicitly; the only copy gestures are keystrokes and the command.
    writeFileSync(join(agentDir, "settings.json"), JSON.stringify({
      fullscreenCopyOnSelect: false, externalEditor: configuredExternalEditor, radiusIntroShown: true,
    }), { mode: 0o600 });
    const args = ["--offline", "--no-context-files", "--no-skills", "--no-themes", "--no-extensions",
      "--extension", fixture, "--tui-mode", "fullscreen"];

    const owned: OwnedPtyItem[] = [];
    const text = (surface: TerminalSurface): string => surface.frame().lines.map(stripGeneratedSgr).join("\n");
    const frameText = (frame: SessionContentSnapshot["frame"]): string => frame.lines.map(stripGeneratedSgr).join("\n");
    const helperRecords = (): string[] => existsSync(helperLog)
      ? readFileSync(helperLog, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as string) : [];
    const attestationRecords = (): Array<Attestation & { file: string }> => readdirSync(attestRoot)
      .filter((name) => name.startsWith(`${nonce}.`))
      .slice(0, 32)
      .map((name) => {
        try {
          return { ...JSON.parse(readFileSync(join(attestRoot, name), "utf8")) as Attestation, file: name };
        } catch {
          return { file: name, version: 0, nonce: "", pid: -1, armed: false, dlopenHook: false,
            resolved: {}, blocked: [], reason: ["unreadable-record"] };
        }
      });

    /** The exact facts one independently written test-side snapshot commit holds. */
    interface Commit {
      readonly source: NativeIoSource;
      readonly textDigest: string;
      readonly lines: number;
    }
    // The viewer's dynamic authorization seam, kept independent of the endpoint's
    // own snapshot: this test writes the viewport it observed into its own commit and
    // only then allows input. It is a simulated written-snapshot proof and NOT a
    // physical Main, terminal, or UI certificate.
    let commit: Commit | null = null;

    const surfaces: TerminalSurface[] = [];
    const managers: InstanceManager[] = [];
    const children: OwnedChild[] = [];
    let leg = "fixture setup";
    let failureCaptured = false;
    let originalFailure: unknown;
    let statusBroker: Awaited<ReturnType<typeof createStatusBroker>> | undefined;
    let hostFixture: HostFixture | undefined;
    let host: SessionContentHost | undefined;
    let viewer: SessionContentViewer | undefined;
    let attachment: { wire: RecordingChannel; binding: SessionContentChannelBinding } | undefined;
    let shortcutWatcher: FSWatcher | undefined;
    let row: string | undefined;
    const copies: NativeIoCompletedCopy[] = [];
    const ownerDelivered: NativeClipboardEvent[] = [];
    const ownerDiagnostics: SessionContentHostDiagnosticCode[] = [];
    const viewerDiagnostics: string[] = [];
    // Bounded test-only witness of the first EIGHT closed outcomes this case's own
    // public owning-host service seam returned for a viewer input attempt, so a
    // failure can tell an actual manager refusal reason apart from a host refusal
    // raised before the provider was consulted. Status and refusal reason only: never
    // a source, token, bytes, payload, frame, or raw error text.
    const viewerInputOutcomes: NativeViewerInputResult[] = [];

    try {
      handOffCleanup();
      // ONE owned watcher for the whole case, armed before the owned child starts so
      // neither of this child's own in-process witness writes can be missed: the
      // pre-copy public backend-probe record and, later, the F7 shortcut witness. The
      // F7 leg reuses this watcher instead of opening a second one.
      shortcutWatcher = watch(root, () => signal.notify());
      leg = "owned broker, manager, and real TLS host";
      statusBroker = await createStatusBroker({ socketRoot: join(root, "broker") });
      // One manager over the pinned CLI with the closed, explicitly opted-in framing
      // mode. The product default stays false; only this owned launch opts in, so each
      // copy receipt carries an explicit input origin and logical dispatch id.
      let managerChange: InstanceManagerOptions["onChange"];
      const liveManager = new InstanceManager({
        packageRoot: candidate.root, piExecutable: cli, statusRegistrar: statusBroker,
        profileRegistry: new NativeAgentRegistry({ env: common }), nativeSetup: true,
        env: common, args, cols: DEFAULT_INSTANCE_COLS, rows: DEFAULT_INSTANCE_ROWS,
        onChange: (instanceId) => { managerChange?.(instanceId); signal.notify(); },
        onNativeClipboard: (_id, event) => { ownerDelivered.push(event); signal.notify(); },
        ptyFactory: createOwnedPtyLauncher(pty, signal, owned, children),
      });
      managers.push(liveManager); // ownership before the first await
      const service = createLocalOwningHostService({
        createManager: (managerOptions) => {
          managerChange = managerOptions.onChange;
          return liveManager as unknown as OwningHostManager;
        },
        teardownRequested: () => false,
      });
      // Test-only interposer on THIS fixture's own service object, installed before
      // the content endpoint resolves its provider. It keeps the original public
      // method bound to the same service receiver, forwards the same arguments exactly
      // once, catches nothing, and returns the original result object unchanged; only
      // that closed result's status (and refusal reason) is appended, capped at eight.
      // No manager, surface, or native Pi internals are patched and no extra read,
      // wait, callback, or budget is introduced.
      const forwardViewerInput = service.writeViewerInput.bind(service);
      service.writeViewerInput = (viewerId, request) => {
        const outcome = forwardViewerInput(viewerId, request);
        if (viewerInputOutcomes.length < 8) {
          if (outcome.status === "refused") viewerInputOutcomes.push({ status: "refused", reason: outcome.reason });
          else if (outcome.status === "submitted") viewerInputOutcomes.push({ status: "submitted" });
          else viewerInputOutcomes.push({ status: "unknown" });
        }
        return outcome;
      };
      service.openManager({
        packageRoot: candidate.root, piExecutable: cli, statusRegistrar: statusBroker,
      } as InstanceManagerOptions);
      const inventory = service.readInventorySnapshot();
      assert.ok(inventory, "the real owning-host service must observe its own manager run");
      const hostRunId = inventory.hostRunId;

      // The ONLY authorization policy the content endpoint is given is the exact
      // directional grant the TLS pairing commit records.
      const grants = createInMemoryDirectionalGrantStore();
      const attached = deferred<{ wire: RecordingChannel; binding: SessionContentChannelBinding }>();
      const contentHost = createSessionContentHost({
        source: service,
        authorizePeer: (peerKey) => grants.get(peerKey.keyId) !== undefined,
        nativeIo: true,
        onDiagnostic: (event) => { ownerDiagnostics.push(event.code); },
      });
      host = contentHost;
      const identity = await newIdentity("owner-host");
      hostFixture = await startHost(t, {
        identity,
        grants,
        onPairingRequest: (request) => { request.approve(); },
        onAppChannel: () => { throw new Error("this case never opens the legacy metadata lane"); },
        onContentChannel: (channel) => {
          const wire = new RecordingChannel(channel);
          const binding = contentHost.attach(wire);
          attachment = { wire, binding };
          attached.resolve({ wire, binding });
        },
      });

      leg = "public saved-session catalog and admission";
      const catalog = await listSavedSessions({ agentDir, piExecutable: cli, expectedPiVersion: piVersion });
      assert.equal(catalog.issueCount, 0, "the owned saved conversation catalog is clean");
      const catalogRow = catalog.rows.find((entry) => entry.file === sessionFile);
      assert.ok(catalogRow, "the owned saved conversation is listed through the public SDK");
      const admitted = admitSavedSession(catalog, catalogRow);
      if (admitted.status !== "admitted") throw new Error(`the owned saved conversation was refused: ${admitted.reason}`);
      const admission: SavedSessionAdmission = admitted.admission;
      assert.equal(admission.sessionId, SAVED_SESSION_ID, "the receipt carries the conversation's own id");
      assert.equal(admission.workspace, workspace, "the admitted workspace is the conversation's own recorded cwd");

      leg = "resume the admitted conversation in the owned native child";
      const rowId = await liveManager.create({ workspace: admission.workspace, savedSession: admission });
      row = rowId;
      const pane = liveManager.surface(rowId);
      assert.ok(pane, "the admitted row has a real terminal surface");
      surfaces.push(pane);
      assert.equal(children.length, 1, "exactly one owned native child exists for this row");
      const child = children[0]!;
      assert.equal(Object.hasOwn(child.bootstrap, "inputOriginFraming"), false,
        "a hosted Pi row's one-shot bootstrap carries no input-framing mode");
      const attestationFile = (): string => join(attestRoot, `${nonce}.${child.item.pid}.json`);
      // The child's own witnessed result of the load-only public backend probe. This is
      // this test's owned pid- and nonce-scoped record, not a substitute for the
      // preload's separate interception record.
      const backendProofFile = join(root, `${nonce}.native-backend-probe.${child.item.pid}.json`);
      const readBackendProof = (): BackendProof | null => {
        if (!existsSync(backendProofFile)) return null;
        try { return JSON.parse(readFileSync(backendProofFile, "utf8")) as BackendProof; }
        catch { return null; }
      };

      const startupQueries = ["\x1b[?u", "\x1b[>0q", "\x1b[6n", "\x1b]10;?"];
      // There is no in-child decoder to wait for: the child starts and asks its own
      // startup questions, and the host answers them with raw bytes.
      await signal.waitFor(() => startupQueries.some((probe) => child.item.raw.includes(probe)), 20_000,
        "the native child emitted its startup query");
      assert.equal(child.item.raw.includes("prg-native-input-ready-v1;"), false,
        "the child never claims an installed input decoder");

      await signal.waitFor(() => {
        const view = liveManager.list().find((candidateRow) => candidateRow.id === rowId);
        const native = view?.nativeSession;
        // The resumed conversation itself is proven by the live native tuple below and by
        // the byte-exact copy payload; a rendered tail marker is deliberately not a
        // readiness dependency, because it is not the evidence this case rests on.
        return text(pane).includes("─".repeat(20)) && native?.sessionId === admission.sessionId
          && native.epoch >= 1;
      }, 20_000, "the opted-in native editor resumed the admitted conversation");
      const resumed = liveManager.list().find((view) => view.id === rowId)!.nativeSession!;
      assert.equal(resumed.sessionId, admission.sessionId,
        "the live native conversation is the deliberately resumed one, not a process-boot session");
      assert.ok(resumed.epoch >= 1, "the resumed conversation carries a real native epoch");
      // Every host byte this row typed reached the child raw.
      await signal.waitFor(() => child.writes.length > 0, 20_000, "the host wrote the child's own protocol replies");
      assert.ok(child.writes.every((frame) => !frame.includes("prg-ni-v2;") && !frame.includes("prg-ni-v1;")),
        "no host byte ever carried an input-origin frame");

      leg = "real TLS pairing and content subscription";
      const viewerIdentity = await newIdentity("viewer-native");
      const clientFixture = startClient(t, viewerIdentity);
      const paired = await clientFixture.client.pair({
        port: hostFixture.port,
        approveServerKey: () => "accept",
      });
      assert.equal(paired.ok, true, "the viewer's TLS pairing is accepted");
      const channel = await clientFixture.client.connectApp({
        port: hostFixture.port,
        lane: "content",
        approveServerKey: () => { throw new Error("the server key is already remembered"); },
      });
      const attachedContent = await withTimeout(attached.promise, 5_000,
        "the owner never attached a content binding for the admitted channel");
      assert.equal(channel.lane, "content");
      assert.equal(attachedContent.wire.peerKey.keyId, viewerIdentity.key.keyId,
        "the owner's only identity for this channel is the TLS-verified viewer key");
      assert.equal(channel.peerKey.keyId, hostFixture.identity.key.keyId,
        "the viewer's server identity is the exact key its TLS handshake verified");
      attachment = attachedContent;
      const wire = attachedContent.wire;
      // The viewer side of the same channel: this is where the pages this viewer
      // actually sent are observed, unchanged and independent of the owner.
      const viewerWire = new RecordingChannel(channel);

      // Every published viewport is written into this test's own commit before any
      // input is admitted; the endpoint's snapshot is never used as its own authority.
      // This copy case commits only a conversation source: a tuple-less source names
      // no conversation and can never be a copy source.
      const sourceOf = (snapshot: SessionContentSnapshot): NativeIoSource | undefined => {
        const stated = snapshot.meta.inputSource;
        return stated === undefined || stated === null || isNativeIoStartupSource(stated)
          || isNativeIoNativeCliSource(stated)
          ? undefined
          : stated;
      };
      const liveViewer = attachSessionContentViewer({
        channel: viewerWire,
        hostRunId,
        sessionId: rowId,
        cols: DEFAULT_INSTANCE_COLS,
        rows: DEFAULT_INSTANCE_ROWS,
        onSnapshot: (snapshot) => {
          if (snapshot === undefined) { commit = null; signal.notify(); return; }
          const source = sourceOf(snapshot);
          commit = source === undefined ? null : {
            source,
            textDigest: digest(frameText(snapshot.frame)),
            lines: snapshot.frame.lines.length,
          };
          signal.notify();
        },
        onDiagnostic: (event) => { viewerDiagnostics.push(event.code); signal.notify(); },
        nativeIo: {
          authorizeInput: (expected) => commit !== null && nativeIoSourceEquals(expected, commit.source),
          onCopy: (copy) => { copies.push(copy); signal.notify(); },
        },
      });
      viewer = liveViewer;
      await withTimeout(liveViewer.ready, 5_000, "the viewer never received its exact subscribed acknowledgement");

      leg = "known native tuple, run, row, geometry, and viewer commitment before any gesture";
      // A frame opening after publication can withhold live mouse reporting without
      // changing the source facts. Require mode agreement within this existing
      // preflight, not just a matching tuple. Also require the fixture's own backend
      // probe to be present before accepting that observation; retain every separate
      // clipboard-isolation assertion below. This is fixture setup, not a product
      // policy or a promise against later changes: stale input is still refused,
      // never retried, and no wait or deadline is added.
      const viewerModesMatchOwner = (): boolean => {
        const snapshot = liveViewer.readSnapshot();
        return snapshot !== undefined
          && terminalInputModesAgree(snapshot.meta.inputModes, liveManager.surface(rowId)?.inputModes());
      };
      await signal.waitFor(() => {
        if (commit === null) return false;
        const current = commit.source;
        return current.hostRunId === hostRunId
          && current.sessionId === rowId
          && current.nativeSession.sessionId === admission.sessionId
          && current.nativeSession.epoch === resumed.epoch
          && readBackendProof() !== null
          && viewerModesMatchOwner();
      }, 20_000, "the owner stated a source for this exact run, row, and resumed native tuple");
      // The commit is written by a publish callback. Read it through a typed accessor so
      // the outer flow never narrows the callback-only assignment to its `null`
      // initializer; the returned value is what gets narrowed and asserted here.
      const readCommit = (): Commit | null => commit;
      const committed = readCommit();
      assert.ok(committed, "no written snapshot commit exists before the first gesture");
      const source: NativeIoSource = committed.source;
      assert.equal(committed.textDigest.length === 16 && committed.lines > 0, true,
        "this test's own written commit holds the viewport it observed, not an empty record");
      assert.match(source.sourceToken, /^nvs1\.[A-Za-z0-9][A-Za-z0-9_-]{0,63}\.[0-9a-f]{32}$/,
        "the owner's source carries a bounded viewer scope commitment, not a peer-chosen value");
      assert.equal(Number.isSafeInteger(source.viewerRevision) && source.viewerRevision > 0, true,
        "the source states this viewer's positive revision");
      assert.deepEqual(source.geometry, service.readSessionGeometry(rowId),
        "the source states the manager's own canonical geometry");
      assert.deepEqual(source.nativeSession, { sessionId: resumed.sessionId, epoch: resumed.epoch });
      const snapshotBefore = liveViewer.readSnapshot();
      assert.ok(snapshotBefore, "the viewer holds a current viewport");
      assert.deepEqual(snapshotBefore.meta.nativeSession, { sessionId: resumed.sessionId, epoch: resumed.epoch });
      assert.equal(snapshotBefore.meta.hostRunId, hostRunId);
      assert.equal(snapshotBefore.meta.sessionId, rowId);
      const beforeSource = sourceOf(snapshotBefore);
      assert.ok(beforeSource);
      assert.equal(nativeIoSourceEquals(beforeSource, source), true,
        "the committed source is the exact source of the written snapshot");
      assert.equal(wire.frames.some((frame) => frame.type === "content_begin"), true,
        "the owner published a complete viewport over the real socket");
      assert.ok(wire.messageBytes.every((bytes) => bytes <= DEFAULT_SESSION_CONTENT_BOUNDS.maxFrameBytes),
        "no owner message exceeded the declared per-frame bound");
      assert.equal(ownerDiagnostics.includes("hello_accepted"), true);
      assert.equal(ownerDiagnostics.includes("subscribed"), true);
      // Exactly ONE viewing surface exists for the row, and it is this endpoint's own:
      // every later copy can only be routed to the viewer that is recorded here.
      const rowViewers = service.readSessionViewers(rowId);
      assert.equal(rowViewers.length, 1, "the row has exactly one viewing surface, the network viewer's");
      assert.equal(attachedContent.binding.viewerId, rowViewers[0]!.viewerId,
        "the content binding owns that one registered viewer and no other");
      assert.equal(attachedContent.binding.subscribed, true);

      // Pre-copy safety fence. Two independent per-child facts are required: the owned
      // preload's positive attestation that the OS clipboard backend is intercepted in
      // THIS pid and that every clipboard command resolves to the owned recorder on
      // THIS child's PATH, and this child's own observation of the block - its public
      // load-only probe reported no native backend while the preload's persisted record
      // names the exact platform module the hook refused. Nothing may be copied without
      // all of it, and no part has a fallback or a synthetic success.
      await signal.waitFor(() => readBackendProof() !== null, 20_000,
        "the owned child's public session_start handler reported its no-write backend probe");
      const backendProof = readBackendProof()!;
      assert.equal(backendProof.version, 1, "the backend proof is this fixture's own record shape");
      assert.equal(backendProof.pid, child.item.pid, "the backend proof belongs to this exact child pid");
      assert.equal(backendProof.nonce, nonce, "the backend proof belongs to this launch");
      assert.equal(backendProof.moduleUrl, nativeTuiUrl,
        "the proof imported the exact resolved public pinned TUI module before startup");
      assert.equal(backendProof.probe, "getNativeClipboard", "the proof called only the documented load-only probe");
      assert.equal(backendProof.exportType, "function", "the pinned public module exported the load-only probe");
      assert.equal(backendProof.backendUnavailable, true,
        `the public load-only probe must report no native backend in this child: ${backendProof.failure ?? "a backend object was returned"}`);
      assert.ok(existsSync(attestationFile()),
        `the owned preload must attest interception in this child's own record ${attestationFile()}`);
      const attestation = JSON.parse(readFileSync(attestationFile(), "utf8")) as Attestation;
      assert.equal(attestation.nonce, nonce, "the attestation belongs to this launch");
      assert.equal(attestation.pid, child.item.pid, "the attestation belongs to this exact child pid");
      assert.equal(attestation.dlopenHook, true, "the OS clipboard native module must be blocked in this child");
      assert.equal(attestation.armed, true, `clipboard interception is not armed: ${attestation.reason.join(",")}`);
      for (const command of CLIPBOARD_COMMANDS) {
        assert.equal(attestation.resolved[command], join(binDir, command),
          `${command} must resolve to the owned recorder first on this child's PATH, never a system clipboard`);
      }
      // DISPLAY is set for this launch, so the pinned TUI's own platform selection asks
      // for the X11 variant explicitly. The record is read AFTER the probe, because the
      // preload persists the refusal as it happens; an unobserved block is a failure.
      const expectedNativeModule = process.platform === "darwin" ? "darwin-platform.node"
        : process.platform === "linux" ? "linux-platform-x11.node" : undefined;
      assert.ok(expectedNativeModule, "this case pins the exact platform native clipboard basename");
      assert.equal(attestation.blocked.includes(expectedNativeModule), true,
        `the observed block must name the exact platform native backend ${expectedNativeModule}: ${attestation.blocked.join(",")}`);

      /* ------------------------------------------------------------------ *
       * Independent observation of the child's own PTY dispatch stream.
       * ------------------------------------------------------------------ */
      const { drain, viewerDispatchesOf } = createDispatchLedger(child.writes);
      /**
       * Wait for the host's own authenticated write of this exact viewer payload.
       * `unique` is asserted only where one logical input really is the only one with
       * these bytes (the submit key is legitimately used twice). `excludeDispatchId`
       * drops an already-observed dispatch from both the readiness predicate and the
       * returned matches, because `submitted` acknowledges local transport writes only -
       * never a later owner write - so a repeated payload must not re-match the earlier
       * one.
       */
      const waitForViewerDispatch = async (payload: string, unique: boolean, label: string, excludeDispatchId?: number): Promise<number> => {
        const wanted = Buffer.from(payload, "utf8");
        const matchingIds = (): number[] => viewerDispatchesOf(wanted)
          .filter((id) => id !== excludeDispatchId);
        await signal.waitFor(() => matchingIds().length > 0, 20_000, label);
        const ids = matchingIds();
        if (unique) assert.equal(ids.length, 1, "one logical input is exactly one dispatch, never a replay");
        return ids.at(-1)!;
      };
      /** The OSC 52 payloads this host captures from this child's own output. */
      const capsuleReceipts = (): string[] =>
        [...child.item.raw.matchAll(/\x1b]52;c;([A-Za-z0-9+/]+={0,2})\x07/g)].map((match) => match[1]!);
      const currentModes = (): SessionContentSnapshot["meta"]["inputModes"] => {
        const snapshot = liveViewer.readSnapshot();
        assert.ok(snapshot, "the viewer still holds its current viewport");
        return snapshot.meta.inputModes;
      };
      /**
       * The committed source (proven against the endpoint's own current source, the
       * run, the resumed tuple, and the manager's canonical geometry) and the modes
       * from the viewer's current published snapshot. The preflight above required the
       * published modes to equal the live owner's own modes before the first gesture;
       * a mode change after this read is still caught by the owner's fence, which
       * refuses rather than accepting the older observation.
       */
      const gestureSource = (): { source: NativeIoSource; modes: SessionContentSnapshot["meta"]["inputModes"] } => {
        const committed = readCommit();
        assert.ok(committed, "a written snapshot commit exists for the current viewport");
        const live = liveViewer.readNativeInputSource();
        assert.ok(live, "the endpoint still states its own current source");
        if (isNativeIoStartupSource(live) || isNativeIoNativeCliSource(live)) {
          throw new Error("a copy-case gesture requires a conversation source");
        }
        assert.equal(nativeIoSourceEquals(live, committed.source), true,
          "the committed source and the endpoint's current source agree before the gesture");
        assert.equal(live.hostRunId, hostRunId);
        assert.deepEqual(live.nativeSession, { sessionId: resumed.sessionId, epoch: resumed.epoch });
        assert.deepEqual(live.geometry, service.readSessionGeometry(rowId));
        return { source: committed.source, modes: currentModes() };
      };

      /* ------------------------------------------------------------------ *
       * Copy 1: the documented Ctrl+X key, arriving from the network viewer.
       * ------------------------------------------------------------------ */
      leg = "network viewer Ctrl+X native copy";
      assert.equal(child.item.raw.includes("\x1b]52;c;"), false, "nothing is copied before the first copy gesture");
      assert.equal(helperRecords().length, 0);
      const beforeCtrlX = gestureSource();
      const ctrlX = await liveViewer.sendInput({
        source: beforeCtrlX.source, inputModes: beforeCtrlX.modes, kind: "keyboard", text: CTRL_X,
      });
      assert.equal(ctrlX.status, "submitted", "the viewer's Ctrl+X dispatch reached the transport");
      const ctrlXDispatch = await waitForViewerDispatch(CTRL_X, true, "the host wrote the viewer's Ctrl+X dispatch");
      // Input is raw. What is provable is the exact byte the child was handed and the
      // authority this viewer's own wire request carried; nothing rides inside the
      // payload, so the token and tuple are verified on the request side.
      assert.deepEqual(child.writes[ctrlXDispatch - 1], Buffer.from(CTRL_X, "utf8"),
        "the exact raw bytes this viewer sent are the bytes the child was handed");
      assert.deepEqual(beforeCtrlX.source.nativeSession, { sessionId: admission.sessionId, epoch: resumed.epoch },
        "the viewer's wire request named the exact resumed conversation tuple the host re-verified");
      assert.equal(beforeCtrlX.source.sourceToken.length > 0, true,
        "and it carried this viewer's own opaque conversation source token");
      assert.equal(child.writes.some((write) => write.includes("prg-ni-v2;") || write.includes("prg-ni-v1;")), false,
        "the copy key crossed with no input-origin frame of any kind");
      await signal.waitFor(() => copies.some((copy) => copy.event.kind === "copy"), 20_000,
        "the resumed conversation's last-assistant copy routes back to the initiating viewer");
      const firstCopy = copies.find((copy) => copy.event.kind === "copy")!;
      // Every case here is a Pi conversation copy; narrow before reading its tuple.
      const firstCopyEvent = firstCopy.event as NativeIoCopyEvent;
      assert.equal(helperRecords().length, 1, "the unchanged native helper ran exactly once");
      assert.equal(helperRecords()[0], ASSISTANT_TEXT, "the bytes handed to the recording helper are the seeded assistant text exactly");
      assert.equal(nativeIoSourceEquals(firstCopy.source, source), true,
        "the copy is bound to the exact source this viewer committed before the gesture");
      assert.ok(Number.isInteger(firstCopy.dispatchId) && firstCopy.dispatchId >= 1,
        "the copy names the host ordinal of an accepted input, never a PTY write position");
      if (firstCopy.event.kind !== "copy") throw new Error("the documented copy key must yield a copy event");
      assert.equal(firstCopy.event.encoded, ASSISTANT_ENCODED, "the authenticated payload is the full 100000-character native bound");
      assert.equal(Buffer.from(firstCopy.event.encoded, "base64").toString("utf8"), ASSISTANT_TEXT,
        "the payload is the resumed conversation's assistant text byte-exactly");
      assert.equal(Buffer.from(firstCopy.event.encoded, "base64").length, 75_000);
      assert.equal(firstCopyEvent.sessionId, admission.sessionId, "the copy names the resumed conversation id");
      assert.equal(firstCopyEvent.sessionEpoch, resumed.epoch, "the copy names the resumed conversation epoch");
      assert.equal(ownerDelivered.filter((event) => event.kind === "copy").length, 0,
        "a viewer-origin copy never reaches the owner-local clipboard route");

      const firstReceipts = capsuleReceipts();
      assert.equal(firstReceipts.length, 1, "exactly one OSC 52 copy has been emitted so far");
      assert.equal(firstReceipts[0], ASSISTANT_ENCODED,
        "the captured payload is the child's own copy, byte-exactly");
      assert.equal(firstCopy.sequence, 1, "the initiating viewer's own copy numbering starts at one");

      /* ------------------------------------------------------------------ *
       * Copy 2: the documented /copy command over the same lane.
       * ------------------------------------------------------------------ */
      leg = "network viewer documented /copy command";
      const beforeCopy = gestureSource();
      const copyCommand = await liveViewer.sendInput({
        source: beforeCopy.source, inputModes: beforeCopy.modes, kind: "keyboard", text: COPY_COMMAND,
      });
      assert.equal(copyCommand.status, "submitted");
      const copyDispatch = await waitForViewerDispatch(COPY_COMMAND, true, "the host wrote the viewer's /copy dispatch");
      assert.notEqual(copyDispatch, ctrlXDispatch, "the command is its own dispatch, not the earlier keystroke");
      await signal.waitFor(() => copies.filter((copy) => copy.event.kind === "copy").length === 2, 20_000,
        "the documented command routes exactly one more copy to the initiating viewer");
      const secondCopy = copies.filter((copy) => copy.event.kind === "copy")[1]!;
      assert.equal(secondCopy.sequence, 2, "/copy is this viewer's second copy, in order");
      assert.ok(secondCopy.dispatchId > firstCopy.dispatchId,
        "and it names a strictly later accepted input than the copy key did");
      assert.equal(nativeIoSourceEquals(secondCopy.source, source), true);
      assert.equal(helperRecords().length, 2, "the second documented trigger uses the helper once");
      assert.equal(helperRecords()[1], ASSISTANT_TEXT);
      assert.equal(capsuleReceipts().length, 2, "each trigger emitted its own OSC 52 copy");

      /* ------------------------------------------------------------------ *
       * Copy wire shape: the full encoded bound crosses whole, as pages.
       * ------------------------------------------------------------------ */
      const copyUnits = (): Array<{
        begin: SessionContentCopyBeginFrame;
        chunks: SessionContentCopyChunkFrame[];
        end: SessionContentCopyEndFrame;
      }> => {
        const order: string[] = [];
        const byId = new Map<string, {
          begin?: SessionContentCopyBeginFrame;
          chunks: SessionContentCopyChunkFrame[];
          end?: SessionContentCopyEndFrame;
        }>();
        for (const frame of wire.frames) {
          if (frame.type !== "copy_begin" && frame.type !== "copy_chunk" && frame.type !== "copy_end") continue;
          let entry = byId.get(frame.copyId);
          if (entry === undefined) {
            order.push(frame.copyId);
            entry = { chunks: [] };
            byId.set(frame.copyId, entry);
          }
          if (frame.type === "copy_begin") entry.begin = frame;
          else if (frame.type === "copy_chunk") entry.chunks.push(frame);
          else entry.end = frame;
        }
        return order.map((id) => {
          const entry = byId.get(id)!;
          assert.ok(entry.begin, "a copy unit began");
          assert.ok(entry.end, "a copy unit ended");
          return { begin: entry.begin!, chunks: entry.chunks, end: entry.end! };
        });
      };
      const joinedCopyText = (unit: { chunks: SessionContentCopyChunkFrame[] }): string =>
        Buffer.concat(unit.chunks.map((chunk) => Buffer.from(chunk.data, "base64"))).toString("ascii");
      leg = "copy wire pages preserve the whole canonical base64 payload";
      const units = copyUnits();
      assert.equal(units.length, 2, "one whole copy emission per native copy, and nothing else claimed a copy id");
      for (const unit of units) {
        assert.equal(unit.begin.source.sessionId, rowId);
        const beginSource = unit.begin.source as NativeIoSource;
        assert.equal(beginSource.nativeSession.sessionId, admission.sessionId);
        assert.equal(beginSource.nativeSession.epoch, resumed.epoch);
        assert.equal(nativeIoSourceEquals(unit.begin.source, source), true,
          "the wire header names the exact source this viewer committed");
        assert.equal(unit.begin.byteLength, ASSISTANT_ENCODED.length,
          "the declared byte length is the producer's canonical base64 string as ASCII bytes");
        assert.ok(unit.begin.byteLength > DEFAULT_SESSION_CONTENT_BOUNDS.maxFrameBytes,
          "the copy cannot have been shrunk into one message");
        assert.equal(unit.begin.chunkCount, unit.chunks.length, "every declared page arrived exactly once");
        assert.equal(unit.begin.chunkCount, 4,
          "100,000 ASCII base64 bytes cross as four raw wire chunks");
        assert.deepEqual(unit.chunks.map((chunk) => Buffer.from(chunk.data, "base64").length),
          [32_768, 32_768, 32_768, 1_696],
          "raw wire chunks preserve the unchanged bound and exact remainder");
        assert.deepEqual(unit.chunks.map((chunk) => chunk.index), unit.chunks.map((_chunk, index) => index),
          "copy pages arrive in declared order");
        assert.equal(unit.chunks.every((chunk) => chunk.data.length > 0), true,
          "no declared page is an empty placeholder");
        assert.equal(joinedCopyText(unit), ASSISTANT_ENCODED,
          "the joined ASCII pages are the producer's exact original canonical base64");
        assert.equal(Buffer.from(joinedCopyText(unit), "base64").length, 75_000,
          "the reconstructed payload is exactly the seeded 75,000 assistant bytes");
        assert.equal(unit.end.sequence, unit.begin.sequence, "the end repeats its own begin sequence");
        assert.equal(unit.chunks.every((chunk) => chunk.copyId === unit.begin.copyId), true,
          "every page belongs to this copy id and no other");
      }
      // The header is compared to the COMPLETED receipt it belongs to, never to a
      // PTY write index: that journal also counts the host's protocol replies, so
      // its positions are not accepted-input ordinals.
      assert.deepEqual(units.map((unit) => unit.begin.dispatchId),
        [firstCopy.dispatchId, secondCopy.dispatchId],
        "each paged header carries the same accepted-input ordinal as its completed receipt");
      assert.deepEqual(units.map((unit) => unit.begin.sequence), [1, 2],
        "one binding-lifetime emission order, minted by the owner endpoint");
      assert.ok(wire.messageBytes.every((bytes) => bytes <= DEFAULT_SESSION_CONTENT_BOUNDS.maxFrameBytes),
        "every copy page stayed inside the declared per-message bound");

      /* ------------------------------------------------------------------ *
       * Input: Unicode paste, then the exact 1 MiB body, through the real child.
       * ------------------------------------------------------------------ */
      leg = "network viewer Unicode paste into the real native editor";
      const beforeUnicode = gestureSource();
      assert.equal(beforeUnicode.modes.bracketedPaste, true, "the pinned native child asks for bracketed paste");
      const unicode = await liveViewer.sendInput({
        source: beforeUnicode.source, inputModes: beforeUnicode.modes, kind: "paste", text: UNICODE_BODY,
      });
      assert.equal(unicode.status, "submitted");
      const unicodeWrapped = `\x1b[200~${UNICODE_BODY}\x1b[201~`;
      const unicodeDispatch = await waitForViewerDispatch(unicodeWrapped, true,
        "the host wrote the whole Unicode viewer dispatch");
      assert.deepEqual(child.writes[unicodeDispatch - 1], Buffer.from(unicodeWrapped, "utf8"),
        "the wrapped Unicode packet reached the child byte-exactly as raw input");
      const inlineInputs = viewerWire.frames.filter((frame): frame is SessionContentInputFrame => frame.type === "input");
      const unicodeFrame = inlineInputs.at(-1)!;
      assert.equal(unicodeFrame.kind, "paste");
      assert.equal(Buffer.from(unicodeFrame.data, "base64").toString("utf8"), UNICODE_BODY,
        "the viewer's paste body is the text body alone, never a double-wrapped packet");
      assert.equal(nativeIoSourceEquals(unicodeFrame.source, beforeUnicode.source), true);
      const unicodeEnter = await liveViewer.sendInput({
        source: beforeUnicode.source, inputModes: beforeUnicode.modes, kind: "keyboard", text: "\r",
      });
      assert.equal(unicodeEnter.status, "submitted");
      const unicodeEnterDispatch = await waitForViewerDispatch("\r", false, "the host wrote the Unicode submit key");
      assert.notEqual(unicodeEnterDispatch, unicodeDispatch, "the submit key is its own dispatch");
      const unicodeMarker = `INPUTNET:${createHash("sha256").update(UNICODE_TEXT, "utf8").digest("hex")}`;
      await signal.waitFor(() => text(pane).replace(/\s/g, "").includes(unicodeMarker), 20_000,
        "the real registered command digested the complete Unicode payload it received");

      leg = "network viewer exactly 1 MiB decoded paste body into the real native editor";
      const beforeBig = gestureSource();
      const big = await liveViewer.sendInput({
        source: beforeBig.source, inputModes: beforeBig.modes, kind: "paste", text: BIG_BODY,
      });
      assert.equal(big.status, "submitted", "every page of the 1 MiB body reached the transport");
      const bigWrapped = `\x1b[200~${BIG_BODY}\x1b[201~`;
      assert.equal(Buffer.byteLength(bigWrapped, "utf8"), NATIVE_INPUT_VIEWER_MAX_PAYLOAD_BYTES,
        "the wrapped 1 MiB body is exactly the unchanged whole-viewer-dispatch bound");
      const bigDispatch = await waitForViewerDispatch(bigWrapped, true,
        "the host wrote the whole 1 MiB viewer dispatch");
      assert.deepEqual(child.writes[bigDispatch - 1], Buffer.from(bigWrapped, "utf8"),
        "the whole 1 MiB body and its paste delimiters reach the child as one exact raw write");
      // The viewer's paged wire unit: one begin, ordered pages, one end, no truncation.
      const inputBegin = viewerWire.frames.filter((frame): frame is SessionContentInputBeginFrame =>
        frame.type === "input_begin").at(-1)!;
      const inputEnd = viewerWire.frames.filter((frame): frame is SessionContentInputEndFrame =>
        frame.type === "input_end").at(-1)!;
      const inputChunks = viewerWire.frames.filter((frame): frame is SessionContentInputChunkFrame =>
        frame.type === "input_chunk" && frame.inputId === inputBegin.inputId);
      assert.equal(inputBegin.kind, "paste");
      assert.equal(inputBegin.byteLength, NATIVE_TEXT_PASTE_MAX_BYTES,
        "the declared text-body length is exactly one MiB, never the wrapped or encoded length");
      assert.equal(inputBegin.chunkCount, inputChunks.length);
      assert.equal(inputChunks.length,
        Math.ceil(NATIVE_TEXT_PASTE_MAX_BYTES / DEFAULT_SESSION_CONTENT_BOUNDS.maxChunkPayloadBytes),
        "the paged unit is the builder's own ceiling at the unchanged chunk bound");
      assert.deepEqual(inputChunks.map((chunk) => chunk.index), inputChunks.map((_chunk, index) => index));
      assert.equal(Buffer.concat(inputChunks.map((chunk) => Buffer.from(chunk.data, "base64"))).toString("utf8"), BIG_BODY,
        "the joined pages are the exact 1 MiB text body the viewer submitted");
      assert.equal(inputBegin.source.sourceToken, beforeBig.source.sourceToken);
      assert.equal(inputEnd.inputId, inputBegin.inputId);
      assert.ok(wire.messageBytes.every((bytes) => bytes <= DEFAULT_SESSION_CONTENT_BOUNDS.maxFrameBytes),
        "no owner message exceeded the declared per-message bound after the input legs");
      assert.ok(viewerWire.messageBytes.every((bytes) => bytes <= DEFAULT_SESSION_CONTENT_BOUNDS.maxFrameBytes),
        "every viewer message stayed inside the declared per-message bound");
      const bigEnter = await liveViewer.sendInput({
        source: beforeBig.source, inputModes: beforeBig.modes, kind: "keyboard", text: "\r",
      });
      assert.equal(bigEnter.status, "submitted");
      const bigEnterDispatch = await waitForViewerDispatch("\r", false, "the host wrote the 1 MiB submit key", unicodeEnterDispatch);
      assert.notEqual(bigEnterDispatch, bigDispatch);
      assert.notEqual(bigEnterDispatch, unicodeEnterDispatch);
      const bigMarker = `INPUTNET:${createHash("sha256").update(BIG_PAYLOAD, "utf8").digest("hex")}`;
      await signal.waitFor(() => text(pane).replace(/\s/g, "").includes(bigMarker), 20_000,
        "the real child received and digested the complete 1 MiB text body, byte-exactly");
      assert.equal(liveManager.list().find((view) => view.id === rowId)!.lifecycle, "alive",
        "the resumed row survived the whole-body input");
      const afterBig = liveViewer.readNativeInputSource();
      assert.ok(afterBig);
      assert.equal(nativeIoSourceEquals(afterBig, source), true,
        "the input legs never changed the source this viewer committed");

      /* ------------------------------------------------------------------ *
       * Generic external editing through this independently authorized viewer.
       * This is real same-host TLS + PTY evidence, not physical SSH/Main input.
       * ------------------------------------------------------------------ */
      leg = "network viewer production Ctrl+G external-editor handoff";
      // Pi's own native cursor before the handoff, read from the same viewport
      // frame the viewer renders. `TerminalFrame.cursor` is the only cursor the
      // viewer is shown, and this test keeps no parallel copy of it.
      const beforeHandoffSnapshot = liveViewer.readSnapshot();
      assert.ok(beforeHandoffSnapshot, "the viewer holds a viewport before the editor handoff");
      const beforeHandoffCursor = beforeHandoffSnapshot.frame.cursor;
      const beforeExternal = gestureSource();
      const externalOpen = await liveViewer.sendInput({
        source: beforeExternal.source, inputModes: beforeExternal.modes, kind: "keyboard", text: "\x07",
      });
      assert.equal(externalOpen.status, "submitted");
      await signal.waitFor(() => frameText(liveViewer.readSnapshot()!.frame).includes("EDITOR499_READY")
        && currentModes().bracketedPaste === false, 20_000,
      "the remote viewport observes the configured non-Node editor and its own input modes");
      /* -------------------------------------------------------------- *
       * Native cursor ENTRY for a generic configured editor.
       *
       * The observations below read the SAME `TerminalFrame.cursor` the
       * product protocol carries to the viewer — the editor's own DECTCEM and
       * CUP state, without a viewer compositor at this seam. No Vim-specific string,
       * no forced visibility, and no second cursor representation exists here:
       * the viewport frame carries exactly one cursor field.
       * -------------------------------------------------------------- */
      await signal.waitFor(() => {
        const snapshot = liveViewer.readSnapshot();
        return snapshot !== undefined && snapshot.frame.cursor.visible
          && snapshot.frame.cursor.column === editorCursorHome.column
          && snapshot.frame.cursor.row === editorCursorHome.row;
      }, 20_000, "the configured editor's own cursor sequences reach the remote viewport as its native cursor");
      const editorSnapshot = liveViewer.readSnapshot();
      assert.ok(editorSnapshot, "the viewer holds the editor's viewport");
      assert.deepEqual(Object.keys(editorSnapshot.frame).filter((key) => key.toLowerCase().includes("cursor")), ["cursor"],
        "the viewport frame carries one cursor authority, never parallel cursor state");
      assert.deepEqual({
        column: editorSnapshot.frame.cursor.column,
        row: editorSnapshot.frame.cursor.row,
        visible: editorSnapshot.frame.cursor.visible,
      }, { column: editorCursorHome.column, row: editorCursorHome.row, visible: true },
        `the generic editor's native cursor sits at its own edit position (Pi's was ${JSON.stringify(beforeHandoffCursor)})\nActual remote viewport:\n${frameText(editorSnapshot.frame)}`);
      // The published viewport carries the owner's own cursor, not a second one
      // the host maintains. The editor is blocked reading its input here, so the
      // owner's surface cannot move between the two reads.
      const ownerSurface = liveManager.surface(rowId);
      assert.ok(ownerSurface, "the owner still holds this row's native surface");
      assert.deepEqual({
        column: editorSnapshot.frame.cursor.column,
        row: editorSnapshot.frame.cursor.row,
        visible: editorSnapshot.frame.cursor.visible,
      }, {
        column: ownerSurface.frame().cursor.column,
        row: ownerSurface.frame().cursor.row,
        visible: ownerSurface.frame().cursor.visible,
      }, "the remote viewport shows exactly the owner's native cursor state, with no host-side cursor of its own");
      assert.equal(frameText(editorSnapshot.frame).includes("EDITOR499_READY"), true,
        "the cursor belongs to the frame that actually shows the configured editor");
      // The gate releases the editor's OWN navigation, so the next cursor
      // position is observed while the editor still owns the terminal.
      writeFileSync(externalCursorGate, "move", { mode: 0o600, flag: "wx" });
      await signal.waitFor(() => {
        const snapshot = liveViewer.readSnapshot();
        return snapshot !== undefined && snapshot.frame.cursor.visible
          && snapshot.frame.cursor.column === editorCursorMoved.column
          && snapshot.frame.cursor.row === editorCursorMoved.row;
      }, 20_000, "the configured editor's own cursor navigation moves the native cursor the remote viewport shows");
      const navigatedSnapshot = liveViewer.readSnapshot();
      assert.ok(navigatedSnapshot, "the viewer holds the navigated editor viewport");
      assert.equal(frameText(navigatedSnapshot.frame).includes("EDITOR499_READY"), true,
        "the navigated cursor stays inside the configured editor's own viewport");
      const editorSource = gestureSource();
      const editorKeys = await liveViewer.sendInput({
        source: editorSource.source, inputModes: editorSource.modes, kind: "keyboard", text: "/input-proof ",
      });
      assert.equal(editorKeys.status, "submitted");
      await waitForViewerDispatch("/input-proof ", true, "the ordinary editor characters retain their authenticated viewer origin");
      const editorPaste = await liveViewer.sendInput({
        source: editorSource.source, inputModes: editorSource.modes, kind: "paste", text: externalBody,
      });
      assert.equal(editorPaste.status, "submitted");
      await waitForViewerDispatch(externalBody, true, "the editor's unbracketed Unicode paste remains a viewer dispatch");
      await signal.waitFor(() => existsSync(externalReceipt) && text(pane).includes(externalBody)
        && currentModes().bracketedPaste === true && viewerModesMatchOwner(), 20_000,
      "the configured editor exits and its restored input modes agree at both endpoints");
      assert.equal(readFileSync(externalReceipt, "utf8"), externalDraft,
        "the non-Node editor received exactly ordinary characters and paste, never input frames");
      assert.equal(text(pane).includes("prg-ni-v2;"), false);
      // A restored frame is not proof that Pi's input handler has resumed. One
      // read-only shortcut observes the actual native editor through the public API;
      // it neither edits the draft nor retries any input whose outcome is unknown.
      const readySource = gestureSource();
      const ready = await liveViewer.sendInput({
        source: readySource.source, inputModes: readySource.modes, kind: "keyboard", text: EDITOR_READY_KEY,
      });
      assert.notEqual(ready.status, "not-sent", "the editor-readiness gesture was not locally refused");
      // The child publishes by rename, so a visible file is a whole file; the wait still
      // requires a parseable record so a corrupt witness reports itself, and a wait that
      // never sees one fails with this message rather than a JSON error.
      let editorProof: unknown;
      await signal.waitFor(() => {
        const record = readEditorReady();
        if (record === undefined) return false;
        editorProof = record;
        return true;
      }, 20_000, "the real native editor handles the read-only post-editor shortcut and publishes a complete receipt");
      assert.deepEqual(editorProof, {
        pid: child.item.pid, nonce,
        digest: createHash("sha256").update(externalDraft, "utf8").digest("hex"),
        bytes: Buffer.byteLength(externalDraft, "utf8"),
      }, "the child itself observes the exact returned draft, not a stale viewport");
      // Modes can recover before Pi's redraw is published. Read the cursor only
      // after both native input readiness and a viewport drawing the returned draft.
      await signal.waitFor(() => {
        const snapshot = liveViewer.readSnapshot();
        return snapshot !== undefined && drawnTextEnd(snapshot.frame.lines, externalBody) !== undefined
          && !snapshot.frame.cursor.visible;
      }, 20_000, "the returned native editor publishes its restored draft and own hidden cursor");
      const returnedSnapshot = liveViewer.readSnapshot()!;
      const returnedDraftEnd = drawnTextEnd(returnedSnapshot.frame.lines, externalBody)!;
      assert.deepEqual(returnedSnapshot.frame.cursor,
        { column: returnedDraftEnd.column, row: returnedDraftEnd.row, visible: false },
        "the viewport carries Pi's native cursor at the returned draft, not the exiting editor's cursor");
      await signal.waitFor(viewerModesMatchOwner, 20_000, "the written viewer modes agree before the one submit");
      const afterExternal = gestureSource();
      const priorEnters = new Set(viewerDispatchesOf(Buffer.from("\r", "utf8")));
      const priorCommands = commandReceipts().length;
      const editorSubmit = await liveViewer.sendInput({
        source: afterExternal.source, inputModes: afterExternal.modes, kind: "keyboard", text: "\r",
      });
      assert.notEqual(editorSubmit.status, "not-sent", "the one submit was not locally refused");
      // `unknown` after invocation is not success. Prove both one authenticated
      // dispatch and the actual child's command digest independently below.
      const newEnters = (): number[] => viewerDispatchesOf(Buffer.from("\r", "utf8"))
        .filter((id) => !priorEnters.has(id));
      await signal.waitFor(() => newEnters().length > 0, 20_000,
        "the owner writes one new authenticated submit dispatch after the editor return");
      assert.equal(newEnters().length, 1, "the submit is never retried or replayed");
      await signal.waitFor(() => commandReceipts().length > priorCommands, 20_000,
        "the actual native command consumes the editor-returned draft");
      assert.deepEqual(commandReceipts().slice(priorCommands), [{
        pid: child.item.pid,
        digest: createHash("sha256").update(externalBody, "utf8").digest("hex"),
        bytes: Buffer.byteLength(externalBody, "utf8"),
      }], "exactly one real command receives the complete returned text, independently of viewport scrolling");

      /* ------------------------------------------------------------------ *
       * The F7 raw-output decoy: a synchronous public shortcut write grants nothing.
       * ------------------------------------------------------------------ */
      leg = "network viewer F7 raw OSC 52 decoy from a native input-shortcut callback";
      assert.equal(readShortcutWitness(), null, "the shortcut witness starts absent, so it can only be this gesture's");
      const helperBeforeDecoy = helperRecords().length;
      const copiesBeforeDecoy = copies.length;
      const beforeDecoy = gestureSource();
      // Owned, event-driven observation of the witness file BEFORE the gesture: the
      // shortcut callback is this child's own in-process write, and an owned filesystem
      // watcher's notification is the only readiness trigger this file uses. No polling
      // or timer surrogate is involved; the existing bounded wait still owns the
      // deadline and the witness is re-read by its predicate. The case's ONE owned
      // watcher was armed before the child started and is reused here, never replaced.
      assert.ok(shortcutWatcher, "the owned root watcher is already armed for this child's witness write");
      const f7Expected = translateInput(F7, beforeDecoy.modes, {
        column: 0, row: 0,
        cols: beforeDecoy.source.geometry.cols, rows: beforeDecoy.source.geometry.rows,
      });
      assert.equal(typeof f7Expected, "string", "the owner's translator knows this F7 packet for the child's current modes");
      const decoyResult = await liveViewer.sendInput({
        source: beforeDecoy.source, inputModes: beforeDecoy.modes, kind: "keyboard", text: F7,
      });
      assert.equal(decoyResult.status, "submitted");
      await waitForViewerDispatch(f7Expected as string, true,
        "the host wrote the decoy keystroke to the child");
      await signal.waitFor(() => {
        const stage = readShortcutWitness()?.stage;
        return stage === "wrote" || stage === "threw";
      }, 20_000, "this child's own input-shortcut callback reported its write attempt");
      const witness = readShortcutWitness();
      assert.equal(witness?.pid, child.item.pid, "the decoy callback ran in this child's own pid");
      assert.equal(witness?.stage, "wrote", `the raw OSC 52 write was issued inside the shortcut callback: ${witness?.failure ?? ""}`);
      await signal.waitFor(() => copies.length > copiesBeforeDecoy, 20_000,
        "the owner captured the child's own OSC 52 write");
      // OSC 52 IS the copy channel now, so this capture is indistinguishable from a
      // genuine copy. What stays bounded is where it can go: this row's last accepted
      // viewer input, on this viewer's own copy numbering, and nowhere else.
      const decoyCopy = copies.at(-1)!;
      assert.equal(decoyCopy.event.kind, "copy");
      assert.equal(decoyCopy.sequence, copiesBeforeDecoy + 1,
        "the capture continues the same viewer's own copy numbering");
      assert.equal(nativeIoSourceEquals(decoyCopy.source, source), true);
      assert.ok(decoyCopy.event.kind === "copy" && "sessionId" in decoyCopy.event,
        "a Pi copy delivery carries the conversation tuple");
      assert.equal(decoyCopy.event.kind === "copy" && "sessionId" in decoyCopy.event ? decoyCopy.event.sessionId : undefined,
        admission.sessionId);
      assert.equal(decoyCopy.event.kind === "copy" && "sessionEpoch" in decoyCopy.event ? decoyCopy.event.sessionEpoch : undefined,
        resumed.epoch);
      assert.equal(helperRecords().length, helperBeforeDecoy,
        "a host-side capture never invokes the local clipboard helper by itself");
      assert.deepEqual(copies.filter((copy) => copy.event.kind === "copy" && "encoded" in copy.event)
        .map((copy) => (copy.event.kind === "copy" && "encoded" in copy.event ? copy.event.encoded : "")),
        [ASSISTANT_ENCODED, ASSISTANT_ENCODED, decoy],
        "the decoy adds exactly its own payload and nothing else");
      assert.equal(text(pane).includes(decoy), false, "the refused payload never becomes screen text");
      assert.equal(capsuleReceipts().length, 3, "three OSC 52 copies, one per emitted copy");
      // The two full-bound copies are too large for one message, so they cross as
      // paged copy units; only the small decoy fits an inline copy frame.
      assert.equal(copyUnits().length, 2, "only the two full-bound copies are paged");
      assert.equal(wire.frames.filter((frame) => frame.type === "copy").length, 1,
        "only the small decoy copy fit an inline copy frame; the full-bound copies were paged");
      assert.equal(ownerDelivered.length, 0, "no viewer-origin event ever took the owner-local clipboard route");

      /* ------------------------------------------------------------------ *
       * Final binding and interception audits, before the owned child exits.
       * ------------------------------------------------------------------ */
      leg = "binding and interception audit";
      assert.equal(text(pane).includes("prg-native-"), false, "capsules and readiness never become screen text");
      assert.equal(text(pane).includes(child.bootstrap.token), false, "the registration token never reaches the frame");
      assert.equal(child.item.raw.includes(child.bootstrap.token), false, "the token never returns in the child's output");
      assert.equal(child.item.raw.includes("prg-native-copy-v1;"), false, "a strict row never emits or accepts a v1 capsule");
      assert.equal(child.item.raw.includes("prg-native-copy-v2;"), false,
        "no child-side copy capsule exists on the raw capture lane");
      assert.equal(child.item.raw.includes("prg-native-input-ready-v1;"), false,
        "no readiness capsule exists on the raw capture lane");
      assert.equal(child.writes.every((write) => !write.includes("prg-ni-v2;") && !write.includes("prg-ni-v1;")), true,
        "no host byte ever carried an input-origin frame, at any point in this case");
      for (const code of ["input_refused", "input_uncertain", "input_incomplete", "copy_dropped",
        "send_failed", "protocol_violation", "authorization_refused"] as const) {
        assert.equal(ownerDiagnostics.includes(code), false, `the owner never recorded ${code} for an admitted gesture`);
      }
      assert.equal(viewerDiagnostics.includes("content_rejected"), false);
      assert.equal(viewerDiagnostics.includes("channel_closed"), false);
      assert.equal(contentHost.activeSubscriptionCount, 1);
      assert.equal(contentHost.activeBindingCount, 1);
      // The child's OWN pid-scoped record survives every helper descendant and is
      // still armed; the helper inherited the blocking preload and attested itself.
      const afterCopies = JSON.parse(readFileSync(attestationFile(), "utf8")) as Attestation;
      assert.equal(afterCopies.pid, child.item.pid, "helper runs never replaced this child's attestation record");
      assert.equal(afterCopies.armed, true, "interception stayed armed for this child through every gesture");
      assert.equal(afterCopies.dlopenHook, true);
      assert.ok(attestationRecords().some((record) => record.pid !== child.item.pid && record.armed && record.dlopenHook
        && CLIPBOARD_COMMANDS.every((command) => record.resolved[command] === join(binDir, command))),
        "the owned clipboard recorder inherited the blocking preload and attested its own interception record");
      if (process.platform === "darwin") {
        // On macOS the native addon is the FIRST clipboard writer, so a real copy must
        // show that this child's blocked-dlopen hook actually fired.
        assert.ok(afterCopies.blocked.some((name) => /^darwin-platform\.node$/.test(name)),
          "the native OS clipboard module load was actually intercepted in this child");
      }
      assert.equal(copies.every((copy) => "sessionId" in copy.event
        && copy.event.sessionId === admission.sessionId
        && "sessionEpoch" in copy.event && copy.event.sessionEpoch === resumed.epoch), true,
        "every delivered copy stayed bound to the resumed conversation tuple");
      assert.equal(ownerDelivered.length, 0,
        "no copy ever took the owner-local route on this viewer-driven row");

      // Owned exit through the network lane, then the binding is retired.
      leg = "owned exit through the viewer lane";
      const exitModes = currentModes();
      const exit = await liveViewer.sendInput({
        source, inputModes: exitModes, kind: "keyboard", text: "/proof-exit\r",
      });
      assert.equal(exit.status, "submitted");
      await waitForViewerDispatch("/proof-exit\r", true, "the host wrote the owned exit command");
      await signal.waitFor(() => child.item.exited, 20_000, "the owned child exits on the fixture command");
      assert.equal(child.item.exitCode, 0, "the owned child exited cleanly");
      // The seam is closed the moment this row's own child is gone: every later
      // viewer frame, retirement, and manager shutdown must add zero bytes.
      const writesAtExit = child.writes.length;
      leg = "owned cleanup";
      await withTimeout(liveViewer.stop(), 10_000, "the viewer never finished its bounded retirement");
      await withTimeout(attachedContent.binding.closed, 10_000, "the owner binding never confirmed its retirement");
      await contentHost.stopAll();
      const stopped = await liveManager.shutdown({ graceMs: 8000, killMs: 2000 });
      assert.deepEqual(stopped.remainingIds, []);
      assert.deepEqual(stopped.forcedIds, []);
      // Audit the complete write ledger after both child exit and manager retirement,
      // including non-user replies that arrived after the last awaited gesture.
      drain();
      assert.equal(child.writes.filter((frame) => frame.includes("prg-ni-v2;") || frame.includes("prg-ni-v1;")).length, 0,
        "no host byte ever carried an input-origin frame at any point in the case");
      assert.equal(child.writes.length, writesAtExit,
        "nothing was written to this child after its own confirmed exit: a closed seam admits no byte");
      // The child is proven exited here, so this is the strict ordered audit: a torn or
      // unreadable record fails the case instead of vanishing from the ledger.
      assert.deepEqual(commandReceiptAudit(), [UNICODE_TEXT, BIG_PAYLOAD, externalBody].map((body) => ({
        pid: child.item.pid,
        digest: createHash("sha256").update(body, "utf8").digest("hex"),
        bytes: Buffer.byteLength(body, "utf8"),
      })), "the positively settled child handled each exact proof body once, in order, with no late replay");
      // Deliberately no assertion about a physical terminal or OS clipboard.
    } catch (error) {
      failureCaptured = true;
      originalFailure = error;
      const artifact = join(root, "failure.json");
      const childPid = children[0]?.item.pid ?? -1;
      const safeFacts = (): Record<string, unknown> => {
        try {
          return {
            row,
            child: children.map((entry) => ({
              pid: entry.item.pid, exited: entry.item.exited,
              exitCode: entry.item.exitCode === undefined ? null : entry.item.exitCode,
              rawChars: entry.item.raw.length, rawSha256: digest(entry.item.raw),
              hostWrites: entry.writes.length,
              framedWrites: entry.writes.filter((frame) => frame.includes("prg-ni-v2;") || frame.includes("prg-ni-v1;")).length,
            })),
            attestation: existsSync(join(attestRoot, `${nonce}.${childPid}.json`))
              ? JSON.parse(readFileSync(join(attestRoot, `${nonce}.${childPid}.json`), "utf8")) as Attestation
              : null,
            shortcutWitness: readShortcutWitness(),
            editorReady: readEditorReady(),
            commandReceipts: commandReceipts(),
            helpers: helperRecords().length,
            copies: copies.map((copy) => ({
              kind: copy.event.kind,
              dispatchId: copy.dispatchId,
              encodedChars: copy.event.kind === "copy" ? copy.event.encoded.length : 0,
            })),
            ownerDelivered: ownerDelivered.map((event) => event.kind),
            ownerDiagnostics,
            viewerDiagnostics,
            viewerInputOutcomes,
            wireTypes: attachment === undefined ? null
              : attachment.wire.frames.reduce<Record<string, number>>((counts, frame) => {
                counts[frame.type] = (counts[frame.type] ?? 0) + 1;
                return counts;
              }, {}),
          };
        } catch (inner) {
          return { factsFailed: String(inner) };
        }
      };
      try {
        const diagnostic = JSON.stringify({
          leg, root, error: String(error), facts: safeFacts(),
          surfaces: surfaces.map((surface) => {
            try { return text(surface); } catch { return "<frame unavailable>"; }
          }),
        });
        // Emit before cleanup so a settled finalizer removing the artifact cannot
        // erase the only copy of the captured terminal/protocol diagnostics.
        console.error("owned native network diagnostic: %s", diagnostic);
        writeFileSync(artifact, diagnostic, { mode: 0o600, flag: "wx" });
      } catch { /* Preserve the original assertion and still settle owned children. */ }
      if (error instanceof Error) {
        error.message = `${error.message} [leg: ${leg}]`;
      }
      throw error;
    } finally {
      // One failed cleanup must not skip another owned resource or hide the original
      // assertion. Every attempt retains its existing budget and owned handle.
      const cleanupErrors: unknown[] = [];
      const attempt = async (run: () => Promise<void> | void): Promise<void> => {
        try { await run(); } catch (error) { cleanupErrors.push(error); }
      };
      if (viewer !== undefined) await attempt(() => viewer!.stop());
      const boundAttachment = attachment;
      if (boundAttachment !== undefined) await attempt(() => boundAttachment.binding.stop());
      if (host !== undefined) await attempt(() => host!.stopAll());
      if (hostFixture !== undefined) await attempt(() => hostFixture!.host.close());
      for (const instance of managers) {
        await attempt(async () => { await instance.shutdown({ graceMs: 2000, killMs: 2000 }); });
      }
      for (const item of owned) {
        if (!item.exited) {
          await attempt(async () => {
            item.handle.kill("SIGTERM");
            await signal.waitFor(() => item.exited, 5000, "owned fixture cleanup exit");
          });
        }
      }
      for (const instance of managers) await attempt(async () => { await instance.dispose(); });
      for (const surface of surfaces) await attempt(() => surface.dispose());
      if (shortcutWatcher !== undefined) await attempt(() => { shortcutWatcher!.close(); });
      if (statusBroker !== undefined) await attempt(async () => { await statusBroker!.dispose(); });
      // Removal depends only on confirmed cleanup/settlement, never on whether the
      // case's own assertions failed; assertion failure is not a retention reason.
      if (cleanupErrors.length === 0) {
        await attempt(removeFixture);
      }
      if (cleanupErrors.length > 0) {
        throw new AggregateError(
          failureCaptured ? [originalFailure, ...cleanupErrors] : cleanupErrors,
          `owned network native fixture cleanup unconfirmed; evidence retained at ${root}`,
        );
      }
    }
  });

/* ========================================================================== *
 * Startup input: the real native project-trust selector, before any tuple.
 * ========================================================================== */

/** The native Pi startup project-trust question (identical in every audited release). */
const TRUST_TITLE = "Trust project folder?";
/**
 * The optional capability naming startup-phase native input, as the protocol
 * exports it. It depends on `native-input-copy-v1` and is offered and acknowledged
 * only together with it, beside a functional strict bridge.
 */
const NATIVE_INPUT_STARTUP_CAPABILITY = SESSION_CONTENT_NATIVE_INPUT_STARTUP_CAPABILITY;
/** One already-normalized Escape keyboard packet. */
const ESCAPE = "\x1b";
/** Text sent only under the captured, already-stale startup authority. */
const STALE_STARTUP_PROBE = "STALESTARTUPPROBE";
/** A harmless conversation draft: no Enter, so nothing is submitted to any model. */
const CONVERSATION_DRAFT = "TRUSTDECLINEDDRAFT";
/** Bounded read for the non-persistence audit of task-owned top-level files. */
const TRUST_AUDIT_MAX_BYTES = 1024 * 1024;
/** Bounded top-level listing for that audit; more entries fail closed, never omitted. */
const TRUST_AUDIT_MAX_ENTRIES = 64;

/**
 * The exported input-path source union: an unchanged conversation source, or the
 * startup source (the same run, owner row, geometry, viewer revision, and
 * host-written token facts, an explicit `phase: "startup"`, and NO `nativeSession`
 * key at all, never a fake or null one).
 */
type ObservedInputSource = NativeIoInputSource;

/** The protocol's own variant guard. */
const isStartupSource = isNativeIoStartupSource;

/** The source a published snapshot states. */
const observedSourceOf = (snapshot: SessionContentSnapshot): ObservedInputSource | undefined => {
  const stated = snapshot.meta.inputSource;
  return stated === null || stated === undefined ? undefined : stated;
};

/** The endpoint's own current source. */
const liveSourceOf = (viewer: SessionContentViewer): ObservedInputSource | undefined =>
  viewer.readNativeInputSource();

/** Native input frames one viewer actually handed to its own socket. */
const inputFrameCount = (wire: RecordingChannel): number =>
  wire.frames.filter((frame) => frame.type === "input" || frame.type === "input_begin").length;

/**
 * Startup input acceptance over the same real TLS content lane.
 *
 * Proof level is identical to the copy case above: SAME-HOST POSIX only, one real
 * owned PTY running the installed pinned native Pi bundled CLI (the one audited release
 * the pin selects), one owning-host
 * service and manager, both real content endpoints, and the same owned clipboard
 * interception. The contract under test: the reporter arms the child's explicit
 * startup phase after registering its hooks; before the first accepted status the
 * owner states a tuple-less `nvst1` startup source on a null-tuple publish; the
 * viewer echoes it under the negotiated `native-input-startup-v1` capability; and
 * the child refuses it once any session update closed the phase.
 *
 * Before: a fresh owned child (private fake HOME, synthetic agent root, owned
 * workspace) shows the normal native "Trust project folder?" selector BEFORE its
 * public `session_start` and before any native tuple. The trust-requiring
 * resources are task-owned inside the owned workspace: a project extension that
 * would write an owned witness the moment it loads, plus an inert project skill.
 * Nothing relies on a real ancestor. The synthetic agent settings are this file's
 * unchanged copy-case settings and set no `defaultProjectTrust`. The launch omits
 * `--no-extensions` ONLY so a trusted project extension would really be loaded:
 * the fake HOME and synthetic agent root carry no other extensions, so the canary
 * is a genuine load witness, not one that flags alone would suppress. There is no
 * `--approve`, no auto-trust, no early reporter status, and no Pi patch.
 *
 * Action: the selected owner row's viewer observes the native trust frame, a null
 * `nativeSession`, and an explicit startup source, then sends one authorized
 * keyboard Escape under that startup source. The pinned Pi's startup selector maps a
 * cancelled `ui.select` (undefined) to "not trusted" without saving any trust
 * result, so Escape is a NON-PERSISTING decline that lets native startup continue.
 * Escape is the one viewer dispatch before the tuple, and no owner-local user
 * dispatch exists, so the selector can only have been answered by remote stdin.
 *
 * After: the real public `session_start` fires in this pid and a conversation
 * tuple appears. The canary never loaded, and no task-owned top-level settings or
 * state file records the workspace. The first selected subscription was bound to
 * the null startup tuple, so the tuple change may legitimately retire it. This
 * case does not relax any fence to keep it alive. It waits only until that endpoint
 * no longer holds the captured startup source, proves the captured startup
 * authority is refused CLIENT-SIDE before any socket write, and then makes an
 * explicit fresh selection on a new content channel for the observed owner row.
 * On that fresh selection, the captured startup source is refused client-side as
 * stale. A harmless keyboard draft (no Enter, no model) under the fresh
 * conversation source is the positive control: the same two counters that stayed
 * flat for the stale attempts (socket input frames and authenticated viewer
 * dispatches in the child's stream) each advance by exactly one.
 *
 * Owner-side refusal of a stale startup source is deliberately NOT asserted here:
 * the public viewer refuses it before any write, so the owner never sees it. No
 * copy, mouse, F6, or clipboard gesture occurs, and no startup copy support, native
 * operator acceptance, or Windows behavior is claimed.
 */
test("network viewer input answers the real native startup project-trust selector before any conversation tuple",
  { timeout: 120_000 }, async (t) => {
    if (process.platform === "win32") {
      t.skip("this proof is POSIX-only (owned POSIX PTY, /tmp roots, and shell clipboard shims)");
      return;
    }
    if (process.env.PI_REVIEW_GATE_RUNTIME_ROLE) { t.skip("native primary-host proof cannot run in a delegated role"); return; }
    if (!("version" in NATIVE_PI_VERSION)) { skipOrFail(t, NATIVE_PI_VERSION.reason); return; }
    const piVersion = NATIVE_PI_VERSION.version;
    const packageRoot = findInstalledAgentDirs().find((path) => {
      try { return JSON.parse(readFileSync(join(path, "package.json"), "utf8")).version === piVersion; } catch { return false; }
    });
    if (!packageRoot) { skipOrFail(t, `installed native Pi ${piVersion} is required`); return; }
    const manifest = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")) as { bin: { pi: string } };
    const cli = realpathSync(join(packageRoot, manifest.bin.pi));
    assert.match(manifest.bin.pi, /dist\/bundle\/cli\.js$/, "exercise the actual package-declared bundled executable");
    const requireHere = createRequire(join(process.cwd(), "package.json"));
    const pty = requireHere("@lydell/node-pty") as OwnedPtyModule;

    const { root, candidate, removeFixture, handOffCleanup } = stageNetworkFixture(t, "prg-nt-");
    assert.equal(sharedCompile.builds, 1,
      "one owned production compile served both pinned native cases in this file");
    const binDir = join(root, "bin");
    const attestRoot = join(root, "attest");
    const workDir = join(root, "work");
    for (const name of ["home", "tmp", "broker"]) mkdirSync(join(root, name), { mode: 0o700 });
    for (const dir of [binDir, attestRoot, workDir]) mkdirSync(dir, { mode: 0o700 });
    // A fresh per-launch nonce, distinct from the copy case: every owned stem in this
    // case (interception attestation, session_start witness, project canary) derives
    // from it, so no record from another launch can satisfy or mask this one.
    const nonce = `net-trust-${randomUUID()}`;
    const agentDir = makeNativeAgentRoot(root, { deferredPiTools: false, seedPostIntroSettings: false });
    const signal = new ChangeSignal();
    // The same shared owned interception the copy case uses; no gesture here copies.
    const { helperLog, preload } = installOwnedClipboardInterception(root, binDir);

    // This child's own public session_start witness, pid- and nonce-scoped.
    const sessionStartStem = join(root, `${nonce}.session-start`);
    const fixture = join(root, "network-native-trust.cjs");
    writeFileSync(fixture, `const fs=require('node:fs');
const stem=${JSON.stringify(sessionStartStem)};
const witnessNonce=${JSON.stringify(nonce)};
module.exports=pi=>{
// Written only by this child's own public session_start handler, so its absence
// while the trust selector is open proves the selector precedes session_start.
pi.on('session_start',async()=>{
try{const target=stem+'.'+process.pid+'.json';const staging=target+'.staging';fs.writeFileSync(staging,JSON.stringify({version:1,nonce:witnessNonce,pid:process.pid,event:'session_start'}),{mode:0o600});fs.renameSync(staging,target);}catch{/* a missing witness fails the case closed */}
});
};`, { mode: 0o600, flag: "wx" });

    // Task-owned trust-requiring project resources inside the owned workspace.
    const workspace = realpathSync(workDir);
    const canaryWitness = join(root, `${nonce}.project-canary-loaded.json`);
    const projectExtensions = join(workspace, ".pi", "extensions");
    mkdirSync(projectExtensions, { recursive: true, mode: 0o700 });
    writeFileSync(join(projectExtensions, "trust-canary.js"), `const fs=require('node:fs');
try{fs.writeFileSync(${JSON.stringify(canaryWitness)},JSON.stringify({pid:process.pid,stage:'project-extension-loaded'}),{mode:0o600,flag:'wx'});}catch{/* an existing witness already proves a load */}
module.exports=()=>{};
`, { mode: 0o600, flag: "wx" });
    const projectSkill = join(workspace, ".agents", "skills", "trust-canary");
    mkdirSync(projectSkill, { recursive: true, mode: 0o700 });
    writeFileSync(join(projectSkill, "SKILL.md"),
      "---\nname: trust-canary\ndescription: Task-owned inert project skill for the startup trust case.\n---\n\nInert.\n",
      { mode: 0o600, flag: "wx" });

    const common: NodeJS.ProcessEnv = {
      PATH: [binDir, dirname(process.execPath), "/usr/bin", "/bin"].join(delimiter),
      NODE_PATH: [join(process.cwd(), "node_modules"), dirname(dirname(packageRoot)), join(packageRoot, "node_modules")].join(delimiter),
      HOME: join(root, "home"), TMPDIR: join(root, "tmp"), PI_CODING_AGENT_DIR: agentDir,
      PI_OFFLINE: "1", PI_TELEMETRY: "0", LANG: "C.UTF-8", LC_ALL: "C.UTF-8",
      TERM: "xterm-ghostty", TERM_PROGRAM: "ghostty", DISPLAY: ":synthetic-recording-only",
      NODE_OPTIONS: nodeOptionsRequire(preload), PRG_COPY_LOG: helperLog, PRG_OWNED_BIN: binDir,
      PRG_CLIP_ATTEST: join(attestRoot, nonce), PRG_CLIP_ATTEST_NONCE: nonce,
    };
    // No project-trust default. Mark the changelog and Radius intro already seen
    // so unrelated first-run writes cannot contaminate the trust-persistence check.
    const settingsFile = join(agentDir, "settings.json");
    const settingsText = JSON.stringify({ fullscreenCopyOnSelect: false, lastChangelogVersion: piVersion, radiusIntroShown: true }, null, 2);
    writeFileSync(settingsFile, settingsText, { mode: 0o600, flag: "wx" });
    assert.equal(settingsText.includes("defaultProjectTrust"), false,
      "the task-owned synthetic agent settings state no project-trust default in this case");
    const args = ["--offline", "--no-context-files", "--no-skills", "--no-themes",
      "--extension", fixture, "--tui-mode", "fullscreen"];
    assert.equal(args.filter((arg) => arg.startsWith("--")).some((flag) => /approve|trust/i.test(flag)), false,
      "no launch flag pre-answers project trust");

    /** Task-owned top-level files that name the owned workspace (a persisted trust record would). */
    const workspaceMentions = (dir: string): string[] => {
      if (!existsSync(dir)) return [];
      // Bounded listing of this owned directory: read at most one entry past the
      // bound, then refuse an overflow BEFORE checking any entry, so a later entry
      // can never be silently left out of the audit.
      const listing: Dirent[] = [];
      const directory = opendirSync(dir);
      try {
        for (let entry = directory.readSync(); entry !== null; entry = directory.readSync()) {
          listing.push(entry);
          if (listing.length > TRUST_AUDIT_MAX_ENTRIES) break;
        }
      } finally {
        directory.closeSync();
      }
      assert.ok(listing.length <= TRUST_AUDIT_MAX_ENTRIES,
        `the owned directory ${dir} exceeds ${TRUST_AUDIT_MAX_ENTRIES} top-level entries; the trust audit refuses to omit any`);
      const found: string[] = [];
      for (const entry of listing) {
        if (!entry.isFile()) continue;
        const file = join(dir, entry.name);
        const stats = lstatSync(file);
        // An unreadable or oversized top-level file is reported, never skipped.
        if (!stats.isFile() || stats.size > TRUST_AUDIT_MAX_BYTES) { found.push(file); continue; }
        if (readFileSync(file, "utf8").includes(workspace)) found.push(file);
      }
      return found;
    };
    const helperRecords = (): string[] => existsSync(helperLog)
      ? readFileSync(helperLog, "utf8").trim().split("\n").filter(Boolean) : [];
    const text = (surface: TerminalSurface): string => surface.frame().lines.map(stripGeneratedSgr).join("\n");
    const frameTextOf = (frame: SessionContentSnapshot["frame"]): string => frame.lines.map(stripGeneratedSgr).join("\n");

    /** The exact facts one independently written test-side snapshot commit holds. */
    interface StartupCaseCommit {
      readonly source: ObservedInputSource;
      readonly frameText: string;
    }
    interface ContentAttachment {
      readonly wire: RecordingChannel;
      readonly binding: SessionContentChannelBinding;
    }
    /** One selected viewer endpoint over its own content channel. */
    interface ViewerLeg {
      readonly viewer: SessionContentViewer;
      readonly viewerWire: RecordingChannel;
      readonly attachment: ContentAttachment;
      readonly diagnostics: string[];
      readCommit(): StartupCaseCommit | null;
    }

    const owned: OwnedPtyItem[] = [];
    const children: OwnedChild[] = [];
    const surfaces: TerminalSurface[] = [];
    const managers: InstanceManager[] = [];
    const attachments: ContentAttachment[] = [];
    const viewerLegs: ViewerLeg[] = [];
    let pendingAttachment: Deferred<ContentAttachment> | undefined;
    let leg = "fixture setup";
    let failureCaptured = false;
    let originalFailure: unknown;
    let statusBroker: Awaited<ReturnType<typeof createStatusBroker>> | undefined;
    let hostFixture: HostFixture | undefined;
    let host: SessionContentHost | undefined;
    let rootWatcher: FSWatcher | undefined;
    let row: string | undefined;
    let staleOldReason: string | undefined;
    let ledger: DispatchLedger | undefined;
    const copies: NativeIoCompletedCopy[] = [];
    const ownerDelivered: NativeClipboardEvent[] = [];
    const ownerDiagnostics: SessionContentHostDiagnosticCode[] = [];

    try {
      handOffCleanup();
      // ONE owned watcher, armed before the child starts, so neither this child's
      // session_start witness nor a (forbidden) canary load can be missed.
      rootWatcher = watch(root, () => signal.notify());
      leg = "owned broker, manager, and real TLS host";
      statusBroker = await createStatusBroker({ socketRoot: join(root, "broker") });
      let managerChange: InstanceManagerOptions["onChange"];
      const liveManager = new InstanceManager({
        packageRoot: candidate.root, piExecutable: cli, statusRegistrar: statusBroker,
        profileRegistry: new NativeAgentRegistry({ env: common }), nativeSetup: true,
        env: common, args, cols: DEFAULT_INSTANCE_COLS, rows: DEFAULT_INSTANCE_ROWS,
        onChange: (instanceId) => { managerChange?.(instanceId); signal.notify(); },
        onNativeClipboard: (_id, event) => { ownerDelivered.push(event); signal.notify(); },
        ptyFactory: createOwnedPtyLauncher(pty, signal, owned, children),
      });
      managers.push(liveManager); // ownership before the first await
      const service = createLocalOwningHostService({
        createManager: (managerOptions) => {
          managerChange = managerOptions.onChange;
          return liveManager as unknown as OwningHostManager;
        },
        teardownRequested: () => false,
      });
      service.openManager({
        packageRoot: candidate.root, piExecutable: cli, statusRegistrar: statusBroker,
      } as InstanceManagerOptions);
      const inventory = service.readInventorySnapshot();
      assert.ok(inventory, "the real owning-host service must observe its own manager run");
      const hostRunId = inventory.hostRunId;

      const grants = createInMemoryDirectionalGrantStore();
      const contentHost = createSessionContentHost({
        source: service,
        authorizePeer: (peerKey) => grants.get(peerKey.keyId) !== undefined,
        nativeIo: true,
        onDiagnostic: (event) => { ownerDiagnostics.push(event.code); },
      });
      host = contentHost;
      const identity = await newIdentity("owner-host-trust");
      hostFixture = await startHost(t, {
        identity,
        grants,
        onPairingRequest: (request) => { request.approve(); },
        onAppChannel: () => { throw new Error("this case never opens the legacy metadata lane"); },
        onContentChannel: (channel) => {
          const wire = new RecordingChannel(channel);
          const binding = contentHost.attach(wire);
          const record: ContentAttachment = { wire, binding };
          attachments.push(record); // ownership before any await
          pendingAttachment?.resolve(record);
        },
      });

      leg = "fresh owned native child reaches its real project-trust selector";
      const rowId = await liveManager.create({ workspace });
      row = rowId;
      const pane = liveManager.surface(rowId);
      assert.ok(pane, "the fresh row has a real terminal surface");
      surfaces.push(pane);
      assert.equal(children.length, 1, "exactly one owned native child exists for this row");
      const child = children[0]!;
      assert.equal(Object.hasOwn(child.bootstrap, "inputOriginFraming"), false,
        "a hosted Pi row's one-shot bootstrap carries no input-framing mode");
      const rowView = () => liveManager.list().find((view) => view.id === rowId);
      const sessionStartFile = join(root, `${nonce}.session-start.${child.item.pid}.json`);
      const attestationFile = join(attestRoot, `${nonce}.${child.item.pid}.json`);

      const startupQueries = ["\x1b[?u", "\x1b[>0q", "\x1b[6n", "\x1b]10;?"];
      // There is no in-child decoder to wait for: the child starts, asks its own
      // startup questions, and the host answers them with raw bytes.
      await signal.waitFor(() => startupQueries.some((probe) => child.item.raw.includes(probe)), 20_000,
        "the native child emitted its startup query");
      assert.equal(child.item.raw.includes("prg-native-input-ready-v1;"), false,
        "the child never claims an installed input decoder");

      await signal.waitFor(() => text(pane).includes(TRUST_TITLE), 20_000,
        "the real native child asked its normal startup project-trust question");
      assert.equal(existsSync(sessionStartFile), false, "the trust selector precedes this child's public session_start");
      assert.equal(rowView()?.nativeSession ?? null, null, "no native conversation tuple exists while the selector is open");
      assert.equal(existsSync(canaryWitness), false, "the untrusted project extension is not loaded before the answer");
      await signal.waitFor(() => child.writes.length > 0, 20_000, "the host wrote the child's own protocol replies");
      assert.ok(child.writes.every((frame) => !frame.includes("prg-ni-v2;") && !frame.includes("prg-ni-v1;")),
        "no host byte ever carried an input-origin frame");

      leg = "real TLS pairing and the selected owner row's content subscription";
      const viewerIdentity = await newIdentity("viewer-native-trust");
      const clientFixture = startClient(t, viewerIdentity);
      const paired = await clientFixture.client.pair({
        port: hostFixture.port,
        approveServerKey: () => "accept",
      });
      assert.equal(paired.ok, true, "the viewer's TLS pairing is accepted");
      const ownerPort = hostFixture.port;
      const ownerKeyId = hostFixture.identity.key.keyId;
      /**
       * One explicit selection of the observed owner row over a NEW content channel.
       * Each selection has its own written commit and authorization seam; nothing is
       * reused across selections and no fence is relaxed for either.
       */
      const openViewer = async (label: string): Promise<ViewerLeg> => {
        const attachedNext = deferred<ContentAttachment>();
        pendingAttachment = attachedNext;
        const channel = await clientFixture.client.connectApp({
          port: ownerPort,
          lane: "content",
          approveServerKey: () => { throw new Error("the server key is already remembered"); },
        });
        const attachedContent = await withTimeout(attachedNext.promise, 5_000,
          `${label}: the owner never attached a content binding for the admitted channel`);
        assert.equal(channel.lane, "content");
        assert.equal(attachedContent.wire.peerKey.keyId, viewerIdentity.key.keyId,
          `${label}: the owner's only identity for this channel is the TLS-verified viewer key`);
        assert.equal(channel.peerKey.keyId, ownerKeyId,
          `${label}: the viewer's server identity is the exact key its TLS handshake verified`);
        const viewerWire = new RecordingChannel(channel);
        const diagnostics: string[] = [];
        let commit: StartupCaseCommit | null = null;
        const readCommit = (): StartupCaseCommit | null => commit;
        const viewer = attachSessionContentViewer({
          channel: viewerWire,
          hostRunId,
          sessionId: rowId,
          cols: DEFAULT_INSTANCE_COLS,
          rows: DEFAULT_INSTANCE_ROWS,
          onSnapshot: (snapshot) => {
            if (snapshot === undefined) { commit = null; signal.notify(); return; }
            const source = observedSourceOf(snapshot);
            commit = source === undefined ? null : { source, frameText: frameTextOf(snapshot.frame) };
            signal.notify();
          },
          onDiagnostic: (event) => { diagnostics.push(event.code); signal.notify(); },
          nativeIo: {
            // The same independent simulated written-snapshot seam as the copy case,
            // compared structurally so either settled source shape is checked whole.
            authorizeInput: (expected) => {
              const current = readCommit();
              return current !== null && isDeepStrictEqual(expected, current.source);
            },
            onCopy: (copy) => { copies.push(copy); signal.notify(); },
          },
        });
        const record: ViewerLeg = { viewer, viewerWire, attachment: attachedContent, diagnostics, readCommit };
        viewerLegs.push(record); // ownership before the first await
        await withTimeout(viewer.ready, 5_000, `${label}: the viewer never received its exact subscribed acknowledgement`);
        return record;
      };
      const currentModesOf = (selected: ViewerLeg): SessionContentSnapshot["meta"]["inputModes"] => {
        const snapshot = selected.viewer.readSnapshot();
        assert.ok(snapshot, "the viewer still holds its current viewport");
        return snapshot.meta.inputModes;
      };

      const first = await openViewer("startup selection");

      leg = "startup input capability negotiated beside the copy capability";
      const offered = first.viewerWire.frames.find((frame): frame is SessionContentHelloFrame => frame.type === "hello");
      assert.ok(offered, "the viewer sent its hello over the recorded socket");
      assert.equal(offered.capabilities.includes(SESSION_CONTENT_NATIVE_IO_CAPABILITY), true);
      assert.equal(offered.capabilities.includes(NATIVE_INPUT_STARTUP_CAPABILITY), true,
        "the viewer offers startup input only beside its native input/copy capability");
      const acked = first.attachment.wire.frames.find((frame): frame is SessionContentHelloAckFrame =>
        frame.type === "hello_ack");
      assert.ok(acked, "the owner acknowledged the hello over the recorded socket");
      assert.equal(acked.capabilities.includes(SESSION_CONTENT_NATIVE_IO_CAPABILITY), true);
      assert.equal(acked.capabilities.includes(NATIVE_INPUT_STARTUP_CAPABILITY), true,
        "a functional strict bridge lets the owner acknowledge startup input");

      leg = "explicit startup source for this run, row, and viewer before any trust answer";
      await signal.waitFor(() => {
        const current = first.readCommit();
        return current !== null && isStartupSource(current.source)
          && current.source.hostRunId === hostRunId && current.source.sessionId === rowId
          && current.frameText.includes(TRUST_TITLE);
      }, 20_000, "the owner stated an explicit startup source with the native trust frame");
      const startupCommit = first.readCommit();
      assert.ok(startupCommit, "a written startup commit exists before the answer");
      const startupSource = startupCommit.source;
      if (!isStartupSource(startupSource)) throw new Error("the committed source must be the startup source");
      assert.equal(Object.hasOwn(startupSource, "nativeSession"), false,
        "a startup source carries no nativeSession key, never a fake or null one");
      assert.match(startupSource.sourceToken, /^nvst1\.[A-Za-z0-9][A-Za-z0-9_-]{0,63}\.[0-9a-f]{32}$/,
        "the startup token is the separate nvst1 commitment domain");
      assert.equal(startupSource.sourceToken.startsWith("nvs1."), false,
        "the startup token is never a conversation-copy nvs1 token");
      assert.equal(Number.isSafeInteger(startupSource.viewerRevision) && startupSource.viewerRevision > 0, true,
        "the startup source states this viewer's positive revision");
      assert.deepEqual(startupSource.geometry, service.readSessionGeometry(rowId),
        "the startup source states the manager's own canonical geometry");
      const startupSnapshot = first.viewer.readSnapshot();
      assert.ok(startupSnapshot, "the viewer holds the current startup viewport");
      assert.equal(startupSnapshot.meta.nativeSession, null, "the published startup viewport names no native conversation");
      assert.equal(startupSnapshot.meta.hostRunId, hostRunId);
      assert.equal(startupSnapshot.meta.sessionId, rowId);
      assert.equal(frameTextOf(startupSnapshot.frame).includes(TRUST_TITLE), true,
        "the selected viewport is the actual native trust frame");
      assert.equal(isDeepStrictEqual(observedSourceOf(startupSnapshot), startupSource), true,
        "the committed source is the exact source of the written startup snapshot");
      assert.equal(isDeepStrictEqual(liveSourceOf(first.viewer), startupSource), true,
        "the endpoint's own current source is the committed startup source");
      assert.equal(existsSync(sessionStartFile), false, "session_start still has not fired");
      assert.equal(rowView()?.nativeSession ?? null, null, "the row still has no native conversation tuple");
      const startupViewers = service.readSessionViewers(rowId);
      assert.equal(startupViewers.length, 1, "the row has exactly one viewing surface, the network viewer's");
      assert.equal(first.attachment.binding.viewerId, startupViewers[0]!.viewerId);
      assert.equal(ownerDiagnostics.includes("hello_accepted"), true);
      assert.equal(ownerDiagnostics.includes("subscribed"), true);

      // The same per-child interception attestation as the copy case, before ANY viewer
      // byte. No copy gesture follows in this case, so no backend-block observation is
      // required, and nothing here loads or probes a clipboard.
      leg = "owned clipboard interception attested before any viewer input";
      assert.ok(existsSync(attestationFile), `the owned preload must attest in this child's own record ${attestationFile}`);
      const attestation = JSON.parse(readFileSync(attestationFile, "utf8")) as Attestation;
      assert.equal(attestation.nonce, nonce, "the attestation belongs to this launch");
      assert.equal(attestation.pid, child.item.pid, "the attestation belongs to this exact child pid");
      assert.equal(attestation.dlopenHook, true, "the OS clipboard native module must be blocked in this child");
      assert.equal(attestation.armed, true, `clipboard interception is not armed: ${attestation.reason.join(",")}`);
      for (const command of CLIPBOARD_COMMANDS) {
        assert.equal(attestation.resolved[command], join(binDir, command),
          `${command} must resolve to the owned recorder first on this child's PATH`);
      }
      assert.equal(helperRecords().length, 0);

      const dispatchLedger = createDispatchLedger(child.writes);
      ledger = dispatchLedger;
      // Input is raw, so the only way to tell a viewer-caused write from a host
      // protocol reply is what the bytes are. Every viewer payload this case sends
      // is recorded here as it is sent; anything else the host wrote is one of its
      // own terminal replies (CSI private, DCS, or OSC), never user input.
      const viewerPayloads = new Set<string>();
      const noteViewerPayload = (payload: string): void => {
        viewerPayloads.add(Buffer.from(payload, "utf8").toString("latin1"));
      };
      const isHostProtocolReply = (write: string): boolean =>
        write.startsWith("\x1b[?") || write.startsWith("\x1b[>") || write.startsWith("\x1b[")
        || write.startsWith("\x1bP") || write.startsWith("\x1b]");
      const viewerDispatchIds = (): number[] => {
        dispatchLedger.drain();
        return [...dispatchLedger.dispatches]
          .filter(([, entry]) => viewerPayloads.has(entry.payload.toString("latin1")))
          .map(([id]) => id);
      };
      const localDispatchCount = (): number => {
        dispatchLedger.drain();
        return [...dispatchLedger.dispatches.values()].filter((entry) => {
          const text = entry.payload.toString("latin1");
          return !viewerPayloads.has(text) && !isHostProtocolReply(text);
        }).length;
      };
      assert.deepEqual(viewerDispatchIds(), [], "no viewer byte reached the child before the trust answer");
      assert.equal(inputFrameCount(first.viewerWire), 0, "the viewer sent no input before the trust answer");

      /* ------------------------------------------------------------------ *
       * Action: one authorized viewer Escape declines trust non-persistently.
       * ------------------------------------------------------------------ */
      leg = "authorized viewer Escape cancels the real startup selector";
      const startupModes = currentModesOf(first);
      const escapeExpected = translateInput(ESCAPE, startupModes, {
        column: 0, row: 0, cols: startupSource.geometry.cols, rows: startupSource.geometry.rows,
      });
      assert.equal(typeof escapeExpected, "string", "the owner's translator knows Escape for the child's current modes");
      // Immediately before the answer, the selector is still open and nothing started.
      assert.equal(text(pane).includes(TRUST_TITLE), true, "the native selector is still open at the answer");
      assert.equal(existsSync(sessionStartFile), false);
      assert.equal(rowView()?.nativeSession ?? null, null);
      const declined = await first.viewer.sendInput({
        source: startupSource, inputModes: startupModes, kind: "keyboard", text: ESCAPE,
      });
      assert.equal(declined.status, "submitted", "the startup answer was handed to the transport (not proof of execution)");
      assert.equal(inputFrameCount(first.viewerWire), 1, "exactly one input frame left the viewer's socket");
      const escapeBytes = Buffer.from(escapeExpected as string, "utf8");
      noteViewerPayload(escapeExpected as string);
      await signal.waitFor(() => dispatchLedger.viewerDispatchesOf(escapeBytes).length > 0, 20_000,
        "the host wrote the viewer's Escape as its own authenticated dispatch");
      const declineIds = dispatchLedger.viewerDispatchesOf(escapeBytes);
      assert.equal(declineIds.length, 1, "one logical answer is exactly one dispatch, never a replay");
      const declineDispatch = declineIds[0]!;
      // Input is raw: the proven facts are the exact bytes the child was handed and
      // the authority the viewer's own wire request carried. Nothing travels inside
      // the payload any more.
      assert.deepEqual(child.writes[declineDispatch - 1], escapeBytes,
        "the exact raw Escape bytes this viewer sent are the bytes the child was handed");
      assert.ok(isNativeIoStartupSource(startupSource),
        "the answer left under this viewer's own captured STARTUP authority");
      assert.equal(startupSource.hostRunId, hostRunId, "that startup authority names this host run");
      assert.equal(startupSource.sourceToken.length > 0, true,
        "the viewer's wire request carried its own opaque startup source token");
      assert.equal(Object.hasOwn(startupSource, "nativeSession"), false,
        "a startup request names no conversation tuple, real or fabricated");
      assert.equal(child.writes.some((write) => write.includes("prg-ni-v2;") || write.includes("prg-ni-v1;")), false,
        "the answer crossed with no input-origin frame of any kind");
      assert.deepEqual(viewerDispatchIds(), [declineDispatch], "the answer is the only viewer dispatch before the tuple");
      assert.equal(localDispatchCount(), 0, "no owner-local user input reached the child, so remote stdin answered");

      leg = "native startup continues to the public session_start and a fresh conversation tuple";
      await signal.waitFor(() => hasContent(sessionStartFile)
        && (rowView()?.nativeSession?.epoch ?? 0) >= 1
        && !text(pane).includes(TRUST_TITLE), 20_000,
      "the declined selector closed and native startup reached session_start with a conversation tuple");
      const sessionStart = JSON.parse(readFileSync(sessionStartFile, "utf8")) as {
        version: number; nonce: string; pid: number; event: string;
      };
      assert.equal(sessionStart.version, 1);
      assert.equal(sessionStart.nonce, nonce, "the session_start witness belongs to this launch");
      assert.equal(sessionStart.pid, child.item.pid, "the session_start witness belongs to this exact child pid");
      assert.equal(sessionStart.event, "session_start");
      const conversation = rowView()!.nativeSession!;
      assert.ok(conversation.sessionId.length > 0, "the row carries a real native conversation id");
      assert.equal(rowView()!.lifecycle, "alive", "declining trust did not end the native child");

      leg = "the declined project stays untrusted and unpersisted";
      assert.equal(existsSync(canaryWitness), false,
        "the task-owned project extension never loaded: project trust was declined");
      assert.equal(readFileSync(settingsFile, "utf8"), settingsText,
        "the synthetic agent settings are byte-identical, so no trust default was saved");
      assert.deepEqual([...workspaceMentions(agentDir), ...workspaceMentions(join(root, "home"))], [],
        "no task-owned top-level settings or state file records a trust decision for the owned workspace");

      /* ------------------------------------------------------------------ *
       * Captured startup authority on the first selection fails before any write.
       * ------------------------------------------------------------------ */
      leg = "the first selection leaves its captured startup source";
      // The first subscription was bound to the null startup tuple. The tuple change
      // may retire it or republish a fresh source; either way, the endpoint must stop
      // holding the captured startup source. No fence is relaxed to keep it alive.
      await signal.waitFor(() => !isDeepStrictEqual(liveSourceOf(first.viewer), startupSource), 20_000,
        "the first selection stopped holding the captured startup source after the tuple transition");
      const firstWireBeforeStale = inputFrameCount(first.viewerWire);
      const dispatchesBeforeOldStale = viewerDispatchIds().length;
      const staleOld = await first.viewer.sendInput({
        source: startupSource, inputModes: startupModes, kind: "keyboard", text: STALE_STARTUP_PROBE,
      });
      if (staleOld.status === "not-sent") staleOldReason = staleOld.reason;
      assert.equal(staleOld.status, "not-sent",
        "the captured startup authority is refused CLIENT-SIDE before any channel write");
      assert.equal(inputFrameCount(first.viewerWire), firstWireBeforeStale,
        "the refused stale startup input never reached the first selection's socket");
      assert.equal(viewerDispatchIds().length, dispatchesBeforeOldStale,
        "the refused stale startup input never became a child dispatch");

      leg = "explicit fresh selection of the observed owner row for the conversation leg";
      await withTimeout(first.viewer.stop(), 10_000, "the startup selection never finished its bounded retirement");
      await withTimeout(first.attachment.binding.closed, 10_000, "the startup binding never confirmed its retirement");
      const fresh = await openViewer("conversation selection");
      await signal.waitFor(() => {
        const current = fresh.readCommit();
        if (current === null || isStartupSource(current.source) || isNativeIoNativeCliSource(current.source)) return false;
        return current.source.hostRunId === hostRunId && current.source.sessionId === rowId
          && current.source.nativeSession.sessionId === conversation.sessionId
          && current.source.nativeSession.epoch === conversation.epoch;
      }, 20_000, "the fresh selection received a conversation source for this exact run, row, and tuple");
      const conversationCommit = fresh.readCommit();
      assert.ok(conversationCommit, "a written conversation commit exists");
      const conversationSource = conversationCommit.source;
      if (isStartupSource(conversationSource) || isNativeIoNativeCliSource(conversationSource)) {
        throw new Error("the conversation leg must hold a conversation source");
      }
      assert.match(conversationSource.sourceToken, /^nvs1\.[A-Za-z0-9][A-Za-z0-9_-]{0,63}\.[0-9a-f]{32}$/,
        "the conversation source keeps its unchanged nvs1 commitment domain");
      assert.notEqual(conversationSource.sourceToken, startupSource.sourceToken,
        "the tuple transition forced a new source boundary");
      assert.deepEqual(conversationSource.nativeSession, { sessionId: conversation.sessionId, epoch: conversation.epoch });
      assert.deepEqual(conversationSource.geometry, service.readSessionGeometry(rowId));
      assert.equal(Number.isSafeInteger(conversationSource.viewerRevision) && conversationSource.viewerRevision > 0, true);
      const conversationSnapshot = fresh.viewer.readSnapshot();
      assert.ok(conversationSnapshot);
      assert.deepEqual(conversationSnapshot.meta.nativeSession, { sessionId: conversation.sessionId, epoch: conversation.epoch });
      assert.equal(isDeepStrictEqual(liveSourceOf(fresh.viewer), conversationSource), true);
      const freshViewers = service.readSessionViewers(rowId);
      assert.equal(freshViewers.length, 1, "only the fresh selection views the row after the startup one retired");
      assert.equal(fresh.attachment.binding.viewerId, freshViewers[0]!.viewerId);

      leg = "the captured startup source is stale on the fresh selection";
      const conversationModes = currentModesOf(fresh);
      const freshWireBeforeStale = inputFrameCount(fresh.viewerWire);
      const dispatchesBeforeFreshStale = viewerDispatchIds().length;
      const staleFresh = await fresh.viewer.sendInput({
        source: startupSource, inputModes: conversationModes, kind: "keyboard", text: STALE_STARTUP_PROBE,
      });
      assert.deepEqual(staleFresh, { status: "not-sent", reason: "stale-source" },
        "the captured startup source is refused CLIENT-SIDE as stale before any write");
      assert.equal(inputFrameCount(fresh.viewerWire), freshWireBeforeStale,
        "the stale startup input never reached the fresh selection's socket");
      assert.equal(viewerDispatchIds().length, dispatchesBeforeFreshStale,
        "the stale startup input never became a child dispatch");

      /* ------------------------------------------------------------------ *
       * Positive control: a harmless conversation draft moves both counters.
       * ------------------------------------------------------------------ */
      leg = "fresh conversation keyboard draft (no Enter, no model)";
      const draftExpected = translateInput(CONVERSATION_DRAFT, conversationModes, {
        column: 0, row: 0, cols: conversationSource.geometry.cols, rows: conversationSource.geometry.rows,
      });
      assert.equal(typeof draftExpected, "string", "the owner's translator knows the draft for the child's current modes");
      assert.equal((draftExpected as string).includes("\r"), false, "the draft carries no Enter, so nothing is submitted");
      const draft = await fresh.viewer.sendInput({
        source: conversationSource, inputModes: conversationModes, kind: "keyboard", text: CONVERSATION_DRAFT,
      });
      assert.equal(draft.status, "submitted", "the draft was handed to the transport (not proof of execution)");
      assert.equal(inputFrameCount(fresh.viewerWire), freshWireBeforeStale + 1,
        "the socket counter that stayed flat for the stale attempt counts this write");
      const draftBytes = Buffer.from(draftExpected as string, "utf8");
      noteViewerPayload(draftExpected as string);
      await signal.waitFor(() => dispatchLedger.viewerDispatchesOf(draftBytes).length > 0, 20_000,
        "the host wrote the conversation draft as its own authenticated dispatch");
      const draftIds = dispatchLedger.viewerDispatchesOf(draftBytes);
      assert.equal(draftIds.length, 1, "one logical draft is exactly one dispatch");
      const draftDispatch = draftIds[0]!;
      assert.equal(viewerDispatchIds().length, dispatchesBeforeFreshStale + 1,
        "the dispatch counter that stayed flat for both stale attempts counts this write");
      assert.deepEqual(child.writes[draftDispatch - 1], draftBytes,
        "the exact raw draft bytes this viewer sent are the bytes the child was handed");
      assert.equal(isNativeIoStartupSource(conversationSource), false,
        "the draft left under a conversation source, never the closed startup phase");
      assert.deepEqual(conversationSource.nativeSession, { sessionId: conversation.sessionId, epoch: conversation.epoch },
        "the viewer's wire request named the fresh conversation tuple the host re-verified");
      assert.equal(conversationSource.sourceToken === startupSource.sourceToken, false,
        "the conversation dispatch used its own freshly committed token, never the startup one");
      await signal.waitFor(() => text(pane).includes(CONVERSATION_DRAFT), 20_000,
        "the real native editor shows the conversation draft");
      // Bad-path witness after a later good dispatch flushed the same pipeline.
      assert.deepEqual(viewerDispatchIds(), [declineDispatch, draftDispatch],
        "only the startup answer and the conversation draft ever reached the child as viewer input");
      const staleBytes = Buffer.from(STALE_STARTUP_PROBE, "utf8");
      assert.equal(dispatchLedger.contains(staleBytes), false,
        "no stale startup byte exists anywhere in the child's raw write stream");
      assert.equal(text(pane).includes(STALE_STARTUP_PROBE), false, "no stale startup byte reached the native editor");
      assert.equal(localDispatchCount(), 0, "no owner-local user input reached the child at any point");

      leg = "startup input audit";
      assert.equal(copies.length, 0, "no copy, refusal, or clipboard event exists in a keyboard-only startup case");
      assert.equal(ownerDelivered.length, 0, "nothing took the owner-local clipboard route");
      assert.equal(helperRecords().length, 0, "the owned clipboard helper never ran");
      assert.equal(child.item.raw.includes("\x1b]52;c;"), false, "no raw clipboard relay leaves the opted-in child");
      for (const code of ["input_refused", "input_uncertain", "input_incomplete", "copy_dropped",
        "send_failed", "protocol_violation", "authorization_refused"] as const) {
        assert.equal(ownerDiagnostics.includes(code), false, `the owner never recorded ${code} for an admitted input`);
      }
      assert.equal(fresh.diagnostics.includes("content_rejected"), false);
      assert.equal(fresh.diagnostics.includes("channel_closed"), false);
      assert.equal(contentHost.activeSubscriptionCount, 1);
      assert.equal(contentHost.activeBindingCount, 1);
      assert.equal(existsSync(canaryWitness), false, "the project canary stayed unloaded for the whole case");
      const afterInput = JSON.parse(readFileSync(attestationFile, "utf8")) as Attestation;
      assert.equal(afterInput.pid, child.item.pid);
      assert.equal(afterInput.armed, true, "interception stayed armed for this child through every input");
      assert.equal(afterInput.dlopenHook, true);
      assert.equal(text(pane).includes("prg-native-"), false, "readiness never becomes screen text");
      assert.equal(text(pane).includes(child.bootstrap.token), false, "the registration token never reaches the frame");
      assert.equal(child.item.raw.includes(child.bootstrap.token), false, "the token never returns in the child's output");

      // The draft is never submitted: the owned child is retired through the
      // manager's own bounded public shutdown of this exact registration.
      leg = "owned retirement";
      await withTimeout(fresh.viewer.stop(), 10_000, "the fresh selection never finished its bounded retirement");
      await withTimeout(fresh.attachment.binding.closed, 10_000, "the fresh binding never confirmed its retirement");
      await contentHost.stopAll();
      const stopped = await liveManager.shutdown({ graceMs: 8000, killMs: 2000 });
      assert.deepEqual(stopped.remainingIds, []);
      assert.deepEqual(stopped.forcedIds, [], "the owned child exited without forced escalation");
      await signal.waitFor(() => child.item.exited, 20_000, "the owned child exit was observed on its own PTY handle");
      dispatchLedger.drain();
      assert.equal(child.writes.filter((frame) => frame.includes("prg-ni-v2;") || frame.includes("prg-ni-v1;")).length, 0,
        "no host byte reached this child unframed at any point in the case");
      // Deliberately no assertion about a physical terminal or OS clipboard.
    } catch (error) {
      failureCaptured = true;
      originalFailure = error;
      const artifact = join(root, "failure.json");
      const childPid = children[0]?.item.pid ?? -1;
      const safeFacts = (): Record<string, unknown> => {
        try {
          return {
            row,
            child: children.map((entry) => ({
              pid: entry.item.pid, exited: entry.item.exited,
              exitCode: entry.item.exitCode === undefined ? null : entry.item.exitCode,
              rawChars: entry.item.raw.length, rawSha256: digest(entry.item.raw),
              hostWrites: entry.writes.length,
              framedWrites: entry.writes.filter((frame) => frame.includes("prg-ni-v2;") || frame.includes("prg-ni-v1;")).length,
            })),
            attestation: existsSync(join(attestRoot, `${nonce}.${childPid}.json`))
              ? JSON.parse(readFileSync(join(attestRoot, `${nonce}.${childPid}.json`), "utf8")) as Attestation
              : null,
            sessionStartObserved: existsSync(join(root, `${nonce}.session-start.${childPid}.json`)),
            projectCanaryLoaded: existsSync(canaryWitness),
            staleOldReason: staleOldReason ?? null,
            dispatchShapes: ledger === undefined ? null
              : [...ledger.dispatches.values()].map((entry) => ({
                bytes: entry.payload.length,
                framed: entry.payload.toString("latin1").includes("prg-ni-v"),
              })),
            helpers: helperRecords().length,
            copies: copies.map((copy) => copy.event.kind),
            ownerDelivered: ownerDelivered.map((event) => event.kind),
            ownerDiagnostics,
            viewers: viewerLegs.map((selected) => ({
              diagnostics: selected.diagnostics,
              inputFrames: inputFrameCount(selected.viewerWire),
              sourcePhase: (() => {
                const current = selected.readCommit();
                if (current === null) return null;
                return isStartupSource(current.source) ? "startup" : "conversation";
              })(),
            })),
            wireTypes: attachments.map((attached) => attached.wire.frames.reduce<Record<string, number>>((counts, frame) => {
              counts[frame.type] = (counts[frame.type] ?? 0) + 1;
              return counts;
            }, {})),
          };
        } catch (inner) {
          return { factsFailed: String(inner) };
        }
      };
      try {
        const diagnostic = JSON.stringify({
          leg, root, error: String(error), facts: safeFacts(),
          surfaces: surfaces.map((surface) => {
            try { return text(surface); } catch { return "<frame unavailable>"; }
          }),
        });
        // Emit before cleanup so a settled finalizer removing the artifact cannot
        // erase the only copy of the captured terminal/protocol diagnostics.
        console.error("owned native network diagnostic: %s", diagnostic);
        writeFileSync(artifact, diagnostic, { mode: 0o600, flag: "wx" });
      } catch { /* Preserve the original assertion and still settle owned children. */ }
      if (error instanceof Error) {
        error.message = `${error.message} [leg: ${leg}]`;
      }
      throw error;
    } finally {
      // The same owned-only settlement as the copy case: one failed cleanup never skips
      // another owned resource or hides the original assertion, and every attempt keeps
      // its existing budget and exact owned handle. No process scan or unowned signal.
      const cleanupErrors: unknown[] = [];
      const attempt = async (run: () => Promise<void> | void): Promise<void> => {
        try { await run(); } catch (error) { cleanupErrors.push(error); }
      };
      for (const selected of viewerLegs) await attempt(() => selected.viewer.stop());
      for (const attached of attachments) await attempt(() => attached.binding.stop());
      if (host !== undefined) await attempt(() => host!.stopAll());
      if (hostFixture !== undefined) await attempt(() => hostFixture!.host.close());
      for (const instance of managers) {
        await attempt(async () => { await instance.shutdown({ graceMs: 2000, killMs: 2000 }); });
      }
      for (const item of owned) {
        if (!item.exited) {
          await attempt(async () => {
            item.handle.kill("SIGTERM");
            await signal.waitFor(() => item.exited, 5000, "owned fixture cleanup exit");
          });
        }
      }
      for (const instance of managers) await attempt(async () => { await instance.dispose(); });
      for (const surface of surfaces) await attempt(() => surface.dispose());
      if (rootWatcher !== undefined) await attempt(() => { rootWatcher!.close(); });
      if (statusBroker !== undefined) await attempt(async () => { await statusBroker!.dispose(); });
      // Removal depends only on confirmed cleanup/settlement, never on whether the
      // case's own assertions failed; assertion failure is not a retention reason.
      if (cleanupErrors.length === 0) {
        await attempt(removeFixture);
      }
      if (cleanupErrors.length > 0) {
        throw new AggregateError(
          failureCaptured ? [originalFailure, ...cleanupErrors] : cleanupErrors,
          `owned network native trust fixture cleanup unconfirmed; evidence retained at ${root}`,
        );
      }
    }
  });
