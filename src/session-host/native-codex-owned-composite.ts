/**
 * One synchronous owned Codex composite lease: the actual owned app-server
 * backend plus the private native TUI relay in front of it.
 *
 * This module adds no new factory abstraction, configuration surface, manager,
 * port scan, provider hook, or control path. It decorates an existing
 * {@linkcode OwnedCodexBackendFactory} and answers the exact existing
 * {@linkcode OwnedCodexBackendLease} contract:
 *
 * - `factory(request)` initializes any private capture, calls the wrapped
 *   backend factory SYNCHRONOUSLY, and returns the wrapping lease immediately.
 *   It retains the actual backend lease before any await, so every stop,
 *   retirement, and settlement path reaches the child the factory created.
 * - `status()` is the backend lease's own status verbatim. No relay or probe
 *   fact is allowed to rewrite the backend's process truth.
 * - readiness resolves only after the backend's own readiness, the owner's
 *   read-only pre-attach loaded-thread census (plus, for a restore launch, the
 *   exact saved conversation's admission read), any requested native named
 *   preparation and its actual socket close, and the relay's own readiness.
 *   A confirmed backend `exitObserved` is never admitted, even while both
 *   captured readers are still draining and settlement is still pending.
 * - the ready value's `endpoint` and `readObserverBearer()` are the ACTUAL
 *   backend's observer lane; `createTuiConnection()` is the ACTUAL relay's TUI
 *   lane, so the genuine TUI's `--remote` names the relay and the observer
 *   still dials the backend.
 * - settlement resolves only after the backend's own proof (genuine exit plus
 *   both captured readers' natural ends), the relay's own real listener/socket
 *   close proof when a relay ever started, and the actual socket close proofs
 *   for the census and any named preparation (not merely initiated closes).
 *   It never rejects or treats a stop acknowledgement, timer, or stream
 *   destroy as proof.
 *
 * ## Ordering that is deliberately strict
 *
 * 1. backend readiness;
 * 2. read-only `initialize` + `thread/loaded/list` against the EXACT backend
 *    endpoint, before the relay is listening and before any TUI exists. An
 *    empty terminal page is the only fresh-backend witness this module can
 *    produce. It is a fact, never a root selection: no thread id, page item,
 *    or "only loaded thread" is adopted from it. A restore launch then reads
 *    exactly its saved conversation on the same connection (admission only;
 *    see "Exact restored conversation admission" below);
 * 3. for a fresh named startup only, require the empty census and prepare one
 *    exact named thread on the raw backend, before starting the relay;
 * 4. relay start, with the retained relay lease;
 * 5. relay readiness.
 *
 * For unnamed launches, a census failure, non-empty census or timeout only
 * withdraws the retained root-facts source; the census itself is not an
 * admission gate (restore admission is separate). The census result and
 * its socket-close proof are separate: readiness uses only the result, while
 * settlement waits for the socket's own close, so a draining probe cannot
 * block native work and a still-open probe can never be claimed settled. A
 * status failure is not a transport failure. A real relay failure is different:
 * a launch whose TUI endpoint did not bind cannot proceed, so both owned
 * resources are asked to stop and readiness rejects with a closed composite
 * error without widening the backend's own failure codes.
 *
 * ## Exact restored conversation admission (restore mode)
 *
 * A launch request carrying `resumeConversationId` B is a RESTORE launch. Fresh
 * unnamed launches (no B or title) ignore `workspace`, and a census failure
 * never blocks their TUI.
 *
 * For a restore launch the retained binder is created with B, and the SAME
 * read-only pre-attach probe, after its loaded-thread census, additionally
 * reads exactly B (`thread/read` with `includeTurns: false`) and compares B's
 * provider cwd with the request's exact workspace at the transport's decode
 * edge. The read is ADMISSION only: it proves that THIS owned backend knows B as
 * a parentless thread of this workspace, it binds nothing, and it never adopts
 * anything from the census, history, or a list. A saved B that is not loaded
 * (`notLoaded`) is the ordinary cold state and is admitted. Only the genuine
 * TUI's own successful resume of B (proved later inside the binder) can name a
 * candidate. The census still decides only the binder's empty-backend witness.
 *
 * A malformed B, a missing workspace, a missing or refused B, an unreadable
 * row, another thread's row, a child row, a different workspace, or any probe
 * failure is a closed `restore-unavailable` readiness failure BEFORE the relay
 * (and therefore any TUI) exists. It uses the existing creation-failure path:
 * both owned resources are asked to stop exactly once, and settlement still
 * waits for the backend's own proof and the probe's own socket-close proof.
 * There is no fresh or picker fallback.
 *
 * ## Fresh named startup
 *
 * A launch with a title and workspace, but no saved conversation, requires an
 * empty census before its one bounded native preparation. After exact name
 * readback and socket close, the created UUID becomes the binder's exact
 * initial resume expectation, not a binding. The genuine TUI must still prove
 * its own resume and first turn. Refusal never falls back to an unnamed launch.
 *
 * ## Stop and settlement algebra
 *
 * `requestStop()` is an idempotent intent latch. It aborts this module's own
 * pre-attach operations, requests the backend stop, and requests the relay
 * stop exactly once per resource. It synthesizes no settlement. A backend
 * settlement requests the relay stop; that is what makes a fully owned relay
 * settlement reachable. A late readiness answer, a late relay answer, or a late
 * capability adoption after a stop or after the backend ended starts nothing.
 *
 * The relay's own metadata tap and forwarding are never detached or stopped by
 * a consumer unsubscribing from the exposed root-facts source: the source owns
 * only its watcher registration.
 *
 * ## Private root tool evidence (#772 phase 1)
 *
 * A launch request that carries the owner-private `rootToolEvidence` sink gets
 * one additional, entirely private path: the relay's existing bounded
 * backend-to-client decode edge also feeds a root-item evidence capture, which
 * keeps only what the SAME retained root-facts binder has already proved (exact
 * connection, selection, bound root thread, actual turn) and notes one redacted
 * bounded observation per confirmed root tool stage to that sink.
 *
 * - A request without the sink — every existing launch — builds nothing and
 *   behaves exactly as before.
 * - The sink is read from the launch request only. It never enters the ready
 *   value, the status source, the callback-facts reader, a snapshot, a roster, a
 *   log, or the wire, and nothing about it changes readiness, status, stop, or
 *   settlement.
 * - The capture reads the binder and never writes it: the shared binder and the
 *   status surface are unchanged, and no eligibility or policy decision is made
 *   here.
 * - A throwing sink is contained by the capture, exactly like a throwing
 *   observer.
 */

