/**
 * #175/#25: the one authoritative parent-checkpoint ledger, extracted from
 * the background controller. It owns parent-change sampling (admission
 * guards), landing-boundary guards, selective checkpointing against the
 * review window's owners, the landed-change review disposition, two-owner
 * composition, receipt-gated owner retirement, and unreferenced-composition
 * cleanup — the exact controller invariants, verbatim.
 *
 * #803: the selective parent review-evidence advance is optional bookkeeping.
 * Its own typed refusal or throw is reported synchronously as a warning and
 * handed to the caller's window seam — never thrown into the landing or
 * conflict-gate path, and never awaiting a notification — while every
 * independent precondition (admission provenance, workspace identity, Git
 * checkpoint-root resolution, repository association and descriptor/pin
 * ownership, the raw workspace and live-session binding, owner completeness,
 * the sidecar save/writer protocol) still fails closed at its own boundary, and
 * a failing advance's own cleanup status is reported separately from its result.
 *
 * The ledger owns no controller state: the controller passes live read
 * projections (config, state, cwd), the session-sidecar save callback and its
 * association snapshot at their existing read points, and an activity-context
 * seam that keeps group/task record lookup on the controller. The controller
 * remains the only caller of its delegation methods for force-merge/mark-clean
 * transactions; wave lifecycle runners consume the same ledger instance.
 */
import { GitCheckpointError, isCleanupUnconfirmed, unlessUnconfirmed } from "../checkpoint/errors";
import { lstat, realpath } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import {
  automaticPrimaryReviewEnabled,
  effectiveReviewSettings,
  type ReviewGateConfig,
} from "../config";
import { createWorkspaceSnapshot, type FileSnapshot, type WorkspaceSnapshot } from "../capture";
import { checkReviewCaptureSignal, ReviewCaptureTimeoutError, startReviewCaptureDeadline } from "../review-capture-deadline";
import {
  activeExchangeBaseline,
  checkpointReviewWindow,
  ownedReviewCheckpointDescriptors,
  snapshotOfReviewBaseline,
  type ReviewBaseline,
  type ReviewGateState,
  type ReviewWindow,
  type UnifiedReviewBaseline,
} from "../state";
import { compareToGitCheckpoint, loadGitCheckpoint } from "../git-checkpoint";
import { advanceParentGitReviewCheckpoint, advanceRawReviewCheckpoint, changedRawCheckpointPaths, freshGitCheckpointWorkspace, freshRawCheckpointGuard, loadReviewCheckpoint, releaseReviewCheckpoint, reviewCheckpointWorkspaceRoot, type ReviewCheckpointDescriptor, type SameRootGitHead } from "../review-checkpoint";
import { isProvenLostLiveArmedGitCheckpoint } from "../review-checkpoint-transition";
import { reviewCheckpointGitAbsence } from "../review-checkpoint";
import { reviewCheckpointDescriptorIdentity, type ExecutionAssociationsSnapshot } from "../session-state";
import type { BackgroundFaultContext, BackgroundFaultHooks } from "./background-controller";
import type { LandedReviewStatus } from "./force-merge-salvage";
import { recordReviewEvidenceNote } from "../evidence";
import { discoverWaveSource } from "./wave-repository";

/** No-follow identity of an already-canonical workspace directory, or
 * `undefined` when it cannot be observed at all. */
async function observeWorkspaceIdentity(dir: string): Promise<{ dev: bigint; ino: bigint } | undefined> {
  try {
    const now = await lstat(dir, { bigint: true });
    if (!now.isDirectory() || now.ino === 0n) return undefined;
    return { dev: now.dev, ino: now.ino };
  } catch {
    return undefined;
  }
}

/** A durable session-sidecar save by the serialized writer that owns retirement
 * of every unreferenced checkpoint owner (`ownersRetired`: retirement is that
 * writer's responsibility; a failed release stays in its ledger for its own
 * later retry). Bare `true` means durable save only: the controller must
 * retire its own old owners. */
export type ParentCheckpointSaveResult = void | boolean | { saved: true; ownersRetired: true };

/** Git refusal reasons that mean a descriptor/pin ownership check failed
 * (an intact generation belonging to another arm, or a descriptor its own
 * published record contradicts) rather than a capture against a valid owner. */
const GIT_OWNERSHIP_REASONS: ReadonlySet<string> = new Set([
  "malformed_descriptor", "descriptor_record_mismatch", "pin_ref_mismatch", "pin_generation_mismatch",
]);

/** The session writer uses this only after its serialized save-and-retire
 * operation finishes. A failed/unavailable save cannot issue a receipt. */
export async function acknowledgeOwnerRetiringSave(saveAndRetire: () => Promise<boolean>): Promise<ParentCheckpointSaveResult> {
  return await saveAndRetire() ? { saved: true, ownersRetired: true } : false;
}

/**
 * #1209: the parent conversation that owns the review window landed work can
 * enter. Pi's is the session the controller already runs in. A hosted Claude
 * Code or Codex row's belongs to its review coordinator. The ledger applies the
 * same rules to both; only what is listed here differs by harness.
 */
export interface ParentReviewHost {
  /** Whose automatic-review setting applies. */
  readonly provider: Parameters<typeof automaticPrimaryReviewEnabled>[1];
  /** Current settings, or `undefined` when they cannot be read. */
  config(): ReviewGateConfig | undefined;
  /** The live review state, or `undefined` when this parent has no review. */
  state(): ReviewGateState | undefined;
  /** Run in order with the owner's other uses of the window and its
   * checkpoints. Never call it again from inside `work`. `signal` cancels only
   * the wait for a turn. */
  serialize<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T>;
  /** Save the advanced window. Called only from inside `serialize`. */
  save(): Promise<ParentCheckpointSaveResult>;
}

/**
 * Live environment projections for the parent-checkpoint ledger. Config,
 * state, cwd, and the fault hook are read at each use — never captured — so
 * the ledger cannot freeze scheduled selections or stale review windows.
 */
