/**
 * The per-lane spent-key owner for native Claude tool-call replay protection.
 *
 * This module owns only the spent-key stores and their bounds. The instance
 * manager still owns lane and scope authority, pending correlations, observer
 * verdicts, reservation call sites, and revocation. Non-continuity lanes keep
 * ids permanently; continuity lanes keep the existing bounded, insertion-ordered
 * map of expiry times. The clock is injected so this module never imports back
 * into the manager.
 */

/** How long one post-clear `PreToolUse` correlation stays usable (covers a provider approval prompt). */
export const NATIVE_MCP_CLEAR_CORRELATION_TTL_MS = 10 * 60_000;

/** Bound for the spent-key stores; reaching it revokes only where requested. */
export const NATIVE_MCP_CLEAR_MAX_SPENT_CORRELATIONS = 4096;

/** Additional hook-age margin retained by continuity spent-key entries. */
export const CLAUDE_MCP_MAX_HOOK_AGE_MS = 30_000;

/** Options for one lane's spent-key owner. */
interface NativeClaudeToolCallLedgerOptions {
	/** Use the bounded expiring continuity map instead of the permanent set. */
	readonly continuity: boolean;
	/** The lane's monotonic clock, including the manager's test seam. */
	readonly now: () => number;
}

/**
 * One lane's spent tool-use ids.
 *
 * The room checks are raw reads: they do not expire entries or read the
 * clock. `has` and `spend` perform the continuity expiry read at the same points
 * as the manager did before this extraction. A continuity spend never asks for
 * revocation, even when its map is full.
 */
export class NativeClaudeToolCallLedger {
	readonly #continuity: boolean;
	readonly #now: () => number;
	readonly #permanent = new Set<string>();
	readonly #expiring = new Map<string, number>();

	constructor(options: NativeClaudeToolCallLedgerOptions) {
		this.#continuity = options.continuity;
		this.#now = options.now;
	}

	hasRoom(): boolean {
		return (this.#continuity ? this.#expiring : this.#permanent).size < NATIVE_MCP_CLEAR_MAX_SPENT_CORRELATIONS;
	}

	/** Recovery projects only permanent spends plus unspent first-scope keys. */
	hasRoomAfterFirstScope(pending: Iterable<string> | undefined): boolean {
		let projected = this.#permanent.size;
		for (const id of pending ?? []) {
			if (!this.#permanent.has(id)) projected += 1;
		}
		return projected < NATIVE_MCP_CLEAR_MAX_SPENT_CORRELATIONS;
	}

	/** Expire continuity entries whose deadline has been reached, oldest first. */
	#expire(): void {
		if (!this.#continuity) return;
		const now = this.#now();
		for (const [id, expiresAt] of this.#expiring) {
			if (expiresAt > now) break;
			this.#expiring.delete(id);
		}
	}

	/** Look up an id, expiring the continuity map before the lookup when applicable. */
	has(id: string): boolean {
		if (!this.#continuity) return this.#permanent.has(id);
		this.#expire();
		return this.#expiring.has(id);
	}

	/**
	 * Record one spent id and answer whether the manager should revoke the lane.
	 * Permanent spends request revocation only when `revokeOnFull` is true and
	 * the bound has been reached; continuity spends always return `false`.
	 */
	spend(id: string, revokeOnFull = true): boolean {
		if (this.#continuity) {
			this.#expire();
			if (!this.#expiring.has(id) && this.#expiring.size < NATIVE_MCP_CLEAR_MAX_SPENT_CORRELATIONS) {
				this.#expiring.set(id, this.#now() + NATIVE_MCP_CLEAR_CORRELATION_TTL_MS + CLAUDE_MCP_MAX_HOOK_AGE_MS);
			}
			return false;
		}
		if (this.#permanent.size < NATIVE_MCP_CLEAR_MAX_SPENT_CORRELATIONS) {
			this.#permanent.add(id);
		}
		return revokeOnFull && this.#permanent.size >= NATIVE_MCP_CLEAR_MAX_SPENT_CORRELATIONS;
	}
}
