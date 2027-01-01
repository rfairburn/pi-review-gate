import { spawnSync as nodeSpawnSync, type SpawnSyncOptionsWithStringEncoding } from "node:child_process";
import { unlinkSync } from "node:fs";
import { isPiConversationAlreadyOpen } from "./pi-conversation-ownership";
import { deleteSavedSessionFile, type SavedSessionDeletionResult } from "./saved-deletion";
import {
	admitSavedSession,
	isSavedSessionCatalog,
	validateSavedSessionDeletion,
	type OwnedLiveSession,
	type SavedSessionAdmission,
	type SavedSessionAdmissionResult,
	type SavedSessionCatalog,
	type SavedSessionDeletionRefusalReason,
	type SavedSessionRefusalReason,
	type SavedSessionRow,
} from "./saved-sessions";

/**
 * The caller's final authorization for one guarded saved-conversation mutation.
 * Only an exact `true` return authorizes; `false`, any other value, or a throw
 * refuses before anything is invoked. It may run more than once for one Delete
 * (immediately before each mutation stage), and the host re-reads its own
 * current facts after every call, so a guard that changes files or bindings is
 * caught rather than trusted.
 */
export type SavedMutationAuthorization = () => boolean;

/**
 * Why a guarded Resume was refused. Every refusal happens strictly BEFORE the
 * native create path was invoked: no row, reservation, registration, or child
 * exists because of the call. Native reasons are the fixed admission reasons.
 */
export type GuardedSavedResumeRefusalReason =
	| SavedSessionRefusalReason
	/** The caller's final guard returned anything but `true`, or threw. */
	| "not-authorized"
	/** No manager/seam, host teardown, or the manager is stopping or disposed. */
	| "unavailable";

/**
 * Outcome of one guarded Resume. Only `refused` precedes the create invocation;
 * every other status means the native create path WAS invoked and owner work may
 * have started, so none of them may be presented as a refusal:
 *
 * - `started`: the exact created row is launch-settled and not errored/starting.
 * - `not-ready`: create resolved but its row is missing, errored, or still starting.
 * - `failed`: the create invocation threw (no claim that a child exists).
 * - `duplicate`: the create path's own synchronous duplicate fence refused it.
 * - `unknown`: the result cannot be observed (teardown, or an unreadable seam);
 *   a child may exist.
 */
export type GuardedSavedResumeResult =
	| { readonly status: "refused"; readonly reason: GuardedSavedResumeRefusalReason }
	| { readonly status: "started"; readonly id: string }
	| { readonly status: "not-ready" }
	| { readonly status: "failed" }
	| { readonly status: "duplicate" }
	| { readonly status: "unknown" };

/** Why a guarded Delete was refused; always before any trash or unlink invocation. */
export type GuardedSavedDeletionRefusalReason =
	| SavedSessionDeletionRefusalReason
	| "not-authorized"
	| "unavailable";

/**
 * Outcome of one guarded Delete.
 *
 * - `refused`: no trash and no unlink handoff was ever invoked.
 * - `deleted`: native success, reported regardless of any later authorization
 *   loss — trash status zero or a gone file (`method: "trash"`), or a returned
 *   permanent unlink fallback (`method: "unlink"`).
 * - `unconfirmed`: at least one mutation handoff MAY have run but success was not
 *   established. `trashInvoked`/`unlinkInvoked` say exactly which handoffs were
 *   invoked. `fallbackRefusal` is the pre-unlink revalidation refusal (for example
 *   a replaced file or lost authorization after trash): the fallback was then never
 *   invoked, but the trash attempt still was, so this is never a no-op claim.
 * - `unknown`: the boundary itself could not be observed (service seam only).
 */
export type GuardedSavedDeletionResult =
	| { readonly status: "refused"; readonly reason: GuardedSavedDeletionRefusalReason }
	| { readonly status: "deleted"; readonly method: "trash" | "unlink" }
	| {
		readonly status: "unconfirmed";
		readonly trashInvoked: boolean;
		readonly unlinkInvoked: boolean;
		readonly fallbackRefusal?: GuardedSavedDeletionRefusalReason;
	}
	| { readonly status: "unknown" };

/**
 * Narrow test-only replacements for the two actual deletion mutation handoffs.
 * Production always uses the native `spawnSync("trash", [file])` and `unlinkSync`.
 * They replace only the protected invocation itself; the guard and
 * revalidation before each stage are never replaceable.
 */
