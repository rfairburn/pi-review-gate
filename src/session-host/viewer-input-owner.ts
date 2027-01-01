import { Buffer } from "node:buffer";
import {
	isNativeCliBackend,
	type SessionBackend,
} from "./session-backend";
import {
	isValidNativeSessionId,
	type SessionHostBootstrap,
	type SessionHostNativeSession,
} from "./protocol";
import {
	mintNativeViewerScopeToken,
	mintNativeViewerStartupScopeToken,
	mintNativeViewerNativeCliScopeToken,
	verifyNativeViewerScopeToken,
	verifyNativeViewerNativeCliScopeToken,
	NATIVE_INPUT_VIEWER_MAX_PAYLOAD_BYTES,
	type NativeViewerScopeFacts,
	type NativeViewerStartupScopeFacts,
	type NativeViewerNativeCliScopeFacts,
} from "./native-input-origin";
import type { TerminalInputModes } from "./terminal-surface";
import type { NativeClipboardEvent } from "./native-clipboard";
import type {
	NativeCliClipboardEvent,
	NativeViewerAnyInputSource,
	NativeViewerClipboardReceipt,
	NativeViewerClipboardSink,
	NativeViewerInputRefusal,
	NativeViewerInputRequest,
	NativeViewerInputSource,
	NativeViewerNativeCliClipboardReceipt,
	NativeViewerNativeCliInputSource,
	NativeViewerStartupInputSource,
	SessionViewerState,
	SessionViewerUpdate,
	SessionViewerUpdateResult,
	ViewerOpenOptions,
} from "./instances";

/**
 * The row facts needed to describe a viewer scope. The instance manager remains
 * the owner of the actual row; this structural view only lets the viewer owner
 * make decisions without taking over row lifetime or PTY ownership.
 */
export interface ViewerInputOwnerRow {
	readonly id: string;
	readonly backend?: SessionBackend;
	readonly nativeSession: SessionHostNativeSession | null;
	readonly lastNativeSession?: SessionHostNativeSession;
	readonly registration?: ViewerInputOwnerRegistration;
	readonly registrationReleased: boolean;
	/** True while the row's child was spawned and has not been observed to exit. */
	readonly processLive: boolean;
	readonly lifecycle: "starting" | "alive" | "exited" | "error";
	readonly stopAdmissionClosed: boolean;
	readonly startupInputOpen: boolean;
	readonly knownNativeSessionId?: string;
	readonly nativeCliIncarnation?: Buffer;
	readonly surface?: unknown;
	readonly cols: number;
	readonly rows: number;
	readonly geometryRevision: number;
}

/** The registration facts used by the two Pi scope families. */
export interface ViewerInputOwnerRegistration {
	readonly bootstrap: SessionHostBootstrap;
}

/** Internal viewer record: display facts plus immutable host-local bindings. */
export interface ViewerInputOwnerRecord {
	id: string;
	sessionId: string | undefined;
	cols: number | undefined;
	rows: number | undefined;
	revision: number;
	/** Immutable host-run identity; local-only and never published as state. */
	hostRunId?: string;
	/** Immutable copy destination; required for a Pi viewer input scope. */
	nativeClipboardSink?: NativeViewerClipboardSink;
}

/** Owner-private routing convention for the last accepted input on a row. */
export type HostCopyController =
	| { readonly kind: "local"; readonly ordinal: number }
	| {
		readonly kind: "viewer";
		readonly viewerId: string;
		readonly sourceToken: string;
		readonly ordinal: number;
		readonly scope: "native-cli" | "conversation" | "startup";
	};

/** The viewer branch of {@linkcode HostCopyController}. */
export type HostCopyViewerController = Extract<HostCopyController, { readonly kind: "viewer" }>;

/** Manager callbacks that remain outside the viewer decision owner. */
export interface ViewerInputOwnerHooks {
	readonly canOpen: () => boolean;
	readonly isDisposed: () => boolean;
	readonly isViewableRow: (sessionId: string) => boolean;
	readonly recomputeGeometry: (sessionId: string) => void;
}

