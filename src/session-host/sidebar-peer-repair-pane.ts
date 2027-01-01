/**
 * The Network storage repair confirmation of the session-host sidebar (#494):
 * its frozen assessment, the Repair/Cancel choice, its notice, its drawing, and
 * the written frame that alone lets Repair be requested.
 *
 * Storage facts are always passed in as the latest snapshot reports them. The
 * pane borrows nothing live, performs no I/O, never repairs anything itself, and
 * imports nothing from the sidebar; `sidebar-peer-interaction` routes its keys,
 * sends the request, and decides where the keyboard goes next.
 */
import {
  PEER_UI_STORAGE_OBJECT_NAMES,
  type PeerStorageRepairPresentation,
  type PeerUiStorage,
  type PeerUiStorageRepair,
  type PeerUiStorageTarget,
} from "./peer-ui-protocol";
import { wrapExactField, wrapHintLines, wrapSentenceLines } from "./sidebar-pane-support";
import { drawPeerDialog, PeerDialogFrame, type PeerPaint } from "./sidebar-peer-dialog";

type PeerRepairChoice = "repair" | "cancel";

/** Network storage as the latest snapshot reports it. */
export type ObservedPeerStorage = PeerUiStorage | null | undefined;

/**
 * Frozen storage-repair confirmation target (Refs #494): the exact assessment
 * generation, platform, and fixed target statuses the dialog shows. A later
 * snapshot never retargets it; any difference ends it.
 */
interface PeerRepairLatch {
  readonly generation: number;
  readonly platform: PeerUiStorage["platform"];
  readonly targets: readonly PeerUiStorageTarget[];
}

/** What one drawn confirmation showed and where its two controls landed. */
interface DrawnRepairFacts {
  readonly generation: number;
  readonly choice: PeerRepairChoice;
  readonly cols: number;
  readonly rows: number;
  readonly repairRow: number;
  readonly cancelRow: number;
}

/** One request the written frame authorizes, for exactly the assessment it showed. */
export interface PeerRepairRequest {
  readonly assessment: PeerRepairLatch;
  readonly renderToken: number;
}

export type PeerRepairDecision =
  | { readonly kind: "cancel" }
  /** Nothing may be sent; the pane's notice says why. */
  | { readonly kind: "refused" }
  | { readonly kind: "repair"; readonly request: PeerRepairRequest };

export class PeerRepairPane {
  /** Frozen storage-repair confirmation target; never retargeted in place. */
  private latch: PeerRepairLatch | undefined;
  private choice: PeerRepairChoice = "cancel";
  private notice: string | undefined;
  private readonly frame = new PeerDialogFrame<DrawnRepairFacts>();

  /** Freeze the offered assessment as a new confirmation on Cancel; sends nothing. */
  open(
    platform: PeerUiStorage["platform"],
    repair: Extract<PeerUiStorageRepair, { readonly state: "offered" }>,
  ): void {
    this.latch = Object.freeze({
      generation: repair.generation,
      platform,
      targets: Object.freeze(repair.targets.map((target) => Object.freeze({ ...target }))),
    });
    this.choice = "cancel";
    this.notice = undefined;
    this.frame.revoke();
  }

  /** Drop the confirmation with its frame and written proof. */
  close(): void {
    this.latch = undefined;
    this.notice = undefined;
    this.frame.revoke();
  }

  /**
   * A new snapshot arrived. A frozen confirmation whose assessment is no longer
   * the one offered loses its frame and written proof; it is never retargeted
   * to the new one.
   */
  observe(storage: ObservedPeerStorage): void {
    if (this.latch === undefined || this.stillOffered(this.latch, storage)) return;
    this.frame.revoke();
    this.notice = "Network storage changed; no repair was requested. Close this and review it again";
  }

  beginFrame(): void {
    this.frame.beginFrame();
  }

  revokeFrame(): void {
    this.frame.revoke();
  }

  /**
   * The exact current complete candidate, only while Repair (not Cancel) is the
   * drawn choice and the frozen assessment is still offered. Capturing
   * authorizes nothing by itself.
   */
  capture(storage: ObservedPeerStorage): PeerStorageRepairPresentation | undefined {
    const shown = this.frame.shown;
    if (shown === undefined || shown.facts.choice !== "repair" || !this.isCurrent(shown.token, storage)) {
      return undefined;
    }
    return { generation: shown.facts.generation, renderToken: shown.token };
  }

  /**
   * Whether this token still names the CURRENT complete repair frame: same
   * frozen assessment, same choice, same geometry and control rows, and still
   * offered by the latest snapshot.
   */
  isCurrent(token: number, storage: ObservedPeerStorage): boolean {
    const latch = this.latch;
    return latch !== undefined && this.stillOffered(latch, storage)
      && this.frame.isCurrent(token, (facts) => this.identity(latch, facts));
  }

  recordWritten(token: number): void {
    this.frame.recordWritten(token);
  }

  toggle(): boolean {
    return this.choose(this.choice === "repair" ? "cancel" : "repair");
  }

  /** True when the choice changed, which revokes the frame that showed the other one. */
  choose(choice: PeerRepairChoice): boolean {
    if (this.choice === choice) return false;
    this.choice = choice;
    this.frame.revoke();
    this.notice = choice === "repair"
      ? "Repair chosen; apply becomes available once this frame is written"
      : undefined;
    return true;
  }

