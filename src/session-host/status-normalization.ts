import { Buffer } from "node:buffer";
import {
	isValidNativeSessionFile,
	isValidNativeSessionId,
	type SessionHostNativeSession,
} from "./protocol";

/** Bounds for the copied activity snapshot: two lines, each at most 120 Unicode code points. */
export const MAX_ACTIVITY_ENTRIES = 2;
export const MAX_ACTIVITY_ENTRY_CHARS = 120;

/** Bounded, copied activity snapshot (count- and length-capped). */
export function boundedActivity(activity: readonly string[] | undefined): string[] {
	if (!Array.isArray(activity)) {
		return [];
	}
	return activity.slice(-MAX_ACTIVITY_ENTRIES).map((entry) => {
		if (typeof entry !== "string") {
			return "";
		}
		// Registrar lines are structural text, not terminal output: remove
		// controls rather than allowing CR/LF or C1 bytes into the sidebar.
		let line = "";
		let codePoints = 0;
		for (const character of entry) {
			const code = character.codePointAt(0)!;
			if (code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
				continue;
			}
			line += character;
			if (++codePoints === MAX_ACTIVITY_ENTRY_CHARS) {
				break;
			}
		}
		return line;
	});
}

/**
 * Normalizes an observed owned-work count: only a nonnegative safe integer is
 * real. Absence, null, fractions, negatives, and non-numbers are unknown
 * (null) — a cleared or unavailable tracker is never reported as zero.
 */
export function normalizedOwnedCount(value: unknown): number | null {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
		return null;
	}
	return value === 0 ? 0 : value; // normalize -0
}

export function validatedNativeSession(value: unknown): SessionHostNativeSession | null | undefined {
	if (value === null) return null;
	if (typeof value !== "object" || value === null) return undefined;
	const candidate = value as Partial<SessionHostNativeSession>;
	if (!isValidNativeSessionId(candidate.sessionId)
		|| !Number.isSafeInteger(candidate.epoch) || (candidate.epoch as number) < 1
		|| typeof candidate.name !== "string"
		|| candidate.name.trim().length === 0 || candidate.name.trim() !== candidate.name
		|| [...candidate.name].length > 256 || Buffer.byteLength(candidate.name, "utf8") > 1024
		|| /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(candidate.name)) return undefined;
	const session: SessionHostNativeSession = {
		sessionId: candidate.sessionId, epoch: candidate.epoch as number, name: candidate.name,
		...(candidate.persistence === "saved" || candidate.persistence === "unsaved" || candidate.persistence === "unknown"
			? { persistence: candidate.persistence } : {}),
	};
	const currentFile = candidate.currentFile;
	return {
		...session,
		...(isValidNativeSessionFile(currentFile) ? { currentFile } : {}),
	};
}

/** Presentation/roster copy: private current-file authority never leaves the manager's deletion guard. */
export function nativeSessionForPresentation(value: SessionHostNativeSession): SessionHostNativeSession {
	return {
		sessionId: value.sessionId,
		epoch: value.epoch,
		name: value.name,
		...(value.persistence === undefined ? {} : { persistence: value.persistence }),
	};
}
