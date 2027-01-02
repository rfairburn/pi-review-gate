/**
 * Which evidence method governs one native conversation's review window, and
 * what may publish or invalidate that choice.
 *
 * Synchronous, and free of I/O. The coordinator keeps the baselines, checkpoint
 * custody, activity marks, observations and notices that follow from a decision
 * made here; the hook transaction keeps deciding whether a staged decision is
 * published. So a plan changes nothing by itself: what it would change comes
 * back as an effect for that transaction to commit.
 */

import {
  effectiveReviewEvidenceSettings,
  type EffectiveReviewEvidenceSettings,
  type ReviewGateConfig,
} from "../config";
import { primaryEvidencePolicy, type PrimaryEvidenceSession, type ReviewEvidencePolicy } from "../review-evidence";
import type { ReviewBaseline, ReviewWindow } from "../state";
import type { StagedWindowEffect } from "./native-review-hook-transaction";

/**
 * Why one prompt failed to arm its window, and why no later prompt may capture
 * into that window either (see {@linkcode NativeReviewEvidenceBasis.disable}).
 * `tools_only` is the configured method without a proved observation scope,
 * `capture` is an eligible snapshot failure, and `aborted` is a prompt arm the
 * provider hang-up or the request's own deadline ended before it armed.
 */
export type ReviewDisabledReason = "tools_only" | "capture" | "aborted";

/** What the host proved about the turn a prompt belongs to. */
export type ScopeProof = "exact" | "provisional" | "unproved" | "unscoped";

/** The session-wide fallback fact. The shared settings transition uses it too,
 * so it stays in the review state and is only reached from here. */
export interface SessionFallbackPort {
  latched(): boolean;
  latch(): void;
}

/** The published basis, as the review intake saves it. */
export interface SavedEvidenceBasis {
  readonly structured: boolean;
  readonly toolOnly: boolean;
  readonly provisional?: string;
  readonly disabled?: ReviewDisabledReason;
}

export interface ArmBasis {
  /** A capture policy governs this window: the published one, or `publication`. */
  readonly structured: boolean;
  readonly policy: Pick<ReviewEvidencePolicy, "toolOnly" | "snapshotFailureFallback" | "sessionFallback">;
  /** Why an earlier prompt already failed to arm this same window. */
  readonly disabled?: ReviewDisabledReason;
  /** Freezes this prompt's settings on the window, once its hook is accepted. */
  readonly publication?: StagedWindowEffect;
}

export interface SettlementBasis {
  /** For the shared run. Its session fact is private to this settlement. */
  readonly policy: ReviewEvidencePolicy;
  /**
   * The effect that publishes a fallback the run latched privately. `mayPublish`
   * is asked before that private fact is read, and only for a settlement that
   * could own one, because asking can itself give up the hook's boundary.
   */
  fallbackLatch(mayPublish: () => boolean): (() => void) | undefined;
}

export interface StopBasis {
  readonly structured: boolean;
  /** `foreign` is a proved different turn; `unproved` cannot spend the matching
   * Stop's retry. `exact` is asked only for a Stop the basis does not accept. */
  ownership(stop: { readonly matched: boolean; readonly turnId: string | undefined; readonly exact: () => boolean }):
    "owned" | "foreign" | "unproved";
  settle(stop: { readonly baseline: ReviewBaseline; readonly config: ReviewGateConfig; readonly matched: boolean }): SettlementBasis;
}

