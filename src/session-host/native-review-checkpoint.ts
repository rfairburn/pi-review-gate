import { createHash, randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, realpathSync, rmdirSync, rmSync, writeFileSync, type BigIntStats } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { createSessionHostStateDirectoryAsync, ensureHostStateDir } from "./roster-store";
import type { NativeCliBackend } from "./session-backend";

/**
 * The private checkpoint directory of one native review lane (#736): its creation, its
 * ownership record, and its identity-checked removal. ./native-provider-launch prepares
 * one for a launch that arms a review lane, and removes one that no lane consumed;
 * ./native-review-evidence-owner removes a consumed one once its lane is disposed.
 */

/** The two row facts a checkpoint is created from, read when the creation reads them. */
interface NativeReviewCheckpointRow {
	readonly id: string;
	readonly agentDir: string;
}

/**
 * #736: the one directory name this host creates inside its own session-host state
 * directory to hold each review lane's per-row directory. It is a fixed
 * literal, never derived from a row id, a workspace, or any provider value.
 */
const NATIVE_REVIEW_DIR_NAME = "native-review";
/**
 * The stable Codex review-hook directory inside {@link NATIVE_REVIEW_DIR_NAME}. It can
 * never collide with a lane leaf, which is always 64 lowercase hex characters.
 */
const NATIVE_REVIEW_CODEX_HOOK_DIR_NAME = "codex-hook";

/**
 * #736: the fixed prefix of the one file this host creates inside a review lane's
 * private directory as its OWNERSHIP SENTINEL. The name beyond the prefix is fresh and
 * unguessable per lane, and the file is never written again, never read, and never
 * removed on its own: it exists so this manager can still prove the directory is the
 * one it created after the filesystem handed the same inode to a newcomer.
 */
const NATIVE_REVIEW_SENTINEL_PREFIX = ".pi-review-gate-owned-";

/**
 * One directory of a review lane's chain, recorded as what it IS rather than as where
 * it is named: `lstat`'s device and inode, captured the moment this manager accepted
 * the directory. A path can be made to point anywhere; an identity cannot.
 */
interface OwnedNativeReviewDirectoryIdentity {
	readonly path: string;
	readonly dev: bigint;
	readonly ino: bigint;
}

/**
 * One review lane's private directory plus the recorded identity of every directory it
 * stands inside, OUTERMOST FIRST and always exactly four levels: the canonical Pi agent
 * directory, the session-host state directory it directly contains, this feature's
 * `native-review` root, and this lane's leaf. The leaf is both the last entry of the
 * chain and {@linkcode OwnedNativeReviewDirectory.path}.
 *
 * The chain starts at the agent directory on purpose. A chain that started lower down
 * would still match in every recorded inode after the whole agent tree was moved and its
 * former path replaced by a link to the moved original — and removal would then recurse
 * THROUGH that link into a tree this manager never created.
 *
 * `sentinel` is the second, independent half of the proof. A filesystem may hand a
 * freshly created directory the device and inode of one that was just deleted — verified
 * on this host's own tmpfs — so an identity match alone cannot tell "still ours" from
 * "deleted and recreated under the same name". The sentinel is a file only this manager
 * could have created there, at a name no other writer can guess, and its own recorded
 * identity answers the question the inode cannot.
 */
export interface OwnedNativeReviewDirectory {
	readonly path: string;
	readonly chain: readonly OwnedNativeReviewDirectoryIdentity[];
	readonly sentinel: OwnedNativeReviewDirectoryIdentity;
}

/**
 * One launch's review checkpoint directory — and, for a Codex launch, its
 * stable hook directory — prepared ASYNCHRONOUSLY by the launch path before
 * the unchanged synchronous arming (#1055), and carried into it so the arming
 * uses it instead of creating a directory synchronously. The records are the
 * same ownership records the synchronous creation produced; nothing about
 * their content, identity rules, or removal changes.
 */
export type PreparedNativeReviewCheckpoint = {
	readonly checkpoint: OwnedNativeReviewDirectory;
	readonly codexHookDirectory?: OwnedNativeReviewDirectoryIdentity;
	/**
	 * Set by the synchronous arming when it took responsibility for this
	 * checkpoint — by arming the lane with it, by a contained decline that
	 * removes it, or by a retirement whose removal is tracked — so the launch
	 * path never removes it a second time or earlier than that removal. It
	 * lives on the prepared object rather than on the run because the arming
	 * can consume the checkpoint and still return no run (a throwing observer
	 * factory retires the run, and with it the lane, through the tracked path).
	 */
	consumed: boolean;
};

