import type { ChildProcess } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { processTreeTerminator, waitForProcessCloseBounded, type BoundedProcessClose, type ProcessRunResult } from "../../adapters/process";
import { BoundedTextAccumulator, MEBIBYTE } from "../../jsonl";
import { isRecord } from "../../record-guard";
import { capturedOutputAccounting } from "./output-accounting";

interface JsonRpcResponse {
  id: number;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

export class AppServerResponseError extends Error {
  constructor(message: string, readonly code: number | undefined) { super(message); }
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

type CodexTerminalReason = "abort" | "interrupt" | "timeout" | "completed" | "failure" | "exit";
const CODEX_TERMINAL_DRAIN_MS = 7_000;
const CODEX_TERMINATION_ESCALATION_MS = 2_000;

export class AppServerRpc {
  private nextId = 1;
  private pending = new Map<number, PendingRequest>();
  // JSON-RPC line framing (#239): the LF-free decoded fragments of the current
  // incomplete stdout line. Each data event searches only its own text for LF;
  // a completed line is assembled from its fragments once, when its LF
  // arrives, and the fragments are released. This removes repeated rescanning
  // and recopying of a long pending prefix; it is not a frame-size or memory
  // bound — an unterminated line is still retained in full, and a final line
  // without LF is still never parsed.
  private lineFragments: string[] = [];
  // Text not yet searched for LF because routing an earlier line in the same
  // event threw. It is searched again ahead of the next event, as the former
  // whole-buffer rescan did; always empty on the normal path.
  private unscannedText = "";
  private turnWaiters = new Map<string, Array<{ resolve: (turn: Record<string, unknown>) => void; reject: (error: Error) => void }>>();
  private completedTurns = new Map<string, Record<string, unknown>>();
  private forceKillTimer: NodeJS.Timeout | undefined;
  // One canonical lifecycle: terminal intent fences writes immediately; only
  // an observed close (never local drain destruction) can confirm cleanup.
  private lifecycle: { phase: "running" } | {
    phase: "terminal";
    reason: CodexTerminalReason;
    error: Error;
    close?: BoundedProcessClose;
  } = { phase: "running" };
  private resolveTerminal!: () => void;
  private readonly terminalPromise = new Promise<void>((resolve) => { this.resolveTerminal = resolve; });
  private resolveClose!: (close: BoundedProcessClose) => void;
  private terminationFailures = new Map<NodeJS.Signals, string>();
  private readonly exitPromise = new Promise<BoundedProcessClose>((resolve) => { this.resolveClose = resolve; });
  private readonly stdoutCapture = new BoundedTextAccumulator(100 * MEBIBYTE);
  private readonly stderrCapture = new BoundedTextAccumulator(16 * MEBIBYTE);
  // Incremental UTF-8 decoders: a valid multibyte sequence may straddle two
  // 'data' chunks, and per-chunk toString("utf8") would replace it with U+FFFD
  // in the retained captures and the JSON-RPC line buffer (#238). Each decoder
  // holds back a trailing partial sequence until the next chunk completes it.
  private readonly stdoutDecoder = new StringDecoder("utf8");
  private readonly stderrDecoder = new StringDecoder("utf8");

  constructor(private readonly proc: ChildProcess, private readonly onNotification: (method: string, params: unknown) => void,
    private readonly onToolCall: (params: unknown) => unknown) {
    proc.stdout?.on("data", (chunk: Buffer) => this.consume(this.stdoutDecoder.write(chunk)));
    proc.stderr?.on("data", (chunk: Buffer) => { this.stderrCapture.append(this.stderrDecoder.write(chunk)); });
    // Contain failures of the app-server's stdin transport (e.g. EPIPE when
    // the child closes its input channel while still alive) through the
    // existing failure path: outstanding protocol work settles as a failure
    // exactly like child close, instead of escaping as an uncaught stream
    // error that would crash the host (#268). The ChildProcess 'error' event
    // below covers spawn failures only, not stdio streams.
    proc.stdin?.on("error", (error) => this.failTransport(error));
    proc.once("exit", (code, signal) => {
      this.terminate("exit", undefined, new Error(`Codex app-server exited before completing pending protocol work (${code ?? signal ?? "unknown"}).`));
    });
    proc.once("close", (code, signal) => {
      // 'close' follows every delivered 'data' event; flush any torn
      // trailing sequence so retained captures match full-stream decoding
      // (a genuinely incomplete final sequence decodes to U+FFFD, as a
      // single-chunk decode always did).
      const stdoutTail = this.stdoutDecoder.end();
      if (stdoutTail) this.consume(stdoutTail);
      const stderrTail = this.stderrDecoder.end();
      if (stderrTail) this.stderrCapture.append(stderrTail);
      this.latchTerminal("exit", new Error(`Codex app-server exited before completing pending protocol work (${code ?? signal ?? "unknown"}).`));
      this.finishClose({ code, signal, closeObserved: true, exitObserved: proc.exitCode !== null || proc.signalCode !== null });
    });
    proc.once("error", (error) => { this.failTransport(error); });
  }

