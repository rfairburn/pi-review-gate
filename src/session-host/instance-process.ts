import type { Buffer } from "node:buffer";
import type { InstancePty } from "./instances";
import { ownedConptyReaderRecord } from "./windows-conpty-reader";

/**
 * The owned child process of ONE row incarnation, from attachment through settlement.
 *
 * A row gets one owner before its launch begins. The owner takes at most one PTY handle,
 * ever, and is never reset: a restart is a new row with a new owner. It alone holds that
 * handle, its subscriptions, its exit, its stop ladder, and everyone waiting for the exit,
 * so an event or a signal can only ever concern the child this incarnation started.
 *
 * Only the handle's own exit event settles the child. A stop acknowledgement, a signal, a
 * timeout, and a released subscription never do. `InstanceManager` keeps the row: its
 * admission, lifecycle, terminal surface, leases, owned backend, and every decision about
 * who may write or stop.
 */

/**
 * - `unattached`: no child exists (yet);
 * - `live`: the child was spawned and its exit has not been observed;
 * - `exited`: the child's own exit event was observed;
 * - `released`: the row was removed and the handle was dropped.
 */
export type InstanceProcessPhase = "unattached" | "live" | "exited" | "released";

/** All that launch cleanup may know about a process: where it is, never how to reach it. */
export interface InstanceProcessSettlement {
	phase(): InstanceProcessPhase;
}

/**
 * The row's side of one attached child. Each set is bound to the one attachment it was
 * passed to; nothing here is called for another handle, or for output and read errors
 * after the exit.
 */
export interface InstanceProcessEvents {
	onOutput(data: string): void;
	onReadError(): void;
	/** A forced stop ended without an observed exit: the child is still owned. */
	onStopUnconfirmed(durationMs: number): void;
	/** The row's part of the exit. Runs exactly once. */
	readonly exit: InstanceProcessExitSteps;
}

/** What the row does about its child's exit, in the order the owner runs it. */
export interface InstanceProcessExitSteps {
	/** The phase is `exited`: withdraw everything this incarnation authorized. */
	withdraw(): void;
	/** The exit code is readable: finish the row's lifecycle and registration. */
	finish(): void;
	/** No subscription remains: release what was held only for the child. */
	release(): void;
	/** Everyone who waited for the exit was answered: report it. */
	report(): void;
}

export interface InstanceProcessStopRequest {
	/** Shared window for the public shutdown request and the POSIX SIGTERM fallback. */
	readonly graceMs: number;
	/** Confirmation window after the forced escalation. */
	readonly killMs: number;
	/** The child already accepted a public shutdown request for this stop. */
	readonly alreadyRequested?: boolean;
	/**
	 * Read whether the child's public shutdown control is available now. The returned call
	 * makes the request and answers whether it was accepted, which is never an exit.
	 */
	readonly shutdownControl?: () => (() => Promise<boolean>) | undefined;
	/** What else this incarnation must settle inside the same stop budget. */
	readonly companion?: InstanceProcessStopCompanion;
}

export interface InstanceProcessStopCompanion {
	/** True while it owns unsettled work, which makes a stop meaningful without a child. */
	readonly unsettled: boolean;
	/** Called once, when the stop starts. The answer is true only for positive settlement. */
	retire(): Promise<boolean>;
}

type Subscription = { dispose(): void };

export class InstanceProcess implements InstanceProcessSettlement {
	readonly #platform: NodeJS.Platform;
	#handle?: InstancePty;
	#events?: InstanceProcessEvents;
	#exited = false;
	#released = false;
	#exitCode?: number;
	#forceAttempted = false;
	#stop?: Promise<boolean>;
	readonly #exitWaiters: (() => void)[] = [];
	#exitSubscription?: Subscription;
	#outputSubscription?: Subscription;
	#readErrorSubscription?: Subscription;

	/** `platform` decides the signal policy only; the handle decides how it is delivered. */
	constructor(platform: NodeJS.Platform) {
		this.#platform = platform;
	}