export interface SavedDeletionMutationAdapters {
	readonly spawnSync?: typeof nodeSpawnSync;
	readonly unlink?: (path: string) => void;
}

/** The caller's final guard: only an exact `true` authorizes; a throw refuses. */
export function callerAuthorized(authorize: SavedMutationAuthorization): boolean {
	try {
		return authorize() === true;
	} catch {
		return false;
	}
}

/** Which conversations the host owns, read fresh at each decision. Never foreign code. */
export interface SavedConversationCensus {
	ownedSessions(): readonly OwnedLiveSession[];
	deletionSessions(): readonly OwnedLiveSession[];
}

/** What the host lends these transactions; each is the host's own private path. */
export interface SavedConversationMutationHost {
	readonly census: SavedConversationCensus;
	/** False once the host began stopping or was disposed. */
	readonly isAvailable: () => boolean;
	/** The native create path; its synchronous prefix posts the row and reservation. */
	readonly launch: (admission: SavedSessionAdmission) => Promise<string>;
	/** True when a created row exists and is neither starting nor errored. */
	readonly launchReady: (id: string) => boolean;
	/** Test-only mutation handoffs, or undefined for the native ones. */
	readonly mutationAdapters: () => SavedDeletionMutationAdapters | undefined;
}

/**
 * The guarded Resume and Delete transactions over saved conversations. Each puts the
 * caller's final authorization immediately before the host's own facts and the
 * protected invocation, with no foreign callback in between, and reports truthfully
 * whether that invocation ever began.
 */
export class SavedConversationMutations {
	readonly #host: SavedConversationMutationHost;

	constructor(host: SavedConversationMutationHost) {
		this.#host = host;
	}

