/**
 * Private, bounded, rotated persistence for session-host terminal diagnostics
 * (#428).
 *
 * Location: `<agentDir>/session-host/terminal-diagnostics.jsonl`, under the
 * canonical native Pi agent directory (`PI_CODING_AGENT_DIR`, otherwise
 * `~/.pi/agent`) — the same private state directory as the sidebar roster.
 * Retention is exactly three files: the active file plus `.1` and `.2`, each
 * at most 5 MiB (15 MiB total). Before a line would push the active file past
 * its bound, `.2` is removed, `.1` becomes `.2`, and the active file becomes
 * `.1`.
 *
 * Fail-closed ownership rules:
 *
 * - Nothing is created until the first diagnostic of a run is recorded.
 * - The state directory must be a real directory (never a symlink) and, on
 *   POSIX, owned by the current user with mode 0700.
 * - Every log file must be a regular, single-link file owned by the current
 *   user and opened without following symlinks; the opened descriptor is
 *   rechecked against the inspected identity. New files are created
 *   exclusively with mode 0600. On POSIX an existing active or rotation file
 *   with any group/other permission bit is refused (`unsafe-log-path`) and
 *   left untouched: its mode is never changed, so new private records are
 *   never added to an overly accessible file. Windows relies on the OS ACLs
 *   of the agent directory; no custom ACL is applied.
 * - A rotation slot (`.1`/`.2`) or an existing active file is only moved,
 *   removed, or appended to when its first line carries this log's schema
 *   marker. Anything else, including a pre-existing empty file, is an unknown
 *   file: it is left untouched and persistence stops with a visible,
 *   payload-free failure. Nothing is ever truncated.
 * - Writes are serialized through one bounded in-memory queue; overflow is
 *   counted and recorded as a `dropped` line rather than growing memory.
 *   `close()` drains, syncs, and closes within a bounded wait and reports
 *   whether owned IO actually settled.
 *
 * Records never contain raw terminal bytes, conversation or tool text,
 * credentials, environment values, or arbitrary logger arguments: only the
 * bounded structures produced by `terminal-diagnostics.ts` plus run identity.
 * No data is transmitted anywhere; there is no polling, daemon, or setting.
 *
 * The filesystem engine is shared with the application log writer below; this
 * module retains the terminal diagnostics schema and public API.
 */

import { readFileSync } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { join } from "node:path";

import { PrivateRotatingJsonlWriter } from "./private-rotating-jsonl-writer";
import { DEFAULT_LOGGING } from "./application-settings";
import type {
	TerminalDiagnosticRecord,
	TerminalDiagnosticsLogFailure,
	TerminalDiagnosticsLogStatus,
} from "./terminal-diagnostics";

/** File name of the active log inside `<agentDir>/session-host/`. */
export const TERMINAL_DIAGNOSTICS_FILENAME = "terminal-diagnostics.jsonl";
/** Schema marker that must lead every line (and so every file's first line). */
export const TERMINAL_DIAGNOSTICS_SCHEMA = "pi-review-gate.session-host.terminal-diagnostics.v1";
/** Per-file bound: 5 MiB. */
export const TERMINAL_DIAGNOSTICS_MAX_FILE_BYTES = 5 * 1024 * 1024;
/** Active file plus `.1` and `.2`. */
export const TERMINAL_DIAGNOSTICS_RETAINED_FILES = 3;

const MAX_IDENTITY_FIELD_CHARS = 64;
const MAX_INSTANCE_ID_CHARS = 128;

/** Build/runtime/dependency identity, each field present only when actually known. */
export interface TerminalDiagnosticsIdentity {
	readonly packageName?: string;
	readonly packageVersion?: string;
	readonly node?: string;
	readonly platform?: string;
	readonly arch?: string;
	readonly piVersion?: string;
	readonly xtermHeadless?: string;
	readonly xtermAddonUnicode11?: string;
	readonly piTui?: string;
}

export interface TerminalDiagnosticsLogOptions {
	/** Canonical native Pi agent directory. */
	readonly agentDir: string;
	readonly identity?: TerminalDiagnosticsIdentity;
	/** Persistence transitions (`failed` is permanent for this run). */
	readonly onStatus?: (status: TerminalDiagnosticsLogStatus, failure?: TerminalDiagnosticsLogFailure) => void;
	/** Test seams: per-file bound and queue/line limits. */
	readonly maxFileBytes?: number;
	readonly maxLineBytes?: number;
	readonly maxQueuedLines?: number;
	readonly maxQueuedBytes?: number;
	readonly closeTimeoutMs?: number;
	readonly now?: () => number;
	/** Test seam for the final data synchronization (default `handle.datasync()`). */
	readonly syncFile?: (handle: FileHandle) => Promise<void>;
}

/** Truthful settlement outcome of `close()`. */
export interface TerminalDiagnosticsLogCloseResult {
	/** Owned IO drained and the descriptor closed within the bounded wait. */
	readonly settled: boolean;
	/**
	 * False when any persistence failure is observed after close was requested:
	 * a write, open, or rotation still pending at close, the final data
	 * synchronization, or the descriptor close (trivially true when nothing
	 * remained to flush). Such a failure can no longer be shown in the host UI,
	 * so it is a cleanup failure and never reported as success. A failure seen
	 * before close was already shown as the visible warning.
	 */
	readonly flushed: boolean;
	/** Final persistence state for this run. */
	readonly status: TerminalDiagnosticsLogStatus;
	readonly failure?: TerminalDiagnosticsLogFailure;
}