import type { prepareNamedNativeCodexThread } from "./native-codex-named-start";
import type {
  OwnedCodexBackendLaunchIdentity,
  OwnedCodexBackendLease,
  OwnedCodexBackendReady,
  OwnedCodexBackendSettlement,
  OwnedCodexBackendStatus,
} from "./native-codex-backend";
import type { OwnedCodexBackendFactory, OwnedCodexBackendLaunchRequest } from "./instances";
import { isNativeConversationId } from "./native-conversation";
import {
  NATIVE_CODEX_RPC_DEFAULT_REQUEST_TIMEOUT_MS,
  NativeCodexRpcTransport,
  nativeCodexWorkspaceMatches,
  readNativeCodexRpcEndpoint,
  type NativeCodexRpcEndpoint,
} from "./native-codex-rpc";
import {
  startNativeCodexTuiRelay,
  type NativeCodexTuiRelayInput,
  type NativeCodexTuiRelayLease,
  type NativeCodexTuiRelayReadiness,
  type NativeCodexTuiRelayRootEdgeNotice,
} from "./native-codex-tui-relay";
import {
  createNativeCodexTuiRootFactsBinder,
  type NativeCodexTuiRootCallbackFactsReader,
  type NativeCodexTuiRootFactsBinder,
  type NativeCodexTuiRootFactsSnapshot,
  type NativeCodexTuiRootFactsSource,
} from "./native-codex-tui-root-facts";
import {
  createNativeCodexRootItemEvidenceCapture,
  type NativeCodexRootItemEvidenceCapture,
} from "./native-codex-root-item-evidence";
import { isValidRenameName, MAX_SESSION_SPAWN_TITLE_BYTES } from "./protocol";

/** The manager-private addition to the existing launch request. */
export type RelayedOwnedCodexBackendLaunchRequest = OwnedCodexBackendLaunchRequest & {
  /** Keep the same owned conversation through an exact TUI reconnect. */
  readonly reconnectRecovery?: true;
  /** Exact SessionSpawn title; never combined with a saved resume intent. */
  readonly namedStartupTitle?: string;
  /** Owner-private uncertainty, set before preparation and cleared only on proof that no start was sent. */
  readonly noteNamedStartupMayHaveCreatedThread?: (possible: boolean) => void;
};

type NamedStartupRequest = {
  readonly title: string;
  readonly workspace: string;
  readonly noteMayHaveCreatedThread?: (possible: boolean) => void;
};

export interface RelayedOwnedCodexPreAttachCensus {
  /** The loaded-thread census result. Readiness uses only this. */
  readonly threadIds: Promise<readonly string[]>;
  /**
   * Resolves only after the probe's own read-only socket has actually closed
   * (or when no socket was ever opened). Readiness NEVER waits for it; only
   * composite settlement does, so a status read that failed or a socket still
   * draining can never block the genuine native TUI.
   */
  readonly closed: Promise<void>;
  /**
   * Restore mode only: whether THIS backend positively knows the expected
   * conversation as a parentless thread whose provider cwd is the expected
   * workspace. Absent means unproven (a restore is then refused); it is never
   * assumed. Fresh mode ignores it.
   */
  readonly restoredThread?: Promise<boolean>;
}

/**
 * The exact restore expectation handed to the pre-attach probe: the admitted
 * conversation UUID and the row's exact canonical workspace. Owner-private.
 */
export interface RelayedOwnedCodexRestoreExpectation {
  readonly conversationId: string;
  readonly workspace: string;
}

/**
 * The composite decorator's inputs. `backend` is an existing owned backend
 * factory (for example the production owned launcher). The remaining members
 * are narrow focused-test seams; production uses the real transports and relay.
 */
export interface RelayedOwnedCodexBackendOptions {
  readonly backend: OwnedCodexBackendFactory;
  /**
   * Test seam: the one pre-attach read-only census. Production omits it and
   * gets the existing observer transport's `initialize` + `thread/loaded/list`
   * probe, whose `closed` proof is the underlying socket's own close event.
   */
  readonly preAttachCensus?: (
    backend: OwnedCodexBackendReady,
    signal: AbortSignal,
    restore?: RelayedOwnedCodexRestoreExpectation,
  ) => RelayedOwnedCodexPreAttachCensus;
  /**
   * Test seam: the one named preparation. Like the real operation, a seam must
   * return its close proof if it acquires any socket; a synchronous throw is
   * allowed only before acquisition.
   */
  readonly prepareNamedStartup?: typeof prepareNamedNativeCodexThread;
  /** Test seam: the one relay start. Production omits it. */
  readonly startRelay?: (input: NativeCodexTuiRelayInput) => NativeCodexTuiRelayLease;
}

/** Closed composite-only readiness failures. Backend failures keep their code. */
export type NativeCodexOwnedCompositeFailureCode =
  | "backend-ended"
  | "relay-failed"
  /** Restore mode: the exact saved conversation/workspace was not admitted. */
  | "restore-unavailable"
  /** Fresh named mode: the requested native startup was not proved ready. */
  | "named-startup-unavailable"
  | "stopped";

/** A composite failure whose message is its closed code and carries no provider text. */
export class NativeCodexOwnedCompositeError extends Error {
  readonly code: NativeCodexOwnedCompositeFailureCode;

  constructor(code: NativeCodexOwnedCompositeFailureCode) {
    super(`native Codex owned composite readiness failed: ${code}`);
    this.name = "NativeCodexOwnedCompositeError";
    this.code = code;
  }
}