/**
 * This run's own review directory: `<session-host state dir>/native-review/
 * <sha256 of the row id>`, created exclusively and, where the platform allows,
 * privately.
 *
 * The row id is digested, never interpolated: an identifier never becomes a path
 * component here, whatever it holds.
 *
 * Permissions are never a reason to refuse. Pi itself keeps its credentials, settings,
 * and session logs in the same agent directory without checking who else can write
 * there, and a default Codex Windows sandbox install grants its sandbox users write
 * access to exactly that directory. This review is advisory, so the lane follows Pi's
 * own rule: its own directories are created private as a best effort (POSIX `0700`;
 * Windows a protected DACL through the host's state-directory creator), and existing
 * directories — Pi's agent directory, the shared session-host state directory, and an
 * existing `native-review` root — are used as they are, never inspected for ownership,
 * mode, or ACLs, and never repaired. Only a real failure (a path that is not a real
 * directory, or a directory that cannot be created) means no lane, and `undefined` is
 * the only failure answer; it changes nothing else about this row.
 *
 * What is returned is an OWNERSHIP RECORD for cleanup, not a permission proof: removal
 * must only ever delete what this lane created. The record starts at the OUTERMOST
 * directory this host can name — the canonical Pi agent directory — so a whole agent
 * tree moved away with a link left at its old path never "matches" and is never deleted
 * through. Outermost first:
 *
 *   1. the canonical agent directory,
 *   2. the session-host state directory it directly contains,
 *   3. this feature's `native-review` root,
 *   4. this lane's leaf.
 *
 * Every level is recorded by canonical path plus `lstat` device and inode. On top of
 * that, a sentinel file only this manager could have created is recorded inside the
 * leaf, because a filesystem reuses a just-freed inode and an inode match alone cannot
 * tell "still ours" from "deleted and recreated under the same name".
 *
 * This creation is ASYNCHRONOUS (#1055): the launch path awaits it before the
 * unchanged synchronous arming, so the Windows protected-directory creator runs
 * as a spawned child off the event loop. The chain recording, identity checks,
 * exclusive leaf, sentinel, and rollback rules are exactly the ones the
 * synchronous creation always had.
 */
async function createNativeReviewDirectoryAsync(record: NativeReviewCheckpointRow): Promise<OwnedNativeReviewDirectory | undefined> {
	const agentDir = typeof record.agentDir === "string" ? record.agentDir : "";
	if (agentDir.length === 0 || !isAbsolute(agentDir)) {
		return undefined;
	}
	const leaf = createHash("sha256").update(record.id, "utf8").digest("hex");
	const chain: OwnedNativeReviewDirectoryIdentity[] = [];
	try {
		// Level 1. The canonical agent directory, recorded by its CANONICAL path. Every
		// path below is built from this one, so a chain that still matches after the agent
		// directory itself was replaced by a link is a chain this method never records.
		const canonicalAgentDir = realpathSync(agentDir);
		const agentIdentity = recordNativeReviewIdentity(canonicalAgentDir);
		if (agentIdentity === undefined) return undefined;
		chain.push(agentIdentity);
		// The host's own shared state-directory helper, the one the roster, ownership,
		// and shortcut stores already use; it creates an absent state directory
		// privately as a best effort and never inspects an existing one.
		const stateDir = ensureHostStateDir(canonicalAgentDir);
		// The state directory must be a DIRECT child of the agent directory this chain
		// recorded. Anything else means the two were not the pair this call observed.
		if (dirname(stateDir) !== canonicalAgentDir) return undefined;
		// Level 2. The shared state directory, used as it is.
		const stateIdentity = recordNativeReviewIdentity(stateDir);
		if (stateIdentity === undefined) return undefined;
		chain.push(stateIdentity);
		// Level 3. This feature's own root: created private when absent, used as it is
		// when it already exists.
		const root = join(stateDir, NATIVE_REVIEW_DIR_NAME);
		const rootIdentity = await ensureNativeReviewDirectoryAsync(root, false);
		if (rootIdentity === undefined) return undefined;
		chain.push(rootIdentity);
		// Level 4. The leaf, created exclusively and never adopted: an existing entry
		// there is by definition not one this call made.
		const leafIdentity = await ensureNativeReviewDirectoryAsync(join(root, leaf), true);
		if (leafIdentity === undefined) return undefined;
		chain.push(leafIdentity);
		// The ownership sentinel: exclusive, unguessable, and never touched again. Its
		// recorded identity is what distinguishes this directory from a new one that later
		// inherits the same name, the same path, and even the same inode.
		const sentinel = createNativeReviewSentinel(leafIdentity.path);
		if (sentinel === undefined) {
			// No sentinel means there is no recursive ownership record to be had, so this
			// rollback never asks for one. It removes the leaf it just created with the one
			// call that cannot recurse — `rmdir` fails on a non-empty directory — and only
			// after re-checking the chain down to that leaf.
			if (nativeReviewDirectoryChainIsOurs(chain)) rmdirSync(leafIdentity.path);
			return undefined;
		}
		return { path: leafIdentity.path, chain, sentinel };
	} catch {
		// Nothing is guessed at here: the lane is simply not armed, and no path this
		// call may have touched is treated as ours.
		return undefined;
	}
}