  /**
   * What Apply means now. Cancel needs no proof. Repair is authorized only by
   * the exact CURRENT frame Main already settled with an actual writer receipt.
   */
  decide(storage: ObservedPeerStorage): PeerRepairDecision {
    if (this.choice === "cancel") return { kind: "cancel" };
    const latch = this.latch;
    const shown = this.frame.shown;
    if (latch === undefined || shown === undefined || !this.isCurrent(shown.token, storage)) {
      this.notice = "No current dialog frame; no repair was requested";
      return { kind: "refused" };
    }
    if (!this.frame.isWritten(shown.token)) {
      this.notice = "No written receipt for this frame yet; no repair was requested";
      return { kind: "refused" };
    }
    return { kind: "repair", request: { assessment: latch, renderToken: shown.token } };
  }

  /** Whether the open confirmation is still the very one that made `request`. */
  owns(request: PeerRepairRequest): boolean {
    return this.latch === request.assessment;
  }

  /**
   * Whether the latest snapshot still offers exactly the frozen assessment:
   * same generation, platform, and fixed target statuses. Anything else ends
   * the latch; it is never retargeted to a newer offer.
   */
  private stillOffered(latch: PeerRepairLatch, storage: ObservedPeerStorage): boolean {
    if (storage === undefined || storage === null) return false;
    const repair = storage.repair;
    return repair.state === "offered" && repair.generation === latch.generation
      && storage.platform === latch.platform
      && JSON.stringify(repair.targets) === JSON.stringify(latch.targets);
  }

  private identity(latch: PeerRepairLatch, at: Omit<DrawnRepairFacts, "generation" | "choice">): string {
    return JSON.stringify([
      latch.generation, latch.platform, JSON.stringify(latch.targets), this.choice,
      at.cols, at.rows, at.repairRow, at.cancelRow,
    ]);
  }

  private targetText(target: PeerUiStorageTarget): string {
    const name = PEER_UI_STORAGE_OBJECT_NAMES[target.target];
    switch (target.status) {
      case "repairable":
        return target.reason === "extended-acl"
          ? `- ${name}: granting ACL entry will be removed`
          : `- ${name}: protection will be repaired`;
      case "protected":
        return `- ${name}: already protected, left unchanged`;
      case "absent":
        return `- ${name}: absent, not created`;
      case "not-assessed":
        return `- ${name}: not checked, left unchanged`;
      default:
        return `- ${name}: refused`;
    }
  }

  /**
   * The complete repair confirmation: fixed targets, protection rule, what is
   * preserved and excluded, the prior-access warning, and the deliberate
   * restart, plus Repair/Cancel. Nothing is ellipsized: a pane that cannot show
   * all of it returns undefined and mints no token, so nothing partial can
   * authorize a repair.
   */
  render(cols: number, rows: number, storage: ObservedPeerStorage, paint: PeerPaint): { lines: string[] } | undefined {
    const latch = this.latch;
    const targetLines = latch === undefined ? undefined : this.targetLines(latch, cols);
    const intro = wrapSentenceLines([
      "Only the protection of these existing items in the Pi agent directory changes:",
    ], cols);
    const rules = wrapSentenceLines([
      latch?.platform === "windows"
        ? "New protection: a protected access list for only your account, SYSTEM, and Administrators."
        : "New protection: owner-only access for your account (directories 0700, files 0600) with no ACL entry granting another account.",
      "Contents, the identity key, pins, receiving grants, saved settings, and destinations stay byte for byte; ownership is not changed.",
      "The agent directory, its parent folders, and every other file are not touched; nothing is created, deleted, or swept.",
      "Repair cannot undo earlier access: if another account could read these files, replace the identity key separately (see the manual identity replacement guide) and pair again.",
      "Afterwards Network stays unavailable until you restart Pi; nothing hosts or connects by itself.",
    ], cols);
    const hints = wrapHintLines(["up/down choose", "enter apply", "esc cancel"], cols);
    if (latch === undefined || targetLines === undefined || intro === undefined || rules === undefined
      || hints === undefined) {
      this.frame.revoke();
      return undefined;
    }
    const noticeLines = this.notice === undefined ? [] : wrapHintLines([`! ${this.notice}`], cols) ?? [];
    const drawn = drawPeerDialog({
      header: " Repair Network storage permissions? ",
      body: [
        ...[...intro, ...targetLines, ...rules].map((text) => ({ text })),
        ...noticeLines.map((text) => ({ text, role: "notice" as const })),
      ],
      controls: [
        { label: "Repair permissions", selected: this.choice === "repair" },
        { label: "Cancel", selected: this.choice === "cancel" },
      ],
      hints,
    }, cols, rows, paint);
    if (drawn === undefined) {
      this.frame.revoke();
      return undefined;
    }
    const { lines } = drawn;
    if (!this.stillOffered(latch, storage)) {
      // A frozen assessment the coordinator no longer offers names no token.
      this.frame.revoke();
      return { lines };
    }
    const [repairRow = 0, cancelRow = 0] = drawn.controlRows;
    const geometry = { cols, rows, repairRow, cancelRow };
    const identity = this.identity(latch, geometry);
    this.frame.offer(identity, `${identity}\n${lines.join("\n")}`,
      { generation: latch.generation, choice: this.choice, ...geometry });
    return { lines };
  }

  private targetLines(latch: PeerRepairLatch, cols: number): string[] | undefined {
    const lines: string[] = [];
    for (const target of latch.targets) {
      const wrapped = wrapExactField(this.targetText(target), cols, 4);
      if (wrapped === undefined) return undefined;
      lines.push(...wrapped);
    }
    return lines;
  }
}