	phase(): InstanceProcessPhase {
		if (this.#released) return "released";
		if (this.#handle === undefined) return "unattached";
		return this.#exited ? "exited" : "live";
	}

	/** The code of the observed exit, when that event carried a usable one. */
	get exitCode(): number | undefined {
		return this.#exitCode;
	}

	/** Whether the forced escalation was attempted. Historical; never evidence of an exit. */
	get forceAttempted(): boolean {
		return this.#forceAttempted;
	}

	/**
	 * Take ownership of the freshly spawned child and observe its exit. The handle is
	 * recorded first, so a throw here leaves the child owned. The exit may be reported
	 * before this returns, and the row may even be removed by it.
	 */
	attach(handle: InstancePty, events: InstanceProcessEvents): void {
		if (this.phase() !== "unattached") {
			throw new Error(`session-host: a process was already attached to this instance (${this.phase()})`);
		}
		this.#handle = handle;
		this.#events = events;
		this.#subscribeExit(handle, events);
		if (this.#exited) this.#disposeExitSubscription();
	}

	/** Begin forwarding read errors and output. Does nothing once the child has exited. */
	openOutput(): void {
		const handle = this.#handle;
		const events = this.#events;
		if (handle === undefined || events === undefined || this.#exited) return;
		this.#readErrorSubscription = subscribePtyReadErrors(handle, () => {
			if (!this.#exited) events.onReadError();
		});
		// A source may emit synchronously while its listener is being registered, so each
		// subscription that outlived the exit is dropped as soon as it is in hand.
		if (this.#exited) {
			this.#disposeReadErrorSubscription();
			return;
		}
		this.#outputSubscription = handle.onData((data) => {
			if (!this.#exited) events.onOutput(data);
		});
		if (this.#exited) this.#disposeOutputSubscription();
	}

	/**
	 * Stop forwarding output for good. The exit and read-error subscriptions stay: the
	 * first is the only proof that settles the child, and the second contains unexpected
	 * errors of the native stream until then.
	 */
	closeOutput(): void {
		this.#disposeOutputSubscription();
	}

	/**
	 * Keep only what can still prove the exit of a child whose wiring failed. The exit is
	 * subscribed now if attaching could not; if that fails again, the child stays owned.
	 */
	retainExitOnly(): void {
		const handle = this.#handle;
		const events = this.#events;
		if (handle !== undefined && events !== undefined && this.#exitSubscription === undefined && !this.#exited) {
			try {
				this.#subscribeExit(handle, events);
			} catch {
				// Without an exit event, ownership remains held fail-closed.
			}
		}
		if (this.#exited) this.#disposeExitSubscription();
		this.#disposeOutputSubscription();
		if (this.#exited) this.#disposeReadErrorSubscription();
	}

	write(data: string | Buffer): void {
		this.#requireLive("write").write(data);
	}

	resize(cols: number, rows: number): void {
		this.#requireLive("resize").resize(cols, rows);
	}

	pause(): void {
		this.#requireLive("pause").pause();
	}

	resume(): void {
		this.#requireLive("resume").resume();
	}

	/** The stop this process already started, settled or not, or undefined. */
	startedStop(): Promise<boolean> | undefined {
		return this.#stop;
	}

	/**
	 * Stop the child and its companion, once. A repeated call joins the first one,
	 * whatever its own windows are.
	 *
	 * The answer is true only when the child's exit was observed and the companion
	 * positively settled. A false answer releases nothing: the child stays owned, and its
	 * own late exit still settles it.
	 */
	stop(request: InstanceProcessStopRequest): Promise<boolean> {
		const live = this.phase() === "live" ? this.#handle : undefined;
		if (live === undefined && request.companion?.unsettled !== true) {
			return Promise.resolve(true);
		}
		if (this.#stop !== undefined) {
			return this.#stop;
		}
		if (live !== undefined) {
			// #666: this stop's forced escalation is one of the paths that can end the child
			// and so trigger the owned reader's release. That release must fit inside this
			// same stop budget: the cap is shortening-only, so a natural exit well inside the
			// window keeps its existing confirmation time, while a late exit after an
			// exhausted stop can never renew time already spent.
			ownedConptyReaderRecord(live)?.settlement
				.limitConfirmationDeadline(Date.now() + request.graceMs + request.killMs);
		}
		// Observed in parallel with the child below, so it never lengthens the stop.
		const companionSettled = request.companion?.retire() ?? Promise.resolve(true);
		const stop = this.#runStop(live, request, companionSettled);
		this.#stop = stop;
		return stop;
	}

	/** Resolves true at the observed exit, or false when `ms` pass without one. */
	waitForExit(ms: number): Promise<boolean> {
		if (this.#exited) {
			return Promise.resolve(true);
		}
		return new Promise<boolean>((resolve) => {
			const timer = setTimeout(() => {
				const index = this.#exitWaiters.indexOf(waiter);
				if (index >= 0) {
					this.#exitWaiters.splice(index, 1);
				}
				resolve(false);
			}, ms);
			const waiter = () => {
				clearTimeout(timer);
				resolve(true);
			};
			this.#exitWaiters.push(waiter);
		});
	}

	/**
	 * Drop the handle of a removed row. Refused while the child is live, because nothing
	 * could then prove its exit or signal it again. Idempotent otherwise.
	 */
	release(): void {
		if (this.phase() === "live") {
			throw new Error("session-host: a live instance process cannot be released");
		}
		this.#disposeOutputSubscription();
		this.#disposeExitSubscription();
		this.#disposeReadErrorSubscription();
		this.#handle = undefined;
		this.#stop = undefined;
		this.#released = true;
	}

	#requireLive(operation: string): InstancePty {
		const handle = this.#handle;
		if (handle === undefined || this.#exited) {
			throw new Error(`session-host: the instance process is ${this.phase()}; ${operation} is not available`);
		}
		return handle;
	}

	#subscribeExit(handle: InstancePty, events: InstanceProcessEvents): void {
		this.#exitSubscription = handle.onExit((event) => this.#observeExit(events, event));
	}

	#observeExit(events: InstanceProcessEvents, event: { exitCode: number; signal?: number }): void {
		if (this.#exited) {
			return; // already final; a later event cannot rewrite it
		}
		this.#exited = true;
		events.exit.withdraw();
		if (typeof event?.exitCode === "number" && Number.isFinite(event.exitCode)) {
			this.#exitCode = event.exitCode;
		}
		events.exit.finish();
		this.#disposeOutputSubscription();
		this.#disposeExitSubscription();
		this.#disposeReadErrorSubscription();
		events.exit.release();
		for (const waiter of this.#exitWaiters.splice(0)) {
			waiter();
		}
		events.exit.report();
	}

	async #runStop(
		live: InstancePty | undefined,
		request: InstanceProcessStopRequest,
		companionSettled: Promise<boolean>,
	): Promise<boolean> {
		const exited = live === undefined ? true : await this.#stopChild(live, request);
		return exited && await companionSettled;
	}

	/**
	 * Ask the child's public control to shut down, bounded by the same grace window as the
	 * exit wait. On POSIX, unavailable or failed control falls back to SIGTERM; Windows
	 * never treats a PTY signal as graceful. What remains is forced through the owned
	 * handle only, and the answer is still the observed exit.
	 */
	async #stopChild(handle: InstancePty, request: InstanceProcessStopRequest): Promise<boolean> {
		const startedAtMs = performance.now();
		// Register the actual-exit waiter before making any public request: a
		// synchronous exit inside that request must win over its acknowledgement.
		const graceExit = this.waitForExit(request.graceMs);
		let requested = request.alreadyRequested === true;
		const requestShutdown = requested ? undefined : request.shutdownControl?.();
		if (requestShutdown !== undefined) {
			let requestTimer: NodeJS.Timeout | undefined;
			const requestTimeout = this.#platform === "win32" ? undefined : new Promise<"unaccepted">((resolve) => {
				// Reserve half of the single grace window for POSIX SIGTERM to produce an
				// exit. A hung public request must not postpone its fallback until
				// immediately before forced SIGKILL.
				requestTimer = setTimeout(() => resolve("unaccepted"), Math.floor(request.graceMs / 2));
			});
			let answer: Promise<boolean>;
			try {
				answer = requestShutdown();
			} catch {
				answer = Promise.resolve(false);
			}
			const first = await Promise.race([
				// Both handlers are attached at once: a hung or late answer can never outlive
				// the grace wait as an unhandled rejection or change what is known of the child.
				answer.then(
					(accepted) => accepted ? "accepted" as const : "unaccepted" as const,
					() => "unaccepted" as const,
				),
				graceExit.then((exited) => exited ? "exited" as const : "unaccepted" as const),
				...(requestTimeout ? [requestTimeout] : []),
			]);
			if (requestTimer) clearTimeout(requestTimer);
			if (first === "exited") {
				return true;
			}
			requested = first === "accepted";
		}
		if (this.#exited) {
			return true;
		}

		// `requested` acknowledges only the public request. It never substitutes for the
		// child's actual exit event.
		if (!requested && this.#platform !== "win32") {
			try {
				handle.kill("SIGTERM");
			} catch {
				// Contained: the escalation still runs against the owned handle.
			}
			if (this.#exited) {
				return true;
			}
		}

		// This is the remainder of the original grace window, not a second post-request
		// grace period. On Windows nothing is sent until the forced escalation below.
		const settled = await graceExit;
		if (settled || this.#exited) {
			return true;
		}
		// Record the force attempt before invoking a native API that may throw or
		// partially complete; it is never evidence that the child actually exited.
		this.#forceAttempted = true;
		try {
			// Public node-pty's Windows signal argument is unsupported; its
			// no-argument kill is the forced owned-handle operation there.
			if (this.#platform === "win32") {
				handle.kill();
			} else {
				handle.kill("SIGKILL");
			}
		} catch {
			// Contained: truthfully reported below if the child never settles.
		}
		const exited = await this.waitForExit(request.killMs);
		if (!exited) {
			this.#events?.onStopUnconfirmed(performance.now() - startedAtMs);
		}
		return exited;
	}

	#disposeExitSubscription(): void {
		disposeQuietly(this.#exitSubscription);
		this.#exitSubscription = undefined;
	}

	#disposeOutputSubscription(): void {
		disposeQuietly(this.#outputSubscription);
		this.#outputSubscription = undefined;
	}

	#disposeReadErrorSubscription(): void {
		disposeQuietly(this.#readErrorSubscription);
		this.#readErrorSubscription = undefined;
	}
}