export interface ParentCheckpointLedgerEnv {
  config(): ReviewGateConfig;
  state(): ReviewGateState;
  /** #1209: the hosted parent, for its provider, live policy settings and
   * order of work. Absent is Pi: its toggle, `config`, and no waiting. */
  parent?(): Pick<ParentReviewHost, "provider" | "config" | "serialize"> | undefined;
  cwd(): string;
  notify?(message: string): void | Promise<void>;
  /** Only true or a save-and-retirement receipt confirms a durable parent sidecar write. */
  onAssociationsChanged?(associations: ExecutionAssociationsSnapshot): ParentCheckpointSaveResult | Promise<ParentCheckpointSaveResult>;
  /** The controller's association snapshot for the durable sidecar save. */
  associationsSnapshot(): ExecutionAssociationsSnapshot;
  /** Records fault-context diagnostics against the owning task's activity; group lookup stays controller-side. */
  addActivityContext(context: BackgroundFaultContext, phase: string, message: string): void;
  /**
   * #803 handoff seam for a failed OPTIONAL parent review-evidence advance: the
   * ledger keeps the warning, both BEFORE owners, the window's evidence/event
   * offsets, and the landing, then hands the still-current window to the caller
   * exactly once so it can record its own runtime-only per-window marker.
   * Synchronous, never persisted, and never a second review or representation:
   * the ledger only reports that the advance did not happen, with the failing
   * operation and reason. Called only while the captured window and BOTH
   * original owners are still current, so a superseded landing never inherits
   * another landing's marker.
   */
  onReviewCheckpointAdvanceFailure?(window: ReviewWindow, detail: string): void;
  /** Deterministic fault hook, read live at each step. */
  faults?(): Pick<BackgroundFaultHooks, "checkpointParent"> | undefined;
}

/**
 * One authoritative parent-checkpoint ledger. Mutates the review window's
 * checkpoint owners in place (state.ts owns the review-window mechanics);
 * the session-sidecar acknowledgement receipt protocol is unchanged.
 */
export class ParentCheckpointLedger {
  constructor(private readonly env: ParentCheckpointLedgerEnv) {}

  reviewLandedChangesEnabled(): boolean {
    const parent = this.env.parent?.();
    const config = parent ? parent.config() : this.env.config();
    // Unreadable settings never establish that unreviewed work may leave the review.
    if (!config) return true;
    return automaticPrimaryReviewEnabled(config, parent?.provider ?? "pi")
      && effectiveReviewSettings(config).reviewLandedChanges;
  }

