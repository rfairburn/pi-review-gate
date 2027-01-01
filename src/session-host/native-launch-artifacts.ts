import type { InstanceProcessSettlement } from "./instance-process";
import type { NativeCliInitialPrompt } from "./instances";
import type { NativeHookArtifactLease, NativeHookLaunchOutcome } from "./native-hook-launch-prep";
import { prepareNativeInitialPrompt, type NativeInitialPromptLease } from "./native-initial-prompt";
import type { NativeMcpArtifactLease, NativeMcpLaunchOutcome } from "./native-mcp-launch-prep";
import type {
	NativeReviewHookArtifactLease,
	NativeReviewHookLaunchOutcome,
} from "./native-review-hook-launch-prep";
import type { OwnedConptyReaderSettlement } from "./windows-conpty-reader";

/**
 * The private files one native launch staged for its children: the startup prompt this
 * host wrote, and the hook, MCP, and review leases the provider handed over.
 *
 * They belong to the launch from the moment they exist and are released at most once, when
 * no process of the launch can still read them: no child ever existed, or every child
 * settled and any required owned reader confirmed it. Uncertainty keeps the files.
 */

/** Live facts about who may still read these files. Asked at each release, never remembered. */
export interface NativeLaunchFileReaders {
	readonly process: InstanceProcessSettlement;
	/** The owned Codex backend is a SECOND child that was given the same hook channel. */
	readonly backendUnsettled: () => boolean;
	/** True for a Claude launch on a daemon route, whose background job can outlive its client. */
	readonly daemonRouted: () => boolean;
}

/** The observation these files were staged for, and the lanes this launch asked for. */
export interface NativeLaunchFileObservation {
	/** True once its callbacks were retired; until then its child may still be reading. */
	retired(): boolean;
	/** Whether a Claude background job may outlive its exited client and still read the files. */
	backgroundJobMayOutliveClient(): boolean;
	/** Keep the withdrawal of the staged startup catalog, or use it now if the lane is over. */
	holdStartupCatalog(withdraw: () => void): void;
}

/**
 * #1055: every lease cleanup started for any launch of one host and not yet settled. On
 * Windows an MCP lease's cleanup continues across awaited helper runs, and a row may be
 * removed meanwhile, so the host waits for these before its disposal reports done.
 */
export class NativeLeaseCleanups {
	readonly #outstanding = new Set<Promise<void>>();

	/** Start one cleanup. Its refusals are its own report, never a row failure. */
	start(lease: { cleanup(): Promise<unknown> }): void {
		let cleanup: Promise<unknown>;
		try {
			cleanup = Promise.resolve(lease.cleanup());
		} catch {
			return;
		}
		const tracked: Promise<void> = cleanup.then(() => undefined, () => undefined).then(() => {
			this.#outstanding.delete(tracked);
		});
		this.#outstanding.add(tracked);
	}