/**
 * Build the composite factory from one existing owned backend factory. The
 * returned factory accepts the existing request plus optional private named
 * startup metadata. This does not change any launch plan or public shape.
 */
export function createRelayedOwnedCodexBackendFactory(
  options: RelayedOwnedCodexBackendOptions,
): (request: RelayedOwnedCodexBackendLaunchRequest) => OwnedCodexBackendLease {
  assertCompositeOptions(options);
  return (request) => new RelayedOwnedCodexBackendLease(request, options);
}

class RelayedOwnedCodexBackendLease implements OwnedCodexBackendLease {
  readonly #identity: OwnedCodexBackendLaunchIdentity;
  readonly #backend: OwnedCodexBackendLease;
  readonly #options: RelayedOwnedCodexBackendOptions;
  readonly #reconnectRecovery: boolean;
  // Named startup installs its exact-initial-resume binder before anything can
  // observe these facts. Ordinary and saved launches keep their original binder.
  #facts: NativeCodexTuiRootFactsBinder;
  readonly #factsSource: NativeCodexTuiRootFactsSource;
  readonly #callbackFactsReader: NativeCodexTuiRootCallbackFactsReader;
  /**
   * The launch's private root-evidence capture, present only when the request
   * carried a review sink. It is never exposed on the ready value or anywhere
   * else: the sink it was given is the only way out.
   */
  readonly #rootEvidence: NativeCodexRootItemEvidenceCapture | undefined;
  readonly #onAcceptedUserSteer?: (threadId: string, turnId: string) => void;
  readonly #readiness: Promise<OwnedCodexBackendReady>;
  readonly #settlement: Promise<OwnedCodexBackendSettlement>;
  readonly #abortSignal: AbortSignal | undefined;
  /**
   * Restore launches only: `"admissible"` carries the exact expectation, and
   * `"refused"` means the request already cannot be admitted (malformed B or
   * no workspace). Undefined is a fresh launch, exactly as before.
   */
  readonly #restore:
    | { readonly status: "admissible"; readonly expectation: RelayedOwnedCodexRestoreExpectation }
    | { readonly status: "refused" }
    | undefined;
  /** Undefined is unnamed; null is a named request that must be refused. */
  readonly #namedStartup: NamedStartupRequest | null | undefined;

  #readinessResolve!: (ready: OwnedCodexBackendReady) => void;
  #readinessReject!: (error: unknown) => void;
  #settlementResolve!: (settlement: OwnedCodexBackendSettlement) => void;
  #readinessState: "pending" | "fulfilled" | "rejected" = "pending";
  #settlementState: "pending" | "settled" = "pending";

  #stopRequested = false;
  #backendStopRequested = false;
  #backendSettled = false;
  #backendSettlement: OwnedCodexBackendSettlement | undefined;
  #relay: NativeCodexTuiRelayLease | undefined;
  #relayStopRequested = false;
  #relaySettled = false;
  #relayDeclined = false;
  #probe: AbortController | undefined;
  #probeFinished = true;
  #probeClosed = true;
  #namedStartupClosed = true;
  #onAbort: (() => void) | undefined;

