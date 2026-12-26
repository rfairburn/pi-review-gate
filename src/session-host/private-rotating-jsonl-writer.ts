/**
 * Shared private, bounded, rotating JSONL persistence for session-host logs.
 *
 * The storage engine owns the asynchronous queue, descriptor lifecycle,
 * ownership checks, and numbered-segment rotation. Record producers supply
 * only the small set of control-record shapes they need; terminal diagnostics
 * and application events therefore do not duplicate the filesystem machinery.
 */

import { constants as fsConstants, type BigIntStats } from "node:fs";
import { lstat, open, readdir, rename, unlink, type FileHandle } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { TextDecoder } from "node:util";

import { ensureHostStateDir } from "./roster-store";
import type {
	TerminalDiagnosticsLogFailure,
	TerminalDiagnosticsLogStatus,
} from "./terminal-diagnostics";

const DEFAULT_MAX_LINE_BYTES = 16 * 1024;
const DEFAULT_MAX_QUEUED_LINES = 256;
const DEFAULT_MAX_QUEUED_BYTES = 1024 * 1024;
const DEFAULT_CLOSE_TIMEOUT_MS = 2000;
const HEAD_BYTES = 128;
/** Minimum room per file for record lines beyond the identity record. */
const MIN_RECORD_ROOM_BYTES = 512;

export type PrivateJsonlBody = Readonly<Record<string, unknown>>;
export type PrivateJsonlOversized = (body: PrivateJsonlBody) => PrivateJsonlBody | undefined;

export interface PrivateJsonlTotals {
	readonly records: number;
	readonly suppressed: number;
	readonly dropped: number;
}

export interface PrivateRotatingJsonlWriterOptions {
	readonly agentDir: string;
	/** Active file name inside the private session-host directory. */
	readonly filename: string;
	/** Schema marker required at the start of every owned file. */
	readonly schema: string;
	/** Test/configuration seam; the default is supplied separately. */
	readonly maxFileBytes?: number;
	readonly defaultMaxFileBytes: number;
	/** Total files retained, including the active file. */
	readonly retainedFiles?: number;
	readonly defaultRetainedFiles: number;
	readonly maxLineBytes?: number;
	readonly maxQueuedLines?: number;
	readonly maxQueuedBytes?: number;
	readonly closeTimeoutMs?: number;
	readonly now?: () => number;
	readonly syncFile?: (handle: FileHandle) => Promise<void>;
	readonly onStatus?: (status: TerminalDiagnosticsLogStatus, failure?: TerminalDiagnosticsLogFailure) => void;
	/** Identity/control record written at the start of every segment. */
	readonly header: (segment: number) => PrivateJsonlBody;
	/** Machine-readable queue-overflow record. */
	readonly dropped: (count: number) => PrivateJsonlBody;
	/** Optional final control record; close() supplies the bounded totals. */
	readonly closeRecord: (totals: PrivateJsonlTotals) => PrivateJsonlBody;
	/** Replace or count an oversized queued body instead of writing it whole. */
	readonly oversized: PrivateJsonlOversized;
	/** Application logs reconcile reduced retention as soon as they open. */
	readonly reconcileOnOpen?: boolean;
	/** Application rotation also enumerates and prunes excess owned segments. */
	readonly pruneExcessOnRotation?: boolean;
	/** Application logs only: repair an interrupted final record when reopening. */
	readonly repairInterruptedTail?: boolean;
}

/** Truthful settlement outcome shared by terminal and application writers. */
export interface PrivateRotatingJsonlCloseResult {
	readonly settled: boolean;
	readonly flushed: boolean;
	readonly status: TerminalDiagnosticsLogStatus;
	readonly failure?: TerminalDiagnosticsLogFailure;
}

class LogFailure extends Error {
	constructor(readonly reason: TerminalDiagnosticsLogFailure) {
		super(reason);
	}
}