/**
 * Prepare one launch's review checkpoint — and, for a Codex launch, its stable
 * hook directory — ASYNCHRONOUSLY, before the unchanged synchronous arming
 * (#1055): on Windows the protected-directory creator runs as a spawned child
 * awaited here instead of blocking the arming stretch. The rules are the
 * synchronous creation's rules verbatim — same chain, identity checks,
 * exclusive leaf, sentinel, and rollback — and the result is the ownership
 * record the synchronous arming would have made itself.
 *
 * `undefined` means no lane for this launch: the preparation failed, which is
 * the contained "no automatic review" answer a failed creation has always
 * produced, with the launch itself unchanged. A checkpoint this method made but
 * cannot hand over (a failed Codex hook directory) goes back through the same
 * identity-checked removal before returning; a prepared directory is never
 * leaked here.
 */
export async function prepareNativeReviewCheckpoint(
	record: NativeReviewCheckpointRow,
	backend: NativeCliBackend,
): Promise<PreparedNativeReviewCheckpoint | undefined> {
	const checkpoint = await createNativeReviewDirectoryAsync(record);
	if (checkpoint === undefined) {
		return undefined;
	}
	if (backend !== "codex") {
		return { checkpoint, consumed: false };
	}
	// The stable hook directory is the one other directory a Codex launch creates
	// per launch on first use; it is prepared here for the same reason and by the
	// same rules as the checkpoint's own root. It is shared by every Codex row
	// and outlives every lane, so a preparation that fails after it exists
	// leaves it in place — it is never this preparation's to remove — and only
	// the checkpoint goes back through the ownership check.
	const root = checkpoint.chain[2]?.path;
	const codexHookDirectory = root === undefined
		? undefined
		: await ensureNativeReviewDirectoryAsync(join(root, NATIVE_REVIEW_CODEX_HOOK_DIR_NAME), false);
	if (codexHookDirectory === undefined) {
		removeNativeReviewDirectory(checkpoint);
		return undefined;
	}
	return { checkpoint, codexHookDirectory, consumed: false };
}

/**
 * Create this lane's ownership sentinel inside its own directory: exclusively (never
 * over anything), at mode `0600` where the platform honours it, under a name carrying
 * fresh entropy, and then re-inspected with `lstat` so a symlink or a non-file standing
 * there is refused rather than trusted. `undefined` means this lane has no ownership
 * record and so no lane. The sentinel's permissions are not checked: it holds nothing,
 * and only its identity matters.
 */
function createNativeReviewSentinel(directory: string): OwnedNativeReviewDirectoryIdentity | undefined {
	const path = join(directory, `${NATIVE_REVIEW_SENTINEL_PREFIX}${randomBytes(16).toString("hex")}`);
	try {
		writeFileSync(path, "", { mode: 0o600, flag: "wx" });
		const stats = lstatSync(path, { bigint: true });
		if (stats.isSymbolicLink() || !stats.isFile()) return undefined;
		return { path, dev: stats.dev, ino: stats.ino };
	} catch {
		return undefined;
	}
}

/**
 * Record what one directory in this lane's chain IS right now, from `lstat` alone —
 * never `stat`, which follows a symlink and would report the target it points at as
 * though it stood here — and confirm the path is its OWN canonical path, so no level
 * of this chain can be a link standing where a real directory was recorded.
 *
 * This is identity, not permission: who owns the directory and what its mode or ACL
 * grants is deliberately never asked (see {@link createNativeReviewDirectoryAsync}).
 */
function recordNativeReviewIdentity(path: string): OwnedNativeReviewDirectoryIdentity | undefined {
	let stats: BigIntStats;
	try {
		stats = lstatSync(path, { bigint: true });
	} catch {
		return undefined;
	}
	if (stats.isSymbolicLink() || !stats.isDirectory()) return undefined;
	try {
		if (realpathSync(path) !== path) return undefined;
	} catch {
		return undefined;
	}
	return { path, dev: stats.dev, ino: stats.ino };
}