  private serialize<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const parent = this.env.parent?.();
    return parent ? parent.serialize(work, signal) : work();
  }

  /** Guard provenance, not a second parent baseline. At task admission record
   * which paths already differed from EACH verified parent checkpoint. Only
   * path identities are retained; no captured bytes replace checkpoint data. */
  async preTaskParentChanges(sourceRoot: string, signal?: AbortSignal): Promise<Map<ReviewCheckpointDescriptor, Set<string>>> {
    return (await this.serialize(() => this.parentChangeProvenance(sourceRoot, false), signal)).changes;
  }

  /**
   * #875: the fresh-execute-dispatch form of the admission guard. Every strict
   * caller (continuation, force-merge, and the landing-boundary refresh) keeps
   * `preTaskParentChanges` and its exact refusal behavior; only a fresh task
   * asks this question, and only so that a legitimate same-root checkpoint
   * format transition does not fail the task before its own wave base is
   * captured.
   *
   * `undefined` means "a distinct owner's before-state was POSITIVELY proven
   * unavailable by a genuine same-root format transition": the caller must not
   * use any guard provenance for selective parent advancement, so the whole
   * fresh task stays ineligible for it and its landed diff remains ordinary
   * review-window evidence. That is the only thing a transition can change.
   *
   * EVERY distinct owner is still validated on its own terms: a transition for
   * one owner never masks a corrupt, foreign, unverified, or otherwise refusing
   * owner, which still throws here and still fails admission before capture.
   * Nothing is re-armed, re-baselined, released, or reinterpreted, and no owner
   * or its evidence is discarded to make dispatch succeed.
   */
  async admitFreshTaskParentProvenance(
    sourceRoot: string, signal?: AbortSignal,
  ): Promise<Map<ReviewCheckpointDescriptor, Set<string>> | undefined> {
    const admission = await this.serialize(() => this.parentChangeProvenance(sourceRoot, true, signal), signal);
    return admission.transition ? undefined : admission.changes;
  }

  /** Shared guard implementation. `tolerateTransitions` only widens the two
   * positively-proven same-root transitions; every other outcome, including a
   * transition that could not be positively proven, keeps the strict refusal. */
  private async parentChangeProvenance(
    sourceRoot: string, tolerateTransitions: boolean, signal?: AbortSignal,
  ): Promise<{ changes: Map<ReviewCheckpointDescriptor, Set<string>>; transition: boolean }> {
    const changes = new Map<ReviewCheckpointDescriptor, Set<string>>();
    const canonicalSource = await realpath(sourceRoot);
    if (canonicalSource !== await realpath(this.env.cwd())) return { changes, transition: false };
    let observedMode: "git" | "raw" | undefined;
    let sawDifferentMode = false;
    let usedTransition = false;
    let provenHead: SameRootGitHead | undefined;
    let sawDifferentWorkspace = false;
    let provenWorkspace: { dev: bigint; ino: bigint } | undefined;
    const recheckRawMetadata: Array<() => Promise<boolean>> = [];
    /** Owners whose Git evidence was POSITIVELY PROVEN ABSENT at this root. Their
     * proof establishes absence, so the closing reload never demands bytes this
     * admission already accepted as unavailable. */
    const provenAbsent = new Set<ReviewCheckpointDescriptor>();
    /** What one successful owner check OBSERVED about the workspace the wave will
     * read: a successfully compared Git owner saw Git, a successfully compared raw
     * owner saw non-Git, a proven Git LOSS leaves the root non-Git, and a proven
     * Git GAIN leaves it Git. Once ANY owner's transition is used, every check
     * must agree on one mode: proofs earned against incompatible workspace states
     * are not one admission, because the first owner's unavailable before-state
     * would name a repository the wave does not capture. A compared owner is
     * allowed alongside a transition whenever both observed the same mode, and an
     * admission that uses no transition keeps its ordinary behavior exactly. */
    const recordMode = (mode: "git" | "raw", transition: boolean): void => {
      if (observedMode === undefined) observedMode = mode;
      else if (observedMode !== mode) sawDifferentMode = true;
      if (transition) usedTransition = true;
    };
    /** The directory each check was actually made against, carried across the
     * whole admission. This records the identity a PROOF established — the
     * live-arm identity behind a Git-loss proof, the bracketed identity a raw-gain
     * proof observed — not a later sample of the path, which a replacement
     * directory could simply inherit. Path equality proves nothing, and an
     * unobservable path is never treated as agreement. Enforced only when a
     * transition is used, so ordinary admission is unchanged. */
    const recordWorkspace = (now: { dev: bigint; ino: bigint } | undefined): void => {
      if (!now) sawDifferentWorkspace = true;
      else if (!provenWorkspace) provenWorkspace = now;
      else if (now.dev !== provenWorkspace.dev || now.ino !== provenWorkspace.ino) sawDifferentWorkspace = true;
    };
    const window = this.env.state().reviewWindow;
    const seen = new Set<ReviewCheckpointDescriptor>();
    for (const baseline of [window?.baseline, window?.activeExchange?.baseline]) {
      if (!baseline || baseline.kind !== "checkpoint" || seen.has(baseline.descriptor)) continue;
      seen.add(baseline.descriptor);
      if (await realpath(baseline.cwd) !== await realpath(sourceRoot)) throw new Error("Parent checkpoint belongs to a different workspace.");
      // Fresh admission brackets even a merely-compared owner, so a later
      // transition cannot be justified by a check of a workspace that has since
      // been replaced. Strict callers keep their existing behavior untouched.
      if (tolerateTransitions) recordWorkspace(await observeWorkspaceIdentity(canonicalSource));
      if (baseline.descriptor.kind === "git") {
        // A nested session still owns the same workspace, but its Git review
        // checkpoint is rooted at the enclosing repository. Keep the session
        // cwd and repo-relative change paths unchanged; the Git loader checks
        // the descriptor's repository identity before comparison.
        const checkpointRoot = await reviewCheckpointWorkspaceRoot(sourceRoot, baseline.descriptor);
        const descriptor = baseline.descriptor.checkpoint;
        const loaded = await loadGitCheckpoint(checkpointRoot, descriptor);
        if (loaded.status !== "ok") {
          // #875: the loader's own outcome, plus the exact live-arm/local
          // metadata and workspace-continuity proof, is the only thing that can
          // turn this into "unavailable parent evidence" instead of a refusal.
          // The proof never revalidates the absent bytes, so this owner gets no
          // provenance entry at all: it cannot be advanced, and its evidence is
          // retained rather than compared or replaced.
          if (tolerateTransitions
            && await isProvenLostLiveArmedGitCheckpoint(sourceRoot, descriptor, loaded, signal)) {
            recordMode("raw", true);
            provenAbsent.add(baseline.descriptor);
            // The identity the loss proof itself required: this exact descriptor
            // object's live arm at this canonical root.
            const armed = freshGitCheckpointWorkspace(descriptor);
            recordWorkspace(armed?.root === canonicalSource ? armed : undefined);
            continue;
          }
          throw parentGuardRefusal(loaded);
        }
        const compared = await compareToGitCheckpoint(checkpointRoot, loaded.value.encoded);
        if (compared.status !== "ok") throw parentGuardRefusal(compared);
        changes.set(baseline.descriptor, new Set([
          ...compared.value.trackedChanges.map((change) => change.path),
          ...compared.value.untrackedChanges.map((change) => change.path),
        ]));
        if (tolerateTransitions) {
          recordMode("git", false);
          recordWorkspace(await observeWorkspaceIdentity(canonicalSource));
        }
      } else {
        // #875: the fresh path verifies its raw owner once. A positively proven
        // same-root Git gain makes that owner's before-state unusable for
        // selective advancement here — it never makes it reviewed, and it never
        // advances, replaces, or releases the owner. Primary settlement's own
        // #870 raw-after handling is untouched. Any other outcome keeps the
        // exact strict guard: one comparison, and its typed refusal.
        const guard = tolerateTransitions
          ? await freshRawCheckpointGuard(sourceRoot, baseline.descriptor, { scope: this.env.state().checkpointScope, signal })
          : null;
        if (guard) {
          if (guard.kind === "same-root-git") {
            recordMode("git", true);
            if (provenHead !== undefined && (provenHead.kind !== guard.head.kind
              || (provenHead.kind === "commit"
                ? guard.head.kind !== "commit" || provenHead.commit !== guard.head.commit
                : guard.head.kind !== "unborn" || provenHead.ref !== guard.head.ref))) {
              throw new Error("Parent checkpoint guard refused: Git HEAD changed between owner checks.");
            }
            provenHead = guard.head;
            recordWorkspace(guard.workspace);
            recheckRawMetadata.push(guard.recheckMetadata);
            continue;
          }
          if (guard.kind === "refused") throw parentGuardRefusal(guard);
          changes.set(baseline.descriptor, guard.changed);
          recordMode("raw", false);
          recordWorkspace(await observeWorkspaceIdentity(canonicalSource));
        } else {
          const compared = await changedRawCheckpointPaths(sourceRoot, baseline.descriptor, { scope: this.env.state().checkpointScope });
          if (compared.status !== "ok") throw parentGuardRefusal(compared);
          changes.set(baseline.descriptor, compared.value);
        }
      }
    }
    if (usedTransition) {
      if (sawDifferentMode) throw new Error("Parent checkpoint guard refused: workspace Git mode changed between owner checks.");
      if (!provenWorkspace || sawDifferentWorkspace) {
        throw new Error("Parent checkpoint guard refused: a different directory now sits at the verified workspace path.");
      }
      // Every owner this admission checked must still load from the state the
      // transition proof certified, not just the owners that produced a
      // provenance entry: an owner whose own transition was proven contributed
      // only its mode and this workspace's identity, exactly like a compared one.
      // Replacing `.git`, or deleting a raw record between one owner's check and
      // the next, need not move the workspace inode, so a positive proof would
      // otherwise mask an independently invalid owner. Reload each against the
      // same root and the trusted live checkpoint scope it was checked against,
      // and preserve the loaders' typed refusals. Owners whose Git evidence was
      // positively proven absent are skipped. This bounds admission; it is no
      // atomicity guarantee against a writer that acts afterwards.
      for (const descriptor of seen) {
        const loaded = descriptor.kind === "git"
          ? provenAbsent.has(descriptor) ? undefined
            : await loadGitCheckpoint(canonicalSource, descriptor.checkpoint, { signal })
          : await loadReviewCheckpoint(sourceRoot, descriptor, { scope: this.env.state().checkpointScope, signal });
        if (loaded && loaded.status !== "ok") {
          throw parentGuardRefusal(loaded);
        }
      }
      // Closing consistency check, made with the same wave discovery the capture
      // itself performs: the proven mode must still be the mode this workspace
      // presents, the capture boundary must still be this exact directory, and
      // HEAD must still resolve to the state the Git integrity probe verified.
      // It supplements the per-owner checkpoint proofs, never replaces them, and
      // it makes no atomicity claim — wave capture stays an independent live read
      // that can still see a later change.
      const source = await discoverWaveSource(sourceRoot, signal).catch((error: unknown) => {
        if (isCleanupUnconfirmed(error)) throw error;
        throw new Error(`Parent checkpoint guard refused: ${error instanceof Error ? error.message : String(error)}`);
      });
      const headMatches = provenHead === undefined
        || (provenHead.kind === "commit"
          ? source.headCommit === provenHead.commit && !source.headUnborn
          : source.headUnborn);
      // Git for Windows can spell the same top level with forward slashes.
      const captureRoot = await realpath(source.captureRoot).catch(() => undefined);
      if (source.requestedCwd !== canonicalSource || captureRoot !== canonicalSource
        || source.isGit !== (observedMode === "git") || !headMatches) {
        throw new Error("Parent checkpoint guard refused: wave source no longer matches the verified workspace transition.");
      }
      // Discovery's own result is a snapshot taken before its awaited steps
      // finished. An admission that proved Git ABSENT re-runs the strict absence
      // probe now: the workspace path and inode say nothing about whether `.git`
      // reappeared underneath the proof.
      if (provenAbsent.size > 0) {
        const absence = await reviewCheckpointGitAbsence(sourceRoot).catch(unlessUnconfirmed(undefined));
        if (signal?.aborted || absence?.kind !== "absent" || absence.root !== canonicalSource) {
          throw new Error("Parent checkpoint guard refused: Git absence no longer holds at the verified workspace.");
        }
      }
      // Recheck the effective HEAD, object view, and index after discovery.
      for (const recheck of recheckRawMetadata) {
        if (!await recheck()) {
          throw new Error("Parent checkpoint guard refused: verified Git metadata changed before admission completed.");
        }
      }
      // Discovery is itself an awaited read of the live workspace: the directory
      // proven across the owner checks must still be the one sitting here.
      const settled = await observeWorkspaceIdentity(canonicalSource);
      // The canonical path alone is not what capture resolves. A default execution
      // target keeps the caller's own spelling, so an ancestor retargeted after
      // discovery started would send that independent read elsewhere while the
      // proven directory sits untouched.
      if (await realpath(sourceRoot).catch(() => undefined) !== canonicalSource
        || !provenWorkspace || !settled
        || settled.dev !== provenWorkspace.dev || settled.ino !== provenWorkspace.ino) {
        throw new Error("Parent checkpoint guard refused: a different directory now sits at the verified workspace path.");
      }
    }
    return { changes, transition: usedTransition };
  }

  /** Refresh at the last controller-owned pre-landing boundary. A failed read
   * cannot authorize advancement: leave all landed paths reviewable. Union
   * with admission provenance so an edit later reverted is not silently
   * treated as independently reviewed work. */
  async landingParentGuard(
    sourceRoot: string,
    admission: WorkspaceSnapshot | Map<ReviewCheckpointDescriptor, Set<string>> | undefined,
  ): Promise<Map<ReviewCheckpointDescriptor, Set<string>> | undefined> {
    if (!(admission instanceof Map)) return undefined;
    try {
      const latest = await this.preTaskParentChanges(sourceRoot);
      const combined = new Map<ReviewCheckpointDescriptor, Set<string>>();
      for (const [descriptor, paths] of admission) {
        const now = latest.get(descriptor);
        if (now) combined.set(descriptor, new Set([...paths, ...now]));
      }
      return combined;
    } catch (error) {
      // Nothing has landed yet, so a Git child that may still be live stops here.
      if (isCleanupUnconfirmed(error)) throw error;
      // Keep checkpointParent's eligibility empty on an uncertain read.
      return undefined;
    }
  }

  async checkpointParent(
    reviewWindowId: number | undefined,
    taskBaseline: ReviewBaseline | undefined,
    before: WorkspaceSnapshot | Map<ReviewCheckpointDescriptor, Set<string>> | undefined,
    sourceRoot: string,
    landedPaths: string[],
    faultContext: BackgroundFaultContext = {},
    landedReview?: LandedReviewStatus,
    conflictResolution = false,
  ): Promise<void> {
    return this.serialize(() => this.checkpointOwnedParent(
      reviewWindowId, taskBaseline, before, sourceRoot, landedPaths, faultContext, landedReview, conflictResolution));
  }

  private recordToolBasisLanding(
    window: ReviewWindow,
    landedPaths: string[],
    context: BackgroundFaultContext,
    landedReview: LandedReviewStatus | undefined,
  ): void {
    recordReviewEvidenceNote(window.evidence, `Isolated task ${context.taskId ?? "unknown"} landed without established successful subtask review. Landed paths (landing bookkeeping, not observed tool actions or exact-snapshot certification): ${landedPaths.join(", ")}. ${landedReview?.detail ?? "Review status not supplied."}`);
    window.evidence.requiresReview = true;
    // A required landing assessment is not an unchanged response to prior
    // feedback, even when the bounded tool ledger cannot append events.
    // Preserve baseline/offset/causal metadata; fabricate no observations.
    const active = window.activeExchange;
    if (active && !window.reviewHistory.length) active.landedWork = true;
    if (active && (active.reviewResponseMode === "observation" || active.reviewResponseMode === "deferred")) {
      delete active.reviewResponseMode;
    }
  }

  private async checkpointOwnedParent(
    reviewWindowId: number | undefined,
    taskBaseline: ReviewBaseline | undefined,
    before: WorkspaceSnapshot | Map<ReviewCheckpointDescriptor, Set<string>> | undefined,
    sourceRoot: string,
    landedPaths: string[],
    faultContext: BackgroundFaultContext,
    landedReview: LandedReviewStatus | undefined,
    conflictResolution: boolean,
  ): Promise<void> {
    const env = this.env;
    await env.faults?.()?.checkpointParent?.(faultContext);
    const current = env.state().reviewWindow;
    if (!current || landedPaths.length === 0) return;
    // #25: the parent review baseline only covers the parent session's own
    // workspace. Snapshot file keys are relative to each snapshot's root, so
    // merging a different target repository's files into this baseline would
    // surface them as phantom parent changes (or corrupt colliding paths).
    // A landing into an explicitly selected foreign target therefore never
    // checkpoints the parent; same-directory targets keep current behavior.
    if (await realpath(sourceRoot) !== await realpath(env.cwd())) return;
    if (!taskBaseline || current.id !== reviewWindowId) {
      // #1209: this window opened after the task started, so the task's parent
      // provenance cannot advance its baseline: the landing stays in its diff,
      // reviewed or not. An unreviewed landing is also work this window owes,
      // even if no later turn calls a tool. A window armed between the file
      // writes and this step already contains them, and settles unchanged.
      if (env.state().reviewWindow !== current) return;
      const unreviewed = this.reviewLandedChangesEnabled() && !landedReview?.reviewed;
      if (current.baseline?.kind === "tool") {
        if (unreviewed) this.recordToolBasisLanding(current, landedPaths, faultContext, landedReview);
      } else if ((unreviewed || conflictResolution) && current.activeExchange && !current.reviewHistory.length) {
        current.activeExchange.landedWork = true;
      }
      return;
    }
    if (taskBaseline.kind === "tool") {
      // Tool bases have no filesystem checkpoint to selectively advance. Keep
      // this bookkeeping method-aware without creating a snapshot, fabricating
      // a tool observation, or changing capture/landing authority. Unreviewed
      // landings requested for primary review remain explicit supplied context.
      if (await realpath(taskBaseline.cwd) !== await realpath(sourceRoot)) throw new Error("Parent tool basis belongs to a different workspace.");
      const window = env.state().reviewWindow;
      if (window?.id === reviewWindowId && this.reviewLandedChangesEnabled()
        && !landedReview?.reviewed && window.baseline?.kind === "tool") {
        this.recordToolBasisLanding(window, landedPaths, faultContext, landedReview);
      }
      return;
    }
    const state = env.state();
    const window = state.reviewWindow;
    if (!window || window.id !== reviewWindowId) return;
    const retainLanding = (): void => {
      if (window.activeExchange && !window.reviewHistory.length) window.activeExchange.landedWork = true;
    };
    // #175: with the landed-change review policy on (and this parent's
    // automatic review on), an UNREVIEWED same-workspace landing keeps its diff in the
    // primary review window's ordinary evidence for the model's normal idle
    // settlement (never an immediate or separate review); a landing whose
    // content already carries a successful subtask review is not
    // double-reviewed and keeps the exact existing selective checkpoint. An
    // outcome whose review status cannot be established fails closed: the
    // diff stays in the review window and the uncertainty is reported rather
    // than guessed or treated as reviewed. The foreign-target identity guard
    // above still keeps unrelated target landings out of the parent window,
    // and the policy off (or primary review off) keeps the exact prior
    // checkpointing behavior.
    if (this.reviewLandedChangesEnabled()) {
      const status = landedReview
        ?? { reviewed: false, uncertain: true, detail: "no review-status evidence supplied for this landing path" };
      if (!status.reviewed) {
        retainLanding();
        if (status.uncertain) {
          env.addActivityContext(
            faultContext,
            "bookkeeping",
            `Task ${faultContext.taskId} landed with subtask-review status that could not be established from its outcome (${status.detail}); the landed diff stays in the primary review window for the next model-idle review instead of being treated as reviewed.`,
          );
        }
        return;
      }
    }
    // A human-resolved conflict has no provable independently reviewed bytes.
    // Marker/resolution content may contain parent edits made while the worker
    // ran; retain that path for primary review even with landed review off.
    if (conflictResolution) return retainLanding();
    if (taskBaseline.kind === "snapshot") {
      // Legacy snapshot windows retain the original pre-task parent-change
      // guard; no snapshot is used as a fallback for a checkpoint window.
      if (!before || before instanceof Map) return retainLanding();
      const config = env.config();
      const priorWindow = window.baseline;
      const priorExchange = window.activeExchange?.baseline;
      const deadline = startReviewCaptureDeadline(config.reviewCaptureTimeoutMs);
      const { signal } = deadline;
      try {
        const after = await createWorkspaceSnapshot(sourceRoot, {
          maxFileBytes: config.maxFileBytes, maxSnapshotBytes: config.maxSnapshotBytes,
          reuseUnchangedFrom: before, signal,
        });
        checkReviewCaptureSignal(signal);
        if (env.state().reviewWindow?.id !== reviewWindowId) return;
        const accumulated = snapshotOfReviewBaseline(activeExchangeBaseline(env.state()));
        if (!accumulated) return;
        const next = selectiveCheckpoint(accumulated, taskBaseline.snapshot, before, after, landedPaths, sourceRoot, signal);
        checkReviewCaptureSignal(signal);
        checkpointReviewWindow(env.state(), next);
      } catch (error) {
        if (!(signal.reason instanceof ReviewCaptureTimeoutError) || (error !== signal.reason && !(error instanceof Error && error.name === "AbortError"))) throw error;
        this.reportReviewEvidenceAdvanceFailure(faultContext, window, priorWindow, priorExchange,
          `advanceReviewCheckpoint refused (capture_timeout): ${signal.reason.message}`);
      } finally {
        deadline.dispose();
      }
      return;
    }
    if (taskBaseline.kind !== "checkpoint") throw new Error("Legacy Git parent baseline cannot be selectively advanced.");
    // Window and active exchange may own distinct pinned descriptors. Compose
    // each against its own verified old state, without folding parent edits
    // into either or turning the task's internal capture into a parent base.
    const oldWindow = window.baseline;
    const oldExchange = window.activeExchange?.baseline;
    if (oldWindow?.kind !== "checkpoint" || oldExchange?.kind !== "checkpoint") {
      throw new Error("Parent review checkpoint owners are incomplete or mixed.");
    }
    // A missing/failed landing-boundary guard is not evidence of a clean
    // parent: retain the landing in both owners rather than advancing it.
    if (!conflictResolution && !(before instanceof Map)) return retainLanding();
    const updates = new Map<ReviewCheckpointDescriptor, UnifiedReviewBaseline>();
    const deadline = startReviewCaptureDeadline(env.config().reviewCaptureTimeoutMs);
    const expired = () => {
      if (!deadline.expired()) return false;
      this.reportReviewEvidenceAdvanceFailure(faultContext, window, oldWindow, oldExchange,
        `advanceReviewCheckpoint refused (capture_timeout): ${messageOf(deadline.signal.reason)}`);
      return true;
    };
    /** Set by an advance whose own cleanup, or Git child, was not confirmed. */
    const cleanup = { unconfirmed: false };
    try {
      for (const old of [oldWindow, oldExchange]) {
        if (updates.has(old.descriptor)) continue;
        if (await realpath(old.cwd) !== await realpath(sourceRoot)) throw new Error("Parent checkpoint belongs to a different workspace.");
        const preExisting = conflictResolution ? new Set<string>() : before instanceof Map ? before.get(old.descriptor) : undefined;
        // If another landing replaced this descriptor after task admission,
        // provenance cannot be established: retain every selected path as
        // review evidence instead of advancing it without an ownership guard.
        if (!preExisting) {
          retainLanding();
          continue;
        }
        const eligiblePaths: string[] = [];
        const changedPaths = [...preExisting];
        for (const path of landedPaths) {
          if (expired()) return;
          if (!changedPaths.some(changed => changed === path || changed.startsWith(`${path}/`) || path.startsWith(`${changed}/`))) {
            eligiblePaths.push(path);
          }
        }
        if (eligiblePaths.length < landedPaths.length) retainLanding();
        if (eligiblePaths.length === 0) continue;
        const checkpointId = `parent-landed-${randomUUID()}`;
        if (expired()) return;
        const advanced = await this.advanceParentReviewEvidence(sourceRoot, old, eligiblePaths, checkpointId, faultContext, deadline.signal, cleanup);
        // Register any returned composite for owned cleanup FIRST, so a later
        // revalidation failure can neither promote it nor strand it outside the
        // cleanup path in the finally below.
        if (advanced.ok) updates.set(old.descriptor, { ...old, descriptor: advanced.descriptor, capturedAt: new Date().toISOString() });
        // Independent association revalidation, outside the advance boundary:
        // the raw advance runs against the canonical root it verified, so an
        // ancestor symlink retargeted while it ran is visible only here. The
        // live source path must still resolve to the descriptor's own root
        // before anything is promoted, warned about, or handed off.
        if (old.descriptor.kind === "raw" && await reviewCheckpointWorkspaceRoot(sourceRoot, old.descriptor) !== old.descriptor.root) {
          throw new Error("Parent raw checkpoint belongs to a different workspace.");
        }
        if ((advanced.ok || advanced.aborted) && expired()) return;
        if (!advanced.ok) {
          // #803: the review-evidence advance is optional bookkeeping, never a
          // landing or conflict-clearance gate. Abandon the whole optional
          // advance: both BEFORE owners, the evidence/event offsets, and every
          // conflict check stay exactly as they were, and the still-current
          // window is handed off once — synchronously, so a pending
          // notification can never delay the conflict gate that the caller
          // installs after this method returns. Any composite this call already
          // composed is released by the finally below.
          this.reportReviewEvidenceAdvanceFailure(faultContext, window, oldWindow, oldExchange, advanced.detail);
          return;
        }
      }
      if (state.reviewWindow !== window || window.id !== reviewWindowId
        || window.baseline !== oldWindow || window.activeExchange?.baseline !== oldExchange) return;
      if (updates.size === 0 || expired()) return;
      deadline.dispose(); // Sidecar acknowledgement and owner retirement are not capture.
      window.baseline = updates.get(oldWindow.descriptor) ?? oldWindow;
      window.activeExchange!.baseline = updates.get(oldExchange.descriptor) ?? oldExchange;
      window.activeExchange!.evidenceEventStart = window.evidence.events.length;
      window.activeExchange!.assistantSummaryStart = window.evidence.finalAssistantSummaries.length;
      window.activeExchange!.requestHistoryStart = window.requestHistory.length;
      // Once reachable from state, new owners must survive even a failed save.
      // The callback is the production session-sidecar writer, not the group
      // association save; only its explicit durable acknowledgement permits
      // retiring old owners. A missing/failed acknowledgement leaves both
      // generations intact for restart recovery.
      updates.clear();
      let saved: ParentCheckpointSaveResult;
      try {
        saved = await env.onAssociationsChanged?.(env.associationsSnapshot());
      } catch (error) {
        await this.reportParentCheckpointRetention(faultContext, `session-sidecar save failed (${messageOf(error)})`);
        return;
      }
      if (saved !== true && !(saved && typeof saved === "object" && saved.saved === true && saved.ownersRetired === true)) {
        await this.reportParentCheckpointRetention(faultContext, "session-sidecar save was unavailable or did not confirm a durable write");
        return;
      }
      // The production session writer saves and retires through one serialized
      // owner ledger. A receipt means that writer has attempted retirement and
      // retains any failed owner for its own retry; releasing again here would
      // double-retire, report a false failure, or race a later owner.
      if (saved !== true) return;
      // Check ALL live owners after the save (including last-question and an
      // exchange with a distinct descriptor), not just the replaced slots.
      const referenced = new Set(ownedReviewCheckpointDescriptors(env.state()).map(({ cwd, descriptor }) =>
        reviewCheckpointDescriptorIdentity(cwd, descriptor)));
      const superseded = new Map<string, { cwd: string; descriptor: ReviewCheckpointDescriptor }>();
      for (const old of [oldWindow, oldExchange]) {
        const identity = reviewCheckpointDescriptorIdentity(old.cwd, old.descriptor);
        if (!referenced.has(identity)) superseded.set(identity, { cwd: old.cwd, descriptor: old.descriptor });
      }
      for (const owner of superseded.values()) {
        if (cleanup.unconfirmed && owner.descriptor.kind === "git") {
          await this.reportParentCheckpointRetention(faultContext, "owner release was not attempted: a Git process may still be live");
          continue;
        }
        try {
          const released = await releaseReviewCheckpoint(owner.cwd, owner.descriptor, { scope: env.state().checkpointScope });
          if (released.status !== "ok" && released.reason === "cleanup_unconfirmed") cleanup.unconfirmed = true;
          if (released.status !== "ok") await this.reportParentCheckpointRetention(faultContext, `owner release failed (${released.reason}): ${released.detail}`);
        } catch (error) {
          await this.reportParentCheckpointRetention(faultContext, `owner release failed (${messageOf(error)})`);
        }
      }
    } catch (error) {
      if (isCleanupUnconfirmed(error)) cleanup.unconfirmed = true;
      throw error;
    } finally {
      deadline.dispose();
      // Failed or superseded compositions are not reachable from state. Only
      // the positively owned record this call created is released, and a
      // refused or thrown cleanup warns and retains instead of masking the
      // advance failure that made this composite unreachable in the first
      // place (or turning tolerated bookkeeping into a landing failure).
      for (const update of updates.values()) {
        if (cleanup.unconfirmed && update.descriptor.kind === "git") {
          // No Git command starts beside a child the advance may have left live.
          this.reportParentCheckpointCleanupUnconfirmed(faultContext, "releaseReviewCheckpoint",
            "release was not attempted: a Git process may still be live", update.descriptor.checkpoint.windowId);
          continue;
        }
        try {
          // A raw composite is released at the canonical root it was verified
          // against, which is not necessarily the caller's live source path.
          const cleanupRoot = update.descriptor.kind === "raw" ? update.descriptor.root : sourceRoot;
          const released = await releaseReviewCheckpoint(cleanupRoot, update.descriptor, { scope: env.state().checkpointScope });
          if (released.status !== "ok") {
            const detail = `release refused (${released.reason}): ${released.detail ?? "no detail"}`;
            // A released pin with retained arm scratch is an UNCONFIRMED
            // cleanup, not a retained composite: report it the same way an
            // advance's own unconfirmed cleanup is reported, separately from
            // the failure that made this composite unreachable.
            if (update.descriptor.kind === "git" && released.reason === "cleanup_unconfirmed") {
              cleanup.unconfirmed = true;
              this.reportParentCheckpointCleanupUnconfirmed(faultContext, "releaseReviewCheckpoint", detail, update.descriptor.checkpoint.windowId);
            } else {
              this.reportParentCheckpointCleanupFailure(faultContext, detail);
            }
          }
        } catch (error) {
          this.reportParentCheckpointCleanupFailure(faultContext, `release failed (${messageOf(error)})`);
        }
      }
    }
  }

  /**
   * #803: run one optional selective review-evidence advance and classify only
   * that operation's own outcome, AT THE CHECK THAT PRODUCED IT. A typed
   * refusal (`advanceGitCheckpoint` / `advanceRawReviewCheckpoint` returning
   * `unsupported` or `failed`) and a throw from the same call — including one
   * after the callee allocated its own generation — are review-evidence
   * failures. Association and ownership invariants are never folded into that
   * result, and no later read is used to re-classify an earlier refusal (the
   * state the advance saw can be gone by then):
   * - Git repository association (`wrong_repository`, `not_a_git_repository`,
   *   `not_repository_root`) is re-thrown from the typed refusal.
   * - Git descriptor/pin ownership reasons are returned for BOTH generations
   *   the advance verifies with the same loader, so the advance marks which one
   *   it was checking: `verification: "composite"` is set only where it
   *   verified the generation it just composed (an ordinary advance failure:
   *   the unverified generation is neither promoted nor removed here), while
   *   any other such refusal is about a parent owner and stays an invariant
   *   (`malformed_descriptor`, `descriptor_record_mismatch`, `pin_ref_mismatch`,
   *   `pin_generation_mismatch`).
   * - The raw descriptor's canonical workspace root and live session are
   *   verified before the call; afterwards the advance's own `verification`
   *   marker decides, because raw results report damage, capture failures, and
   *   failed owner checks under the single `raw_checkpoint_failed` reason. The
   *   marker is set by the advance at its association checks and at every
   *   non-damage loader refusal, so recoverable record damage and capture
   *   failures stay optional review evidence without any text matching here.
   * A failed advance also carries its own cleanup status
   * (`cleanupUnconfirmed`), which is reported separately from its result.
   * Every other precondition also runs OUTSIDE that catch: Git checkpoint-root
   * validation/discovery and the trusted live scope keep propagating to the
   * caller's own behavior instead of being reported as the optional advance
   * failing. A throw additionally reports the failing advance's own unknown
   * cleanup status separately. The sidecar save/writer protocol likewise keeps
   * its own retention handling below.
   */
  private async advanceParentReviewEvidence(
    sourceRoot: string,
    old: UnifiedReviewBaseline,
    eligiblePaths: string[],
    checkpointId: string,
    context: BackgroundFaultContext,
    signal: AbortSignal,
    cleanup: { unconfirmed: boolean },
  ): Promise<{ ok: true; descriptor: ReviewCheckpointDescriptor } | { ok: false; detail: string; aborted?: boolean }> {
    if (old.descriptor.kind === "git") {
      // Root resolution is an independent precondition, so it stays outside the
      // advance boundary. The selector paths are already repository-relative,
      // as are the comparison results; only the checkpoint root is resolved.
      const checkpointRoot = await reviewCheckpointWorkspaceRoot(sourceRoot, old.descriptor);
      let advanced: Awaited<ReturnType<typeof advanceParentGitReviewCheckpoint>>;
      try {
        advanced = await advanceParentGitReviewCheckpoint(checkpointRoot, old.descriptor.checkpoint, eligiblePaths, checkpointId, { signal });
      } catch (error) {
        const detail = messageOf(error);
        this.reportParentCheckpointCleanupUnconfirmed(context, "advanceGitCheckpoint", "cleanup status not reported after throw", checkpointId);
        return { ok: false, detail: `advanceGitCheckpoint threw: ${detail}` };
      }
      if (advanced.status !== "ok") {
        cleanup.unconfirmed = advanced.reason === "cleanup_unconfirmed" || advanced.cleanupUnconfirmed !== undefined;
        const detail = `advanceGitCheckpoint refused (${advanced.reason}): ${advanced.detail ?? "no detail"}`;
        // The advance ran its own ownership-gated cleanup and reports what it
        // could not confirm; that status is a separate diagnostic and never
        // replaces the result below.
        if (advanced.cleanupUnconfirmed !== undefined) {
          this.reportParentCheckpointCleanupUnconfirmed(context, "advanceGitCheckpoint", advanced.cleanupUnconfirmed, checkpointId);
        }
        // A checkpoint the discovered repository does not own (or a root that is
        // not a usable repository at all) is a repository-association
        // invariant failure, never optional bookkeeping: it keeps propagating
        // instead of warning and handing off a window the live repository does
        // not own. Record damage, capture races, and other operational
        // refusals stay review-evidence failures.
        if (advanced.reason === "wrong_repository" || advanced.reason === "not_a_git_repository" || advanced.reason === "not_repository_root") {
          throw new Error(`Parent checkpoint repository association failed: ${detail}`);
        }
        // The advance verifies two different generations with the same loader
        // and the same reason codes, and it marks which one it was checking:
        // `verification: "composite"` is set only where it verified the
        // generation it just composed. Such a refusal is an ordinary advance
        // failure (the unverified generation is neither promoted nor deleted
        // here); any other ownership refusal is about a parent owner.
        if (GIT_OWNERSHIP_REASONS.has(advanced.reason) && advanced.verification !== "composite") {
          throw new Error(`Parent Git checkpoint ownership validation failed: ${detail}`);
        }
        return { ok: false, detail, aborted: advanced.reason === "aborted" };
      }
      return { ok: true, descriptor: { kind: "git", checkpoint: advanced.value.descriptor } };
    }
    // Same boundary rule for the raw strategy, checked BEFORE the call: the
    // canonical workspace root and the trusted live session are association
    // invariants, and a raw failure reason cannot distinguish them from damage.
    const checkpointRoot = await reviewCheckpointWorkspaceRoot(sourceRoot, old.descriptor);
    const scope = this.env.state().checkpointScope;
    if (old.descriptor.root !== checkpointRoot) throw new Error("Parent raw checkpoint belongs to a different workspace.");
    if (!scope || old.descriptor.sessionId !== scope.sessionId) throw new Error("Parent raw checkpoint does not belong to the live session.");
    let advanced: Awaited<ReturnType<typeof advanceRawReviewCheckpoint>>;
    try {
      advanced = await advanceRawReviewCheckpoint(checkpointRoot, old.descriptor, eligiblePaths, checkpointId, { scope, signal });
    } catch (error) {
      const detail = messageOf(error);
      this.reportParentCheckpointCleanupUnconfirmed(context, "advanceRawReviewCheckpoint", "cleanup status not reported after throw", checkpointId);
      return { ok: false, detail: `advanceRawReviewCheckpoint threw: ${detail}` };
    }
    if (advanced.status === "ok") return { ok: true, descriptor: advanced.value };
    const detail = `advanceRawReviewCheckpoint refused (${advanced.reason}): ${advanced.detail ?? "no detail"}`;
    // The advance's own cleanup status is carried alongside its result, so a
    // cleanup refusal never hides the failure it followed.
    if (advanced.cleanupUnconfirmed !== undefined) {
      this.reportParentCheckpointCleanupUnconfirmed(context, "advanceRawReviewCheckpoint", advanced.cleanupUnconfirmed, checkpointId);
    }
    // The advance marks the refusals that came from verifying OUR owner (its
    // association checks and every non-damage loader refusal). Those are
    // ownership, identity, scope, or storage-location invariants and are never
    // warned about or handed off; recoverable record damage and everything the
    // capture stage produced stay optional review evidence.
    if (advanced.verification === "original-owner") {
      throw new Error(`Parent raw checkpoint ownership validation failed: ${advanced.detail ?? advanced.reason}`);
    }
    return { ok: false, detail, aborted: advanced.reason === "aborted" };
  }

  /** A missing sidecar acknowledgement leaks conservatively; it must not
   * turn already-landed work into a failed task or hide the recovery caveat. */
  private async reportParentCheckpointRetention(context: BackgroundFaultContext, detail: string): Promise<void> {
    const message = `Parent checkpoint owners retained: ${detail}; review evidence remains intact.`;
    this.env.addActivityContext(context, "bookkeeping", message);
    try { await this.env.notify?.(`review gate: ${message}`); } catch { /* best effort; task activity remains */ }
  }

  /**
   * #803: report a failed optional review-evidence advance without throwing.
   * The notice names the failing operation and reason and states only what
   * this attempt did: it replaced neither prior checkpoint owner, left the
   * evidence/event offsets untouched, did not checkpoint away the landed paths,
   * and established no review success. It never asserts the current window's
   * state (another operation may already own it) and never claims a retained
   * record is still usable or comparable — a damaged owner stays damaged and
   * unreleased. Everything here is synchronous, including the guarded handoff
   * and the best-effort notification: materialized conflict markers are gated
   * only after `checkpointParent` returns, so nothing may wait on delivery.
   */
  private reportReviewEvidenceAdvanceFailure(
    context: BackgroundFaultContext,
    window: ReviewWindow,
    oldWindow: ReviewBaseline | undefined,
    oldExchange: ReviewBaseline | undefined,
    detail: string,
  ): void {
    this.addCheckpointWarningActivity(context, `Parent review-evidence advance failed: ${detail}. This advance left both prior checkpoint owners and the evidence/event offsets unchanged, did not checkpoint away the landed paths, and established no review success; the landing outcome is unchanged.`);
    if (this.env.state().reviewWindow === window && window.baseline === oldWindow && window.activeExchange?.baseline === oldExchange) {
      // This path is reached only after a nonempty landing. Retain that
      // independent fact rather than inferring work from the failure text.
      if (window.activeExchange) window.activeExchange.landedWork = true;
      try { this.env.onReviewCheckpointAdvanceFailure?.(window, detail); }
      catch { /* best effort; the task activity above already records it */ }
    }
    this.notifyBestEffort(`parent review-evidence advance failed: ${detail}; this advance did not replace either prior checkpoint owner or establish review success.`);
  }

  /** A refused or thrown cleanup of a composite this call created warns and
   * retains the owned record. It is never a review-evidence failure, never
   * masks the failure that made the composite unreachable, and never delays
   * the caller waiting on notification delivery. */
  private reportParentCheckpointCleanupFailure(context: BackgroundFaultContext, detail: string): void {
    this.addCheckpointWarningActivity(context, `Parent checkpoint composite retained: ${detail}; the unreferenced generation stays for later cleanup and no review status changed.`);
    this.notifyBestEffort(`parent checkpoint composite retained: ${detail}; the unreferenced generation stays for later cleanup and no review status changed.`);
  }

  /** A failing advance's own cleanup status is not its result: a cleanup
   * refusal or a cleanup that could not be confirmed is carried on the typed
   * result as `cleanupUnconfirmed` and reported here — separately and
   * nonthrowing, without claiming the generation survived, which the ledger
   * cannot know — so the advance's own failure stays the reported result and the
   * caller's outcome is never replaced. Only a throw leaves the status
   * unreported outright. The ledger only ever removes a generation it positively
   * owns (see the finally above), so it never deletes this one on a guess. */
  private reportParentCheckpointCleanupUnconfirmed(context: BackgroundFaultContext, operation: string, detail: string, checkpointId: string): void {
    const shared = `${operation}, generation ${checkpointId}: ${detail}`;
    this.addCheckpointWarningActivity(context, `Parent checkpoint cleanup unconfirmed: ${shared}. The ledger removes only generations it positively owns.`);
    this.notifyBestEffort(`parent checkpoint cleanup unconfirmed: ${shared}.`);
  }

  /** A diagnostic sink must never be able to suppress the guarded handoff, the
   * independent UI warning, or the caller's outcome — least of all from inside
   * a finally, where a second exception would mask the original one. Only
   * these two new bookkeeping writes are isolated; the independent validation
   * and sidecar boundaries are unchanged. */
  private addCheckpointWarningActivity(context: BackgroundFaultContext, message: string): void {
    try { this.env.addActivityContext(context, "bookkeeping", message); }
    catch { /* The independent notification still runs; diagnostics cannot block gate installation. */ }
  }

  /** Fire-and-forget notification: a synchronous throw and a later rejection
   * are both best effort, and neither may stall the caller (an unawaited
   * rejection would otherwise surface as an unhandled rejection). */
  private notifyBestEffort(message: string): void {
    try {
      void Promise.resolve(this.env.notify?.(`review gate: ${message}`)).catch(() => undefined);
    } catch { /* best effort; task activity remains */ }
  }
}