	/** A round drops what it already awaited, so nothing here can make this spin. */
	async settled(): Promise<void> {
		while (this.#outstanding.size > 0) {
			const round = [...this.#outstanding];
			await Promise.allSettled(round);
			for (const settled of round) this.#outstanding.delete(settled);
		}
	}
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Reads the native hook preparation outcome a launch provider attached to its own
 * descriptor. Anything unrecognized is `undefined`: this launch said nothing, and the row
 * keeps its unchanged interactive launch and its truthfully-unknown provider status. A
 * `prepared` outcome is only honored when it carries a usable artifact lease, since that
 * lease is the only route to the private files the child was told to read.
 */
export function readNativeHookLaunchOutcome(value: unknown): NativeHookLaunchOutcome | undefined {
	if (!isPlainRecord(value)) {
		return undefined;
	}
	const outcome = value as { readonly nativeHook?: unknown };
	const hook = outcome.nativeHook;
	if (!isPlainRecord(hook) || typeof hook.observation !== "string") {
		return undefined;
	}
	if (hook.observation === "prepared") {
		const lease = hook.lease;
		if (!isPlainRecord(lease) || typeof lease.cleanup !== "function") {
			return undefined;
		}
		return hook as unknown as NativeHookLaunchOutcome;
	}
	if (hook.observation === "unavailable") {
		return hook as unknown as NativeHookLaunchOutcome;
	}
	return undefined;
}

/**
 * Reads the native MCP preparation outcome a launch provider attached to its own
 * descriptor. Anything unrecognized is `undefined`. A `prepared` outcome is only
 * honored when it carries a usable artifact lease.
 */
export function readNativeMcpLaunchOutcome(value: unknown): NativeMcpLaunchOutcome | undefined {
	if (!isPlainRecord(value)) {
		return undefined;
	}
	const mcp = (value as { readonly nativeMcp?: unknown }).nativeMcp;
	if (!isPlainRecord(mcp)) {
		return undefined;
	}
	if (mcp.mcp === "prepared") {
		const lease = mcp.lease;
		return isPlainRecord(lease) && typeof lease.cleanup === "function"
			? mcp as unknown as NativeMcpLaunchOutcome
			: undefined;
	}
	return mcp.mcp === "unavailable" ? mcp as unknown as NativeMcpLaunchOutcome : undefined;
}

/**
 * Reads the native review-hook preparation outcome a launch provider attached to its own
 * descriptor (#736). Anything unrecognized is `undefined`, which reads the same way as an
 * explicit refusal: this launch armed no review hook, so the lane is dropped and nothing
 * else about the row changes. A `prepared` outcome is only honored when it carries a usable
 * artifact lease, since that lease is the only route to the private plugin directory.
 */
export function readNativeReviewLaunchOutcome(value: unknown): NativeReviewHookLaunchOutcome | undefined {
	if (!isPlainRecord(value)) {
		return undefined;
	}
	const review = (value as { readonly nativeReview?: unknown }).nativeReview;
	if (!isPlainRecord(review)) {
		return undefined;
	}
	if (review.review === "prepared") {
		const lease = review.lease;
		return isPlainRecord(lease) && typeof lease.cleanup === "function"
			? review as unknown as NativeReviewHookLaunchOutcome
			: undefined;
	}
	return review.review === "unavailable" ? review as unknown as NativeReviewHookLaunchOutcome : undefined;
}

export class NativeLaunchArtifacts {
	readonly #readers: NativeLaunchFileReaders;
	readonly #cleanups: NativeLeaseCleanups;
	#prompt?: NativeInitialPromptLease;
	#observation?: NativeLaunchFileObservation;
	#mcpRequested = false;
	#reviewRequested = false;
	#hook?: NativeHookArtifactLease;
	#mcp?: NativeMcpArtifactLease;
	#review?: NativeReviewHookArtifactLease;
	#leasesReleased = false;
	/** No child of this launch can ever exist, so nothing will read what is or gets staged. */
	#abandoned = false;
	/** The spawned handle's required owned reader, recorded in the spawn stretch. */
	#reader?: OwnedConptyReaderSettlement;

	constructor(readers: NativeLaunchFileReaders, cleanups: NativeLeaseCleanups) {
		this.#readers = readers;
		this.#cleanups = cleanups;
	}

	/**
	 * Stage a fresh SessionSpawn prompt (issue #493) in a private file owned from this
	 * instant. The provider only ever sees the short generated instruction and the exact
	 * title. A staging refusal is an ordinary preparation failure.
	 */
	stagePrompt(request: { readonly title: string; readonly prompt: string }): NativeCliInitialPrompt {
		const lease = prepareNativeInitialPrompt(request.prompt);
		this.#prompt = lease;
		return { instruction: lease.instruction, title: request.title };
	}

	/**
	 * Record what this launch asks its provider to stage. Only that is adopted later. It is a
	 * fact about the request, never about the lanes: a Stop ends a lane long before an
	 * outstanding provider answers, and what that provider staged is still ours to delete.
	 */
	expect(observation: NativeLaunchFileObservation, requested: { readonly mcp: boolean; readonly review: boolean }): void {
		this.#observation = observation;
		this.#mcpRequested = requested.mcp;
		this.#reviewRequested = requested.review;
	}

	/**
	 * Own what one provider fulfillment staged, including a fulfillment nobody waited for.
	 * An abandoned launch releases it on the spot; otherwise it follows the launch's
	 * children. An observation that was merely retired still owns it: the child about to be
	 * spawned may have been told to read it.
	 */
	adopt(descriptor: unknown): void {
		const observation = this.#observation;
		if (observation === undefined || this.#leasesReleased) {
			// Nothing was asked for, so nothing here was staged for us to delete.
			return;
		}
		let adopted = false;
		const hook = readNativeHookLaunchOutcome(descriptor);
		if (hook !== undefined && hook.observation === "prepared" && this.#hook === undefined) {
			this.#hook = hook.lease;
			adopted = true;
		}
		const mcp = this.#mcpRequested ? readNativeMcpLaunchOutcome(descriptor) : undefined;
		if (mcp !== undefined && mcp.mcp === "prepared" && this.#mcp === undefined) {
			this.#mcp = mcp.lease;
			adopted = true;
			// #911: a revoked lane must not leave a startup catalog a relay could still
			// answer from, so the lane gets the one call that withdraws it.
			const lease = mcp.lease;
			const withdraw: unknown = (lease as { withdrawStartupCatalog?: unknown }).withdrawStartupCatalog;
			if (typeof withdraw === "function") {
				observation.holdStartupCatalog(() => {
					try {
						(withdraw as () => unknown).call(lease);
					} catch {
						// The lease keeps the file for its own cleanup to report.
					}
				});
			}
		}
		const review = this.#reviewRequested ? readNativeReviewLaunchOutcome(descriptor) : undefined;
		if (review !== undefined && review.review === "prepared" && this.#review === undefined) {
			this.#review = review.lease;
			adopted = true;
		}
		if (adopted && this.#abandoned) this.#releaseLeases();
	}

	/** Record the spawned child's required reader before anything can report its exit. */
	attachReader(reader: OwnedConptyReaderSettlement | undefined): void {
		this.#reader = reader;
	}

	/**
	 * No child of this launch can ever exist. What was staged goes now, and what a provider
	 * still stages goes on arrival. A backend child is outside that decision: while it is
	 * unsettled it keeps the files.
	 */
	abandon(): void {
		this.#abandoned = true;
		this.release();
	}

	/** Release what no process can still read. A call that comes too early, or again, does nothing. */
	release(): void {
		this.#releaseLeases();
		this.#releasePrompt();
	}

	#releaseLeases(): void {
		const observation = this.#observation;
		if (observation === undefined || this.#leasesReleased) return;
		const leases = [this.#hook, this.#mcp, this.#review]
			.filter((lease): lease is NonNullable<typeof lease> => lease !== undefined);
		if (leases.length === 0) return;
		if (!observation.retired()) return;
		const phase = this.#readers.process.phase();
		if (phase === "live" || this.#readers.backendUnsettled()) return;
		if (this.#readers.daemonRouted() && phase === "exited" && observation.backgroundJobMayOutliveClient()) return;
		this.#leasesReleased = true;
		this.#hook = undefined;
		this.#mcp = undefined;
		this.#review = undefined;
		this.#afterReader(() => {
			for (const lease of leases) this.#cleanups.start(lease);
		});
	}

	/**
	 * The prompt waits for an abandoned launch or an exited child: a child still starting, or
	 * waiting on its provider's own trust prompt, has not read it yet.
	 */
	#releasePrompt(): void {
		const prompt = this.#prompt;
		if (prompt === undefined) return;
		if (!this.#abandoned && this.#readers.process.phase() !== "exited") return;
		if (this.#readers.backendUnsettled()) return;
		this.#prompt = undefined;
		this.#afterReader(() => {
			try {
				void Promise.resolve(prompt.cleanup()).catch(() => undefined);
			} catch {
				// The lease reports its own refusals; a cleanup failure is never a row failure.
			}
		});
	}

	/** Run one cleanup once the required reader settled. An unconfirmed reader keeps the files. */
	#afterReader(cleanup: () => void): void {
		const reader = this.#reader;
		if (reader === undefined || reader.settled) {
			cleanup();
			return;
		}
		void reader.confirmSettlement().then(
			(confirmed) => {
				if (confirmed) cleanup();
			},
			() => undefined,
		);
	}
}