/**
 * The asynchronous twin of this lane's per-level creation: identical rules —
 * the protected-directory creator is attempted first and an ordinary
 * `mkdir(0700)` stands in when it cannot claim protection; an existing entry
 * is ordinary for the shared root and a refusal for the exclusive leaf;
 * identity is recorded from `lstat` alone — with only the creator awaited
 * instead of blocking the event loop.
 *
 * On Windows the creation is first attempted through the host's protected-directory
 * creator, which sets a private DACL at creation; when that creator is unavailable or
 * cannot verify its result, an ordinary directory is what this lane gets, and that is
 * not a refusal. On POSIX the awaited creator performs the same exclusive `0700`
 * creation the plain `mkdir` performed, so every outcome and filesystem effect is
 * the same on every platform; an existing directory's mode is never changed.
 */
async function ensureNativeReviewDirectoryAsync(
	path: string,
	exclusive: boolean,
): Promise<OwnedNativeReviewDirectoryIdentity | undefined> {
	let created = false;
	const { outcome } = await createSessionHostStateDirectoryAsync(path);
	if (outcome === "existing") {
		if (exclusive) return undefined;
		return recordNativeReviewIdentity(path);
	}
	created = outcome === "created-protected" || outcome === "created-unverified";
	if (!created) {
		// `0700` at creation: the umask can only narrow it, so no follow-up `chmod`
		// (which would follow a link swapped in after `mkdir`) is needed.
		try {
			mkdirSync(path, { mode: 0o700 });
		} catch (error) {
			if (exclusive || (error as NodeJS.ErrnoException)?.code !== "EEXIST") return undefined;
		}
	}
	return recordNativeReviewIdentity(path);
}

/**
 * True only while EVERY directory of a recorded chain is still exactly the directory
 * this manager recorded: at each level, `lstat` (never a following `stat`), the recorded
 * CANONICAL path itself rather than a link wearing that name, and the same device and
 * inode. Anywhere in that chain a replacement of any kind ends the match, and an
 * unmatched chain is never removed. Permissions play no part, so a grant added to any
 * of these directories after arming never strands a lane's directory at cleanup.
 *
 * A chain of any other length than the fixed four levels matches nothing.
 */
function nativeReviewDirectoryChainIsOurs(chain: readonly OwnedNativeReviewDirectoryIdentity[]): boolean {
	if (chain.length !== 4) return false;
	for (const level of chain) {
		const current = recordNativeReviewIdentity(level.path);
		if (current === undefined) return false;
		if (current.dev !== level.dev || current.ino !== level.ino) return false;
	}
	return true;
}

/**
 * The full ownership proof for one lane: the directory chain above, plus the sentinel.
 * The chain alone is not enough, because a filesystem reuses a just-freed inode — the
 * lane's ownership sentinel must also still be there, a regular file at the same device
 * and inode. A directory deleted and recreated under the same name, with
 * the same device and inode, has no sentinel, so it fails here and is preserved.
 */
function nativeReviewChainIsOurs(directory: OwnedNativeReviewDirectory): boolean {
	if (!nativeReviewDirectoryChainIsOurs(directory.chain)) return false;
	let sentinel: BigIntStats;
	try {
		sentinel = lstatSync(directory.sentinel.path, { bigint: true });
	} catch {
		return false;
	}
	if (sentinel.isSymbolicLink() || !sentinel.isFile()) return false;
	if (sentinel.dev !== directory.sentinel.dev || sentinel.ino !== directory.sentinel.ino) return false;
	return true;
}

/**
 * Remove one review lane's directory, best effort and ONLY on a completed ownership
 * match. The whole chain is re-checked first, without following a symlink at
 * any level, so a leaf that was replaced is preserved rather than deleted, and a
 * symlinked or otherwise replaced ancestor can never turn this removal into a
 * recursive delete of a directory outside this lane's tree. Nothing outside the leaf is
 * ever reached, and a preserved replacement is never a row failure.
 */
export function removeNativeReviewDirectory(directory: OwnedNativeReviewDirectory | undefined): void {
	if (directory === undefined) return;
	try {
		if (!nativeReviewChainIsOurs(directory)) return;
		rmSync(directory.path, { recursive: true, force: false, maxRetries: 0 });
	} catch {
		// A cleanup failure is never a row failure, and never a reason to reach
		// further: the lane is already retired and its token is already gone.
	}
}
