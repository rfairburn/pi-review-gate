/**
 * The display-only statusLine evidence ledger for ONE owned native Claude run.
 *
 * The acquisition controller owns root-scope classification, identity proof and
 * the owner callbacks. This ledger owns only the ordering and publication facts
 * those decisions need: the visit/loss boundary, the last published sample, the
 * transcript cutoff for model evidence, one pending sample, and the newest
 * published model. It performs no I/O and retains no owner callback.
 *
 * Every operation receives an immutable snapshot of the binding facts it needs.
 * Title effects are delivered synchronously through the supplied capability at
 * the same point as the old acquisition callback, after the ledger has committed
 * its ordering and model state. That ordering is part of the contract: a
 * reentrant owner callback must never be able to make an older sample win.
 */

import { nativePeerModel } from "./native-peer-model";
import {
  nativeHookMonotonicMs,
  type ClaudeStatusLineObservation,
} from "./native-hook-protocol";

/** The acquisition-owned facts needed to fence one statusLine operation. */
export interface NativeClaudeStatusLineBinding {
  readonly sessionId: string | null;
  readonly boundIdentity: string | null;
  readonly reportedIdentity: string | null;
  readonly identitySuspended: boolean;
  readonly conversationEnded: boolean;
  readonly restoreExpected: string | null;
  readonly restoreAwaitingProof: boolean;
}

/** One synchronous display effect requested by a statusLine transition. */
export interface NativeClaudeStatusLineEffect {
  readonly kind: "title";
  readonly conversationId: string;
  readonly title: string | null;
}

/** The acquisition-owned capability that applies display effects. */
export interface NativeClaudeStatusLineEffectSink {
  apply(effect: NativeClaudeStatusLineEffect): void;
}

export interface NativeClaudeStatusLineLedgerOptions {
  /** False for a run without the managed statusLine lane. */
  readonly enabled?: boolean;
  /** Monotonic relay clock; injectable for deterministic owner tests. */
  readonly now?: () => number;
}

interface NativeClaudeStatusLinePublishedModel {
  readonly conversationId: string;
  readonly modelId: string;
  readonly at: number;
}

/** Per-run statusLine ordering, pending evidence, and published model. */
export class NativeClaudeStatusLineLedger {
  readonly #enabled: boolean;
  readonly #now: () => number;

  #statusLineBoundaryAt = -1;
  #lastStatusLineAt = -1;
  // A changed transcript can reuse the same session ID. Its model still
  // requires a newer sample, even if title handling treats it as compaction.
  #modelTranscriptBoundaryAt = -1;
  #pendingStatusLine: ClaudeStatusLineObservation | undefined;
  /**
   * The model identifier the newest PUBLISHED statusLine sample stated for its
   * exact conversation, stamped with that sample's relay start. Display-only
   * evidence: it never moves identity, titles, delivery, or status, and it is
   * withdrawn by the same visit fences, gaps, ends, and disposal as titles.
   */
  #statusLineModel: NativeClaudeStatusLinePublishedModel | undefined;
  #disposed = false;

  constructor(options: NativeClaudeStatusLineLedgerOptions = {}) {
    if (options.now !== undefined && typeof options.now !== "function") {
      throw new RangeError("native Claude statusLine ledger requires a monotonic clock");
    }
    this.#enabled = options.enabled ?? true;
    this.#now = options.now ?? (() => nativeHookMonotonicMs());
  }

