/**
 * The one owner of this host's physical terminal.
 *
 * It holds the terminal, the frame writer and its outstanding content refresh,
 * the keyboard observer and the flags it reported, every listener on the host's
 * own stdin and stdout, how far startup got, and the external-editor handoff. It
 * alone decides when each of them starts, is lent out, comes back, and ends.
 *
 * Main keeps the shutdown latch and decides what to draw, where input goes, and
 * in which order the host's other resources are torn down. `stopping()` is read
 * live at each decision, never carried across an await or a device call, because
 * both can synchronously re-enter Main and this owner.
 */
import type { EventEmitter } from "node:events";
import type { Writable } from "node:stream";
import type { ProcessTerminal } from "pi-session-host-tui";

import type { ComposedHostFrame } from "./compositor";
import type {
  SessionHostFrameDisposition,
  SessionHostFrameWriter,
  SessionHostFrameWriterOptions,
} from "./frame-writer";
import type { KeyboardCapabilityObserver, KeyboardCapabilityObserverOptions } from "./input";

const INPUT_DRAIN_MAX_MS = 250;
const INPUT_DRAIN_IDLE_MS = 50;
const KEYBOARD_FLAGS_MASK = 7;
const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;

type PhysicalTerminal = Pick<ProcessTerminal,
  "start" | "stop" | "drainInput" | "write" | "columns" | "rows" | "kittyProtocolActive" | "modifyOtherKeysActive"
>;
type KeyboardObserver = Pick<KeyboardCapabilityObserver, "flags" | "wait" | "dispose" | "feed">;
type FrameWriter = Pick<SessionHostFrameWriter, "start" | "submit" | "close">
  & Partial<Pick<SessionHostFrameWriter, "invalidate" | "hasPendingFrame" | "requestFrameRefresh" | "expedite">>;

/** The streams this host was given, and how it makes what it puts on them. */
export interface OuterTerminalDevices {
  readonly stdin: EventEmitter & { readonly readableEnded?: boolean };
  readonly stdout: Writable;
  readonly createTerminal: () => PhysicalTerminal;
  readonly createObserver: (options: KeyboardCapabilityObserverOptions) => KeyboardObserver;
  readonly createWriter: (output: Writable, options: SessionHostFrameWriterOptions) => FrameWriter;
}

/** What Main does at each point of an editor handoff, in this order. */
export interface EditorHandoffEvents {
  /** The handoff was accepted; the terminal and the writer are still ours. */
  beginning(): void;
  /** The writer was retired: no frame it drew proves anything any more. */
  framesForgotten(): void;
  /** The terminal is ours again and a new writer is running. */
  resumed(): void;
  /** The handoff is over and the host goes on. Not announced once it is stopping. */
  ended(): void;
}

export interface OuterTerminalPorts {
  readonly devices: OuterTerminalDevices;
  /** Main's shutdown latch, as it is right now. */
  stopping(): boolean;
  /** The terminal ended (`failed` false) or broke (`failed` true). */
  requestStop(failed: boolean): void;
  /** One input packet. None arrives while an editor has the terminal. */
  input(data: string): void;
  /** The terminal reflowed, even if it returned to the same size. */
  resized(): void;
  /** The terminal reported other keyboard capabilities. */
  keyboardChanged(): void;
  /** Disables the reporting modes the host enabled. True when none of them remains. */
  releaseModes(policy: "stop-on-failure" | "attempt-all"): boolean;
  readonly handoff: EditorHandoffEvents;
}

export interface OuterTerminalFacts {
  /** A physical terminal exists, so its size and keyboard protocol are real. */
  readonly opened: boolean;
  /** The terminal is started; it stays so while a handoff is still draining it. */
  readonly started: boolean;
  /** An external editor has the terminal, or is about to get or return it. */
  readonly editing: boolean;
}

export interface OuterTerminalSize {
  readonly cols: number;
  readonly rows: number;
}

/** "refused" wrote nothing because the terminal is not started; "failed" is the terminal's own error. */
export type OuterTerminalWrite = "written" | "refused" | "failed";