/** Minimal surface Main depends on (injectable for focused tests). */
export interface TerminalDiagnosticsLogLike {
	readonly status: TerminalDiagnosticsLogStatus;
	readonly failure?: TerminalDiagnosticsLogFailure;
	appendDiagnostic(instanceId: string, record: TerminalDiagnosticRecord): void;
	noteSuppressed(count: number): void;
	close(): Promise<TerminalDiagnosticsLogCloseResult>;
}

function boundedField(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const safe = value.replace(/[^\x20-\x7e]/g, "").slice(0, MAX_IDENTITY_FIELD_CHARS);
	return safe.length > 0 ? safe : undefined;
}

function readPackageField(path: string, field: "name" | "version"): string | undefined {
	try {
		const text = readFileSync(path, { encoding: "utf8" });
		if (text.length > 256 * 1024) return undefined;
		const parsed = JSON.parse(text) as Record<string, unknown>;
		return boundedField(parsed[field]);
	} catch {
		return undefined;
	}
}

function dependencyVersion(name: string): string | undefined {
	try {
		return readPackageField(require.resolve(`${name}/package.json`), "version");
	} catch {
		return undefined;
	}
}

/**
 * Collect only identities that are actually available: this package's
 * manifest, Node/platform, the resolved Pi version, and the pinned terminal
 * dependency manifests. Missing values are omitted, never guessed.
 */
export function collectTerminalDiagnosticsIdentity(options: {
	readonly packageRoot?: string;
	readonly piVersion?: string;
}): TerminalDiagnosticsIdentity {
	const manifest = typeof options.packageRoot === "string" ? join(options.packageRoot, "package.json") : undefined;
	const entries: [keyof TerminalDiagnosticsIdentity, string | undefined][] = [
		["packageName", manifest === undefined ? undefined : readPackageField(manifest, "name")],
		["packageVersion", manifest === undefined ? undefined : readPackageField(manifest, "version")],
		["node", boundedField(process.versions?.node)],
		["platform", boundedField(process.platform)],
		["arch", boundedField(process.arch)],
		["piVersion", boundedField(options.piVersion)],
		["xtermHeadless", dependencyVersion("@xterm/headless")],
		["xtermAddonUnicode11", dependencyVersion("@xterm/addon-unicode11")],
		["piTui", dependencyVersion("pi-session-host-tui")],
	];
	const identity: Record<string, string> = {};
	for (const [key, value] of entries) if (value !== undefined) identity[key] = value;
	return identity as TerminalDiagnosticsIdentity;
}

/** Terminal-diagnostics adapter over the shared private rotating writer. */
export class TerminalDiagnosticsLog implements TerminalDiagnosticsLogLike {
	private readonly writer: PrivateRotatingJsonlWriter;
	private seq = 0;

	constructor(options: TerminalDiagnosticsLogOptions) {
		this.writer = new PrivateRotatingJsonlWriter({
			agentDir: options.agentDir,
			filename: TERMINAL_DIAGNOSTICS_FILENAME,
			schema: TERMINAL_DIAGNOSTICS_SCHEMA,
			maxFileBytes: options.maxFileBytes,
			defaultMaxFileBytes: TERMINAL_DIAGNOSTICS_MAX_FILE_BYTES,
			retainedFiles: TERMINAL_DIAGNOSTICS_RETAINED_FILES,
			defaultRetainedFiles: TERMINAL_DIAGNOSTICS_RETAINED_FILES,
			maxLineBytes: options.maxLineBytes,
			maxQueuedLines: options.maxQueuedLines,
			maxQueuedBytes: options.maxQueuedBytes,
			closeTimeoutMs: options.closeTimeoutMs,
			now: options.now,
			syncFile: options.syncFile,
			onStatus: options.onStatus,
			header: (segment) => ({ kind: "host-run", segment, identity: options.identity ?? {} }),
			dropped: (count) => ({ kind: "dropped", count, reason: "writer-backlog" }),
			closeRecord: (totals) => ({
				kind: "host-run-end",
				totals: { records: totals.records, suppressed: totals.suppressed, dropped: totals.dropped },
			}),
			// The close control record has no originating diagnostic. The
			// per-append callback below retains the original diagnostic fields.
			oversized: () => ({ kind: "diagnostic-omitted", reason: "record-too-large" }),
		});
	}

	get status(): TerminalDiagnosticsLogStatus {
		return this.writer.status;
	}

	get failure(): TerminalDiagnosticsLogFailure | undefined {
		return this.writer.failure;
	}

	/** Lexical active log path for one agent directory (diagnostics/tests). */
	static pathFor(agentDir: string): string {
		return join(agentDir, "session-host", TERMINAL_DIAGNOSTICS_FILENAME);
	}