/** Current manager facts supplied for one input-scope resolution. */
export interface ViewerInputOwnerResolutionContext<T extends ViewerInputOwnerRow> {
	readonly getRow: (sessionId: string) => T | undefined;
	readonly isDisposed: () => boolean;
	readonly isStopping: () => boolean;
}

export type ViewerInputScopeResult<T extends ViewerInputOwnerRow> =
	| {
		readonly ok: true;
		readonly viewer: ViewerInputOwnerRecord;
		readonly record: T;
		readonly source: NativeViewerAnyInputSource;
	}
	| { readonly ok: false; readonly reason: NativeViewerInputRefusal };

/** One eligible copy recipient and the receipt frozen for that recipient. */
export interface ViewerClipboardRecipient<R> {
	readonly sink: NativeViewerClipboardSink;
	readonly receipt: R;
}

const NATIVE_CLI_INPUT_PHASE = "native-cli" as const;
const VIEWER_FACT_FIELD = /^[\x21-\x7e]{1,128}$/;
const VIEWER_MOUSE_TRACKING_MODES = new Set<string>(["none", "x10", "vt200", "drag", "any"]);
const VIEWER_MOUSE_ENCODINGS = new Set<string>(["default", "sgr", "sgr-pixels"]);
const VIEWER_INPUT_MODE_KEYS = ["kittyFlags", "applicationCursorKeys", "applicationKeypad",
	"bracketedPaste", "mouseTracking", "modifyOtherKeys", "mouseEncoding"] as const;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
	const own = Object.keys(value);
	return own.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function isOrdinal(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isBoundedFactField(value: unknown): boolean {
	return typeof value === "string" && VIEWER_FACT_FIELD.test(value);
}

function isModifyOtherKeysLevel(value: unknown): boolean {
	return typeof value === "number" && (value === 0 || value === 1 || value === 2);
}

function validateDimension(value: number, label: string): void {
	if (!Number.isSafeInteger(value) || value < 1 || value > 1000) {
		throw new Error(`session-host: viewer ${label} must be a safe integer between 1 and 1000, got ${value}`);
	}
}

function viewerState(viewer: ViewerInputOwnerRecord): SessionViewerState {
	return {
		viewerId: viewer.id,
		sessionId: viewer.sessionId,
		cols: viewer.cols,
		rows: viewer.rows,
		revision: viewer.revision,
	};
}

/** Shape check for an expected conversation source handed back by a caller. */
function isViewerInputSource(value: unknown): value is NativeViewerInputSource {
	if (!isPlainRecord(value)
		|| !hasExactKeys(value, [
			"hostRunId", "viewerId", "viewerRevision", "rowId", "nativeSession", "geometry",
			"registrationIdentity", "registrationGeneration", "sourceToken",
		])) {
		return false;
	}
	if (!isBoundedFactField(value.hostRunId)
		|| !isBoundedFactField(value.sourceToken)
		|| !isBoundedFactField(value.rowId)
		|| !isBoundedFactField(value.registrationIdentity)
		|| !isBoundedFactField(value.registrationGeneration)
		|| !isOrdinal(value.viewerRevision)) {
		return false;
	}
	const native = value.nativeSession;
	const geometry = value.geometry;
	if (!isPlainRecord(native) || !hasExactKeys(native, ["sessionId", "epoch"])
		|| !isValidNativeSessionId(native.sessionId)
		|| typeof native.epoch !== "number" || !Number.isSafeInteger(native.epoch) || native.epoch < 1) {
		return false;
	}
	return isViewerInputGeometry(geometry);
}

function isViewerInputGeometry(geometry: unknown): boolean {
	return isPlainRecord(geometry) && hasExactKeys(geometry, ["cols", "rows", "revision"])
		&& typeof geometry.cols === "number" && Number.isSafeInteger(geometry.cols)
		&& geometry.cols >= 1 && geometry.cols <= 1000
		&& typeof geometry.rows === "number" && Number.isSafeInteger(geometry.rows)
		&& geometry.rows >= 1 && geometry.rows <= 1000
		&& isOrdinal(geometry.revision);
}

/** Closed shape check for a startup source: no fabricated conversation tuple. */
function isViewerStartupInputSource(value: unknown): value is NativeViewerStartupInputSource {
	if (!isPlainRecord(value)
		|| !hasExactKeys(value, [
			"hostRunId", "viewerId", "viewerRevision", "rowId", "phase", "geometry",
			"registrationIdentity", "registrationGeneration", "sourceToken",
		])) {
		return false;
	}
	return value.phase === "startup"
		&& isBoundedFactField(value.hostRunId)
		&& isBoundedFactField(value.sourceToken)
		&& isBoundedFactField(value.rowId)
		&& isBoundedFactField(value.registrationIdentity)
		&& isBoundedFactField(value.registrationGeneration)
		&& isOrdinal(value.viewerRevision)
		&& isViewerInputGeometry(value.geometry);
}

/** Variant-aware shape check for an expected input source handed back by a caller. */
function isAnyViewerInputSource(value: unknown): value is NativeViewerAnyInputSource {
	if (isPlainRecord(value) && Object.hasOwn(value, "phase")) {
		return value.phase === NATIVE_CLI_INPUT_PHASE
			? isViewerNativeCliInputSource(value)
			: isViewerStartupInputSource(value);
	}
	return isViewerInputSource(value);
}

/** Closed shape check for a hosted native CLI source. */
function isViewerNativeCliInputSource(value: unknown): value is NativeViewerNativeCliInputSource {
	if (!isPlainRecord(value)
		|| !hasExactKeys(value, [
			"hostRunId", "viewerId", "viewerRevision", "rowId", "phase", "backend", "geometry", "sourceToken",
		])) {
		return false;
	}
	return value.phase === NATIVE_CLI_INPUT_PHASE
		&& isNativeCliBackend(value.backend)
		&& isBoundedFactField(value.hostRunId)
		&& isBoundedFactField(value.sourceToken)
		&& isBoundedFactField(value.rowId)
		&& isOrdinal(value.viewerRevision)
		&& isViewerInputGeometry(value.geometry);
}

/** True for the startup variant of an input-path source. */
export function isNativeViewerStartupInputSource(
	source: NativeViewerAnyInputSource,
): source is NativeViewerStartupInputSource {
	return (source as { readonly phase?: unknown }).phase === "startup";
}

/** True for the hosted native CLI variant of an input-path source. */
export function isNativeViewerNativeCliInputSource(
	source: NativeViewerAnyInputSource,
): source is NativeViewerNativeCliInputSource {
	return (source as { readonly phase?: unknown }).phase === NATIVE_CLI_INPUT_PHASE;
}

/** True only for the hosted provider variant of a viewer copy receipt. */
export function isNativeViewerNativeCliClipboardReceipt(
	receipt: NativeViewerClipboardReceipt | NativeViewerNativeCliClipboardReceipt,
): receipt is NativeViewerNativeCliClipboardReceipt {
	return (receipt.source as { readonly phase?: unknown }).phase === NATIVE_CLI_INPUT_PHASE;
}

type InputSourceVariant = "startup" | "native-cli" | "conversation";

function sourceVariant(source: NativeViewerAnyInputSource): InputSourceVariant {
	if (isNativeViewerStartupInputSource(source)) return "startup";
	return isNativeViewerNativeCliInputSource(source) ? "native-cli" : "conversation";
}

/** Variant-aware exact equality, including the token commitment. */
export function sameAnyViewerInputSource(
	left: NativeViewerAnyInputSource,
	right: NativeViewerAnyInputSource,
): boolean {
	const variant = sourceVariant(left);
	if (variant !== sourceVariant(right)) return false;
	if (variant === "native-cli") {
		const a = left as NativeViewerNativeCliInputSource;
		const b = right as NativeViewerNativeCliInputSource;
		return a.hostRunId === b.hostRunId
			&& a.viewerId === b.viewerId
			&& a.viewerRevision === b.viewerRevision
			&& a.rowId === b.rowId
			&& a.backend === b.backend
			&& a.geometry.cols === b.geometry.cols
			&& a.geometry.rows === b.geometry.rows
			&& a.geometry.revision === b.geometry.revision
			&& a.sourceToken === b.sourceToken;
	}
	if (variant === "startup") {
		const a = left as NativeViewerStartupInputSource;
		const b = right as NativeViewerStartupInputSource;
		return a.hostRunId === b.hostRunId
			&& a.viewerId === b.viewerId
			&& a.viewerRevision === b.viewerRevision
			&& a.rowId === b.rowId
			&& a.geometry.cols === b.geometry.cols
			&& a.geometry.rows === b.geometry.rows
			&& a.geometry.revision === b.geometry.revision
			&& a.registrationIdentity === b.registrationIdentity
			&& a.registrationGeneration === b.registrationGeneration
			&& a.sourceToken === b.sourceToken;
	}
	return sameViewerInputSource(left as NativeViewerInputSource, right as NativeViewerInputSource);
}

function sameViewerInputSource(left: NativeViewerInputSource, right: NativeViewerInputSource): boolean {
	return left.hostRunId === right.hostRunId
		&& left.viewerId === right.viewerId
		&& left.viewerRevision === right.viewerRevision
		&& left.rowId === right.rowId
		&& left.nativeSession.sessionId === right.nativeSession.sessionId
		&& left.nativeSession.epoch === right.nativeSession.epoch
		&& left.geometry.cols === right.geometry.cols
		&& left.geometry.rows === right.geometry.rows
		&& left.geometry.revision === right.geometry.revision
		&& left.registrationIdentity === right.registrationIdentity
		&& left.registrationGeneration === right.registrationGeneration
		&& left.sourceToken === right.sourceToken;
}

/** Shape check for the input modes a caller observed (an observation, never authority). */
export function isViewerInputModes(value: unknown): value is TerminalInputModes {
	if (!isPlainRecord(value) || !hasExactKeys(value, VIEWER_INPUT_MODE_KEYS)) return false;
	if (!isOrdinal(value.kittyFlags) || value.kittyFlags > 7) return false;
	for (const key of ["applicationCursorKeys", "applicationKeypad", "bracketedPaste"] as const) {
		if (typeof value[key] !== "boolean") return false;
	}
	if (typeof value.mouseTracking !== "string" || !VIEWER_MOUSE_TRACKING_MODES.has(value.mouseTracking)) return false;
	if (!isModifyOtherKeysLevel(value.modifyOtherKeys)) return false;
	return typeof value.mouseEncoding === "string" && VIEWER_MOUSE_ENCODINGS.has(value.mouseEncoding);
}

export function sameViewerInputModes(left: TerminalInputModes, right: TerminalInputModes): boolean {
	return left.kittyFlags === right.kittyFlags
		&& left.applicationCursorKeys === right.applicationCursorKeys
		&& left.applicationKeypad === right.applicationKeypad
		&& left.bracketedPaste === right.bracketedPaste
		&& left.mouseTracking === right.mouseTracking
		&& left.modifyOtherKeys === right.modifyOtherKeys
		&& left.mouseEncoding === right.mouseEncoding;
}

/** One strict viewer input request; anything else is refused before any state is read. */
export function invalidViewerInputRequest(request: NativeViewerInputRequest): boolean {
	if (!isPlainRecord(request)
		|| !hasExactKeys(request, ["expectedSource", "expectedInputModes", "data"])) return true;
	if (!isAnyViewerInputSource(request.expectedSource)) return true;
	if (!isViewerInputModes(request.expectedInputModes)) return true;
	if ((typeof request.data !== "string" && !Buffer.isBuffer(request.data)) || request.data.length === 0) return true;
	const bytes = typeof request.data === "string"
		? Buffer.byteLength(request.data, "utf8")
		: request.data.length;
	return bytes > NATIVE_INPUT_VIEWER_MAX_PAYLOAD_BYTES;
}

/**
 * The single viewer store and its pure state/scope/copy decisions.
 *
 * This class never writes a PTY, resizes a row itself, launches a provider, or
 * owns a row. The manager supplies the current row facts and remains responsible
 * for admission, geometry application, and every byte write. Keeping the store
 * here also keeps viewer ids, revisions, and target changes in one place.
 */
export class ViewerInputOwner {
	readonly #viewers = new Map<string, ViewerInputOwnerRecord>();
	#nextViewerId = 1;
	readonly #hooks: ViewerInputOwnerHooks;

	constructor(hooks: ViewerInputOwnerHooks) {
		this.#hooks = hooks;
	}

	open(options?: ViewerOpenOptions): SessionViewerState | undefined {
		if (!this.#hooks.canOpen()) return undefined;
		const viewer: ViewerInputOwnerRecord = {
			id: `viewer-${this.#nextViewerId++}`,
			sessionId: undefined,
			cols: undefined,
			rows: undefined,
			revision: 1,
		};
		if (options !== undefined) {
			if (!isPlainRecord(options)
				|| !Object.keys(options).every((key) => key === "hostRunId" || key === "nativeClipboardSink")) {
				throw new Error("session-host: viewer registration options must be an absent or closed options object");
			}
			const hostRunId = options.hostRunId;
			if (hostRunId !== undefined) {
				if (typeof hostRunId !== "string" || !VIEWER_FACT_FIELD.test(hostRunId)) {
					throw new Error("session-host: viewer host run identity must be bounded printable text");
				}
				viewer.hostRunId = hostRunId;
			}
			const sink = options.nativeClipboardSink;
			if (sink !== undefined) {
				if (typeof sink !== "function") {
					throw new Error("session-host: viewer native clipboard sink must be a function");
				}
				viewer.nativeClipboardSink = (receipt) => { sink(receipt); };
			}
		}
		this.#viewers.set(viewer.id, viewer);
		return viewerState(viewer);
	}

	state(viewerId: string): SessionViewerState | undefined {
		const viewer = this.#viewers.get(viewerId);
		return viewer === undefined ? undefined : viewerState(viewer);
	}

	sessionStates(sessionId: string): SessionViewerState[] {
		const states: SessionViewerState[] = [];
		for (const viewer of this.#viewers.values()) {
			if (viewer.sessionId === sessionId) states.push(viewerState(viewer));
		}
		return states;
	}

	update(viewerId: string, update: SessionViewerUpdate = {}): SessionViewerUpdateResult {
		if (this.#hooks.isDisposed()) {
			return { applied: false, reason: "disposed" };
		}
		const viewer = this.#viewers.get(viewerId);
		if (viewer === undefined) {
			return { applied: false, reason: "unknown-viewer" };
		}
		if (update.expectedRevision !== undefined && update.expectedRevision !== viewer.revision) {
			return { applied: false, reason: "stale" };
		}
		const target = update.sessionId === null ? undefined : update.sessionId ?? viewer.sessionId;
		const cols = update.cols === undefined ? viewer.cols : update.cols;
		const rows = update.rows === undefined ? viewer.rows : update.rows;
		if ((cols === undefined) !== (rows === undefined)) {
			return { applied: false, reason: "invalid-geometry" };
		}
		if (cols !== undefined) {
			try {
				validateDimension(cols, "cols");
				validateDimension(rows as number, "rows");
			} catch {
				return { applied: false, reason: "invalid-geometry" };
			}
		}
		if (target !== undefined && !this.#hooks.isViewableRow(target)) {
			return { applied: false, reason: "unknown-session" };
		}
		const previous = viewer.sessionId;
		viewer.sessionId = target;
		viewer.cols = cols;
		viewer.rows = rows;
		viewer.revision += 1;
		if (previous !== undefined) this.#hooks.recomputeGeometry(previous);
		if (target !== undefined && target !== previous) this.#hooks.recomputeGeometry(target);
		return { applied: true, state: viewerState(viewer) };
	}

	close(viewerId: string): boolean {
		const viewer = this.#viewers.get(viewerId);
		if (viewer === undefined) return false;
		this.#viewers.delete(viewerId);
		if (viewer.sessionId !== undefined) this.#hooks.recomputeGeometry(viewer.sessionId);
		return true;
	}

	/** The independent minimum dimensions contributed by viewers of one row. */
	geometry(sessionId: string): { readonly cols: number; readonly rows: number } | undefined {
		let cols: number | undefined;
		let rows: number | undefined;
		for (const viewer of this.#viewers.values()) {
			if (viewer.sessionId !== sessionId || viewer.cols === undefined || viewer.rows === undefined) {
				continue;
			}
			if (cols === undefined || viewer.cols < cols) cols = viewer.cols;
			if (rows === undefined || viewer.rows < rows) rows = viewer.rows;
		}
		return cols === undefined || rows === undefined ? undefined : { cols, rows };
	}

	/** End one row's viewer participation and invalidate its old revisions. */
	retireTargets(sessionId: string): void {
		for (const viewer of this.#viewers.values()) {
			if (viewer.sessionId !== sessionId) continue;
			viewer.sessionId = undefined;
			viewer.revision += 1;
		}
	}

	/** Drop every viewer fact without resetting the non-reused id sequence. */
	clear(): void {
		this.#viewers.clear();
	}

	/** Resolve and mint one viewer's current input scope without mutating state. */
	resolveInput<T extends ViewerInputOwnerRow>(
		viewerId: string,
		context: ViewerInputOwnerResolutionContext<T>,
	): ViewerInputScopeResult<T> {
		if (context.isDisposed() || context.isStopping()) {
			return { ok: false, reason: "disposed" };
		}
		const viewer = this.#viewers.get(viewerId);
		if (viewer === undefined) {
			return { ok: false, reason: "unknown-viewer" };
		}
		const rowId = viewer.sessionId;
		const record = rowId === undefined ? undefined : context.getRow(rowId);
		const hostedCli = record !== undefined && isNativeCliBackend(record.backend);
		if (viewer.hostRunId === undefined || (!hostedCli && viewer.nativeClipboardSink === undefined)) {
			return { ok: false, reason: "no-input-source" };
		}
		if (rowId === undefined || record === undefined) {
			return { ok: false, reason: "row-unavailable" };
		}
		if (hostedCli) {
			return this.#nativeCliViewerScope(viewer, record, context);
		}
		const registration = record.registration;
		if (registration === undefined || record.registrationReleased) {
			return { ok: false, reason: "row-unavailable" };
		}
		if (!record.processLive || record.lifecycle !== "alive" || record.stopAdmissionClosed) {
			return { ok: false, reason: "row-unavailable" };
		}
		if (record.nativeSession === null) {
			if (!record.startupInputOpen
				|| record.knownNativeSessionId !== undefined
				|| record.lastNativeSession !== undefined) {
				return { ok: false, reason: "unknown-native-tuple" };
			}
			const startup = this.#viewerStartupInputSource(viewer, record, registration);
			if (startup === undefined) {
				return { ok: false, reason: "no-input-source" };
			}
			return { ok: true, viewer, record, source: startup };
		}
		const source = this.#viewerInputSource(viewer, record, registration);
		if (source === undefined) {
			return { ok: false, reason: "no-input-source" };
		}
		return { ok: true, viewer, record, source };
	}

	#nativeCliViewerScope<T extends ViewerInputOwnerRow>(
		viewer: ViewerInputOwnerRecord,
		record: T,
		context: ViewerInputOwnerResolutionContext<T>,
	): ViewerInputScopeResult<T> {
		if (context.isDisposed() || context.isStopping()) {
			return { ok: false, reason: "disposed" };
		}
		if (!record.processLive || record.lifecycle !== "alive"
			|| record.stopAdmissionClosed || record.surface === undefined) {
			return { ok: false, reason: "row-unavailable" };
		}
		const incarnation = record.nativeCliIncarnation;
		if (incarnation === undefined) {
			return { ok: false, reason: "row-unavailable" };
		}
		const facts = this.nativeCliScopeFacts(viewer, record);
		if (facts === undefined) {
			return { ok: false, reason: "no-input-source" };
		}
		const sourceToken = mintNativeViewerNativeCliScopeToken(incarnation, facts);
		if (sourceToken === undefined) {
			return { ok: false, reason: "no-input-source" };
		}
		const source: NativeViewerNativeCliInputSource = Object.freeze({
			hostRunId: facts.hostRunId,
			viewerId: facts.viewerId,
			viewerRevision: facts.viewerRevision,
			rowId: facts.rowId,
			phase: NATIVE_CLI_INPUT_PHASE,
			backend: facts.backend,
			geometry: Object.freeze({
				cols: facts.cols,
				rows: facts.rows,
				revision: facts.geometryRevision,
			}),
			sourceToken,
		});
		return { ok: true, viewer, record, source };
	}

	/** Current immutable facts for a hosted provider scope. */
	nativeCliScopeFacts(
		viewer: ViewerInputOwnerRecord,
		record: ViewerInputOwnerRow,
	): NativeViewerNativeCliScopeFacts | undefined {
		const hostRunId = viewer.hostRunId;
		const backend = record.backend;
		if (hostRunId === undefined || !isNativeCliBackend(backend)) return undefined;
		return Object.freeze({
			hostRunId,
			viewerId: viewer.id,
			viewerRevision: viewer.revision,
			rowId: record.id,
			backend,
			cols: record.cols,
			rows: record.rows,
			geometryRevision: record.geometryRevision,
		});
	}

	/** Current immutable facts for a Pi conversation scope. */
	scopeFacts(
		viewer: ViewerInputOwnerRecord,
		record: ViewerInputOwnerRow,
		registration: ViewerInputOwnerRegistration,
	): NativeViewerScopeFacts | undefined {
		const hostRunId = viewer.hostRunId;
		const native = record.nativeSession;
		if (hostRunId === undefined || viewer.nativeClipboardSink === undefined || native === null) {
			return undefined;
		}
		return Object.freeze({
			hostRunId,
			viewerId: viewer.id,
			viewerRevision: viewer.revision,
			rowId: record.id,
			registrationIdentity: registration.bootstrap.instanceId,
			registrationGeneration: registration.bootstrap.generation,
			nativeSessionId: native.sessionId,
			nativeSessionEpoch: native.epoch,
			cols: record.cols,
			rows: record.rows,
			geometryRevision: record.geometryRevision,
		});
	}

	/** Current immutable facts for a Pi startup scope. */
	startupScopeFacts(
		viewer: ViewerInputOwnerRecord,
		record: ViewerInputOwnerRow,
		registration: ViewerInputOwnerRegistration,
	): NativeViewerStartupScopeFacts | undefined {
		const hostRunId = viewer.hostRunId;
		if (hostRunId === undefined || viewer.nativeClipboardSink === undefined) return undefined;
		return Object.freeze({
			hostRunId,
			viewerId: viewer.id,
			viewerRevision: viewer.revision,
			rowId: record.id,
			registrationIdentity: registration.bootstrap.instanceId,
			registrationGeneration: registration.bootstrap.generation,
			cols: record.cols,
			rows: record.rows,
			geometryRevision: record.geometryRevision,
		});
	}

	#viewerInputSource(
		viewer: ViewerInputOwnerRecord,
		record: ViewerInputOwnerRow,
		registration: ViewerInputOwnerRegistration,
	): NativeViewerInputSource | undefined {
		const facts = this.scopeFacts(viewer, record, registration);
		if (facts === undefined) return undefined;
		const sourceToken = mintNativeViewerScopeToken(registration.bootstrap, facts);
		if (sourceToken === undefined) return undefined;
		return this.inputSourceFromFacts(facts, sourceToken);
	}

	inputSourceFromFacts(facts: NativeViewerScopeFacts, sourceToken: string): NativeViewerInputSource {
		return Object.freeze({
			hostRunId: facts.hostRunId,
			viewerId: facts.viewerId,
			viewerRevision: facts.viewerRevision,
			rowId: facts.rowId,
			nativeSession: Object.freeze({
				sessionId: facts.nativeSessionId,
				epoch: facts.nativeSessionEpoch,
			}),
			geometry: Object.freeze({
				cols: facts.cols,
				rows: facts.rows,
				revision: facts.geometryRevision,
			}),
			registrationIdentity: facts.registrationIdentity,
			registrationGeneration: facts.registrationGeneration,
			sourceToken,
		});
	}

	#viewerStartupInputSource(
		viewer: ViewerInputOwnerRecord,
		record: ViewerInputOwnerRow,
		registration: ViewerInputOwnerRegistration,
	): NativeViewerStartupInputSource | undefined {
		const facts = this.startupScopeFacts(viewer, record, registration);
		if (facts === undefined) return undefined;
		const sourceToken = mintNativeViewerStartupScopeToken(registration.bootstrap, facts);
		if (sourceToken === undefined) return undefined;
		return Object.freeze({
			hostRunId: facts.hostRunId,
			viewerId: facts.viewerId,
			viewerRevision: facts.viewerRevision,
			rowId: facts.rowId,
			phase: "startup" as const,
			geometry: Object.freeze({
				cols: facts.cols,
				rows: facts.rows,
				revision: facts.geometryRevision,
			}),
			registrationIdentity: facts.registrationIdentity,
			registrationGeneration: facts.registrationGeneration,
			sourceToken,
		});
	}

	/**
	 * Select the one eligible hosted-provider copy recipient and freeze its
	 * receipt. The manager has already proved the row/incarnation live fence.
	 */
	nativeCliClipboardRecipient<T extends ViewerInputOwnerRow>(
		controller: HostCopyViewerController,
		record: T,
		event: NativeCliClipboardEvent,
	): ViewerClipboardRecipient<NativeViewerNativeCliClipboardReceipt> | undefined {
		const viewer = this.#viewers.get(controller.viewerId);
		if (viewer === undefined || viewer.sessionId !== record.id) return undefined;
		const sink = viewer.nativeClipboardSink;
		if (sink === undefined) return undefined;
		const incarnation = record.nativeCliIncarnation;
		const facts = this.nativeCliScopeFacts(viewer, record);
		if (incarnation === undefined || facts === undefined
			|| !verifyNativeViewerNativeCliScopeToken(incarnation, controller.sourceToken, facts)) {
			return undefined;
		}
		const receipt: NativeViewerNativeCliClipboardReceipt = Object.freeze({
			source: Object.freeze({
				hostRunId: facts.hostRunId,
				viewerId: facts.viewerId,
				viewerRevision: facts.viewerRevision,
				rowId: facts.rowId,
				phase: NATIVE_CLI_INPUT_PHASE,
				backend: facts.backend,
				geometry: Object.freeze({
					cols: facts.cols,
					rows: facts.rows,
					revision: facts.geometryRevision,
				}),
				sourceToken: controller.sourceToken,
			}),
			event,
			dispatchId: controller.ordinal,
		});
		return { sink, receipt };
	}

	/**
	 * Select the one eligible Pi copy recipient and freeze its receipt. The
	 * manager supplies the unchanged live-row/current-registration/tuple fence.
	 */
	piClipboardRecipient<T extends ViewerInputOwnerRow>(
		controller: HostCopyViewerController,
		record: T,
		registration: ViewerInputOwnerRegistration,
		event: NativeClipboardEvent,
	): ViewerClipboardRecipient<NativeViewerClipboardReceipt> | undefined {
		const viewer = this.#viewers.get(controller.viewerId);
		const sink = viewer?.nativeClipboardSink;
		if (viewer === undefined || sink === undefined || viewer.sessionId !== record.id) return undefined;
		const facts = this.scopeFacts(viewer, record, registration);
		if (facts === undefined
			|| !verifyNativeViewerScopeToken(registration.bootstrap, controller.sourceToken, facts)) {
			return undefined;
		}
		const receipt: NativeViewerClipboardReceipt = Object.freeze({
			source: this.inputSourceFromFacts(facts, controller.sourceToken),
			event,
			dispatchId: controller.ordinal,
		});
		return { sink, receipt };
	}
}