export class NativeReviewEvidenceBasis {
  /** The reviewer's materialized config omits `review.evidence`. Keep the
   * configured preference distinct from any automatic fallback basis. */
  private published: { readonly window: ReviewWindow; readonly config: Pick<ReviewGateConfig, "review"> } | undefined;
  /** A legacy route cannot arm Tools only, but can switch an armed snapshot
   * window to it. Remember the choice even if a later capture fails. */
  private unscopedToolOnly = false;
  /** An arm-time fallback whose Codex turn has not yet been proved. */
  private provisionalTurn: string | undefined;
  /**
   * The window whose prompt arm failed to attach a baseline, mirroring Pi's
   * `reviewDisabledWindow`: a later arm of THAT window never captures, so work
   * the failed turn left unreviewed can never be certified by a later baseline.
   * Per window, so once the window closes (its `Stop` retires a window with no
   * baseline) the next window arms normally.
   */
  private disabled: { readonly window: ReviewWindow; readonly reason: ReviewDisabledReason } | undefined;

  constructor(private readonly session: SessionFallbackPort) {}

  /** Whether the window's configured method is Tools only. An automatic fallback
   * is not a configured method. */
  toolOnly(window: ReviewWindow): boolean {
    return this.published?.window === window
      ? effectiveReviewEvidenceSettings(this.published.config).primaryToolOnly
      : this.unscopedToolOnly;
  }

  isDisabled(window: ReviewWindow): boolean { return this.disabled?.window === window; }

  /**
   * Mark the window a prompt just failed to arm, so no later arm captures into
   * it. A window that already owns a baseline is never marked: the later prompts
   * of an armed window must keep reusing that baseline, which is what they do.
   * The FIRST reason is kept for the window's whole life — nothing in a disabled
   * window retries the capture, so a later prompt under different settings can
   * only answer for the failure this window actually had.
   */
  disable(window: ReviewWindow | undefined, reason: ReviewDisabledReason): void {
    if (window && window.baseline === undefined && !this.isDisabled(window)) this.disabled = { window, reason };
  }

  /**
   * The basis one prompt arms under. A policy already published for the window
   * still belongs to it. Otherwise a scoped prompt brings its own, which is not
   * frozen on the shared window until that arm finishes with ownership.
   */
  planArm(window: ReviewWindow | undefined, config: ReviewGateConfig, scopeSupplied: boolean): ArmBasis {
    const fresh = scopeSupplied && window && this.published?.window !== window
      ? { window, config: { review: { evidence: effectiveReviewEvidenceSettings(config) } } }
      : undefined;
    const governing = fresh ?? this.published;
    const structured = governing !== undefined && governing.window === window;
    const { toolOnly, snapshotFailureFallback, sessionFallback } = structured
      ? primaryEvidencePolicy(governing.config, { primarySnapshotFallback: this.session.latched() })
      : primaryEvidencePolicy(config);
    return {
      structured,
      policy: { toolOnly, snapshotFailureFallback, sessionFallback },
      disabled: window && this.disabled?.window === window ? this.disabled.reason : undefined,
      publication: fresh && { window: fresh.window, commit: () => { this.published = fresh; } },
    };
  }

  sessionFallbackLatched(): boolean { return this.session.latched(); }

  /** A snapshot-failure fallback was armed. Only a proved turn may make it the
   * session's basis; a provisional one holds it for its own Stop to confirm. */
  commitFallback(provisional: boolean, turnId: string | undefined): void {
    if (provisional) this.provisionalTurn = turnId;
    else this.session.latch();
  }

  /** Whether a provisional prompt is a different turn from the one holding an
   * unconfirmed fallback, whose tool basis it must not inherit. */
  replacesProvisional(turnId: string | undefined): boolean {
    return this.provisionalTurn !== undefined && turnId !== undefined && turnId !== this.provisionalTurn;
  }

  /** Whether an armed prompt's observations may open on its window. Without a
   * scope that needs the original route: no published policy of ANY window. */
  admitsObservations(proof: ScopeProof, turnId: string | undefined, config: ReviewGateConfig): boolean {
    return (proof === "exact" || proof === "provisional"
      || (proof === "unscoped" && this.published === undefined && !primaryEvidencePolicy(config).toolOnly))
      && (this.provisionalTurn === undefined || this.provisionalTurn === turnId);
  }

