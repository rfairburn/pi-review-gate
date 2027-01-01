/**
 * Closed validation and comparison of native input facts for the selected content
 * stream. Pure: nothing here selects, authorizes, or writes anything.
 *
 * A caller's request is arbitrary code. Every field is read exactly once into a
 * plain immutable copy, so a getter cannot hand one value to a comparison and
 * another to a write, and a shape this contract cannot represent is `null`.
 */

import { isRecord } from "../../record-guard";
import type { TerminalInputModes } from "../terminal-surface";
import type { PeerNativeInputRequest } from "./peer-content";
import {
	nativeIoSourceEquals,
	type NativeIoInputKind,
	type NativeIoInputSource,
	type NativeIoSource,
	type SessionContentSnapshot,
} from "./session-content-protocol";

/**
 * Exact structural equality of two observed input-mode sets. Geometry, text, and
 * viewport sequences are deliberately absent: ordinary output never invalidates
 * an otherwise identical written source, while a mode change does.
 */
export function nativeInputModesEqual(left: TerminalInputModes, right: TerminalInputModes): boolean {
	return left.kittyFlags === right.kittyFlags
		&& left.applicationCursorKeys === right.applicationCursorKeys
		&& left.applicationKeypad === right.applicationKeypad
		&& left.bracketedPaste === right.bracketedPaste
		&& left.mouseTracking === right.mouseTracking
		&& left.modifyOtherKeys === right.modifyOtherKeys
		&& left.mouseEncoding === right.mouseEncoding;
}

/**
 * Whether two publications describe a DIFFERENT native input target: the written
 * source or the observed modes changed, including an A -> B -> A return. Text,
 * geometry, transfer, and sequence changes alone never count, so ordinary
 * output keeps typing eligible.
 */
export function nativeInputTargetChanged(
	previous: SessionContentSnapshot["meta"],
	next: SessionContentSnapshot["meta"],
): boolean {
	const before = previous.inputSource;
	const after = next.inputSource;
	const sourceChanged = before === undefined || before === null || after === undefined || after === null
		? before !== after
		: !nativeIoSourceEquals(before, after);
	return sourceChanged || !nativeInputModesEqual(previous.inputModes, next.inputModes);
}

/**
 * Normalize one caller-supplied source into this process's own plain immutable
 * copy. The caller's object is arbitrary code: every field is read once, so a
 * getter cannot hand one value to a comparison and another to a write.
 */
function readNativeIoSourceValue(value: unknown): NativeIoInputSource | null {
	if (!isRecord(value)) return null;
	if (Object.prototype.hasOwnProperty.call(value, "phase")) {
		// The tuple-less variants: a Pi startup phase, or a hosted provider CLI row.
		// Neither may carry a tuple key at all, and a native CLI source also names its
		// one recorded backend.
		const phase = value.phase;
		const nativeCli = phase === "native-cli";
		if (!nativeCli && phase !== "startup") return null;
		const backend = value.backend;
		if (nativeCli && backend !== "claude" && backend !== "codex") return null;
		if (Object.prototype.hasOwnProperty.call(value, "nativeSession")) return null;
		const startupGeometry = value.geometry;
		if (!isRecord(startupGeometry)) return null;
		const startupRunId = value.hostRunId;
		const startupRowId = value.sessionId;
		const startupCols = startupGeometry.cols;
		const startupRows = startupGeometry.rows;
		const startupRevision = startupGeometry.revision;
		const startupViewerRevision = value.viewerRevision;
		const startupToken = value.sourceToken;
		if (typeof startupRunId !== "string" || typeof startupRowId !== "string") return null;
		if (typeof startupCols !== "number" || typeof startupRows !== "number"
			|| typeof startupRevision !== "number") return null;
		if (typeof startupViewerRevision !== "number" || typeof startupToken !== "string") return null;
		if (nativeCli) {
			return Object.freeze({
				hostRunId: startupRunId,
				sessionId: startupRowId,
				phase: "native-cli" as const,
				backend: backend as "claude" | "codex",
				geometry: Object.freeze({ cols: startupCols, rows: startupRows, revision: startupRevision }),
				viewerRevision: startupViewerRevision,
				sourceToken: startupToken,
			});
		}
		return Object.freeze({
			hostRunId: startupRunId,
			sessionId: startupRowId,
			phase: "startup" as const,
			geometry: Object.freeze({ cols: startupCols, rows: startupRows, revision: startupRevision }),
			viewerRevision: startupViewerRevision,
			sourceToken: startupToken,
		});
	}
	const native = value.nativeSession;
	const geometry = value.geometry;
	if (!isRecord(native) || !isRecord(geometry)) return null;
	const hostRunId = value.hostRunId;
	const sessionId = value.sessionId;
	const nativeSessionId = native.sessionId;
	const nativeEpoch = native.epoch;
	const cols = geometry.cols;
	const rows = geometry.rows;
	const geometryRevision = geometry.revision;
	const viewerRevision = value.viewerRevision;
	const sourceToken = value.sourceToken;
	if (typeof hostRunId !== "string" || typeof sessionId !== "string") return null;
	if (typeof nativeSessionId !== "string" || typeof nativeEpoch !== "number") return null;
	if (typeof cols !== "number" || typeof rows !== "number" || typeof geometryRevision !== "number") return null;
	if (typeof viewerRevision !== "number" || typeof sourceToken !== "string") return null;
	const conversation: NativeIoSource = Object.freeze({
		hostRunId,
		sessionId,
		nativeSession: Object.freeze({ sessionId: nativeSessionId, epoch: nativeEpoch }),
		geometry: Object.freeze({ cols, rows, revision: geometryRevision }),
		viewerRevision,
		sourceToken,
	});
	return conversation;
}