export interface OuterTerminal {
  facts(): OuterTerminalFacts;
  /** Started and not lent to an editor: what the operator sees and types is ours. */
  isLive(): boolean;
  /** The current usable size, or 80x24 for whatever the terminal does not say. */
  size(): OuterTerminalSize;
  /** True while the terminal encodes keys with the Kitty protocol. */
  usesKittyKeys(): boolean;
  /** The Kitty flags sessions may rely on: none unless the protocol is active. */
  keyboardFlags(): number;

  // --- Startup, once each and in this order. ---

  /** Watches for the end of input and for output errors, before anything is opened. */
  watchStreams(): void;
  inputEnded(): boolean;
  /** Creates the observer and the terminal. Nothing is written or listened to yet. */
  open(): void;
  /** Creates the writer and starts observing keyboard replies. */
  prepare(options: { readonly graphics: boolean }): void;
  /** Starts the writer, then the terminal. False when a stop came in between. */
  start(): boolean;
  /** Waits, within the observer's own bound, for the keyboard capabilities. */
  settleKeyboard(): Promise<void>;

  // --- Output. ---

  /** One control sequence outside any frame. */
  write(sequence: string): OuterTerminalWrite;
  /** Asks the terminal to put this base64 text on the operator's clipboard. */
  copy(encoded: string): OuterTerminalWrite;
  /** One best-effort bell. */
  ring(): void;
  /** True while a composition could be submitted. */
  acceptsFrames(): boolean;
  /**
   * Starts one composition and returns the size to compose for. It reads every
   * current fact, so an outstanding {@link deferToPendingFrame} request ends here.
   */
  beginFrame(): OuterTerminalSize;
  submit(
    frame: ComposedHostFrame,
    size: OuterTerminalSize,
    onSettled: (disposition: SessionHostFrameDisposition) => void,
  ): void;
  /** The next frame is drawn whole, even if its bytes are identical. */
  invalidate(): void;
  /** Draws the next frame promptly when it arrives within this window. */
  expedite(windowMs: number): void;
  /**
   * While the writer still holds an undrawn frame, calls `redraw` once right
   * before it takes that frame, unless a composition came first. False when no
   * frame is waiting, so the caller has to redraw now.
   */
  deferToPendingFrame(redraw: () => void): boolean;

  // --- The external editor. ---

  /**
   * Lends the terminal to `run` and takes it back. Resolves with its result, or
   * undefined once the host is stopping. `run` has to end when its signal aborts.
   */
  lendToEditor(run: (signal: AbortSignal) => Promise<string | undefined>): Promise<string | undefined>;
  /** Tells a running editor to end. The handoff still settles on its own. */
  abortEditor(): void;

  // --- Teardown. ---

  /**
   * Waits for the editor, then restores the terminal and closes the writer, doing
   * as much as startup reached. True when everything was restored and flushed.
   */
  close(): Promise<boolean>;
  /** Drops the stream watch, last of all. True when nothing of it remains. */
  unwatchStreams(): boolean;
}

/** A usable terminal or pane dimension for any reported value. */
export function clampDimension(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(1, Math.min(1000, Math.floor(value)));
}

