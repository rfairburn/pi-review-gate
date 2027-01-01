/**
 * The owned root transcript lane for one native Claude run.
 *
 * This module owns the physical transcript binding and its read lifetime: the
 * positively supplied path, file identity and cursor, file/creation watchers,
 * generation fencing, read coalescing, and the commit of a settled read. It does
 * not own hook admission, the status reducer, background census, titles, or
 * publication. Those decisions arrive as an immutable read request and a typed
 * settlement callback from the acquisition owner.
 *
 * There is deliberately no directory discovery, filename guessing, polling, or
 * retention of record text. A read is always for the one path bound by the
 * owner, and a late result can only be committed through its own fenced ticket.
 */

import { lstatSync, watch, type BigIntStats } from "node:fs";
import { dirname } from "node:path";

import {
  MAX_NATIVE_CLAUDE_JSONL_LINE_BYTES,
  readNativeJsonlTail,
  type NativeJsonlFileIdentity,
  type NativeJsonlTailFailureReason,
  type NativeJsonlTailRead,
  type NativeJsonlTailSuccess,
} from "./native-jsonl-tail";

/** Closed source-loss codes shared with the acquisition owner. */
export type NativeClaudeTranscriptGapReason =
  | "hook-failure"
  | "unbound-transcript"
  | "unavailable"
  | "unreadable"
  | "not-a-regular-file"
  | "symlink"
  | "replaced"
  | "truncated"
  | "malformed"
  | "oversized"
  | "skipped-window"
  | "watch-error"
  | "watch-unavailable";

/** One file watch owned by the transcript lane. */
export interface NativeClaudeFileWatch {
  close(): void;
}

/** Callbacks supplied to a watch factory for the one bound path. */
export interface NativeClaudeWatchHandlers {
  onChange(): void;
  onError(error: unknown): void;
}

/** Creates one watch on one already-bound path. */
export type NativeClaudeWatchFactory = (
  path: string,
  handlers: NativeClaudeWatchHandlers,
) => NativeClaudeFileWatch;

/** The default watcher: one non-persistent watch on the bound path. */
export const defaultNativeClaudeWatchFactory: NativeClaudeWatchFactory = (path, handlers) => {
  const watcher = watch(path, { persistent: false }, () => handlers.onChange());
  watcher.on("error", (error) => handlers.onError(error));
  return { close: () => watcher.close() };
};

/** A stat of the bound path, or the closed reason it cannot be examined. */
export interface NativeClaudeBoundTranscriptStat extends NativeJsonlFileIdentity {
  readonly size: number;
}

export type NativeClaudeBoundTranscriptStatResult =
  | { readonly stats: NativeClaudeBoundTranscriptStat }
  | { readonly gap: NativeClaudeTranscriptGapReason };

/** One armed terminal read, including the barrier and its file identity. */
export interface NativeClaudeTranscriptArmedRead {
  readonly hasCensus: boolean;
  readonly generation: number;
  readonly byteOffset: number;
  readonly identity: NativeJsonlFileIdentity;
  readonly promptId: string | null;
}

/** The immutable read-lifecycle facts captured at the start of one read. */
export interface NativeClaudeTranscriptSnapshot {
  readonly path: string | null;
  readonly identity: NativeJsonlFileIdentity | null;
  readonly cursor: number | null;
  readonly seenPath: string | null;
  readonly awaitedPath: string | null;
  readonly generation: number;
  readonly armed: NativeClaudeTranscriptArmedRead | null;
  readonly disposed: boolean;
}

/** The position established when monitoring first starts on a file. */
export interface NativeClaudeTranscriptFloor {
  readonly path: string;
  readonly identity: NativeJsonlFileIdentity;
  readonly cursor: number;
  readonly size: number;
  readonly appeared: boolean;
}

/** The lane-owned part of a successful monitored-read commit. */
export interface NativeClaudeTranscriptCommit {
  readonly cursor: number;
  readonly identity: NativeJsonlFileIdentity;
  readonly seenPath: string | null;
}

/**
 * A fenced read ticket. The acquisition owner uses these operations at the
 * semantic settlement boundary; the lane remains the only writer of binding,
 * cursor, generation, and watcher state.
 */
export interface NativeClaudeTranscriptReadTicket {
  isCurrent(): boolean;
  commit(commit: NativeClaudeTranscriptCommit): boolean;
  readAgain(): void;
  completeArm(armed: NativeClaudeTranscriptArmedRead): boolean;
  nextSourceToken(): string;
}