function isMouseTrackingModeValue(value: unknown): value is TerminalInputModes["mouseTracking"] {
	return value === "none" || value === "x10" || value === "vt200" || value === "drag" || value === "any";
}

function isModifyOtherKeysValue(value: unknown): value is TerminalInputModes["modifyOtherKeys"] {
	return value === 0 || value === 1 || value === 2;
}

function isMouseEncodingValue(value: unknown): value is TerminalInputModes["mouseEncoding"] {
	return value === "default" || value === "sgr" || value === "sgr-pixels";
}

function isNativeIoInputKindValue(value: unknown): value is NativeIoInputKind {
	return value === "keyboard" || value === "paste" || value === "mouse";
}

/** One validated input-mode set read exactly once from the caller's object. */
function readInputModesValue(value: unknown): TerminalInputModes | null {
	if (!isRecord(value)) return null;
	const kittyFlags = value.kittyFlags;
	const applicationCursorKeys = value.applicationCursorKeys;
	const applicationKeypad = value.applicationKeypad;
	const bracketedPaste = value.bracketedPaste;
	const mouseTracking = value.mouseTracking;
	const modifyOtherKeys = value.modifyOtherKeys;
	const mouseEncoding = value.mouseEncoding;
	if (typeof kittyFlags !== "number") return null;
	if (typeof applicationCursorKeys !== "boolean") return null;
	if (typeof applicationKeypad !== "boolean") return null;
	if (typeof bracketedPaste !== "boolean") return null;
	if (!isMouseTrackingModeValue(mouseTracking)) return null;
	if (!isModifyOtherKeysValue(modifyOtherKeys)) return null;
	if (!isMouseEncodingValue(mouseEncoding)) return null;
	return Object.freeze({
		kittyFlags,
		applicationCursorKeys,
		applicationKeypad,
		bracketedPaste,
		mouseTracking,
		modifyOtherKeys,
		mouseEncoding,
	});
}

/**
 * Normalize one caller request into plain immutable facts. A malformed value is
 * `null` and is a refusal, never a thrown or rejected call from this seam.
 */
export function readNativeInputRequest(value: unknown): PeerNativeInputRequest | null {
	if (!isRecord(value)) return null;
	const hostId = value.hostId;
	const selectionGeneration = value.selectionGeneration;
	const subscriptionId = value.subscriptionId;
	const source = readNativeIoSourceValue(value.source);
	const inputModes = readInputModesValue(value.inputModes);
	const kind = value.kind;
	const text = value.text;
	if (typeof hostId !== "string" || typeof subscriptionId !== "string") return null;
	if (typeof selectionGeneration !== "number" || !Number.isSafeInteger(selectionGeneration)) return null;
	if (source === null || inputModes === null) return null;
	if (!isNativeIoInputKindValue(kind)) return null;
	if (typeof text !== "string") return null;
	return Object.freeze({ hostId, selectionGeneration, subscriptionId, source, inputModes, kind, text });
}
