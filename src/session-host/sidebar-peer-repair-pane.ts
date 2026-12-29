/**
 * The Network storage repair confirmation of the session-host sidebar (#494):
 * its frozen assessment, the Repair/Cancel choice, its notice, its drawing and
 * keys, and the written-frame receipt that alone lets Repair be requested.
 *
 * The sidebar stays the host. It owns the Network snapshot, confirm focus and
 * routing, the paste and held-key fences, every way in and out of the dialog,
 * and the request itself. The pane reaches all of that through
 * {@link PeerRepairPaneHost} and imports nothing from the sidebar, performs no
 * I/O, and never repairs anything itself.
 */
import { isKeyRelease, isKeyRepeat, matchesKey, visibleWidth } from "pi-session-host-tui";

import {
  PEER_UI_STORAGE_OBJECT_NAMES,
  type PeerStorageRepairPresentation,
  type PeerUiStorage,
  type PeerUiStorageRepair,
  type PeerUiStorageTarget,
} from "./peer-ui-protocol";
import {
  blankLines,
  printableOf,
  wrapExactField,
  wrapHintLines,
  wrapRow,
  wrapSentenceLines,
} from "./sidebar-pane-support";
import type { SidebarThemeRole } from "./sidebar-theme";

type PeerRepairChoice = "repair" | "cancel";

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

/**
 * The exact repair-confirmation candidate frame. `identity` names the semantic
 * target; `key` additionally covers the rendered lines, so any content or
 * position change mints a new token instead of inheriting a written proof.
 */
interface DisplayedPeerRepair {
  readonly identity: string;
  readonly key: string;
  readonly token: number;
  readonly generation: number;
  readonly choice: PeerRepairChoice;
  readonly cols: number;
  readonly rows: number;
  readonly repairRow: number;
  readonly cancelRow: number;
}

/** What the pane borrows from the sidebar that hosts it. Values are read live, never copied. */
export interface PeerRepairPaneHost {
  /** The visible sidebar's confirm focus currently belongs to this dialog. */
  ownsConfirm(): boolean;
  /** Network storage as the latest snapshot reports it. */
  storage(): PeerUiStorage | null | undefined;
  /** Held-key claims shared with the other confirmations. True when one consumed the input. */
  consumeHeldAction(data: string): boolean;
  /** Fence the key that sent this input until its release or a fresh press. */
  claimHeldAction(data: string): void;
  /** Fence the Escape that cancelled the dialog across focus domains. */
  claimEscape(): void;
  /** Leave the already-cleared dialog for the Network pane, which shows the notice. */
  returnToNetwork(notice: string): void;
  emitRepair(generation: number, renderToken: number): void;
  invalidate(): void;
  paint(role: SidebarThemeRole): string;
  renderTooSmall(cols: number, rows: number): { lines: string[] };
}

export class PeerRepairPane {
  /** Frozen storage-repair confirmation target; never retargeted in place. */
  private latch: PeerRepairLatch | undefined;
  private choice: PeerRepairChoice = "cancel";
  /** Current candidate repair frame (latch + choice + geometry + control rows). */
  private display: DisplayedPeerRepair | undefined;
  /** True only while the last render drew this exact complete repair dialog. */
  private rendered = false;
  /** Token Main reported as actually written; the ONLY repair authority. */
  private writtenToken: number | undefined;
  /** Never restarts, so a reopened dialog cannot reuse an earlier frame's token. */
  private tokenSequence = 1;
  private notice: string | undefined;

  constructor(private readonly host: PeerRepairPaneHost) {}