export function createOuterTerminal(ports: OuterTerminalPorts): OuterTerminal {
  const { devices } = ports;
  let startup: "unopened" | "opened" | "prepared" | "attempted" = "unopened";
  let closing: Promise<boolean> | undefined;
  let terminal: PhysicalTerminal | undefined;
  let started = false;
  let observer: KeyboardObserver | undefined;
  let observedFlags = 0;
  let observingInput = false;
  let graphicsEnabled = false;
  let writer: FrameWriter | undefined;
  // The writer an outstanding refresh was requested from. A replaced writer drops
  // its request, so one made to an earlier writer never covers the current one.
  let refreshWriter: FrameWriter | undefined;
  let editing = false;
  let editorAbort: AbortController | undefined;
  let editorTask: Promise<string | undefined> | undefined;

  // --- Listeners. ---

  const onInputEnd = (): void => ports.requestStop(false);
  const onOutputError = (): void => ports.requestStop(true);
  const onKeyboardReply = (data: string | Buffer): void => {
    // What an editor's own terminal queries get back is not ours to interpret.
    if (!editing) observer?.feed(data);
  };
  const onInput = (data: string): void => {
    if (!editing) ports.input(data);
  };
  const onResize = (): void => ports.resized();

  // --- Startup. ---

  function requireStage(expected: typeof startup): void {
    if (closing !== undefined || startup !== expected) throw new Error("outer terminal startup is out of order");
  }

  function open(): void {
    requireStage("unopened");
    startup = "opened";
    observer = devices.createObserver({
      onChange: (flags) => {
        observedFlags = flags & KEYBOARD_FLAGS_MASK;
        ports.keyboardChanged();
      },
    });
    terminal = devices.createTerminal();
  }

  function createWriter(): FrameWriter {
    return devices.createWriter(devices.stdout, {
      graphicsEnabled,
      onError: () => ports.requestStop(true),
    });
  }

  function prepare(options: { readonly graphics: boolean }): void {
    requireStage("opened");
    startup = "prepared";
    graphicsEnabled = options.graphics;
    writer = createWriter();
    devices.stdin.on("data", onKeyboardReply);
    observingInput = true;
  }

  function start(): boolean {
    requireStage("prepared");
    if (terminal === undefined || writer === undefined) throw new Error("outer terminal is not open");
    writer.start();
    if (ports.stopping()) return false;
    // From here on the terminal may be changed even if its start throws.
    startup = "attempted";
    terminal.start(onInput, onResize);
    started = true;
    return true;
  }

  async function settleKeyboard(): Promise<void> {
    if (observer === undefined) throw new Error("outer terminal is not open");
    await observer.wait();
    observedFlags = observer.flags & KEYBOARD_FLAGS_MASK;
  }

  // --- Output. ---

  function size(): OuterTerminalSize {
    return {
      cols: clampDimension(terminal?.columns, DEFAULT_COLS),
      rows: clampDimension(terminal?.rows, DEFAULT_ROWS),
    };
  }

  function write(sequence: string): OuterTerminalWrite {
    if (terminal === undefined || !started) return "refused";
    try {
      terminal.write(sequence);
      return "written";
    } catch {
      return "failed";
    }
  }

  function deferToPendingFrame(redraw: () => void): boolean {
    const current = writer;
    if (current === undefined || current.hasPendingFrame?.() !== true
      || current.requestFrameRefresh === undefined) return false;
    // One outstanding request to this writer already covers this change.
    if (refreshWriter === current) return true;
    refreshWriter = current;
    current.requestFrameRefresh(() => {
      // A composition since the request already drew these changes.
      if (refreshWriter !== current) return;
      refreshWriter = undefined;
      redraw();
    });
    return true;
  }

  // --- The external editor. ---

  /** The host cannot go on with a terminal or writer in an unknown state. */
  function failHandoff(message: string): never {
    ports.requestStop(true);
    throw new Error(message);
  }

  async function handOff(
    run: (signal: AbortSignal) => Promise<string | undefined>,
  ): Promise<string | undefined> {
    if (editing || ports.stopping() || terminal === undefined || !started) {
      throw new Error("external editor handoff is unavailable");
    }
    editing = true;
    ports.handoff.beginning();
    const controller = new AbortController();
    editorAbort = controller;
    const cancelled = (): boolean => ports.stopping() || controller.signal.aborted;
    let lent = false;
    try {
      await terminal.drainInput(INPUT_DRAIN_MAX_MS, INPUT_DRAIN_IDLE_MS);
      if (cancelled()) return undefined;
      const retiring = writer;
      writer = undefined;
      ports.handoff.framesForgotten();
      if (retiring === undefined) failHandoff("external editor handoff is unavailable");
      let settled = false;
      try {
        settled = await retiring.close();
      } catch {
        settled = false;
      }
      if (!settled) failHandoff("external editor handoff could not settle terminal output");
      if (cancelled()) return undefined;
      if (!ports.releaseModes("stop-on-failure")) failHandoff("terminal handoff failed");
      try {
        terminal.stop();
      } catch {
        failHandoff("terminal handoff failed");
      }
      started = false;
      lent = true;
      const result = await run(controller.signal);
      return cancelled() ? undefined : result;
    } finally {
      if (editorAbort === controller) editorAbort = undefined;
      // A stopping host leaves the terminal stopped; only `close` touches it again.
      if (lent && !ports.stopping()) resume(terminal);
      editing = false;
      if (!ports.stopping()) ports.handoff.ended();
    }
  }

  function resume(returned: PhysicalTerminal): void {
    try {
      const resumedWriter = createWriter();
      writer = resumedWriter;
      resumedWriter.start();
      if (ports.stopping()) throw new Error("terminal output could not be restored");
      returned.start(onInput, onResize);
      started = true;
      ports.handoff.resumed();
    } catch {
      ports.requestStop(true);
    }
  }

  function lendToEditor(
    run: (signal: AbortSignal) => Promise<string | undefined>,
  ): Promise<string | undefined> {
    const task = handOff(run);
    editorTask = task;
    const forget = (): void => { if (editorTask === task) editorTask = undefined; };
    void task.then(forget, forget);
    return task;
  }

  // --- Teardown. ---

  async function restore(): Promise<boolean> {
    let clean = true;
    const task = editorTask;
    if (task !== undefined) await Promise.allSettled([task]);

    // Stop only the modes this host enabled. Unknown pre-existing modes and
    // foreign listeners are never guessed at or reset.
    if (started && !ports.releaseModes("attempt-all")) clean = false;

    if (observingInput) {
      try {
        devices.stdin.removeListener("data", onKeyboardReply);
      } catch {
        clean = false;
      }
      observingInput = false;
    }
    try {
      observer?.dispose();
    } catch {
      clean = false;
    }
    if (startup === "attempted" && terminal !== undefined && !editing) {
      try {
        await terminal.drainInput(INPUT_DRAIN_MAX_MS, INPUT_DRAIN_IDLE_MS);
      } catch {
        clean = false;
      }
      try {
        terminal.stop();
      } catch {
        clean = false;
      }
      started = false;
    }

    try {
      const flushed = await writer?.close();
      if (flushed === false) clean = false;
    } catch {
      clean = false;
    }
    return clean;
  }

  function unwatchStreams(): boolean {
    let clean = true;
    try {
      devices.stdin.removeListener("end", onInputEnd);
    } catch {
      clean = false;
    }
    try {
      devices.stdout.removeListener("error", onOutputError);
    } catch {
      clean = false;
    }
    return clean;
  }

  return {
    facts: () => ({ opened: terminal !== undefined, started, editing }),
    isLive: () => started && !editing,
    size,
    usesKittyKeys: () => terminal?.kittyProtocolActive === true,
    keyboardFlags: () => terminal?.kittyProtocolActive ? observedFlags : 0,
    watchStreams: () => {
      devices.stdin.on("end", onInputEnd);
      devices.stdout.on("error", onOutputError);
    },
    inputEnded: () => devices.stdin.readableEnded === true,
    open,
    prepare,
    start,
    settleKeyboard,
    write,
    copy: (encoded) => write(`\x1b]52;c;${encoded}\x07`),
    ring: () => { write("\x07"); },
    acceptsFrames: () => !editing && terminal !== undefined && writer !== undefined,
    beginFrame: () => {
      refreshWriter = undefined;
      return size();
    },
    submit: (frame, { cols, rows }, onSettled) => {
      if (writer === undefined) throw new Error("outer terminal has no frame writer");
      writer.submit(frame, cols, rows, onSettled);
    },
    invalidate: () => writer?.invalidate?.(),
    expedite: (windowMs) => writer?.expedite?.(windowMs),
    deferToPendingFrame,
    lendToEditor,
    abortEditor: () => {
      // A failed cancellation must not prevent shutdown from joining the editor.
      try { editorAbort?.abort(); } catch { /* The editor helper still owns the child. */ }
    },
    close: () => closing ??= restore(),
    unwatchStreams,
  };
}
