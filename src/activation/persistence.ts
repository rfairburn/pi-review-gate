import { type ReviewGateConfig } from "../config";
import { releaseReviewCheckpoint } from "../review-checkpoint";
import { type ExecutionAssociationsSnapshot, type SessionStateStore } from "../session-state";
import { ownedReviewCheckpointDescriptors, type ReviewGateState } from "../state";
import { reviewCheckpointDescriptorIdentity } from "../session-state";
import { sendLocalWarning } from "../pi";
import { sendNoticeUnlessItThrows } from "./diagnostics";

type Owner = ReturnType<typeof ownedReviewCheckpointDescriptors>[number];

const SAFE_RELEASE_TOKEN = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;
const MAX_RELEASE_REASONS = 4;

/** Only a fixed-shape result code is disclosed; release details may carry paths. */
function safeReleaseReason(reason: unknown): string {
  return typeof reason === "string" && SAFE_RELEASE_TOKEN.test(reason) ? reason : "unrecognized_failure";
}

/** A thrown release discloses only a fixed reason. The thrown value is never
 * inspected: a hostile getter/proxy could otherwise reject after the save. */
const RELEASE_THREW = "threw";

function summarizeReasons(reasons: string[]): string {
  const distinct = [...new Set(reasons)];
  const shown = distinct.slice(0, MAX_RELEASE_REASONS);
  if (distinct.length > shown.length) shown.push(`+${distinct.length - shown.length} more`);
  return shown.join(", ");
}

export interface SessionPersistenceDependencies {
  /** Host object for best-effort persistence notices. */
  pi: unknown;
  /**
   * User-only warning through the live session UI for a checkpoint owner
   * retirement that failed after a successful durable save. Best-effort: a
   * failure to warn never invalidates that save. The activation root always
   * supplies it; absent (isolated callers), the host object is warned locally.
   */
  warnRetirementFailure?(message: string): void | Promise<void>;
  /** Canonical review-gate state, sampled when each queued save executes. */
  state: ReviewGateState;
  isSessionActive: () => boolean;
  /**
   * Live execution-association snapshot for the save. Resolves undefined only
   * while the execution manager itself is unavailable, which blocks the save.
   */
  associations: () => ExecutionAssociationsSnapshot | undefined;
  /** Effective (frozen or materialized) review config for the save digest. */
  reviewConfig: () => ReviewGateConfig;
}

export interface SessionPersistence {
  /** Bind (or unbind) the late session store; called only from session_start. */
  bindStore(store: SessionStateStore | undefined): void;
  /** Await every save/release already admitted to the serialized tail. */
  awaitSaveTail(): Promise<void>;
  /**
   * Ordinary save: resolves without writing when there is no state store or
   * the session has gone inactive (unless forced). Resolving without writing
   * is NOT durable proof; use persistConfirmed/persistAutomaticDelivery where
   * a real write must be acknowledged.
   */
  persist(force?: boolean): Promise<void>;
  /**
   * True only when a real durable save completed through the serialized
   * writer, which owns retirement of unreferenced checkpoint owners. A failed
   * retirement does not make this false: it is warned and the owner stays in
   * this writer's ledger for retry on a later save.
   */
  persistConfirmed(): Promise<boolean>;
  /** Durable-boolean save used by the automatic-delivery uncertainty gate. */
  persistAutomaticDelivery(): Promise<boolean>;
  /**
   * The serialized save-and-release operation itself (admission-sampled).
   * Resolves the durable-save outcome; retirement failures are nonblocking.
   */
  saveAndRetire(store: SessionStateStore): Promise<boolean>;
  /** Drop all ledger entries for a new session. */
  resetLedger(): void;
  /** Adopt the restored state's checkpoint owners as durable. */
  adoptRestoredOwners(): void;
  /** Drain the bound store's write tail (no-op when unbound). */
  drain(): Promise<void>;
}