/** The raw tail result plus its closed I/O failure, if any. */
export interface NativeClaudeTranscriptReadResult {
  readonly result: NativeJsonlTailRead | null;
  readonly gap: NativeClaudeTranscriptGapReason | null;
}

/**
 * One monitored read request. `settle` runs synchronously after descriptor
 * cleanup; `afterSettle` runs after the lane has drained a coalesced request,
 * matching the owner's existing publication ordering.
 */
export interface NativeClaudeTranscriptReadRequest {
  readonly from: number;
  readonly expectIdentity?: NativeJsonlFileIdentity;
  readonly onFileSize?: (identity: NativeJsonlFileIdentity, size: number) => void;
  readonly onReadFailure?: (reason: NativeJsonlTailFailureReason) => void;
  readonly onWindow?: (window: NativeJsonlTailSuccess) => void;
  settle(result: NativeClaudeTranscriptReadResult, ticket: NativeClaudeTranscriptReadTicket): void;
  afterSettle?(ticket: NativeClaudeTranscriptReadTicket): void;
}

export type NativeClaudeTranscriptReadFactory = (
  snapshot: NativeClaudeTranscriptSnapshot,
  ticket: NativeClaudeTranscriptReadTicket,
) => NativeClaudeTranscriptReadRequest | null;

/** Watch failures are semantic events; the owner decides withdrawal/recovery. */
export interface NativeClaudeTranscriptWatchFailure {
  readonly kind: "file" | "materialization";
  readonly reason: "watch-error" | "watch-unavailable";
}

export interface NativeClaudeTranscriptLaneOptions {
  readonly maxTailBytes?: number;
  readonly maxLineBytes?: number;
  readonly watchFile?: NativeClaudeWatchFactory;
  /** Ask the owner for a read with its current semantic context. */
  readonly onRead: () => void;
  /** A new scan floor was established; the owner updates its semantic floors. */
  readonly onFloor: (floor: NativeClaudeTranscriptFloor) => void;
  /** A floor could not be established; the owner applies its reducer rule. */
  readonly onFloorGap: (reason: NativeClaudeTranscriptGapReason) => void;
  /** A watch failed after lane fencing; the owner decides recovery/withdrawal. */
  readonly onWatchFailure: (failure: NativeClaudeTranscriptWatchFailure) => void;
  /** Re-evaluate monitoring interest for lane-originated watcher transitions. */
  readonly readInterest?: () => boolean;
}

interface ActiveWatch {
  readonly generation: number;
  readonly handle: NativeClaudeFileWatch;
}

/** Map the bounded tail reader's closed failures without exposing its text. */
export function mapNativeJsonlTailFailure(
  reason: NativeJsonlTailFailureReason,
): NativeClaudeTranscriptGapReason {
  if (reason === "identity-changed") return "replaced";
  if (reason === "truncated") return "truncated";
  if (reason === "unavailable") return "unavailable";
  if (reason === "not-a-regular-file") return "not-a-regular-file";
  if (reason === "symlink") return "symlink";
  return "unreadable";
}

/** A stable position token for one exact file identity. */
export function nativeTranscriptSourceToken(identity: NativeJsonlFileIdentity): string {
  return `${identity.dev}:${identity.ino}`;
}

/**
 * Owns one bound root transcript and all of its I/O lifecycle state.
 *
 * The owner supplies a read factory only when it wants a monitored read. The
 * factory receives an immutable snapshot and a fenced ticket, so semantic state
 * is captured per attempt rather than shared as a mutable controller bag.
 */
export class NativeClaudeTranscriptLane {
  readonly #maxTailBytes: number | undefined;
  readonly #maxLineBytes: number;
  readonly #watchFile: NativeClaudeWatchFactory;
  readonly #onRead: () => void;
  readonly #onFloor: (floor: NativeClaudeTranscriptFloor) => void;
  readonly #onFloorGap: (reason: NativeClaudeTranscriptGapReason) => void;
  readonly #onWatchFailure: (failure: NativeClaudeTranscriptWatchFailure) => void;
  readonly #readInterestSource: (() => boolean) | undefined;

  #path: string | null = null;
  #identity: NativeJsonlFileIdentity | null = null;
  #cursor: number | null = null;
  #seenPath: string | null = null;
  #awaitedPath: string | null = null;
  #armed: NativeClaudeTranscriptArmedRead | null = null;
  #generation = 0;
  #disposed = false;

  #watcher: ActiveWatch | null = null;
  #pendingFileWatch: ActiveWatch | null = null;
  #reading = false;
  #watchResumed = false;
  #readAgainFactory: NativeClaudeTranscriptReadFactory | null = null;
  #readSeq = 0;
  #tailRead: Promise<void> = Promise.resolve();
  #readInterest = false;