/** Disposal is best effort: the observed exit stays the source of truth if it fails. */
function disposeQuietly(subscription: Subscription | undefined): void {
	try {
		subscription?.dispose();
	} catch {
		// Contained, as above.
	}
}

/**
 * Subscribe to the pinned PTY's inherited EventEmitter error channel. The
 * pinned UnixTerminal attaches one internal socket error handler and throws
 * unexpected errors if there is no second listener; `on`/`removeListener`
 * forward to that same socket in the installed 1.2.0-beta.15 runtime.
 */
function subscribePtyReadErrors(pty: InstancePty, listener: (error: Error) => void): Subscription {
	if (typeof pty.on !== "function" || typeof pty.removeListener !== "function") {
		throw new Error("PTY error event subscription is unavailable");
	}
	let disposed = false;
	const onError = (error: Error): void => {
		const code = (error as NodeJS.ErrnoException).code;
		if (disposed || (typeof code === "string" && (
			code.includes("EAGAIN") || code.includes("EIO") || code.includes("errno 5")
		))) {
			return;
		}
		listener(error);
	};
	pty.on("error", onError);
	return {
		dispose: () => {
			if (disposed) return;
			disposed = true;
			// Keep the second listener throughout native error dispatch.
			setImmediate(() => {
				try {
					pty.removeListener?.("error", onError);
				} catch {
					// Listener cleanup remains best-effort after confirmed exit.
				}
			});
		},
	};
}