  /** Freeze the policy one Stop settles under, before that Stop yields. */
  openStop(window: ReviewWindow, scopeSupplied: boolean): StopBasis {
    const captured = this.published?.window === window ? this.published.config : undefined;
    const structured = scopeSupplied || captured !== undefined;
    return {
      structured,
      ownership: ({ matched, turnId, exact }) => {
        if (this.provisionalTurn === undefined || (matched && turnId === this.provisionalTurn)) return "owned";
        return exact() && turnId !== this.provisionalTurn ? "foreign" : "unproved";
      },
      settle: ({ baseline, config, matched }) => {
        // The shared run evaluates the latch and its warning using a private session
        // fact. Commit it only once this request can deliver its outcome. A retained
        // checkpoint still has to verify on retry, even if an earlier no-review
        // settlement latched the session for subsequent windows.
        const session: PrimaryEvidenceSession = { primarySnapshotFallback: this.session.latched() || undefined };
        return {
          policy: settlementPolicy(structured, baseline, captured ?? config, config, matched, session),
          fallbackLatch: (mayPublish) => structured && matched && mayPublish() && session.primarySnapshotFallback
            ? () => {
              this.session.latch();
              this.provisionalTurn = undefined;
            } : undefined,
        };
      },
    };
  }

  /**
   * Publish a changed method at the same boundary as the shared baseline swap.
   * `reset` is an explicit Tools only selection: what the window collected until
   * now is no longer evidence. `retained` is the switch back to workspace
   * evidence, whose intake belongs to the same exchange and must survive.
   */
  publishMethod(window: ReviewWindow, evidence: EffectiveReviewEvidenceSettings): "reset" | "retained" {
    if (this.published?.window === window) this.published = { window, config: { review: { evidence } } };
    else this.unscopedToolOnly = evidence.primaryToolOnly;
    if (!evidence.primaryToolOnly) return "retained";
    this.provisionalTurn = undefined;
    return "reset";
  }

  /** Nothing here outlives its window; the next one arms normally. */
  closeWindow(): void {
    this.published = undefined;
    this.unscopedToolOnly = false;
    this.provisionalTurn = undefined;
    this.disabled = undefined;
  }

  /** Published facts only: a staged policy is not yet this window's. */
  snapshot(window: ReviewWindow): SavedEvidenceBasis {
    return {
      structured: this.published?.window === window,
      toolOnly: this.toolOnly(window),
      provisional: this.provisionalTurn,
      disabled: this.disabled?.window === window ? this.disabled.reason : undefined,
    };
  }

  /** Adopt a saved basis its reader has already validated. */
  restore(window: ReviewWindow, saved: SavedEvidenceBasis): void {
    if (saved.structured) this.published = { window, config: { review: { evidence: { primaryToolOnly: saved.toolOnly } } } };
    else this.unscopedToolOnly = saved.toolOnly;
    if (saved.disabled) this.disabled = { window, reason: saved.disabled };
    this.provisionalTurn = saved.provisional;
  }
}

/** `captured` is the window's frozen choice, or the current one if it has none. */
function settlementPolicy(structured: boolean, baseline: ReviewBaseline, captured: Pick<ReviewGateConfig, "review">,
  config: ReviewGateConfig, matched: boolean, session: PrimaryEvidenceSession): ReviewEvidencePolicy {
  if (!structured) return primaryEvidencePolicy(config);
  if (baseline.kind === "tool") return primaryEvidencePolicy(baseline.fallback ? captured : config, session);
  return {
    ...primaryEvidencePolicy(captured),
    // Keep the armed method and basis; a new checkpoint failure is decided
    // by this Stop's fallback setting, not by the prompt's setting.
    ...(baseline.kind === "checkpoint"
      ? { snapshotFailureFallback: effectiveReviewEvidenceSettings(config).snapshotFailureFallback } : {}),
    ...(matched ? { session } : {}),
  };
}