  /** The frozen confirmation exists and holds confirm focus; never repair authority. */
  get active(): boolean {
    return this.host.ownsConfirm() && this.latch !== undefined;
  }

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
    this.invalidateDisplay();
  }

  /** Drop the confirmation with its frame and written proof; navigation stays with the host. */
  clear(): void {
    this.latch = undefined;
    this.notice = undefined;
    this.invalidateDisplay();
  }

  /**
   * A new snapshot arrived. A frozen confirmation whose assessment is no longer
   * the one offered loses its frame and written proof; it is never retargeted
   * to the new one.
   */
  reconcile(): void {
    if (this.latch === undefined || this.stillOffered(this.latch)) return;
    this.invalidateDisplay();
    this.notice = "Network storage changed; no repair was requested. Close this and review it again";
  }

  /**
   * A new frame starts without this dialog drawn. The candidate and its receipt
   * survive, so an identical redraw keeps both; only {@link invalidateDisplay}
   * revokes them.
   */
  beginFrame(): void {
    this.rendered = false;
  }

  /** Revokes the repair candidate frame and any written proof. */
  invalidateDisplay(): void {
    this.display = undefined;
    this.rendered = false;
    this.writtenToken = undefined;
  }

  /**
   * The exact current complete candidate, only while Repair (not Cancel) is the
   * drawn choice and the frozen assessment is still offered. Capturing
   * authorizes nothing by itself.
   */
  capturePresentation(): PeerStorageRepairPresentation | undefined {
    const display = this.display;
    if (display === undefined || display.choice !== "repair" || !this.isRenderCurrent(display.token)) {
      return undefined;
    }
    return { generation: display.generation, renderToken: display.token };
  }

  /**
   * Whether this token still names the CURRENT complete repair frame: same
   * frozen assessment, same choice, same geometry and control rows, still open
   * and still offered by the latest snapshot.
   */
  isRenderCurrent(token: number): boolean {
    const display = this.display;
    const latch = this.latch;
    if (display === undefined || latch === undefined) return false;
    if (token !== display.token || !this.rendered) return false;
    if (!this.host.ownsConfirm()) return false;
    if (!this.stillOffered(latch)) return false;
    if (display.generation !== latch.generation || display.choice !== this.choice) return false;
    return display.identity === this.frameIdentity(
      latch, this.choice, display.cols, display.rows, display.repairRow, display.cancelRow,
    );
  }

  /** Records that this exact frame was actually written; false when it is no longer current. */
  settleRender(token: number): boolean {
    if (!this.isRenderCurrent(token)) return false;
    this.writtenToken = token;
    return true;
  }

  /**
   * Whether the latest snapshot still offers exactly the frozen assessment:
   * same generation, platform, and fixed target statuses. Anything else ends
   * the latch; it is never retargeted to a newer offer.
   */
  private stillOffered(latch: PeerRepairLatch): boolean {
    const storage = this.host.storage();
    if (storage === undefined || storage === null) return false;
    const repair = storage.repair;
    return repair.state === "offered" && repair.generation === latch.generation
      && storage.platform === latch.platform
      && JSON.stringify(repair.targets) === JSON.stringify(latch.targets);
  }

  private frameIdentity(
    latch: PeerRepairLatch,
    choice: PeerRepairChoice,
    cols: number,
    rows: number,
    repairRow: number,
    cancelRow: number,
  ): string {
    return JSON.stringify([
      latch.generation, latch.platform, JSON.stringify(latch.targets), choice, cols, rows, repairRow, cancelRow,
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
   * restart, plus Repair/Cancel. Nothing is ellipsized: a frame that cannot show
   * all of it mints no token, so nothing partial can authorize a repair.
   */
  render(cols: number, rows: number): { lines: string[] } {
    const tooSmall = (): { lines: string[] } => {
      this.invalidateDisplay();
      return this.host.renderTooSmall(cols, rows);
    };
    const latch = this.latch;
    if (latch === undefined) return tooSmall();
    const header = " Repair Network storage permissions? ";
    const targetLines: string[] = [];
    for (const target of latch.targets) {
      const wrapped = wrapExactField(this.targetText(target), cols, 4);
      if (wrapped === undefined) return tooSmall();
      targetLines.push(...wrapped);
    }
    const intro = wrapSentenceLines([
      "Only the protection of these existing items in the Pi agent directory changes:",
    ], cols);
    const body = wrapSentenceLines([
      latch.platform === "windows"
        ? "New protection: a protected access list for only your account, SYSTEM, and Administrators."
        : "New protection: owner-only access for your account (directories 0700, files 0600) with no ACL entry granting another account.",
      "Contents, the identity key, pins, receiving grants, saved settings, and destinations stay byte for byte; ownership is not changed.",
      "The agent directory, its parent folders, and every other file are not touched; nothing is created, deleted, or swept.",
      "Repair cannot undo earlier access: if another account could read these files, replace the identity key separately (see the manual identity replacement guide) and pair again.",
      "Afterwards Network stays unavailable until you restart Pi; nothing hosts or connects by itself.",
    ], cols);
    const hintLines = wrapHintLines(["up/down choose", "enter apply", "esc cancel"], cols);
    if (intro === undefined || body === undefined || hintLines === undefined || visibleWidth(header) > cols) {
      return tooSmall();
    }
    const noticeLines = this.notice === undefined
      ? []
      : wrapHintLines([`! ${this.notice}`], cols) ?? [];
    const bodyRows = 1 + intro.length + targetLines.length + body.length + noticeLines.length + 2 + hintLines.length;
    if (bodyRows > rows) return tooSmall();

    const lines: string[] = [wrapRow(header, cols, this.host.paint("header"))];
    for (const line of intro) lines.push(wrapRow(line, cols));
    for (const line of targetLines) lines.push(wrapRow(line, cols));
    for (const line of body) lines.push(wrapRow(line, cols));
    for (const line of noticeLines) lines.push(wrapRow(line, cols, this.host.paint("notice")));
    const repairRow = lines.length;
    lines.push(wrapRow(`${this.choice === "repair" ? "> " : "  "}Repair permissions`, cols,
      this.choice === "repair" ? this.host.paint("selected") : undefined));
    const cancelRow = lines.length;
    lines.push(wrapRow(`${this.choice === "cancel" ? "> " : "  "}Cancel`, cols,
      this.choice === "cancel" ? this.host.paint("selected") : undefined));
    lines.push(...blankLines(Math.max(0, rows - lines.length - hintLines.length)));
    for (const line of hintLines) lines.push(wrapRow(line, cols));

    if (!this.stillOffered(latch)) {
      // A frozen assessment the coordinator no longer offers names no token.
      this.invalidateDisplay();
      return { lines };
    }
    const identity = this.frameIdentity(latch, this.choice, cols, rows, repairRow, cancelRow);
    const key = `${identity}\n${lines.join("\n")}`;
    if (this.display !== undefined && this.display.key === key) {
      this.rendered = true;
      return { lines };
    }
    const token = this.tokenSequence++;
    this.display = {
      identity,
      key,
      token,
      generation: latch.generation,
      choice: this.choice,
      cols,
      rows,
      repairRow,
      cancelRow,
    };
    this.writtenToken = undefined;
    this.rendered = true;
    return { lines };
  }

  handleInput(data: string): void {
    if (this.host.consumeHeldAction(data)) return;
    // Only deliberate initial presses act; held repeats/releases never do.
    if (isKeyRelease(data) || isKeyRepeat(data)) return;
    if (matchesKey(data, "escape")) {
      this.host.claimEscape();
      this.dismiss("Repair cancelled; nothing was changed");
      return;
    }
    if (matchesKey(data, "up") || matchesKey(data, "down") || matchesKey(data, "tab")) {
      this.choose(this.choice === "repair" ? "cancel" : "repair");
      return;
    }
    if (matchesKey(data, "enter")) {
      this.apply(data);
      return;
    }
    const printable = printableOf(data);
    if (printable === "y" || printable === "Y") {
      this.choose("repair");
      return;
    }
    if (printable === "n" || printable === "N") this.choose("cancel");
  }

  private choose(choice: PeerRepairChoice): void {
    if (this.choice === choice) return;
    this.choice = choice;
    this.invalidateDisplay();
    this.notice = choice === "repair"
      ? "Repair chosen; apply becomes available once this frame is written"
      : undefined;
    this.host.invalidate();
  }

  /**
   * Cancel closes the dialog and sends nothing. Repair emits one request only
   * for the exact CURRENT frame Main already settled with an actual writer
   * receipt; the held key is fenced so a repeat/release cannot send twice.
   */
  private apply(data: string): void {
    if (this.choice === "cancel") {
      this.dismiss("Repair cancelled; nothing was changed");
      return;
    }
    const display = this.display;
    const latch = this.latch;
    if (display === undefined || latch === undefined || !this.isRenderCurrent(display.token)) {
      this.notice = "No current dialog frame; no repair was requested";
      this.host.invalidate();
      return;
    }
    if (this.writtenToken !== display.token) {
      this.notice = "No written receipt for this frame yet; no repair was requested";
      this.host.invalidate();
      return;
    }
    this.host.claimHeldAction(data);
    // Dispatch while this exact frame is still current: Main's synchronous
    // guard rechecks the written frame during its onAction handling.
    this.host.emitRepair(latch.generation, display.token);
    // Close only the confirmation this request came from; a callback that
    // already replaced or dismissed it keeps its own state.
    if (this.latch === latch) this.dismiss("Repair requested; the coordinator reports the outcome");
  }

  private dismiss(notice: string): void {
    this.clear();
    this.host.returnToNetwork(notice);
  }
}