	/**
	 * Guarded native saved-conversation Resume (the primitive a later remote
	 * provider calls). The existing local admit/create path is unchanged.
	 *
	 * Fail-closed order, every step before the create invocation synchronous:
	 * 1. pure pre-authorization gates — the host's stop/dispose latches, a
	 *    callable guard, and membership of the exact row in a branded catalog;
	 * 2. the caller's final guard, exactly once (only `true` authorizes);
	 * 3. with no await and no foreign callback from here to the handoff: the
	 *    stop/dispose latches again, the host's private census, and the actual
	 *    native admission (catalog revision, sessions root/project, file type, inode,
	 *    header id/cwd, existing workspace, known-owned duplicates);
	 * 4. the protected invocation — the same private native create path `create`
	 *    uses, with the branded admission and its recorded workspace, so its
	 *    synchronous reservation and duplicate fence and the launch-time admission
	 *    revalidation all still apply.
	 *
	 * Only step 1–3 can yield `refused`. Once step 4 is invoked the work is accepted
	 * owner work: it is classified from the host's own record like
	 * `startSession` does and is never stopped, cancelled, retried, or reported as
	 * refused because authorization was lost later.
	 */
	async resume(
		catalog: SavedSessionCatalog,
		row: SavedSessionRow,
		authorize: SavedMutationAuthorization,
	): Promise<GuardedSavedResumeResult> {
		if (!this.#host.isAvailable()) return { status: "refused", reason: "unavailable" };
		if (typeof authorize !== "function") return { status: "refused", reason: "not-authorized" };
		if (!isSavedSessionCatalog(catalog) || !catalog.rows.includes(row)) {
			return { status: "refused", reason: "unknown-row" };
		}
		if (!callerAuthorized(authorize)) return { status: "refused", reason: "not-authorized" };
		// From the guard's return to the handoff: own facts and native checks only.
		if (!this.#host.isAvailable()) return { status: "refused", reason: "unavailable" };
		let admitted: SavedSessionAdmissionResult;
		try {
			admitted = admitSavedSession(catalog, row, { ownedLiveSessions: this.#host.census.ownedSessions() });
		} catch {
			return { status: "refused", reason: "unknown-row" };
		}
		if (admitted.status !== "admitted") return { status: "refused", reason: admitted.reason };
		// The protected invocation. Its synchronous prefix posts the row and the
		// reservation before anything can yield.
		const launch = this.#host.launch(admitted.admission);
		let id: string;
		try {
			id = await launch;
		} catch (error) {
			return isPiConversationAlreadyOpen(error) ? { status: "duplicate" } : { status: "failed" };
		}
		// A create that settled while the host began stopping may own a child
		// that is no longer observable as usable: claim no result.
		if (!this.#host.isAvailable()) return { status: "unknown" };
		return this.#host.launchReady(id) ? { status: "started", id } : { status: "not-ready" };
	}

	/**
	 * Guarded native saved-conversation Delete (the primitive a later remote
	 * provider calls). The existing local deletion path is unchanged.
	 *
	 * Pure pre-authorization gates (stop/dispose latches, a callable guard, exact
	 * row membership in a branded catalog) run first. The existing native
	 * trash-first `deleteSavedSessionFile` then runs with this transaction's OWN
	 * validation, which it calls immediately before EACH mutation stage: the
	 * caller's guard, then — synchronously, with no foreign callback — the
	 * stop/dispose latches, the host's private deletion census (current files,
	 * exact reservations, historical ids, and an explicit unknown binding for a live
	 * child without a tuple), and the actual native deletion validation (revision,
	 * root/project, file type, inode, header). A missing workspace stays deletable
	 * exactly as locally. A replacement or authorization loss observed after trash
	 * therefore prevents the unlink fallback.
	 *
	 * Each call tracks whether the trash or unlink handoff was ever invoked:
	 * `refused` only before either, `deleted` for native success whatever happens to
	 * authorization afterwards, and `unconfirmed` once a handoff may have run.
	 */
	delete(
		catalog: SavedSessionCatalog,
		row: SavedSessionRow,
		authorize: SavedMutationAuthorization,
	): GuardedSavedDeletionResult {
		if (!this.#host.isAvailable()) return { status: "refused", reason: "unavailable" };
		if (typeof authorize !== "function") return { status: "refused", reason: "not-authorized" };
		if (!isSavedSessionCatalog(catalog) || !catalog.rows.includes(row)) {
			return { status: "refused", reason: "unknown-row" };
		}
		// A minted row is frozen catalog data: reading its path runs no foreign code.
		const file = row.file;
		const adapters = this.#host.mutationAdapters();
		const trashHandoff = adapters?.spawnSync ?? nodeSpawnSync;
		const unlinkHandoff = adapters?.unlink ?? unlinkSync;
		let trashInvoked = false;
		let unlinkInvoked = false;
		let stageRefusal: GuardedSavedDeletionRefusalReason | undefined;
		const validate = (): string | undefined => {
			stageRefusal = this.#deletionRefusal(catalog, row, authorize);
			return stageRefusal;
		};
		// Each wrapper records the handoff BEFORE invoking it: whatever the handoff
		// then does (including reentering the host), it may have run.
		const trash = ((command: string, args: readonly string[], options: SpawnSyncOptionsWithStringEncoding) => {
			trashInvoked = true;
			return trashHandoff(command, args, options);
		}) as unknown as typeof nodeSpawnSync;
		const unlink = (path: string): void => {
			unlinkInvoked = true;
			unlinkHandoff(path);
		};
		let result: SavedSessionDeletionResult;
		try {
			result = deleteSavedSessionFile(file, { validate, spawnSync: trash, unlink });
		} catch {
			return trashInvoked || unlinkInvoked
				? { status: "unconfirmed", trashInvoked, unlinkInvoked }
				: { status: "refused", reason: "unavailable" };
		}
		if (result.ok === true) return { status: "deleted", method: result.method };
		if (!trashInvoked && !unlinkInvoked) {
			return { status: "refused", reason: stageRefusal ?? "unavailable" };
		}
		return {
			status: "unconfirmed",
			trashInvoked,
			unlinkInvoked,
			...(!unlinkInvoked && stageRefusal !== undefined ? { fallbackRefusal: stageRefusal } : {}),
		};
	}

	/**
	 * One guarded deletion stage check: the caller's guard, then only the
	 * host's own facts and the native validation, with nothing foreign after the
	 * guard. Never throws.
	 */
	#deletionRefusal(
		catalog: SavedSessionCatalog,
		row: SavedSessionRow,
		authorize: SavedMutationAuthorization,
	): GuardedSavedDeletionRefusalReason | undefined {
		if (!callerAuthorized(authorize)) return "not-authorized";
		if (!this.#host.isAvailable()) return "unavailable";
		try {
			return validateSavedSessionDeletion(catalog, row, { ownedLiveSessions: this.#host.census.deletionSessions() });
		} catch {
			return "unknown-live-binding";
		}
	}
}