	appendDiagnostic(instanceId: string, record: TerminalDiagnosticRecord): void {
		this.writer.append(() => {
			const body: Record<string, unknown> = {
				kind: "diagnostic",
				instance: typeof instanceId === "string"
					? instanceId.replace(/[^A-Za-z0-9_.:-]/g, "").slice(0, MAX_INSTANCE_ID_CHARS)
					: "unknown",
				...record,
			};
			if (body.kind === "diagnostic") body.seq = ++this.seq;
			return body;
		}, () => ({
			kind: "diagnostic-omitted",
			reason: "record-too-large",
			...(record === undefined ? {} : { level: record.level, messageId: record.messageId }),
		}));
	}

	noteSuppressed(count: number): void {
		this.writer.noteSuppressed(count);
	}

	close(): Promise<TerminalDiagnosticsLogCloseResult> {
		return this.writer.close();
	}
}

/** File name of the active application log inside `<agentDir>/session-host/`. */
export const APPLICATION_LOG_FILENAME = "application.jsonl";
/** Schema marker for operational application lifecycle records. */
export const APPLICATION_LOG_SCHEMA = "pi-review-gate.session-host.application.v1";
/** Per-file bound: 10 MiB. */
export const APPLICATION_LOG_MAX_FILE_BYTES = DEFAULT_LOGGING.fileMiB * 1024 * 1024;
/** Active file plus up to four numbered segments (50 MiB total). */
export const APPLICATION_LOG_RETAINED_FILES = DEFAULT_LOGGING.files;

export interface ApplicationLogWriterOptions {
	/** Canonical native Pi agent directory. */
	readonly agentDir: string;
	/** Per-file bound; defaults to 10 MiB. */
	readonly maxFileBytes?: number;
	/** Total files retained, including the active file; defaults to five. */
	readonly retainedFiles?: number;
	/** Persistence transitions use the same payload-free statuses as terminal logs. */
	readonly onStatus?: (status: TerminalDiagnosticsLogStatus, failure?: TerminalDiagnosticsLogFailure) => void;
	/** Focused test seams; production callers need none of these. */
	readonly maxLineBytes?: number;
	readonly maxQueuedLines?: number;
	readonly maxQueuedBytes?: number;
	readonly closeTimeoutMs?: number;
	readonly now?: () => number;
	readonly syncFile?: (handle: FileHandle) => Promise<void>;
}

/** The application writer has the same truthful close result as terminal logs. */
export type ApplicationLogWriterCloseResult = TerminalDiagnosticsLogCloseResult;

/**
 * Private operational-event JSONL adapter. Callers supply already-sanitized
 * event/level metadata; this adapter adds only the common schema, time, run,
 * and segment/control accounting. It does not add a second identity document
 * or inspect event payloads.
 */
export class ApplicationLogWriter {
	private readonly writer: PrivateRotatingJsonlWriter;

	constructor(options: ApplicationLogWriterOptions) {
		this.writer = new PrivateRotatingJsonlWriter({
			agentDir: options.agentDir,
			filename: APPLICATION_LOG_FILENAME,
			schema: APPLICATION_LOG_SCHEMA,
			maxFileBytes: options.maxFileBytes,
			defaultMaxFileBytes: APPLICATION_LOG_MAX_FILE_BYTES,
			retainedFiles: options.retainedFiles,
			defaultRetainedFiles: APPLICATION_LOG_RETAINED_FILES,
			maxLineBytes: options.maxLineBytes,
			maxQueuedLines: options.maxQueuedLines,
			maxQueuedBytes: options.maxQueuedBytes,
			closeTimeoutMs: options.closeTimeoutMs,
			now: options.now,
			syncFile: options.syncFile,
			onStatus: options.onStatus,
			reconcileOnOpen: true,
			pruneExcessOnRotation: true,
			// Only application logs repair an interrupted final record.
			repairInterruptedTail: true,
			header: (segment) => ({ event: "host-run", level: "info", segment }),
			dropped: (count) => ({ event: "dropped", level: "warn", count, reason: "writer-backlog" }),
			closeRecord: (totals) => ({
				event: "host-run-end",
				level: "info",
				totals: { records: totals.records, suppressed: totals.suppressed, dropped: totals.dropped },
			}),
			// Preserve a bounded event identity without retaining the oversized payload.
			oversized: (body) => ({
				event: "event-omitted",
				level: "warn",
				reason: "record-too-large",
				...(typeof body.event === "string" ? { omittedEvent: body.event.slice(0, 64) } : {}),
			}),
		});
	}

	get status(): TerminalDiagnosticsLogStatus {
		return this.writer.status;
	}

	get failure(): TerminalDiagnosticsLogFailure | undefined {
		return this.writer.failure;
	}

	/** Lexical active application log path for one agent directory. */
	static pathFor(agentDir: string): string {
		return join(agentDir, "session-host", APPLICATION_LOG_FILENAME);
	}

	/** Queue one caller-sanitized operational event without inspecting it. */
	appendEvent(body: Readonly<Record<string, unknown>>): void {
		this.writer.append(body);
	}

	close(): Promise<ApplicationLogWriterCloseResult> {
		return this.writer.close();
	}
}