function positive(value: number | undefined, fallback: number): number {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

function isMissing(error: unknown): boolean {
	return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}

function currentUid(): number | undefined {
	try {
		return typeof process.getuid === "function" ? process.getuid() : undefined;
	} catch {
		return undefined;
	}
}

interface FileIdentity {
	readonly dev: bigint;
	readonly ino: bigint;
}

/** Regular, single-link, current-user file (POSIX ownership checks only where meaningful). */
function safeFileStats(stats: BigIntStats): boolean {
	if (stats.isSymbolicLink() || !stats.isFile()) return false;
	if (process.platform === "win32") return true;
	const uid = currentUid();
	if (uid !== undefined && stats.uid !== BigInt(uid)) return false;
	return stats.nlink === 1n;
}

/** POSIX: no group/other permission bits. Windows: governed by the OS ACL boundary. */
function privateFileMode(stats: BigIntStats): boolean {
	if (process.platform === "win32") return true;
	return (stats.mode & 0o077n) === 0n;
}

interface NumberedSegment {
	readonly path: string;
	readonly index: number;
}

type InterruptedTailRepair =
	| { readonly kind: "truncate"; readonly truncateSize: number }
	| { readonly kind: "newline" };

/**
 * One active descriptor and one bounded asynchronous queue. Tail repair checks
 * JSON syntax only; producers are responsible for the operational-only schema.
 */
export class PrivateRotatingJsonlWriter {
	private readonly options: PrivateRotatingJsonlWriterOptions;
	private readonly maxFileBytes: number;
	private readonly retainedFiles: number;
	private readonly maxLineBytes: number;
	private readonly maxQueuedLines: number;
	private readonly maxQueuedBytes: number;
	private readonly closeTimeoutMs: number;
	private readonly now: () => number;
	private readonly run = randomUUID();
	private readonly queue: string[] = [];
	private queuedBytes = 0;
	private droppedPending = 0;
	private droppedTotal = 0;
	private suppressedTotal = 0;
	private recordsTotal = 0;
	private handle?: FileHandle;
	private activePath?: string;
	private activeIdentity?: FileIdentity;
	private activeSize = 0;
	/** Whether the current active file already carries this run's identity record. */
	private headerInFile = false;
	/** 1-based count of files this run has written (identity record `segment`). */
	private segment = 0;
	private openedThisRun = false;
	/** A persistence failure occurred after close was requested. */
	private failedWhileClosing = false;
	private running?: Promise<void>;
	private closing = false;
	private closePromise?: Promise<PrivateRotatingJsonlCloseResult>;
	private status_: TerminalDiagnosticsLogStatus = "ok";
	private failure_?: TerminalDiagnosticsLogFailure;

	constructor(options: PrivateRotatingJsonlWriterOptions) {
		this.options = options;
		this.now = options.now ?? Date.now;
		this.retainedFiles = positive(options.retainedFiles, options.defaultRetainedFiles);
		// Every file this run writes starts with its bounded identity record, so
		// the per-file bound reserves room for it plus one maximal line.
		const headerBound = Buffer.byteLength(this.headerLine(Number.MAX_SAFE_INTEGER), "utf8");
		this.maxFileBytes = Math.max(
			positive(options.maxFileBytes, options.defaultMaxFileBytes),
			headerBound + MIN_RECORD_ROOM_BYTES,
		);
		this.maxLineBytes = Math.min(positive(options.maxLineBytes, DEFAULT_MAX_LINE_BYTES), this.maxFileBytes - headerBound);
		this.maxQueuedLines = positive(options.maxQueuedLines, DEFAULT_MAX_QUEUED_LINES);
		this.maxQueuedBytes = positive(options.maxQueuedBytes, DEFAULT_MAX_QUEUED_BYTES);
		this.closeTimeoutMs = positive(options.closeTimeoutMs, DEFAULT_CLOSE_TIMEOUT_MS);
	}

	get status(): TerminalDiagnosticsLogStatus {
		return this.status_;
	}

	get failure(): TerminalDiagnosticsLogFailure | undefined {
		return this.failure_;
	}

	/**
	 * Queue one already-sanitized body. A factory is used by the terminal
	 * adapter so its sequence number is allocated only after the append is
	 * accepted, exactly as before the shared engine was introduced.
	 */
	append(body: PrivateJsonlBody | (() => PrivateJsonlBody), oversized?: PrivateJsonlOversized): void {
		if (this.closing || this.status_ !== "ok") return;
		this.recordsTotal += 1;
		const accepted = typeof body === "function" ? body() : body;
		this.enqueue(accepted, false, oversized);
	}

	noteSuppressed(count: number): void {
		if (Number.isSafeInteger(count) && count > 0) {
			this.suppressedTotal = Math.min(Number.MAX_SAFE_INTEGER, this.suppressedTotal + count);
		}
	}

	close(): Promise<PrivateRotatingJsonlCloseResult> {
		if (this.closePromise) return this.closePromise;
		this.closing = true;
		// Any accepted record means this run owns (or is about to open) the log,
		// even when the lazy open has not completed yet.
		if (this.recordsTotal > 0 && this.status_ === "ok") {
			try {
				this.enqueue(this.options.closeRecord(this.totals()), true);
			} catch {
				// Control-record construction is contained like body serialization.
			}
		}
		this.kick();
		this.closePromise = this.settle();
		return this.closePromise;
	}

	private totals(): PrivateJsonlTotals {
		return {
			records: this.recordsTotal,
			suppressed: this.suppressedTotal,
			dropped: this.droppedTotal + this.droppedPending,
		};
	}

	private async settle(): Promise<PrivateRotatingJsonlCloseResult> {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const timedOut = new Promise<false>((resolve) => {
			timer = setTimeout(() => resolve(false), this.closeTimeoutMs);
			timer.unref?.();
		});
		const drained = this.idle().then(async () => {
			const handle = this.handle;
			this.handle = undefined;
			if (handle !== undefined) {
				// Delayed write errors can surface only at synchronization: a
				// rejected sync is a persistence failure. The descriptor is still
				// closed, and the failure is reported payload-free.
				let syncFailed = false;
				try {
					await (this.options.syncFile ?? ((owned: FileHandle) => owned.datasync()))(handle);
				} catch {
					syncFailed = true;
				}
				let closeFailed = false;
				try {
					await handle.close();
				} catch {
					closeFailed = true;
				}
				if (syncFailed) await this.fail("sync-failed");
				else if (closeFailed) await this.fail("write-failed");
			}
			return true as const;
		}).catch(() => false as const);
		const settled = await Promise.race([drained, timedOut]);
		if (timer !== undefined) clearTimeout(timer);
		return {
			settled,
			flushed: settled && !this.failedWhileClosing,
			status: this.status_,
			...(this.failure_ === undefined ? {} : { failure: this.failure_ }),
		};
	}

	private async idle(): Promise<void> {
		while (this.running !== undefined) {
			await this.running;
		}
	}

	private time(): string {
		try {
			return new Date(this.now()).toISOString();
		} catch {
			return new Date(0).toISOString();
		}
	}

	/** This run's bounded identity record, repeated at the start of every file it writes. */
	private headerLine(segment: number): string {
		return this.serialize(this.options.header(segment));
	}

	private serialize(body: PrivateJsonlBody): string {
		return `${JSON.stringify({ schema: this.options.schema, time: this.time(), run: this.run, ...body })}\n`;
	}

	private enqueue(body: PrivateJsonlBody, force: boolean, oversized?: PrivateJsonlOversized): void {
		let line: string;
		try {
			line = this.serialize(body);
			if (Buffer.byteLength(line, "utf8") > this.maxLineBytes) {
				const replacement = (oversized ?? this.options.oversized)(body);
				if (replacement === undefined) {
					this.droppedPending += 1;
					return;
				}
				line = this.serialize(replacement);
			}
		} catch {
			return;
		}
		const bytes = Buffer.byteLength(line, "utf8");
		if (!force && (this.queue.length >= this.maxQueuedLines || this.queuedBytes + bytes > this.maxQueuedBytes)) {
			this.droppedPending += 1;
			return;
		}
		this.queue.push(line);
		this.queuedBytes += bytes;
		this.kick();
	}

	private kick(): void {
		if (this.running !== undefined || this.queue.length === 0 || this.status_ !== "ok") return;
		const task = this.drain().finally(() => {
			if (this.running === task) this.running = undefined;
			this.kick();
		});
		this.running = task;
	}

	private async drain(): Promise<void> {
		try {
			while (this.queue.length > 0 && this.status_ === "ok") {
				await this.ensureOpen();
				if (this.droppedPending > 0) {
					const count = this.droppedPending;
					this.droppedPending = 0;
					this.droppedTotal += count;
					await this.writeRecord(this.serialize(this.options.dropped(count)));
				}
				const line = this.queue.shift() as string;
				this.queuedBytes -= Buffer.byteLength(line, "utf8");
				await this.writeRecord(line);
			}
		} catch (error) {
			await this.fail(error instanceof LogFailure ? error.reason : "write-failed");
		}
	}

	private async fail(reason: TerminalDiagnosticsLogFailure): Promise<void> {
		if (this.status_ === "failed") return;
		this.status_ = "failed";
		this.failure_ = reason;
		if (this.closing) this.failedWhileClosing = true;
		this.queue.length = 0;
		this.queuedBytes = 0;
		const handle = this.handle;
		this.handle = undefined;
		if (handle !== undefined) {
			try { await handle.close(); } catch { /* the failure is already recorded */ }
		}
		try {
			this.options.onStatus?.("failed", reason);
		} catch {
			// Status consumers are responsible for their own failures.
		}
	}

	/**
	 * Write one record line, preceded by this run's identity record when the
	 * active file does not carry it yet. Rotation happens first when the pair
	 * would exceed the per-file bound, so every retained file holding this run's
	 * records also holds its identities.
	 */
	private async writeRecord(line: string): Promise<void> {
		const bytes = Buffer.byteLength(line, "utf8");
		let header = this.headerInFile ? undefined : this.headerLine(this.segment);
		const needed = (): number => bytes + (header === undefined ? 0 : Buffer.byteLength(header, "utf8"));
		if (this.activeSize > 0 && this.activeSize + needed() > this.maxFileBytes) {
			await this.rotate();
			header = this.headerLine(this.segment);
		}
		if (header !== undefined) {
			await this.writeRaw(header);
			this.headerInFile = true;
		}
		await this.writeRaw(line);
	}

	private async writeRaw(line: string): Promise<void> {
		const buffer = Buffer.from(line, "utf8");
		const handle = this.handle;
		if (handle === undefined) throw new LogFailure("write-failed");
		let offset = 0;
		try {
			while (offset < buffer.length) {
				const { bytesWritten } = await handle.write(buffer, offset, buffer.length - offset);
				if (bytesWritten <= 0) throw new Error("no progress");
				offset += bytesWritten;
			}
		} catch {
			throw new LogFailure("write-failed");
		}
		this.activeSize += buffer.length;
	}

	private stateDir(): string {
		let dir: string;
		try {
			dir = ensureHostStateDir(this.options.agentDir);
		} catch {
			throw new LogFailure("unsafe-state-dir");
		}
		return dir;
	}

	private async assertPrivateDir(dir: string): Promise<void> {
		if (process.platform === "win32") return;
		let stats: BigIntStats;
		try {
			stats = await lstat(dir, { bigint: true });
		} catch {
			throw new LogFailure("unsafe-state-dir");
		}
		const uid = currentUid();
		if (stats.isSymbolicLink() || !stats.isDirectory()
			|| (uid !== undefined && stats.uid !== BigInt(uid))
			|| (stats.mode & 0o7777n) !== 0o700n) {
			throw new LogFailure("unsafe-state-dir");
		}
	}

	private async ensureOpen(): Promise<void> {
		if (this.handle !== undefined) return;
		if (this.openedThisRun) throw new LogFailure("write-failed");
		const dir = this.stateDir();
		await this.assertPrivateDir(dir);
		const path = join(dir, this.options.filename);
		let existing: BigIntStats | undefined;
		try {
			existing = await lstat(path, { bigint: true });
		} catch (error) {
			if (!isMissing(error)) throw new LogFailure("open-failed");
		}
		if (existing === undefined) {
			if (this.options.reconcileOnOpen === true) await this.reconcileRetention(path);
			await this.createActive(path);
		} else {
			if (!safeFileStats(existing) || !privateFileMode(existing)) throw new LogFailure("unsafe-log-path");
			let handle: FileHandle;
			try {
				handle = await open(path, fsConstants.O_RDWR | fsConstants.O_APPEND
					| (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0));
			} catch {
				throw new LogFailure("open-failed");
			}
			try {
				const stats = await handle.stat({ bigint: true });
				if (!stats.isFile() || stats.dev !== existing.dev || stats.ino !== existing.ino
					|| !safeFileStats(stats) || !privateFileMode(stats)) {
					throw new LogFailure("unsafe-log-path");
				}
				// A pre-existing empty file carries no marker, so it is no evidence
				// that this log owns it; only a file this run created exclusively is
				// written without one.
				if (stats.size === 0n || !(await this.recognizedHead(handle))) {
					throw new LogFailure("unrecognized-log-file");
				}
				const tailRepair = this.options.repairInterruptedTail === true
					? await this.inspectInterruptedTail(handle, stats.size)
					: undefined;
				if (this.options.reconcileOnOpen === true) await this.reconcileRetention(path);
				let activeSize = Number(stats.size);
				if (tailRepair?.kind === "truncate") {
					// Windows append handles lack FILE_WRITE_DATA, which truncation needs.
					let repair: FileHandle;
					try {
						repair = await open(path, fsConstants.O_RDWR
							| (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0));
					} catch {
						throw new LogFailure("open-failed");
					}
					try {
						await this.assertActivePathAndDescriptor(path, repair, stats);
						await repair.truncate(tailRepair.truncateSize);
					} catch (error) {
						throw error instanceof LogFailure ? error : new LogFailure("write-failed");
					} finally {
						try { await repair.close(); } catch { /* the append handle remains authoritative */ }
					}
					activeSize = tailRepair.truncateSize;
				} else if (tailRepair?.kind === "newline" && activeSize < this.maxFileBytes) {
					// A full file rotates unchanged before writeRecord appends anything.
					await this.assertActivePathAndDescriptor(path, handle, stats);
					try {
						const { bytesWritten } = await handle.write(Buffer.from("\n"), 0, 1);
						if (bytesWritten !== 1) throw new Error("no progress");
					} catch {
						throw new LogFailure("write-failed");
					}
					activeSize += 1;
				}
				this.handle = handle;
				this.activeIdentity = { dev: stats.dev, ino: stats.ino };
				this.activeSize = activeSize;
			} catch (error) {
				try { await handle.close(); } catch { /* preserve the refusal */ }
				throw error instanceof LogFailure ? error : new LogFailure("open-failed");
			}
		}
		this.activePath = path;
		this.openedThisRun = true;
		this.headerInFile = false;
		this.segment = 1;
	}

	private async createActive(path: string): Promise<void> {
		let handle: FileHandle;
		try {
			handle = await open(path, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL
				| fsConstants.O_APPEND | (fsConstants.O_NOFOLLOW ?? 0), 0o600);
		} catch {
			throw new LogFailure("open-failed");
		}
		try {
			const stats = await handle.stat({ bigint: true });
			this.handle = handle;
			this.activeIdentity = { dev: stats.dev, ino: stats.ino };
			this.activeSize = 0;
		} catch {
			try { await handle.close(); } catch { /* preserve the failure */ }
			throw new LogFailure("open-failed");
		}
	}

	private async recognizedHead(handle: FileHandle): Promise<boolean> {
		const buffer = Buffer.alloc(HEAD_BYTES);
		try {
			const { bytesRead } = await handle.read(buffer, 0, HEAD_BYTES, 0);
			const prefix = `{"schema":${JSON.stringify(this.options.schema)}`;
			return buffer.subarray(0, bytesRead).toString("utf8").startsWith(prefix);
		} catch {
			return false;
		}
	}

	private async readAt(handle: FileHandle, buffer: Buffer, position: number): Promise<number> {
		let total = 0;
		while (total < buffer.length) {
			const { bytesRead } = await handle.read(buffer, total, buffer.length - total, position + total);
			if (bytesRead <= 0) break;
			total += bytesRead;
		}
		return total;
	}

	/**
	 * Inspect only the bounded tail needed for one writer record. A newline
	 * terminates intact history. Without one, valid JSON is preserved and gets
	 * its missing separator; an invalid unterminated fragment is the only thing
	 * eligible for truncation. If the bound cannot cover that fragment, refuse
	 * rather than guessing at a record boundary.
	 */
	private async inspectInterruptedTail(handle: FileHandle, size: bigint): Promise<InterruptedTailRepair | undefined> {
		if (size <= 0n || size > BigInt(Number.MAX_SAFE_INTEGER)) throw new LogFailure("open-failed");
		const fileSize = Number(size);
		const lastByte = Buffer.allocUnsafe(1);
		if (await this.readAt(handle, lastByte, fileSize - 1) !== 1) throw new LogFailure("open-failed");
		if (lastByte[0] === 0x0a) return undefined;

		// maxLineBytes includes the writer's newline, so one additional byte
		// also lets us see the preceding record boundary for a maximal tail.
		const tailBound = this.maxLineBytes === Number.MAX_SAFE_INTEGER
			? Number.MAX_SAFE_INTEGER
			: this.maxLineBytes + 1;
		const windowBytes = Math.min(fileSize, tailBound);
		const windowStart = fileSize - windowBytes;
		const buffer = Buffer.allocUnsafe(windowBytes);
		if (await this.readAt(handle, buffer, windowStart) !== windowBytes) {
			throw new LogFailure("open-failed");
		}
		const lastNewline = buffer.lastIndexOf(0x0a);
		let fragmentStart: number;
		let fragment: Buffer;
		if (lastNewline < 0) {
			if (windowStart !== 0) throw new LogFailure("open-failed");
			fragmentStart = 0;
			fragment = buffer;
		} else {
			fragmentStart = windowStart + lastNewline + 1;
			fragment = buffer.subarray(lastNewline + 1);
		}

		let text: string;
		try {
			text = new TextDecoder("utf-8", { fatal: true }).decode(fragment);
		} catch {
			return { kind: "truncate", truncateSize: fragmentStart };
		}
		try {
			JSON.parse(text);
			return { kind: "newline" };
		} catch {
			return { kind: "truncate", truncateSize: fragmentStart };
		}
	}

	/** The path and the already verified descriptor must still be the same file. */
	private async assertActivePathAndDescriptor(path: string, handle: FileHandle, initial: BigIntStats): Promise<void> {
		let pathStats: BigIntStats;
		let descriptorStats: BigIntStats;
		try {
			pathStats = await lstat(path, { bigint: true });
			descriptorStats = await handle.stat({ bigint: true });
		} catch {
			throw new LogFailure("unsafe-log-path");
		}
		if (!safeFileStats(pathStats) || !privateFileMode(pathStats)
			|| !safeFileStats(descriptorStats) || !privateFileMode(descriptorStats)
			|| pathStats.dev !== initial.dev || pathStats.ino !== initial.ino
			|| descriptorStats.dev !== initial.dev || descriptorStats.ino !== initial.ino
			|| pathStats.dev !== descriptorStats.dev || pathStats.ino !== descriptorStats.ino) {
			throw new LogFailure("unsafe-log-path");
		}
		if (pathStats.size !== descriptorStats.size || descriptorStats.size !== initial.size) {
			throw new LogFailure("unrecognized-log-file");
		}
	}

	/** True when `path` is absent; throws unless it is a recognized log file of ours. */
	private async verifyRotationSlot(path: string): Promise<boolean> {
		let stats: BigIntStats;
		try {
			stats = await lstat(path, { bigint: true });
		} catch (error) {
			if (isMissing(error)) return true;
			throw new LogFailure("rotate-failed");
		}
		if (!safeFileStats(stats) || stats.size === 0n) throw new LogFailure("unrecognized-log-file");
		if (!privateFileMode(stats)) throw new LogFailure("unsafe-log-path");
		let handle: FileHandle;
		try {
			handle = await open(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0));
		} catch {
			throw new LogFailure("rotate-failed");
		}
		try {
			const opened = await handle.stat({ bigint: true });
			if (!opened.isFile() || opened.dev !== stats.dev || opened.ino !== stats.ino
				|| !(await this.recognizedHead(handle))) {
				throw new LogFailure("unrecognized-log-file");
			}
			if (!privateFileMode(opened)) throw new LogFailure("unsafe-log-path");
		} finally {
			try { await handle.close(); } catch { /* inspection only */ }
		}
		return false;
	}

	/**
	 * Enumerate actual canonical numbered files rather than iterating to the
	 * configured retention count. The terminal adapter ignores excess slots,
	 * preserving its original three-file behavior; application logs opt into
	 * pruning them so reducing retention on restart is safe and bounded.
	 */
	private async numberedSegments(activePath: string, includeExcess: boolean): Promise<NumberedSegment[]> {
		const dir = dirname(activePath);
		let names: string[];
		try {
			names = await readdir(dir);
		} catch {
			throw new LogFailure("rotate-failed");
		}
		const prefix = `${this.options.filename}.`;
		const foldedPrefix = process.platform === "win32" ? prefix.toLowerCase() : prefix;
		const segments: NumberedSegment[] = [];
		for (const name of names) {
			const foldedName = process.platform === "win32" ? name.toLowerCase() : name;
			if (!foldedName.startsWith(foldedPrefix)) continue;
			const suffix = name.slice(prefix.length);
			if (!/^[1-9][0-9]*$/.test(suffix)) continue;
			const index = Number(suffix);
			if (!Number.isSafeInteger(index)) {
				if (includeExcess) throw new LogFailure("unrecognized-log-file");
				continue;
			}
			if (!includeExcess && index >= this.retainedFiles) continue;
			segments.push({ path: join(dir, name), index });
		}
		segments.sort((left, right) => left.index === right.index ? 0 : left.index < right.index ? 1 : -1);
		return segments;
	}

	/** Validate every actual slot before removing owned excess files on open. */
	private async reconcileRetention(activePath: string): Promise<void> {
		const candidates = await this.numberedSegments(activePath, true);
		const present: NumberedSegment[] = [];
		for (const candidate of candidates) {
			if (!await this.verifyRotationSlot(candidate.path)) present.push(candidate);
		}
		for (const segment of present) {
			if (segment.index < this.retainedFiles) continue;
			try {
				await unlink(segment.path);
			} catch {
				throw new LogFailure("rotate-failed");
			}
		}
	}

	private async rotate(): Promise<void> {
		const path = this.activePath;
		const identity = this.activeIdentity;
		const handle = this.handle;
		if (path === undefined || identity === undefined || handle === undefined) throw new LogFailure("rotate-failed");
		this.handle = undefined;
		// The outgoing file becomes the oldest retained segment: synchronize it
		// before its descriptor closes, so a delayed write error is detected
		// before any path changes.
		let syncFailed = false;
		try {
			await (this.options.syncFile ?? ((owned: FileHandle) => owned.datasync()))(handle);
		} catch {
			syncFailed = true;
		}
		let closeFailed = false;
		try {
			await handle.close();
		} catch {
			closeFailed = true;
		}
		if (syncFailed) throw new LogFailure("sync-failed");
		if (closeFailed) throw new LogFailure("rotate-failed");

		// Check every actual slot before mutating any of them. In particular, an
		// unknown application segment is never removed or moved, and terminal
		// files are outside this filename's enumeration entirely.
		const candidates = await this.numberedSegments(path, this.options.pruneExcessOnRotation === true);
		const segments: NumberedSegment[] = [];
		for (const candidate of candidates) {
			if (!await this.verifyRotationSlot(candidate.path)) segments.push(candidate);
		}
		let active: BigIntStats;
		try {
			active = await lstat(path, { bigint: true });
		} catch {
			throw new LogFailure("unsafe-log-path");
		}
		if (!safeFileStats(active) || !privateFileMode(active) || active.dev !== identity.dev || active.ino !== identity.ino) {
			throw new LogFailure("unsafe-log-path");
		}
		const lastNumbered = this.retainedFiles - 1;
		const destinations: string[] = [];
		for (const segment of segments) {
			if (segment.index < lastNumbered) destinations.push(`${path}.${segment.index + 1}`);
		}
		if (this.retainedFiles > 1) destinations.push(`${path}.1`);
		// A destination that is itself a planned source is vacated by the
		// descending mutations below. Every other destination must be absent;
		// checking it also catches case-variant names on case-insensitive
		// filesystems that the readdir filter did not enumerate.
		const sourcePaths = new Set(segments.map((segment) =>
			process.platform === "win32" ? segment.path.toLowerCase() : segment.path,
		));
		for (const destination of destinations) {
			const key = process.platform === "win32" ? destination.toLowerCase() : destination;
			if (sourcePaths.has(key)) continue;
			if (!await this.verifyRotationSlot(destination)) {
				throw new LogFailure("unrecognized-log-file");
			}
		}
		try {
			for (const segment of segments) {
				if (segment.index >= lastNumbered) {
					await unlink(segment.path);
				} else {
					await rename(segment.path, `${path}.${segment.index + 1}`);
				}
			}
			if (this.retainedFiles === 1) await unlink(path);
			else await rename(path, `${path}.1`);
		} catch {
			throw new LogFailure("rotate-failed");
		}
		await this.createActive(path);
		this.headerInFile = false;
		this.segment += 1;
	}
}