  constructor(options: NativeClaudeTranscriptLaneOptions) {
    if (typeof options?.onRead !== "function"
      || typeof options.onFloor !== "function"
      || typeof options.onFloorGap !== "function"
      || typeof options.onWatchFailure !== "function") {
      throw new RangeError("native Claude transcript lane requires typed lifecycle callbacks");
    }
    this.#maxTailBytes = options.maxTailBytes;
    this.#maxLineBytes = options.maxLineBytes ?? MAX_NATIVE_CLAUDE_JSONL_LINE_BYTES;
    this.#watchFile = typeof options.watchFile === "function" ? options.watchFile : defaultNativeClaudeWatchFactory;
    this.#onRead = options.onRead;
    this.#onFloor = options.onFloor;
    this.#onFloorGap = options.onFloorGap;
    this.#onWatchFailure = options.onWatchFailure;
    this.#readInterestSource = options.readInterest;
  }

  /** A hook may supply or omit the path while adopting the same conversation.
   * Only explicit scope retirement discards the cursor and identity together. */
  bind(path: string | null): void {
    if (!this.#disposed) this.#path = path;
  }

  /** The current immutable fence snapshot for semantic owner decisions. */
  snapshot(): NativeClaudeTranscriptSnapshot {
    return {
      path: this.#path,
      identity: this.#identity,
      cursor: this.#cursor,
      seenPath: this.#seenPath,
      awaitedPath: this.#awaitedPath,
      generation: this.#generation,
      armed: this.#armed,
      disposed: this.#disposed,
    };
  }

  /** The generation used to fence independent probes of this binding. */
  epoch(): number {
    return this.#generation;
  }

  /** Whether one captured probe epoch is still the live binding epoch. */
  isEpochCurrent(epoch: number): boolean {
    return !this.#disposed && epoch === this.#generation;
  }

  /** Install or clear the current terminal arm as one lane operation. */
  arm(read: NativeClaudeTranscriptArmedRead | null): void {
    if (this.#disposed) return;
    this.#armed = read;
    if (read !== null && this.#identity === null) this.#identity = read.identity;
  }

  /** Clear an arm only if it is still the exact arm the caller holds. */
  completeArm(armed: NativeClaudeTranscriptArmedRead): boolean {
    if (this.#disposed || this.#armed !== armed) return false;
    this.#armed = null;
    return true;
  }

  /** One synchronous lstat of the positively bound path. */
  statBound(): NativeClaudeBoundTranscriptStatResult {
    const path = this.#path;
    if (path === null) return { gap: "unbound-transcript" };
    let stats: BigIntStats | undefined;
    try {
      stats = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    } catch {
      return { gap: "unreadable" };
    }
    if (stats === undefined) return { gap: "unavailable" };
    if (stats.isSymbolicLink()) return { gap: "symlink" };
    if (!stats.isFile()) return { gap: "not-a-regular-file" };
    const { dev, ino, size } = stats;
    return { stats: { dev, ino, size: Number(size) } };
  }

  /** Validate compaction continuity against the lane's own cursor and identity. */
  compactionFile(atLeast: number): NativeClaudeBoundTranscriptStatResult {
    const bound = this.statBound();
    if ("gap" in bound) return bound;
    const identity = this.#identity;
    if (identity === null || this.#cursor === null) return { gap: "unbound-transcript" };
    if (identity.dev !== bound.stats.dev || identity.ino !== bound.stats.ino) return { gap: "replaced" };
    if (bound.stats.size < Math.max(atLeast, this.#cursor)) return { gap: "truncated" };
    return bound;
  }

  /**
   * Synchronize monitoring interest and own the watcher transitions. Semantic
   * floor updates and failures return to the owner as typed events.
   */
  sync(readInterest?: boolean): void {
    const interested = readInterest ?? this.#readInterestSource?.() ?? this.#readInterest;
    this.#readInterest = interested;
    if (this.#disposed || this.#path === null || !interested) {
      this.closeWatchers();
      return;
    }
    if (!this.ensureScanFloor()) {
      this.#armMaterializationWatch();
      return;
    }
    this.#closeMaterializationWatch();
    if (this.#watcher === null) this.#attachWatcher(true);
  }

  /** Close both watcher kinds without changing the binding or cursor. */
  closeWatchers(): void {
    this.#closeMaterializationWatch();
    const watcher = this.#watcher;
    this.#watcher = null;
    if (watcher === null) return;
    try {
      watcher.handle.close();
    } catch {
      // An already-closed watcher is the desired end state.
    }
  }

  /**
   * Retire read authority and its watchers. Scope retirement also drops the
   * cursor and identity; turn/compaction retirement preserves the scan position.
   */
  retire(boundary: "scope" | "turn" | "compact"): void {
    this.#generation += 1;
    this.#armed = null;
    this.closeWatchers();
    this.#readAgainFactory = null;
    if (boundary === "scope") {
      this.#cursor = null;
      this.#identity = null;
      this.#watchResumed = false;
    }
  }

  /** Final lane cleanup; idempotent and silent. */
  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#generation += 1;
    this.#readInterest = false;
    this.#readAgainFactory = null;
    this.#armed = null;
    this.#path = null;
    this.#cursor = null;
    this.#identity = null;
    this.#awaitedPath = null;
    this.closeWatchers();
  }

  /**
   * Commit a position from an independent probe under the same epoch fence
   * as a monitored read. The probe owns its semantic decision; the lane
   * still owns the cursor, identity, and seen-path transition.
   */
  commitProbe(
    epoch: number,
    commit: NativeClaudeTranscriptCommit,
  ): boolean {
    if (!this.isEpochCurrent(epoch)) return false;
    // Independent fresh-start and interrupt probes used to commit their position
    // without spending the watcher-recovery fence. Keep that distinction: only a
    // monitored read's successful window clears #watchResumed.
    return this.#commit(commit, false);
  }

  #commit(commit: NativeClaudeTranscriptCommit, resetWatchResume = true): boolean {
    if (resetWatchResume && (this.#cursor === null || commit.cursor > this.#cursor)) this.#watchResumed = false;
    this.#cursor = commit.cursor;
    this.#identity = commit.identity;
    this.#seenPath = commit.seenPath;
    return true;
  }

  /** The latest actual monitored read, for an owner that explicitly awaits it. */
  awaitRead(): Promise<void> {
    return this.#tailRead;
  }

  /**
   * Start or coalesce one monitored read. A joined request replaces the pending
   * factory, so the drained read uses the owner's newest semantic context.
   */
  readTail(factory: NativeClaudeTranscriptReadFactory): Promise<void> {
    if (this.#disposed) return Promise.resolve();
    if (this.#reading) {
      this.#readAgainFactory = factory;
      return Promise.resolve();
    }
    const read = this.#readTailOnce(factory);
    if (this.#reading) this.#tailRead = read;
    return read;
  }

  async #readTailOnce(factory: NativeClaudeTranscriptReadFactory): Promise<void> {
    if (this.#disposed || this.#path === null) return;
    const snapshot = this.snapshot();
    if (snapshot.path === null) return;
    let ticket: NativeClaudeTranscriptReadTicket;
    ticket = {
      // A hook omitting the path during adoption does not retire an open read.
      isCurrent: () => this.isEpochCurrent(snapshot.generation),
      commit: (commit) => {
        if (!ticket.isCurrent()) return false;
        return this.#commit(commit);
      },
      readAgain: () => {
        if (!ticket.isCurrent()) return;
        // Semantic settlement runs after the lane's I/O state is cleaned up.
        // This ticket still owns a factory that can prepare the next attempt from
        // the latest snapshot; a coalesced request keeps its newer factory instead.
        if (this.#readAgainFactory === null) this.#readAgainFactory = factory;
      },
      completeArm: (armed) => this.completeArm(armed),
      nextSourceToken: () => {
        this.#readSeq += 1;
        return `nca:${snapshot.generation}:${this.#readSeq}`;
      },
    };
    const request = factory(snapshot, ticket);
    if (request === null || !ticket.isCurrent()) return;
    this.#reading = true;
    let result: NativeJsonlTailRead | null = null;
    let gap: NativeClaudeTranscriptGapReason | null = null;
    try {
      result = await readNativeJsonlTail({
        path: snapshot.path,
        from: request.from,
        maxBytes: this.#maxTailBytes,
        maxLineBytes: this.#maxLineBytes,
        ...(request.expectIdentity === undefined ? {} : { expectIdentity: request.expectIdentity }),
        ...(request.onFileSize === undefined ? {} : { onFileSize: request.onFileSize }),
        ...(request.onReadFailure === undefined ? {} : { onReadFailure: request.onReadFailure }),
        ...(request.onWindow === undefined ? {} : { onWindow: request.onWindow }),
      });
      if (!result.ok) gap = mapNativeJsonlTailFailure(result.reason);
    } catch {
      gap = "unreadable";
    } finally {
      this.#reading = false;
    }
    const readResult: NativeClaudeTranscriptReadResult = { result, gap };
    request.settle(readResult, ticket);
    const again = this.#readAgainFactory;
    this.#readAgainFactory = null;
    if (again !== null && !this.#disposed) void this.readTail(again);
    request.afterSettle?.(ticket);
  }

  /** Establish the prior-history floor, or report why none can be established. */
  ensureScanFloor(): boolean {
    if (this.#cursor !== null) return true;
    const stat = this.statBound();
    if ("gap" in stat) {
      this.#onFloorGap(stat.gap);
      return false;
    }
    const appeared = this.#awaitedPath === this.#path;
    this.#awaitedPath = null;
    const identity = { dev: stat.stats.dev, ino: stat.stats.ino };
    this.#cursor = appeared ? 0 : stat.stats.size;
    this.#identity = identity;
    this.#seenPath = this.#path;
    if (this.#path !== null) {
      this.#onFloor({ path: this.#path, identity, cursor: this.#cursor, size: stat.stats.size, appeared });
    }
    return true;
  }

  /** Arm the bounded creation watch for the bound path's parent. */
  #armMaterializationWatch(): void {
    const path = this.#path;
    if (this.#disposed || path === null) return;
    if (this.#pendingFileWatch !== null && this.#awaitedPath === path) return;
    const bound = this.statBound();
    if ("stats" in bound || bound.gap !== "unavailable") {
      this.#closeMaterializationWatch();
      this.#awaitedPath = null;
      return;
    }
    this.#closeMaterializationWatch();
    this.#awaitedPath = path;
    const generation = this.#generation;
    try {
      const parent = dirname(path);
      let directory = parent;
      let childDirectory = path;
      for (let depth = 0; depth < 2 && !lstatSync(directory, { throwIfNoEntry: false }); depth++) {
        const outer = dirname(directory);
        if (outer === dirname(outer)) break;
        childDirectory = directory;
        directory = outer;
      }
      const changed = (): void => {
        if (this.#disposed || generation !== this.#generation || this.#pendingFileWatch?.handle !== handle) return;
        this.#closeMaterializationWatch();
        this.sync();
        this.#onRead();
      };
      const handle = this.#watchFile(directory, {
        onChange: changed,
        onError: () => {
          if (this.#disposed || generation !== this.#generation || this.#pendingFileWatch?.handle !== handle) return;
          this.#closeMaterializationWatch();
          this.#onWatchFailure({ kind: "materialization", reason: "watch-unavailable" });
        },
      });
      this.#pendingFileWatch = { generation, handle };
      if (lstatSync(childDirectory, { throwIfNoEntry: false })) changed();
    } catch {
      this.#closeMaterializationWatch();
      this.#onWatchFailure({ kind: "materialization", reason: "watch-unavailable" });
    }
  }

  #closeMaterializationWatch(): void {
    const pending = this.#pendingFileWatch;
    this.#pendingFileWatch = null;
    if (pending === null) return;
    try {
      pending.handle.close();
    } catch {
      // An already-closed watcher is the desired end state.
    }
  }

  /** Attach exactly one file watcher, fenced by generation and handle identity. */
  #attachWatcher(reportFailure: boolean): void {
    if (this.#watcher !== null || this.#disposed) return;
    const path = this.#path;
    if (path === null) return;
    const generation = this.#generation;
    try {
      const handle = this.#watchFile(path, {
        onChange: () => {
          if (this.#disposed || generation !== this.#generation || this.#watcher?.handle !== handle) return;
          this.#onRead();
        },
        onError: () => {
          if (this.#disposed || generation !== this.#generation || this.#watcher?.handle !== handle) return;
          this.closeWatchers();
          this.#onWatchFailure({ kind: "file", reason: "watch-error" });
        },
      });
      this.#watcher = { generation, handle };
    } catch {
      if (reportFailure) this.#onWatchFailure({ kind: "file", reason: "watch-unavailable" });
    }
  }

  /**
   * Replace one failed file watcher when the owner says the same file and all
   * previously scanned bytes are still present. The owner supplies the semantic
   * compaction floor and whether compaction continuity permits a resume.
   */
  resumeWatcher(options: { readonly allowed: boolean; readonly floor: number }): boolean {
    if (options.allowed === false || this.#watchResumed || this.#cursor === null || this.#identity === null) return false;
    const bound = this.statBound();
    if (!("stats" in bound) || bound.stats.dev !== this.#identity.dev || bound.stats.ino !== this.#identity.ino
      || bound.stats.size < options.floor) return false;
    this.#watchResumed = true;
    this.#attachWatcher(false);
    if (this.#watcher === null) return false;
    this.#onRead();
    return true;
  }
}