  /** `onResult` runs while the reply is routed, before any later line in the same chunk. */
  request(method: string, params: unknown, onResult?: (result: unknown) => void): Promise<unknown> {
    if (this.terminalError) return Promise.reject(this.terminalError);
    return this.sendRequest(method, params, onResult);
  }

  private sendRequest(method: string, params: unknown, onResult?: (result: unknown) => void): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolvePromise, reject) => {
      this.pending.set(id, { resolve: (result) => { onResult?.(result); resolvePromise(result); }, reject });
      try {
        this.write({ jsonrpc: "2.0", id, method, params });
      } catch (error) {
        // A synchronous transport refusal settles like the async one.
        const failure = error instanceof Error ? error : new Error(String(error));
        this.pending.delete(id);
        reject(failure);
        this.failTransport(failure);
      }
    });
  }

  notify(method: string, params: unknown): void {
    if (this.terminalError) return;
    try {
      this.write({ jsonrpc: "2.0", method, params });
    } catch (error) {
      this.failTransport(error instanceof Error ? error : new Error(String(error)));
    }
  }

  /** A dead input channel enters the same terminal latch as cancellation. */
  private failTransport(error: Error): void {
    // Terminal teardown already fences all new work. A best-effort interrupt
    // can hit EPIPE while stdout still carries acceptance of earlier writes;
    // keep those requests routable until actual close or the drain deadline.
    if (this.lifecycle.phase === "terminal") return;
    this.terminate("failure", undefined, error);
    this.rejectPending(this.terminalError!);
  }

  private rejectPending(error: Error): void {
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
    for (const waiters of this.turnWaiters.values()) {
      for (const waiter of waiters) waiter.reject(error);
    }
    this.turnWaiters.clear();
  }

  get terminalError(): Error | undefined {
    return this.lifecycle.phase === "terminal" ? this.lifecycle.error : undefined;
  }

  get timedOut(): boolean {
    return this.lifecycle.phase === "terminal" && this.lifecycle.reason === "timeout";
  }

  get aborted(): boolean {
    return this.lifecycle.phase === "terminal" && ["abort", "interrupt"].includes(this.lifecycle.reason);
  }

  terminal(): Promise<void> { return this.terminalPromise; }

  assertRunning(): void {
    if (this.terminalError) throw this.terminalError;
  }

  completedTurn(threadId: string, turnId: string): Record<string, unknown> | undefined {
    return this.completedTurns.get(`${threadId}:${turnId}`);
  }

  private latchTerminal(reason: CodexTerminalReason, error?: Error): void {
    if (this.lifecycle.phase !== "running") return;
    this.lifecycle = { phase: "terminal", reason, error: error ?? new Error(`Codex app-server terminal teardown: ${reason}.`) };
    this.resolveTerminal();
  }

  private finishClose(close: BoundedProcessClose): void {
    if (this.lifecycle.phase !== "terminal" || this.lifecycle.close) return;
    this.lifecycle.close = close;
    if (this.forceKillTimer) clearTimeout(this.forceKillTimer);
    this.forceKillTimer = undefined;
    this.rejectPending(this.lifecycle.error);
    this.resolveClose(close);
  }

  /** True once the app-server reported a terminal status for this turn. */
  isTurnCompleted(threadId: string, turnId: string): boolean {
    return this.completedTurns.has(`${threadId}:${turnId}`);
  }

  get terminationError(): string | undefined {
    return this.terminationFailures.size > 0 ? [...this.terminationFailures.values()].join("\n") : undefined;
  }

  waitForTurn(threadId: string, turnId: string): Promise<Record<string, unknown>> {
    const key = `${threadId}:${turnId}`;
    // Already-completed results stay authoritative even after a transport
    // failure; only unfinished waits settle with the latched error (#268).
    const completed = this.completedTurns.get(key);
    if (completed) return Promise.resolve(completed);
    if (this.terminalError) return Promise.reject(this.terminalError);
    return new Promise((resolvePromise, reject) => {
      const waiters = this.turnWaiters.get(key) ?? [];
      waiters.push({ resolve: resolvePromise, reject });
      this.turnWaiters.set(key, waiters);
    });
  }

  terminate(
    reason: CodexTerminalReason,
    interrupt?: { threadId: string; turnId: string },
    error?: Error,
  ): Promise<unknown> | undefined {
    if (this.lifecycle.phase !== "running") return undefined;
    // Latch intent first: even a synchronous failure of the best-effort
    // interrupt must not turn cancellation into an ordinary transport failure.
    this.latchTerminal(reason, error);
    // This is the sole permitted write after terminal intent. Ordinary calls
    // remain fenced; no reply is awaited before signaling the owned child.
    const nativeReply = interrupt && this.proc.stdin?.writable ? this.sendRequest("turn/interrupt", interrupt) : undefined;
    void nativeReply?.catch(() => undefined);
    // Attach before signaling or destroying local pipes. The bounded observer
    // latches uncertainty before local destruction can synthesize a close.
    void waitForProcessCloseBounded(this.proc, CODEX_TERMINAL_DRAIN_MS, (close) => this.finishClose(close))
      .then((close) => this.finishClose(close));
    const terminateTree = processTreeTerminator(this.proc);
    this.forceKillTimer = setTimeout(() => {
      this.forceKillTimer = undefined;
      // POSIX groups remain owned even after leader exit. Native Windows
      // exited-root/undefined-PID safeguards remain in terminateProcessTree.
      this.recordTerminationFailure(terminateTree("SIGKILL"));
    }, CODEX_TERMINATION_ESCALATION_MS);
    this.forceKillTimer.unref?.();
    this.recordTerminationFailure(terminateTree("SIGTERM"));
    return nativeReply;
  }

  closed(): Promise<BoundedProcessClose> {
    return this.exitPromise;
  }

  output(code: number | null, timedOut: boolean, aborted: boolean): ProcessRunResult {
    return {
      ...capturedOutputAccounting(this.stdoutCapture, this.stderrCapture),
      code,
      timedOut,
      aborted,
      terminationError: this.terminationError,
    };
  }

  private recordTerminationFailure(failure: string | undefined): void {
    if (!failure) return;
    const signal = failure.startsWith("SIGKILL ") ? "SIGKILL" : "SIGTERM";
    this.terminationFailures.set(signal, failure);
  }

  private write(value: unknown): void {
    if (!this.proc.stdin?.writable) throw new Error("Codex app-server stdin is not writable.");
    this.proc.stdin.write(`${JSON.stringify(value)}\n`);
  }

  private consume(chunk: string): void {
    this.stdoutCapture.append(chunk);
    const text = this.unscannedText ? this.unscannedText + chunk : chunk;
    this.unscannedText = "";
    let start = 0;
    try {
      for (let newline = text.indexOf("\n", start); newline >= 0; newline = text.indexOf("\n", start)) {
        const segment = text.slice(start, newline);
        start = newline + 1;
        let line = segment;
        if (this.lineFragments.length > 0) {
          this.lineFragments.push(segment);
          line = this.lineFragments.join("");
          this.lineFragments = [];
        }
        this.routeLine(line.trim());
      }
    } catch (error) {
      this.unscannedText = text.slice(start);
      throw error;
    }
    if (start < text.length) this.lineFragments.push(text.slice(start));
  }

  private routeLine(line: string): void {
    if (!line) return;
    let value: unknown;
    try { value = JSON.parse(line); } catch { return; }
    if (!isRecord(value)) return;
    if (typeof value.id === "number" && ("result" in value || "error" in value)) {
      const response = value as unknown as JsonRpcResponse;
      const pending = this.pending.get(response.id);
      if (!pending) return;
      this.pending.delete(response.id);
      if (response.error) pending.reject(new AppServerResponseError(`${response.error.message ?? "Codex app-server error"}: ${JSON.stringify(response.error.data ?? {})}`, response.error.code));
      else pending.resolve(response.result);
      return;
    }
    if ((typeof value.id === "number" || typeof value.id === "string") && typeof value.method === "string") {
      // A reply write can fail synchronously once the input channel is
      // dead; contain it through the same settlement path instead of letting
      // it escape the stdout callback as an uncaught exception (#268). No
      // further replies are attempted after the transport has failed.
      if (!this.terminalError) {
        try {
          const result = value.method === "item/tool/call" ? this.onToolCall(value.params) : undefined;
          this.write({ jsonrpc: "2.0", id: value.id, ...(result === undefined
            ? { error: { code: -32601, message: `Client does not support server request ${value.method}.` } }
            : { result }) });
        } catch (error) {
          this.failTransport(error instanceof Error ? error : new Error(String(error)));
        }
      }
      return;
    }
    if (typeof value.method !== "string") return;
    this.onNotification(value.method, value.params);
    if (value.method === "turn/completed" && isRecord(value.params) && isRecord(value.params.turn)) {
      const threadId = typeof value.params.threadId === "string" ? value.params.threadId : "";
      const turnId = typeof value.params.turn.id === "string" ? value.params.turn.id : "";
      const key = `${threadId}:${turnId}`;
      this.completedTurns.set(key, value.params.turn);
      const waiters = this.turnWaiters.get(key);
      if (waiters) {
        this.turnWaiters.delete(key);
        for (const waiter of waiters) waiter.resolve(value.params.turn);
      }
    }
  }
}