  /** Accept one display sample without giving it lifecycle authority. */
  accept(
    observation: ClaudeStatusLineObservation,
    binding: NativeClaudeStatusLineBinding,
    effects: NativeClaudeStatusLineEffectSink,
  ): void {
    if (this.#disposed || !this.#enabled) return;
    const stamp = observation.relayStartedAtMs;
    if (stamp > this.#now() || stamp <= Math.max(this.#statusLineBoundaryAt, this.#lastStatusLineAt)) return;
    const id = observation.session_id;
    if (binding.restoreAwaitingProof && id !== binding.restoreExpected) return;
    if (!this.#publish(observation, binding, effects)
      && stamp > (this.#pendingStatusLine?.relayStartedAtMs ?? -1)) {
      // A callback can arrive before its start hook or owner activation. Keep
      // just one fact in this run; neither it nor its id can move the binding.
      this.#pendingStatusLine = observation;
    }
  }

  /**
   * Offer the one staged sample after proof or owner acceptance. The pending
   * slot is cleared after publication, deliberately: a reentrant callback runs
   * while that slot still contains the sample being published.
   */
  flush(binding: NativeClaudeStatusLineBinding, effects: NativeClaudeStatusLineEffectSink): void {
    if (this.#disposed || !this.#enabled) return;
    const sample = this.#pendingStatusLine;
    if (sample === undefined) return;
    if (sample.session_id !== binding.boundIdentity
      || sample.relayStartedAtMs <= Math.max(this.#statusLineBoundaryAt, this.#lastStatusLineAt)
      || this.#publish(sample, binding, effects)) this.#pendingStatusLine = undefined;
  }

  /**
   * Apply a root start that acquisition has classified as a NEW VISIT. First
   * proof and same-visit compaction are intentionally not routed here.
   */
  rootStart(
    stamp: number | undefined,
    binding: NativeClaudeStatusLineBinding,
    effects: NativeClaudeStatusLineEffectSink,
  ): void {
    if (this.#disposed || !this.#enabled) return;
    const at = stamp ?? this.#now();
    // First proof establishes identity, not when a callback could start. Keep
    // any earlier gap cutoff. Compaction of the live UUID is not a visit.
    const advances = at > this.#statusLineBoundaryAt;
    if (advances) this.#statusLineBoundaryAt = at;
    // A new visit carries no model: only a sample started after it can state one.
    const model = this.#statusLineModel;
    if (model !== undefined
      && (model.at <= at || model.conversationId !== binding.boundIdentity)) this.#statusLineModel = undefined;
    if (advances && at > this.#lastStatusLineAt && binding.boundIdentity !== null
      && binding.boundIdentity === binding.reportedIdentity) {
      this.#emit({ kind: "title", conversationId: binding.boundIdentity, title: null }, effects);
    }
  }

  /** A transcript change requires a fresh model sample, even for one session id. */
  transcriptChanged(stamp: number | undefined): void {
    if (this.#disposed) return;
    this.#modelTranscriptBoundaryAt = Math.max(this.#modelTranscriptBoundaryAt, stamp ?? this.#now());
    this.#statusLineModel = undefined;
  }

  /** The proved binding was positively withdrawn without a new root start. */
  identityWithdrawn(): void {
    if (this.#disposed) return;
    this.#statusLineModel = undefined;
  }

  /**
   * Fence a stamped SessionEnd or an unstamped loss. A stamped end retains only
   * a different conversation's sample that started after the end; an unstamped
   * end or unknown loss holds neither pending nor published evidence.
   */
  fence(endStamp?: number, endedSessionId?: string | null): void {
    if (this.#disposed || !this.#enabled) return;
    const stamp = endedSessionId == null ? undefined : endStamp;
    this.#statusLineBoundaryAt = Math.max(this.#statusLineBoundaryAt, stamp ?? this.#now());
    const pending = this.#pendingStatusLine;
    // An older end may be delivered after a successor's callback. Keep that
    // sample only if it started after the stamped end; the successor still has
    // to prove its own visit. An unstamped end or unknown loss holds nothing.
    this.#pendingStatusLine = stamp !== undefined && pending !== undefined
      && pending.session_id !== endedSessionId && pending.relayStartedAtMs > this.#statusLineBoundaryAt
      ? pending : undefined;
    // The published model follows the same rule: an unstamped end or loss holds
    // nothing, and a stamped end keeps only another conversation's later sample.
    const model = this.#statusLineModel;
    this.#statusLineModel = stamp !== undefined && model !== undefined
      && model.conversationId !== endedSessionId && model.at > this.#statusLineBoundaryAt
      ? model : undefined;
  }

  /**
   * Read the newest published model only for the exact live, proved,
   * owner-accepted root identity. This query has no effects or state changes.
   */
  currentModel(
    conversationId: string,
    lossAt: number,
    binding: NativeClaudeStatusLineBinding,
  ): string | undefined {
    const model = this.#statusLineModel;
    if (this.#disposed || model === undefined || model.at <= lossAt || !this.#enabled
      || typeof conversationId !== "string" || conversationId !== model.conversationId
      || binding.identitySuspended || binding.conversationEnded
      || conversationId !== binding.sessionId || conversationId !== binding.boundIdentity
      || conversationId !== binding.reportedIdentity) return undefined;
    return model.modelId;
  }

  /** Final statusLine cleanup; idempotent and silent. */
  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#pendingStatusLine = undefined;
    this.#statusLineModel = undefined;
  }

  /** Commit one sample before invoking its display effect. */
  #publish(
    observation: ClaudeStatusLineObservation,
    binding: NativeClaudeStatusLineBinding,
    effects: NativeClaudeStatusLineEffectSink,
  ): boolean {
    const id = observation.session_id;
    if (binding.identitySuspended || binding.conversationEnded || id !== binding.sessionId
      || id !== binding.boundIdentity || id !== binding.reportedIdentity) return false;
    // Set before calling out: an older callback can never undo a newer name,
    // including when the newest sample omitted the name or a caption masks it.
    this.#lastStatusLineAt = observation.relayStartedAtMs;
    // The newest sample alone states the model: one without a valid identifier
    // withdraws it. The title report below is unchanged either way.
    const modelId = nativePeerModel(observation.model_id);
    this.#statusLineModel = modelId !== undefined && observation.relayStartedAtMs > this.#modelTranscriptBoundaryAt
      ? { conversationId: id, modelId, at: observation.relayStartedAtMs } : undefined;
    if (!observation.title_unusable) {
      this.#emit({ kind: "title", conversationId: id, title: observation.session_name ?? null }, effects);
    }
    return true;
  }

  #emit(effect: NativeClaudeStatusLineEffect, effects: NativeClaudeStatusLineEffectSink): void {
    try {
      effects.apply(effect);
    } catch {
      // A display-only consumer cannot turn a metadata sample into a status gap.
    }
  }
}