function selectiveCheckpoint(
  accumulatedBaseline: WorkspaceSnapshot,
  taskBaseline: WorkspaceSnapshot,
  before: WorkspaceSnapshot,
  after: WorkspaceSnapshot,
  paths: string[],
  sourceRoot: string,
  signal: AbortSignal,
): WorkspaceSnapshot {
  const absolute = new Set(paths.map((path) => resolve(sourceRoot, path)));
  const files = new Map(accumulatedBaseline.files);
  for (const [key, afterFile] of after.files) {
    checkReviewCaptureSignal(signal);
    if (!absolute.has(afterFile.absolutePath)) continue;
    if (!parentChanged(taskBaseline.files.get(key), before.files.get(key))) files.set(key, afterFile);
  }
  for (const [key, baselineFile] of accumulatedBaseline.files) {
    checkReviewCaptureSignal(signal);
    if (!absolute.has(baselineFile.absolutePath) || after.files.has(key)) continue;
    if (!parentChanged(taskBaseline.files.get(key), before.files.get(key))) files.delete(key);
  }
  return { cwd: accumulatedBaseline.cwd, capturedAt: after.capturedAt, files, omissions: after.omissions, omissionsTruncated: after.omissionsTruncated };
}

function parentChanged(a: FileSnapshot | undefined, b: FileSnapshot | undefined): boolean {
  if (!a && !b) return false;
  if (!a || !b) return true;
  return a.content !== b.content || a.sha256 !== b.sha256 || a.isBinary !== b.isBinary;
}

/** Keeps a possibly live Git child typed, so its task is not reported as cleanly stopped. */
function parentGuardRefusal(outcome: { reason: string; detail?: string }): Error {
  const message = `Parent checkpoint guard refused: ${outcome.reason} ${outcome.detail ?? ""}`;
  return outcome.reason === "cleanup_unconfirmed" ? new GitCheckpointError(message, "cleanup_unconfirmed") : new Error(message);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