export function createSessionPersistence(deps: SessionPersistenceDependencies): SessionPersistence {
  let stateStore: SessionStateStore | undefined;
  // The ledger tracks durable references, including a pending review's
  // unavailable checkpoint. Release independently verifies ownership; a
  // refusal stays for retry. Quarantined state never enters this ledger.
  let durableOwners = new Map<string, Owner>();
  let ownerSaveTail = Promise.resolve();
  let latestSavedOwners = new Map<string, Owner>();
  const retiredOwnerIds = new Set<string>();

  const ownersOf = () => new Map(ownedReviewCheckpointDescriptors(deps.state).map((owner) =>
    [reviewCheckpointDescriptorIdentity(owner.cwd, owner.descriptor), owner]));

  const saveWithOwnerRetirement = (store: SessionStateStore): Promise<boolean> => {
    // Admit saves one at a time, including the entire release. A new save
    // cannot put a descriptor back on disk while its old pin is being removed.
    // Sample state at admission (not invocation), when save() serializes it.
    const operation = ownerSaveTail.then(async (): Promise<boolean> => {
      if (store !== stateStore) return false;
      const savedOwners = ownersOf();
      if ([...savedOwners.keys()].some((id) => retiredOwnerIds.has(id))) {
        await sendNoticeUnlessItThrows(deps.pi, "review gate: a retired checkpoint was re-armed while its prior owner was being released; persistence blocked. Capture a fresh checkpoint before reviewing");
        throw new Error("review gate: retired checkpoint re-armed; capture a fresh checkpoint before reviewing");
      }
      // Throws are not acknowledgements. The next queued save still runs;
      // this operation never suppresses a previously confirmed retirement.
      const associations = deps.associations();
      if (associations === undefined) throw new Error("review gate: execution tools unavailable during session save");
      const saved = await store.save(deps.state, associations, deps.reviewConfig());
      if (!saved) {
        if ([...durableOwners.keys()].some((id) => !savedOwners.has(id))) {
          await sendNoticeUnlessItThrows(deps.pi, "review gate: checkpoint owners retained because the session-state save is unavailable; the prior sidecar still owns them. Repair persistence and restart before relying on a cleared window");
        }
        return false;
      }
      // The durable save above is authoritative and has succeeded. Retiring
      // unreferenced owners is nonblocking cleanup: a failed (non-ok or
      // thrown) release keeps its verified owner in the ledger for a later
      // save by this same serialized writer, warns without implying cleanup
      // passed, and never unwinds the saved state, its verdict, or delivery.
      // Each owner is attempted at most once per save.
      latestSavedOwners = savedOwners;
      for (const [id, owner] of savedOwners) durableOwners.set(id, owner);
      const retained: string[] = [];
      for (const [id, owner] of [...durableOwners]) {
        if (latestSavedOwners.has(id) || ownersOf().has(id)) continue;
        let reason: string;
        try {
          const released = await releaseReviewCheckpoint(owner.cwd, owner.descriptor, { scope: deps.state.checkpointScope });
          if (released.status === "ok") {
            durableOwners.delete(id);
            retiredOwnerIds.add(id);
            continue;
          }
          reason = safeReleaseReason(released.reason);
        } catch {
          reason = RELEASE_THREW;
        }
        retained.push(reason);
      }
      if (retained.length > 0) {
        try {
          const warn = deps.warnRetirementFailure ?? ((message: string) => sendLocalWarning(deps.pi, message));
          await warn(`review gate: session state saved, but checkpoint owner retirement failed for ${retained.length} owner(s) (operation: release; reason: ${summarizeReasons(retained)}); the owners stay retained for retry on a later save. Cleanup did not complete; inspect the checkpoint store and repair storage. The saved review state is unaffected`);
        } catch {
          // A failed warning cannot invalidate the durable save.
        }
      }
      return true;
    });
    ownerSaveTail = operation.then(() => undefined, () => undefined);
    return operation;
  };

  const saveDurable = async (): Promise<boolean> => {
    if (!stateStore || !deps.isSessionActive()) return false;
    return saveWithOwnerRetirement(stateStore);
  };

  return {
    bindStore(store) {
      stateStore = store;
    },
    awaitSaveTail() {
      return ownerSaveTail;
    },
    async persist(force = false) {
      if (!stateStore || (!deps.isSessionActive() && !force)) return;
      await saveWithOwnerRetirement(stateStore);
    },
    persistConfirmed: () => saveDurable(),
    persistAutomaticDelivery: () => saveDurable(),
    saveAndRetire: (store) => saveWithOwnerRetirement(store),
    resetLedger() {
      durableOwners = new Map();
      latestSavedOwners = new Map();
      retiredOwnerIds.clear();
    },
    adoptRestoredOwners() {
      durableOwners = ownersOf();
      latestSavedOwners = new Map(durableOwners);
    },
    async drain() {
      await stateStore?.drain();
    },
  };
}