  constructor(
    request: RelayedOwnedCodexBackendLaunchRequest,
    options: RelayedOwnedCodexBackendOptions,
  ) {
    const identity = request.identity;
    const signal: AbortSignal | undefined = request.signal;
    this.#identity = Object.freeze({
      leaseId: identity.leaseId,
      generation: identity.generation,
    });
    this.#options = options;
    this.#reconnectRecovery = request.reconnectRecovery === true;
    // Only an admissible restore configures the binder with B. A fresh launch
    // keeps the exact fresh-only binder; a refused restore never reaches a TUI.
    this.#namedStartup = readNamedStartupRequest(request);
    let restore = this.#namedStartup === undefined ? readRestoreRequest(request) : undefined;
    const rootToolEvidence = request.rootToolEvidence;
    if (rootToolEvidence?.noteAcceptedUserSteer) {
      this.#onAcceptedUserSteer = (threadId, turnId) => {
        if (this.#facts.reviewTurnSignal(threadId, turnId)?.aborted === false) {
          rootToolEvidence.noteAcceptedUserSteer?.(threadId, turnId);
        }
      };
    }
    const reviewTurnProof = rootToolEvidence !== undefined;
    let facts: NativeCodexTuiRootFactsBinder;
    try {
      facts = createNativeCodexTuiRootFactsBinder({ reviewTurnProof, reconnectRecovery: this.#reconnectRecovery,
        ...(restore?.status === "admissible" ? { resumeConversationId: restore.expectation.conversationId } : {}),
      });
    } catch {
      restore = Object.freeze({ status: "refused" as const });
      facts = createNativeCodexTuiRootFactsBinder({ reviewTurnProof });
    }
    this.#restore = restore;
    this.#facts = facts;
    // #772: one review lane's private root-evidence capture, and ONLY for a
    // launch that carried the sink. Absence is every existing launch: nothing is
    // created here and no second path exists. The capture reads this retained
    // binder and never writes it, so the shared binder and status surface are
    // untouched and no eligibility or policy decision happens on this path.
    this.#rootEvidence = rootToolEvidence === undefined
      ? undefined
      : createNativeCodexRootItemEvidenceCapture({
        facts: () => this.#facts.current(),
        sink: rootToolEvidence,
      });
    this.#factsSource = Object.freeze({
      current: (): NativeCodexTuiRootFactsSnapshot => this.#facts.current(),
      peerModel: (connectionId: string, threadId: string) => this.#relay?.peerModel?.(connectionId, threadId),
      watch: (listener: (snapshot: NativeCodexTuiRootFactsSnapshot) => void): (() => void) => this.#facts.watch(listener),
    });
    this.#callbackFactsReader = Object.freeze({
      callbackFacts: () => this.#facts.callbackFacts(),
      peerStartupFacts: () => {
        // Re-read at admission and immediately before the callback writes.
        // A TUI turn/start can be pending while the observer still reports idle.
        const facts = this.#facts.peerStartupFacts();
        return facts && this.#relay?.peerTurnStartClear?.(facts.runId, facts.threadId) === true ? facts : null;
      },
      ...(rootToolEvidence === undefined ? {} : {
        reviewTurnSignal: (threadId: string, turnId: string) => this.#facts.reviewTurnSignal(threadId, turnId),
      }),
      // #682: the same retained binder's handshake version read, from the
      // genuine TUI's own initialize response on THIS lease's relay.
      callbackBackendVersion: () => this.#facts.callbackBackendVersion(),
      // #682: the same version for this relay generation before any root is
      // bound; discovery metadata only, never a call or delivery proof.
      discoveryBackendVersion: () => this.#facts.discoveryBackendVersion(),
      // #911: the same retained binder's server input fence for this relay
      // generation's bound root; never published.
      callbackServerInput: () => this.#facts.callbackServerInput(),
      // #1060: whether the current stop is the user's own interrupt; diagnostics only.
      callbackUserInterrupt: () => this.#facts.callbackUserInterrupt(),
      onCallbackStopCleared: (listener: () => void) => this.#facts.onCallbackStopCleared(listener),
    });
    this.#abortSignal = signal;

    this.#readiness = new Promise<OwnedCodexBackendReady>((resolve, reject) => {
      this.#readinessResolve = resolve;
      this.#readinessReject = reject;
    });
    // The caller is expected to observe readiness. Retaining a failed lease for
    // settlement must not become an unhandled rejection in the meantime.
    void this.#readiness.catch(() => undefined);
    this.#settlement = new Promise<OwnedCodexBackendSettlement>((resolve) => {
      this.#settlementResolve = resolve;
    });

    // All private capture setup (including sink validation) has succeeded. Only
    // now invoke the backend factory, and retain its exact lease synchronously.
    // A factory throw still propagates unchanged.
    this.#backend = options.backend(request);

    // Attach to the backend's own settlement BEFORE anything is awaited, so a
    // proven exit that lands while readiness is still racing is never missed.
    // The backend lease contract is "never rejects"; a violating rejection is
    // not proof, so settlement stays pending (fail closed).
    try {
      void this.#backend.settlement.then(
        (settlement) => this.#onBackendSettled(settlement),
        () => undefined,
      );
    } catch {
      // A lease without an observable settlement cannot prove anything. Leave
      // settlement pending rather than inventing an exit.
    }

    if (signal !== undefined) {
      const onAbort = (): void => this.requestStop();
      this.#onAbort = onAbort;
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) {
        // Abort before any continuation: nothing is awaited or created.
        this.requestStop();
      }
    }

    void this.#runReadiness().catch(() => {
      // A programming fault must still stop the owned resources and fail
      // readiness closed without dropping any retained close obligation.
      this.#rejectComposite(this.#namedStartup !== undefined && this.#relay === undefined
        ? "named-startup-unavailable" : "relay-failed");
      this.#stopOwnedResources();
    });
    Object.freeze(this);
  }

  get identity(): OwnedCodexBackendLaunchIdentity {
    return this.#identity;
  }

  get readiness(): Promise<OwnedCodexBackendReady> {
    return this.#readiness;
  }

  get settlement(): Promise<OwnedCodexBackendSettlement> {
    return this.#settlement;
  }

  /** The backend lease's own lifecycle facts, verbatim. Never rewritten. */
  status(): OwnedCodexBackendStatus {
    return this.#backend.status();
  }

  requestStop(): void {
    if (this.#stopRequested) return;
    this.#stopRequested = true;
    if (this.#relay === undefined) this.#relayDeclined = true;
    this.#abortProbe();
    if (this.#readinessState === "pending") {
      this.#readinessState = "rejected";
      this.#readinessReject(new NativeCodexOwnedCompositeError("stopped"));
    }
    this.#stopOwnedResources();
    this.#maybeSettle();
  }

  /* ------------------------------------------------------------ readiness */

  async #runReadiness(): Promise<void> {
    let backendReady: OwnedCodexBackendReady;
    let rawReadiness: Promise<OwnedCodexBackendReady>;
    try {
      rawReadiness = this.#backend.readiness;
      backendReady = await rawReadiness;
    } catch (error) {
      // The backend's own closed failure is propagated unchanged; the composite
      // adds no backend failure code.
      this.#rejectBackend(error);
      return;
    }
    if (this.#readinessState !== "pending") return;
    if (this.#stopRequested) {
      this.#rejectComposite("stopped");
      return;
    }
    if (this.#backendEnded()) {
      this.#rejectComposite("backend-ended");
      return;
    }

    const named = this.#namedStartup;
    if (named !== undefined && (named === null || backendReady.tuiRootFacts !== undefined
      || backendReady.tuiRootCallbackFacts !== undefined || backendReady.namedStartupConversationId !== undefined
      || !this.#namedBackendIsCurrent(rawReadiness))) {
      this.#refuseNamedStartup();
      return;
    }

    // Read-only census against the exact owned endpoint with no relay or TUI.
    // Restore additionally reads exactly its saved conversation in this probe.
    const restore = this.#restore;
    const probe = this.#startProbe(
      backendReady,
      restore?.status === "admissible" ? restore.expectation : undefined,
    );
    let census: "empty" | "not-empty" | "unavailable";
    try {
      const ids: unknown = await probe.threadIds;
      if (!Array.isArray(ids)) census = "unavailable";
      else census = ids.length === 0 ? "empty" : "not-empty";
    } catch {
      census = "unavailable";
    }
    let restoreAdmitted = false;
    if (restore?.status === "admissible") {
      try {
        restoreAdmitted = (await probe.restoredThread) === true;
      } catch {
        restoreAdmitted = false;
      }
    }
    if (named === undefined) {
      if (census === "empty") this.#facts.attestEmptyBackend();
      else this.#facts.withdraw(census === "not-empty" ? "backend-not-empty" : "backend-attestation-unavailable");
    }

    if (this.#readinessState !== "pending") return;
    if (this.#stopRequested) {
      this.#rejectComposite("stopped");
      return;
    }
    if (this.#backendEnded()) {
      this.#rejectComposite("backend-ended");
      return;
    }
    if (restore !== undefined && !restoreAdmitted) {
      // The exact saved conversation was not admitted on THIS backend. No relay
      // and no TUI exist yet; the existing creation-failure path asks both owned
      // resources to stop, and settlement still waits for their real proofs.
      this.#relayDeclined = true;
      this.#stopOwnedResources();
      this.#rejectComposite("restore-unavailable");
      return;
    }

    let namedStartupConversationId: string | undefined;
    if (named !== undefined) {
      if (census !== "empty") {
        this.#refuseNamedStartup();
        return;
      }
      try {
        namedStartupConversationId = await this.#prepareNamedStartup(named, rawReadiness);
      } catch {
        // Neither provider nor seam errors are exposed. An acquired socket
        // remains a settlement obligation even when its result is unreadable.
      }
      if (this.#readinessState !== "pending") return;
      if (this.#backendEnded()) {
        this.#rejectComposite("backend-ended");
        return;
      }
      if (namedStartupConversationId === undefined || !this.#namedBackendIsCurrent(rawReadiness)) {
        this.#refuseNamedStartup();
        return;
      }
      // Reuse the exact resume proof, not the saved restore path: only the
      // genuine TUI's own correlated resume can propose this candidate.
      this.#facts = createNativeCodexTuiRootFactsBinder({
        reviewTurnProof: this.#rootEvidence !== undefined,
        reconnectRecovery: this.#reconnectRecovery,
        resumeConversationId: namedStartupConversationId,
      });
      this.#facts.attestEmptyBackend();
    }

    // Synchronous retained relay creation after the last admission fence.
    const startRelay = this.#options.startRelay ?? startNativeCodexTuiRelay;
    let relay: NativeCodexTuiRelayLease;
    try {
      relay = startRelay({
        backend: backendReady,
        onMetadata: (event) => {
          // The binder is fed first, so a capture reading the binder in the same
          // notification sees exactly the state this event just produced — and
          // the snapshot from BEFORE this event is read first, because scanner
          // loss withdraws the facts on that very event. Without the prior
          // scope, a stream gap could only ever be reported as "no authority",
          // which names neither the root thread nor the turn it cost the review.
          const previous = this.#rootEvidence === undefined
            ? undefined
            : this.#facts.current();
          this.#facts.observe(event);
          this.#rootEvidence?.observeLifecycle(event, previous);
        },
        ...(this.#rootEvidence === undefined
          ? {}
          : {
            onRootItemEdge: (notice: NativeCodexTuiRelayRootEdgeNotice): void => {
              this.#facts.observeReviewTurnEdge(notice);
              this.#rootEvidence?.observeEdge(notice);
            },
            onAcceptedUserSteer: this.#onAcceptedUserSteer,
          }),
      });
    } catch {
      // A synchronous relay refusal (invalid owned capability) means no TUI
      // endpoint exists; both owned resources are asked to stop.
      this.#relayDeclined = true;
      this.#stopOwnedResources();
      this.#rejectComposite("relay-failed");
      return;
    }
    this.#relay = relay;
    // If a named start retires reentrantly during relay creation, the stop
    // path could not see this handle yet. Retain it and complete that stop.
    if (named !== undefined && this.#readinessState !== "pending") this.#stopRelay();
    void relay.settlementPromise.then(
      () => this.#onRelaySettled(),
      () => {
        // For named startup a seam violating the never-reject contract has
        // not proved its close. Keep the existing unnamed behavior unchanged.
        if (named === undefined) this.#onRelaySettled();
      },
    );

    let relayReady: NativeCodexTuiRelayReadiness;
    try {
      relayReady = await relay.readinessPromise;
    } catch {
      if (this.#readinessState !== "pending") return;
      if (this.#stopRequested) this.#rejectComposite("stopped");
      else if (this.#backendEnded()) this.#rejectComposite("backend-ended");
      else this.#rejectComposite("relay-failed");
      this.#stopOwnedResources();
      return;
    }
    if (this.#readinessState !== "pending") return;
    if (this.#stopRequested) {
      this.#stopOwnedResources();
      this.#rejectComposite("stopped");
      return;
    }
    if (this.#backendEnded()) {
      this.#stopOwnedResources();
      this.#rejectComposite("backend-ended");
      return;
    }

    // Dual-lane capability: the observer dials the actual backend; the genuine
    // TUI dials the actual relay. The root-facts source is the composite's own
    // private retained state, not a wire or roster shape.
    const ready: OwnedCodexBackendReady = {
      endpoint: backendReady.endpoint,
      readObserverBearer: (): string => backendReady.readObserverBearer(),
      createTuiConnection: () => relayReady.createTuiConnection(),
      tuiRootFacts: this.#factsSource,
      // #682: the same retained binder's owner-private callback read, apart from
      // the status source (which stays current/watch only).
      tuiRootCallbackFacts: this.#callbackFactsReader,
    };
    if (namedStartupConversationId !== undefined) {
      // Direct owner access only: do not copy into a spread or serialized shape.
      Object.defineProperty(ready, "namedStartupConversationId", { value: namedStartupConversationId });
    }
    if (named !== undefined && !this.#namedBackendIsCurrent(rawReadiness)) {
      this.#refuseNamedStartup();
      return;
    }
    this.#readinessState = "fulfilled";
    this.#readinessResolve(Object.freeze(ready));
  }

  /* ------------------------------------------------------------ named startup */

  #namedBackendIsCurrent(rawReadiness: Promise<OwnedCodexBackendReady>): boolean {
    const stillStarting = (): boolean => this.#readinessState === "pending"
      && !this.#stopRequested && !this.#backendSettled && this.#abortSignal?.aborted !== true
      && this.#probe?.signal.aborted !== true;
    if (!stillStarting()) return false;
    try {
      const { leaseId, generation } = this.#identity;
      const { identity, readiness } = this.#backend;
      const status = this.#backend.status();
      return readiness === rawReadiness
        && identity.leaseId === leaseId && identity.generation === generation
        && status.identity.leaseId === leaseId && status.identity.generation === generation
        && status.phase === "ready" && status.ready === true && status.stopRequested === false
        && status.childWitnessed === true && status.spawnObserved === true && status.exitObserved === false
        && status.childErrorObserved === false && status.readerErrorObserved === false && status.settled === false
        && stillStarting();
    } catch {
      return false;
    }
  }

  async #prepareNamedStartup(
    { workspace, title, noteMayHaveCreatedThread }: NamedStartupRequest,
    rawReadiness: Promise<OwnedCodexBackendReady>,
  ): Promise<string | undefined> {
    // The transport uses this module's own observer endpoint decoder. Load it
    // only here, with a retained raw lease, avoiding a top-level runtime cycle.
    const prepare = this.#options.prepareNamedStartup
      ?? (await import("./native-codex-named-start")).prepareNamedNativeCodexThread;
    const signal = this.#probe?.signal;
    const timeoutMs = NATIVE_CODEX_RPC_DEFAULT_REQUEST_TIMEOUT_MS;
    const deadline = performance.now() + timeoutMs;
    let preparing = true;
    const isCurrent = (): boolean => preparing && performance.now() < deadline && this.#namedBackendIsCurrent(rawReadiness);
    if (signal === undefined || !isCurrent()) return undefined;

    // Once handed off, thread/start may have taken effect even if naming fails
    // and every owned resource settles. This is not a receipt or proof of creation.
    noteMayHaveCreatedThread?.(true);
    if (!isCurrent()) {
      noteMayHaveCreatedThread?.(false);
      return undefined;
    }

    // Own the close obligation BEFORE invoking the seam, which may reenter
    // stop. Only actual close, or a synchronous pre-acquisition throw, clears it.
    this.#namedStartupClosed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    try {
      let attempt: ReturnType<typeof prepare>;
      try {
        attempt = prepare({ lease: this.#backend, workspace, title, isCurrent, signal, timeoutMs });
      } catch {
        noteMayHaveCreatedThread?.(false); // The seam may only throw before acquiring a socket.
        this.#namedStartupClosed = true;
        this.#maybeSettle();
        return undefined;
      }
      // Observe both promises even if a seam's other property is unreadable.
      const outcome = (async () => attempt.outcome)().then((value) => {
        if (value.kind === "failed" && value.startMayHaveRun === false) noteMayHaveCreatedThread?.(false);
        return value;
      });
      void outcome.catch(() => undefined);
      const socketClosed = attempt.socketClosed;
      if (!(socketClosed instanceof Promise)) return undefined;
      const closed = socketClosed.then(() => {
        this.#namedStartupClosed = true;
        this.#maybeSettle();
      });
      void closed.catch(() => undefined);
      const confirmed = outcome.then(async (value) => {
        if (value.kind !== "ready" || value.workspace !== workspace) return undefined;
        const id = value.conversationId;
        if (!isNativeConversationId(id)) return undefined;
        await closed;
        return id;
      });
      // The transport has its own deadline; defensively bound the composite
      // wait too. A deadline never substitutes for proof of socket close.
      const interrupted = new Promise<undefined>((resolve) => {
        onAbort = () => resolve(undefined);
        signal.addEventListener("abort", onAbort, { once: true });
        timer = setTimeout(onAbort, Math.max(0, deadline - performance.now()));
        if (signal.aborted) onAbort();
      });
      const id = await Promise.race([confirmed, interrupted]);
      return isCurrent() ? id : undefined;
    } finally {
      preparing = false;
      clearTimeout(timer);
      if (onAbort !== undefined) signal.removeEventListener("abort", onAbort);
    }
  }

  #refuseNamedStartup(): void {
    this.#rejectComposite("named-startup-unavailable");
    this.#stopOwnedResources();
  }

  /* ------------------------------------------------------------ probe */

  #startProbe(
    backend: OwnedCodexBackendReady,
    restore: RelayedOwnedCodexRestoreExpectation | undefined,
  ): { readonly threadIds: Promise<readonly string[]>; readonly restoredThread: Promise<boolean> } {
    const controller = new AbortController();
    this.#probe = controller;
    this.#probeFinished = false;
    this.#probeClosed = false;
    let census: RelayedOwnedCodexPreAttachCensus;
    try {
      const create = this.#options.preAttachCensus ?? createOwnedBackendPreAttachCensus;
      census = restore === undefined
        ? create(backend, controller.signal)
        : create(backend, controller.signal, restore);
    } catch {
      census = {
        threadIds: Promise.reject(new Error("pre-attach census seam threw")),
        closed: Promise.resolve(),
      };
    }
    const threadIds = Promise.resolve(census.threadIds);
    void threadIds.catch(() => undefined);
    // A restore proof the probe did not supply is unproven, never assumed.
    const restoredThread = restore === undefined
      ? Promise.resolve(false)
      : census.restoredThread === undefined
        ? Promise.resolve(false)
        : Promise.resolve(census.restoredThread).then((admitted) => admitted === true, () => false);
    // Readiness progression uses only the results. The close proof is a separate
    // settlement gate, so a slowly closing (or failed) probe cannot block the
    // genuine native TUI, while settlement can never claim a still-open probe.
    void Promise.allSettled([threadIds, restoredThread]).then(() => this.#finishProbe());
    void Promise.resolve(census.closed).then(
      () => this.#closeProbe(),
      // A rejected close proof is not proof: settlement stays pending.
      () => undefined,
    );
    return { threadIds, restoredThread };
  }

  #finishProbe(): void {
    this.#probeFinished = true;
    this.#maybeSettle();
  }

  #closeProbe(): void {
    this.#probeClosed = true;
    this.#maybeSettle();
  }

  #abortProbe(): void {
    const controller = this.#probe;
    if (controller === undefined || controller.signal.aborted) return;
    try {
      controller.abort();
    } catch {
      // An abort listener throw is contained; the probe's own deadlines remain.
    }
  }

  /* ------------------------------------------------------------ stop and settlement */

  #stopOwnedResources(): void {
    this.#abortProbe();
    if (!this.#backendStopRequested) {
      this.#backendStopRequested = true;
      try {
        this.#backend.requestStop();
      } catch {
        // Stop intent is idempotent by contract; a throw here is contained and
        // settlement still requires the backend's own proof.
      }
    }
    this.#stopRelay();
  }

  #stopRelay(): void {
    const relay = this.#relay;
    if (relay === undefined || this.#relayStopRequested) return;
    this.#relayStopRequested = true;
    try {
      relay.requestStop();
    } catch {
      // The relay's own close events still drive its settlement.
    }
  }

  #onBackendSettled(settlement: OwnedCodexBackendSettlement): void {
    if (this.#backendSettled) return;
    this.#backendSettled = true;
    this.#backendSettlement = settlement;
    // A proven backend exit makes the relay unreachable for its purpose, and
    // its own real close proof is part of this composite's settlement. This is
    // the ONLY place the backend settlement crosses into relay authority.
    this.#abortProbe();
    if (this.#relay === undefined) this.#relayDeclined = true;
    if (this.#namedStartup !== undefined) this.#rejectComposite("backend-ended");
    this.#stopRelay();
    this.#maybeSettle();
  }

  #onRelaySettled(): void {
    if (this.#relaySettled) return;
    this.#relaySettled = true;
    this.#maybeSettle();
  }

  #maybeSettle(): void {
    if (this.#settlementState !== "pending") return;
    if (!this.#backendSettled) return;
    if (!this.#probeFinished) return;
    if (!this.#probeClosed || !this.#namedStartupClosed) return;
    if (this.#relay === undefined) {
      // Settlement may resolve only once no relay can ever be created.
      if (!this.#relayDeclined) return;
    } else if (!this.#relaySettled) {
      return;
    }
    const proof = this.#backendSettlement;
    if (proof === undefined) return;
    this.#settlementState = "settled";
    this.#removeAbortListener();
    this.#settlementResolve(proof);
  }

  #backendEnded(): boolean {
    if (this.#backendSettled) return true;
    try {
      // The backend's own synchronous state is already settled before its
      // promise reaction runs, so this closes the last interleaving window
      // between an awaited continuation and a queued settlement callback.
      const status = this.#backend.status();
      // A genuine exit is already fatal to TUI admission while both captured
      // readers are still draining and settlement is therefore still pending.
      return status.settled === true || status.exitObserved === true;
    } catch {
      return true;
    }
  }

  #rejectComposite(code: NativeCodexOwnedCompositeFailureCode): void {
    if (this.#readinessState !== "pending") return;
    this.#readinessState = "rejected";
    if (this.#relay === undefined) this.#relayDeclined = true;
    this.#abortProbe();
    this.#maybeSettle();
    this.#readinessReject(new NativeCodexOwnedCompositeError(code));
  }

  #rejectBackend(error: unknown): void {
    if (this.#readinessState !== "pending") return;
    this.#readinessState = "rejected";
    if (this.#relay === undefined) this.#relayDeclined = true;
    this.#abortProbe();
    this.#maybeSettle();
    this.#readinessReject(error);
  }

  #removeAbortListener(): void {
    const signal = this.#abortSignal;
    const onAbort = this.#onAbort;
    if (signal === undefined || onAbort === undefined) return;
    signal.removeEventListener("abort", onAbort);
    this.#onAbort = undefined;
  }
}

/**
 * The production pre-attach census: the existing read-only observer transport's
 * `initialize` plus ONE `thread/loaded/list` page against the exact owned
 * backend endpoint (plus, for a restore launch, ONE `thread/read` of exactly the
 * saved conversation after it, on the same connection). The transport's own
 * handshake/request deadlines bound the whole probe, and the socket is closed
 * once every read it made has settled (and on abort).
 *
 * `closed` is a distinct proof from the census result: it is the transport's
 * own `socketClosed` promise, which settles only on the underlying WebSocket's
 * real `close` event (or a positively never-opened, irreversibly disposed
 * case), not when `close()` merely initiates an asynchronous WebSocket close.
 * Readiness uses only `threadIds`; settlement waits for `closed`.
 *
 * A nonempty page is returned as-is (the caller withdraws the fresh source), and
 * an empty first page with a further cursor is NOT proof of emptiness, so the
 * probe fails closed instead of walking an unbounded page space or adopting a
 * loaded thread.
 */
function createOwnedBackendPreAttachCensus(
  backend: OwnedCodexBackendReady,
  signal: AbortSignal,
  restore?: RelayedOwnedCodexRestoreExpectation,
): RelayedOwnedCodexPreAttachCensus {
  const refused = (error: unknown): RelayedOwnedCodexPreAttachCensus => ({
    threadIds: Promise.reject(error),
    closed: Promise.resolve(),
    ...(restore === undefined ? {} : { restoredThread: Promise.resolve(false) }),
  });
  let endpoint: NativeCodexRpcEndpoint;
  try {
    endpoint = readNativeCodexOwnedObserverEndpoint(backend);
  } catch (error) {
    // No socket was created, so the close proof is already complete.
    return refused(error);
  }
  if (signal.aborted) {
    return refused(new Error("pre-attach census aborted"));
  }

  let transport: NativeCodexRpcTransport;
  try {
    transport = new NativeCodexRpcTransport({ endpoint });
  } catch (error) {
    // Construction refusal happens before any socket exists.
    return refused(error);
  }
  // The transport's own physical-close proof, retained for the whole probe
  // lifetime and independent of the census result. `close()` below only
  // initiates the close; this promise resolves from the actual WebSocket
  // `close` event (or the positively never-opened disposal case).
  const closed = transport.socketClosed;
  const closeTransport = (): void => {
    try {
      transport.close();
    } catch {
      // Closing is an intentional probe action; its failure is not a native
      // lease fact. A failed close leaves `closed` pending (fail closed).
    }
  };
  const onAbort = (): void => closeTransport();
  signal.addEventListener("abort", onAbort, { once: true });

  const connected = transport.connect();
  void connected.catch(() => undefined);
  const threadIds = (async (): Promise<readonly string[]> => {
    await connected;
    const page = await transport.listLoadedThreadIds();
    if (page.threadIds.length === 0 && page.nextCursor !== null) {
      throw new Error("pre-attach census page is not terminal");
    }
    return page.threadIds;
  })();
  // The composite observes this rejection; this branch only prevents an
  // unhandled rejection if readiness was already rejected by a stop.
  void threadIds.catch(() => undefined);

  // Restore admission runs strictly AFTER the census on the same connection, so
  // reading B can never make the census itself observe a loaded thread. It is
  // the exact known B only: no list, no history, no other thread.
  const restoredThread = restore === undefined
    ? undefined
    : threadIds.then(() => undefined, () => undefined).then(async (): Promise<boolean> => {
        await connected;
        const read = await transport.readThreadInWorkspace(restore.conversationId, restore.workspace);
        return read !== null
          && read.row.threadId === restore.conversationId
          && read.row.parentThreadId === null
          && read.workspaceMatches;
      }).catch(() => false);

  // One close for the whole probe, after every read it makes has settled (or
  // on abort, which rejects whatever is still pending).
  void Promise.allSettled([threadIds, restoredThread ?? Promise.resolve(false)]).then(() => {
    signal.removeEventListener("abort", onAbort);
    closeTransport();
  });
  return { threadIds, closed, ...(restoredThread === undefined ? {} : { restoredThread }) };
}

function readNamedStartupRequest(
  request: RelayedOwnedCodexBackendLaunchRequest,
): NamedStartupRequest | null | undefined {
  const title: unknown = request.namedStartupTitle;
  if (title === undefined) return undefined;
  const workspace: unknown = request.workspace;
  if (request.resumeConversationId !== undefined
    || !isValidRenameName(title) || Buffer.byteLength(title, "utf8") > MAX_SESSION_SPAWN_TITLE_BYTES
    || Buffer.from(title, "utf8").toString("utf8") !== title
    || typeof workspace !== "string" || !nativeCodexWorkspaceMatches(workspace, workspace)
    || Buffer.from(workspace, "utf8").toString("utf8") !== workspace) return null;
  const noteMayHaveCreatedThread = request.noteNamedStartupMayHaveCreatedThread;
  if (noteMayHaveCreatedThread !== undefined && typeof noteMayHaveCreatedThread !== "function") return null;
  return { title, workspace, noteMayHaveCreatedThread };
}

/**
 * Read the restore expectation off one launch request. Fresh requests (no
 * `resumeConversationId`) answer undefined and keep the exact fresh behavior;
 * `workspace` alone never makes a launch a restore. A restore whose B is not one
 * exact provider UUID, or which carries no usable workspace, is refused here so
 * it can never reach a TUI.
 */
function readRestoreRequest(
  request: OwnedCodexBackendLaunchRequest,
):
  | { readonly status: "admissible"; readonly expectation: RelayedOwnedCodexRestoreExpectation }
  | { readonly status: "refused" }
  | undefined {
  const conversationId: unknown = request.resumeConversationId;
  if (conversationId === undefined) return undefined;
  const workspace: unknown = request.workspace;
  if (!isNativeConversationId(conversationId) || typeof workspace !== "string" || workspace.length === 0) {
    return Object.freeze({ status: "refused" as const });
  }
  return Object.freeze({
    status: "admissible" as const,
    expectation: Object.freeze({ conversationId, workspace }),
  });
}

/**
 * Derive the existing observer endpoint from the lease's own banner endpoint.
 *
 * Exported because the host's owned status reader needs the SAME certified
 * grammar for the SAME private capability: the banner string is validated here
 * (numeric IPv4 loopback `ws:`, no credentials, no query, no fragment, no path)
 * and the bearer is reached only through the lease's accessor. A second copy of
 * this parsing would be a second URL grammar with its own SSRF surface.
 */
export function readNativeCodexOwnedObserverEndpoint(
  backend: Pick<OwnedCodexBackendReady, "endpoint" | "readObserverBearer">,
): NativeCodexRpcEndpoint {
  let url: URL;
  try {
    url = new URL(backend.endpoint);
  } catch {
    throw new Error("owned Codex backend endpoint is not a URL");
  }
  if (
    url.protocol !== "ws:"
    || url.hostname !== "127.0.0.1"
    || url.username !== ""
    || url.password !== ""
    || url.search !== ""
    || url.hash !== ""
    || (url.pathname !== "" && url.pathname !== "/")
  ) {
    throw new Error("owned Codex backend endpoint is not a private loopback WebSocket");
  }
  const port = Number(url.port);
  const read = readNativeCodexRpcEndpoint({
    kind: "loopback-ws",
    host: "127.0.0.1",
    port,
    authorization: { scheme: "bearer", token: () => backend.readObserverBearer() },
  });
  if (read.status !== "valid") {
    throw new Error("owned Codex backend endpoint is not usable for the pre-attach census");
  }
  return read.endpoint;
}

function assertCompositeOptions(options: RelayedOwnedCodexBackendOptions): void {
  if (typeof options !== "object" || options === null) {
    throw new TypeError("relayed owned Codex options must be an object");
  }
  if (typeof options.backend !== "function") {
    throw new TypeError("relayed owned Codex options.backend must be a function");
  }
  if (options.preAttachCensus !== undefined && typeof options.preAttachCensus !== "function") {
    throw new TypeError("relayed owned Codex options.preAttachCensus must be a function");
  }
  if (options.prepareNamedStartup !== undefined && typeof options.prepareNamedStartup !== "function") {
    throw new TypeError("relayed owned Codex options.prepareNamedStartup must be a function");
  }
  if (options.startRelay !== undefined && typeof options.startRelay !== "function") {
    throw new TypeError("relayed owned Codex options.startRelay must be a function");
  }
}
