/**
 * The operator's whole interaction with Network in the sidebar (issue #482): the
 * pane and its field menus, one text field at a time, the consent, repair,
 * removal, and revocation confirmations, and every command they may request.
 *
 * Each part owns its own state: {@link PeerDrafts} the unsent text,
 * {@link PeerRowList} the drawn rows and their authority,
 * {@link PeerConsentReview} and {@link PeerRepairPane} one written confirmation
 * each. This module decides how they follow one another.
 *
 * The sidebar stays the host. It keeps the one canonical snapshot and passes it
 * in with {@link PeerScene}; it owns focus, pane placement, the native text
 * field, paste framing, and held-key fences, and is told where the keyboard goes
 * next through {@link PeerTransition}. State is always settled before a
 * transition or an action, because either may be answered synchronously.
 *
 * Nothing here performs I/O, retries, falls back to another target, or claims an
 * outcome: the coordinator decides, and unknown facts stay unknown.
 */
import { isKeyRelease, isKeyRepeat, matchesKey, visibleWidth } from "pi-session-host-tui";

import type { SessionHostFieldRender, SessionHostTextField } from "./field-editor";
import {
  describePeerUiStorage,
  type PeerConsentPresentation,
  type PeerStorageRepairPresentation,
  type PeerUiAction,
  type PeerUiConsent,
  type PeerUiHost,
  type PeerUiSettings,
  type PeerUiSnapshot,
  type PeerUiTrustedPeer,
} from "./peer-ui-protocol";
import {
  blankLines,
  labeledFieldRows,
  printableOf,
  wrapBoundedField,
  wrapExactField,
  wrapHintLines,
  wrapRow,
  wrapSentenceLines,
} from "./sidebar-pane-support";
import { PeerConsentReview } from "./sidebar-peer-consent-review";
import { drawPeerDialog, peerDialogKeyOf, type PeerPaint } from "./sidebar-peer-dialog";
import { PEER_FIELD_RULES, PeerDrafts, type PeerEditTarget, type PeerFieldPurpose } from "./sidebar-peer-drafts";
import {
  PEER_ADDRESS_MAX_CODEPOINTS,
  PEER_FINGERPRINT_MAX_CODEPOINTS,
  PEER_LABEL_MAX_CODEPOINTS,
} from "./sidebar-peer-form-rules";
import { PeerRepairPane } from "./sidebar-peer-repair-pane";
import { PeerRowList, peerRowTargets, type PeerRowPointer, type PeerRowSource } from "./sidebar-peer-row-list";
import {
  isPeerOptInRowKind,
  PEER_MESSAGE_MAX_CODEPOINTS,
  PEER_NETWORK_OPT_IN_TEXT,
  peerBracketHost,
  peerManagedHosts,
  peerPaneRows,
  peerPaneRowText,
  type PeerMenu,
  type PeerPaneRow,
  type PeerRosterRow,
} from "./sidebar-peer-rows";
import { sanitizeBounded } from "./sidebar-text";

/** What the sidebar knows at the moment it asks: one value, never read again later. */
export interface PeerScene {
  readonly snapshot: PeerUiSnapshot | undefined;
  /** Which Network surface is visible and holds the keyboard. */
  readonly surface: "pane" | "dialog" | "none";
}

/**
 * Where the keyboard and the pane go next. The sidebar moves them and requests
 * the redraw before it returns.
 */
export type PeerTransition =
  /** Open the one native text field with this text. */
  | { readonly to: "field"; readonly text: string }
  /** The field's value was refused: show why and open it again with its own text. */
  | { readonly to: "field-again"; readonly text: string; readonly error: string }
  /** The field's value was kept; close it back to the pane. */
  | { readonly to: "field-done" }
  /** A confirmation replaces the pane and takes confirm focus. */
  | { readonly to: "dialog" }
  /** The confirmation closes back to the pane. */
  | { readonly to: "pane" }
  /** The consent review closes to the roster. */
  | { readonly to: "roster" }
  /** The pane closes to wherever it was opened from. */
  | { readonly to: "origin" }
  /** Everything of Network closes; the roster takes over. */
  | { readonly to: "closed" };

/** Services the sidebar lends. None of them carries Network state. */
export interface PeerInteractionPorts {
  /** Clock for the bounded human approval window only. */
  now(): number;
  emit(action: PeerUiAction): void;
  invalidate(): void;
  transition(next: PeerTransition): void;
  /** Fence the key that sent this input until its release or a fresh press. */
  claimHeldAction(data: string): void;
  /** Fence the Escape that closed something here across focus domains. */
  claimEscape(): void;
  /** The configured toggle chord as hint text. */
  toggleLabel(): string;
  readonly paint: PeerPaint;
  /** The session cards' own status wording for one remote row, without any escape sequence. */
  readonly remoteStatus: (row: PeerRosterRow, backendReported: boolean | undefined) => string;
}

/** The families of frames whose authority needs Main's writer receipt. */
export type PeerFrameFamily = "consent" | "repair" | "opt-in";

/** Every Network pointer target of one render, with its authorization identity. */
export interface PeerPointerMap {
  readonly rows: PeerRowPointer;
  readonly rowTargets: readonly unknown[] | null;
  readonly consentTarget: readonly unknown[] | null;
}

/** The native field the sidebar holds for this interaction. */
export interface PeerFieldSlot {
  readonly field: SessionHostTextField;
  readonly error: string | undefined;
  readonly submitHint: string;
  readonly cancelHint: string;
}

/** One complete field editor, with where the native field landed in it. */
export interface PeerFieldPane {
  readonly lines: string[];
  readonly cursor: { readonly column: number; readonly row: number };
  readonly drawn: {
    readonly frame: SessionHostFieldRender;
    readonly prefix: string;
    readonly prefixWidth: number;
    readonly top: number;
    readonly rows: number;
  };
}

/** One frozen removal; later snapshots never retarget it. */
interface PeerRemoval {
  readonly kind: "remove" | "revoke";
  readonly id: string;
  readonly label: string;
  readonly detail: string;
}

/** The one open confirmation. Consent and repair keep their own frozen target. */
type PeerDialog = { readonly kind: "consent" } | { readonly kind: "repair" } | PeerRemoval;

/** Outgoing removal and incoming revocation are separate directions and say so. */
const REMOVAL_TEXT = {
  remove: {
    header: " Remove destination? ",
    hints: ["enter/y = remove", "esc/n = cancel"],
    warnings: [
      "The saved destination and its local remembered key are forgotten.",
      "The other host's receiving grant and its sessions are not changed.",
    ],
  },
  revoke: {
    header: " Revoke receiving permission? ",
    hints: ["enter/y = revoke", "esc/n = cancel"],
    warnings: [
      "This host may no longer connect here until it is approved again.",
      "No session is stopped and the opposite direction is unchanged.",
    ],
  },
} as const;

export class PeerInteraction {
  private readonly drafts = new PeerDrafts();
  private readonly list = new PeerRowList();
  private readonly consent: PeerConsentReview;
  private readonly repair = new PeerRepairPane();
  /** The field menu that replaces the network rows, if any. */
  private menu: PeerMenu | undefined;
  /** What the one open text field edits. */
  private fieldPurpose: PeerFieldPurpose | undefined;
  private dialog: PeerDialog | undefined;
  /** True only while the complete remove/revoke warning was drawn. */
  private removalDrawn = false;
  private error: string | undefined;
  /** Local, fixed notice describing a requested action (never claimed success). */
  private notice: string | undefined;

  constructor(private readonly ports: PeerInteractionPorts) {
    this.consent = new PeerConsentReview(() => ports.now());
  }

  // --- What the sidebar reports. ---

  /** Saved settings arrived; an unsaved listen draft is never overwritten by them. */
  observeSettings(settings: PeerUiSettings | null): void {
    this.drafts.observeSettings(settings);
  }

  /** A snapshot arrived. It can end an open confirmation, never open or retarget one. */
  observeRequests(snapshot: PeerUiSnapshot | undefined): void {
    this.consent.observe(snapshot?.consents ?? []);
    this.repair.observe(snapshot?.storage);
  }

  /** The pane was opened deliberately: no menu, confirmation, notice, or opt-in proof survives. */
  open(): void {
    this.reset();
    this.error = undefined;
    this.notice = undefined;
    this.list.revokeOptIn();
  }

  /** The pane was closed. Only the listen and Add-destination drafts are kept. */
  close(): void {
    this.release();
    this.error = undefined;
    this.notice = undefined;
  }

  /** The sidebar was hidden: nothing off-screen keeps a target or may authorize anything. */
  release(): void {
    this.reset();
    this.list.forget();
  }

  private reset(): void {
    this.fieldPurpose = undefined;
    this.menu = undefined;
    this.drafts.endEdit();
    this.dialog = undefined;
    this.removalDrawn = false;
    this.consent.close();
    this.repair.close();
  }

  /** The sidebar gave the text field up without a value; the draft keeps its old text. */
  abandonField(): void {
    this.fieldPurpose = undefined;
  }

  // --- Frames and their receipts. ---

  /** A new frame starts without any confirmation drawn; an identical redraw keeps its receipt. */
  beginFrame(): void {
    this.consent.beginFrame();
    this.repair.beginFrame();
  }

  /** Another pane is drawn in the form slot, so the drawn rows are gone. */
  forgetRows(): void {
    this.list.forget();
  }

  /** The form slot cannot show anything: a later render at the old size restores no receipt. */
  formSlotUnshowable(): void {
    this.list.forget();
    this.list.revokeOptIn();
    this.consent.revokeFrame();
    this.repair.revokeFrame();
  }

  /** The focused confirmation cannot be shown, so it can no longer be confirmed. */
  dialogUnshowable(): void {
    this.removalDrawn = false;
    this.consent.revokeFrame();
    this.repair.revokeFrame();
  }

  get openDialog(): PeerDialog["kind"] | undefined {
    return this.dialog?.kind;
  }

  captureConsent(scene: PeerScene): PeerConsentPresentation | undefined {
    return this.shows("consent", scene) ? this.consent.capture(scene.snapshot?.consents ?? []) : undefined;
  }

  captureRepair(scene: PeerScene): PeerStorageRepairPresentation | undefined {
    return this.shows("repair", scene) ? this.repair.capture(scene.snapshot?.storage) : undefined;
  }

  captureOptIn(scene: PeerScene): { readonly renderToken: number } | undefined {
    const source = this.paneSource(scene);
    return source === undefined ? undefined : this.list.captureOptIn(source);
  }

  /**
   * Whether this token still names the CURRENT complete frame of its family:
   * same target, choice, and geometry, still on screen, and still offered by the
   * latest snapshot. Superseded, dropped, and too-small frames never are.
   */
  isFrameCurrent(family: PeerFrameFamily, token: number, scene: PeerScene): boolean {
    switch (family) {
      case "consent":
        return this.shows("consent", scene) && this.consent.isCurrent(token, scene.snapshot?.consents ?? []);
      case "repair":
        return this.shows("repair", scene) && this.repair.isCurrent(token, scene.snapshot?.storage);
      case "opt-in": {
        const source = this.paneSource(scene);
        return source !== undefined && this.list.isOptInCurrent(token, source);
      }
    }
  }

  /** Main's actual writer reported this exact frame as written. Idempotent while it is current. */
  settleFrame(family: PeerFrameFamily, token: number, scene: PeerScene): boolean {
    if (!this.isFrameCurrent(family, token, scene)) return false;
    if (family === "consent") this.consent.recordWritten(token);
    else if (family === "repair") this.repair.recordWritten(token);
    else this.list.recordOptInWritten(token);
    return true;
  }

  /** Revokes one family's candidate and written proof; its target and choice are untouched. */
  revokeFrame(family: PeerFrameFamily): void {
    if (family === "consent") this.consent.revokeFrame();
    else if (family === "repair") this.repair.revokeFrame();
    else this.list.revokeOptIn();
  }

  private shows(kind: PeerDialog["kind"], scene: PeerScene): boolean {
    return scene.surface === "dialog" && this.dialog?.kind === kind;
  }

  // --- The pane. ---

  private sourceOf(snapshot: PeerUiSnapshot): PeerRowSource {
    const drafts = this.drafts.values;
    const facts = {
      settings: snapshot.settings,
      drafts,
      now: () => this.ports.now(),
      paint: this.ports.paint,
      remoteStatus: this.ports.remoteStatus,
    };
    return {
      rows: peerPaneRows(snapshot, drafts, this.menu),
      text: (row, cols, selected) => peerPaneRowText(row, facts, cols, selected),
    };
  }

  /** What the pane would draw now; undefined unless it is visible and holds the keyboard. */
  private paneSource({ snapshot, surface }: PeerScene): PeerRowSource | undefined {
    return snapshot === undefined || surface !== "pane" ? undefined : this.sourceOf(snapshot);
  }

  /** Draws the pane, or returns undefined when its fixed rows and one list row do not fit. */
  renderPane(cols: number, rows: number, snapshot: PeerUiSnapshot | undefined): { lines: string[] } | undefined {
    const earlierOptIn = this.list.beginDrawing();
    if (snapshot === undefined) return undefined;
    const { paint } = this.ports;
    const menu = this.menu;
    // The pane's own status segments (hosting, listener, auto, bell, counts) are
    // host-owned text: they read as secondary rows, and their WORDS stay the
    // whole meaning — no state is conveyed by color alone.
    const statusLines = wrapHintLines(peerStatusSegments(snapshot), cols);
    // Sanitized storage why/mitigation lines: fixed text from closed facts only.
    const storageLines = menu !== undefined || snapshot.storage === undefined || snapshot.storage === null
      ? []
      : wrapSentenceLines(describePeerUiStorage(snapshot.storage), cols) ?? [];
    // The edit menu always names the one destination it acts on, with its fixed
    // port, so the operator can never be unsure which endpoint the edit replaces.
    const editLines = menu === "edit" ? wrapHintLines([peerEditText(this.drafts.values.edit?.target)], cols) : [];
    const footerLines = wrapHintLines([
      `${this.ports.toggleLabel()} toggle`,
      "up/down select",
      ...(menu !== undefined ? ["enter edit"] : ["enter open", "c connect", "x disconnect", "r remove", "v revoke"]),
      "esc back",
    ], cols);
    if (statusLines === undefined || footerLines === undefined || editLines === undefined) return undefined;
    const above = [...statusLines, ...wrapBoundedField(peerIdentityText(snapshot), cols, 2), ...storageLines];
    const fixedRows = 1 + above.length + editLines.length + footerLines.length;
    const noticeLines = this.noticeLines(snapshot, cols, rows - fixedRows);
    const height = rows - fixedRows - noticeLines.length;
    if (height < 1) return undefined;
    const lines = [wrapRow(menu === "add" ? " Add destination " : menu === "edit" ? " Edit address " : " Network ",
      cols, paint("header"))];
    for (const line of above) lines.push(wrapRow(line, cols, paint("secondary")));
    for (const line of noticeLines) lines.push(wrapRow(line, cols, paint("notice")));
    for (const line of editLines) lines.push(wrapRow(line, cols, paint("secondary")));
    lines.push(...this.list.draw(
      this.sourceOf(snapshot), { cols, rows, firstRow: lines.length, height }, paint, earlierOptIn,
    ));
    lines.push(...blankLines(Math.max(0, rows - lines.length - footerLines.length)));
    for (const line of footerLines) lines.push(wrapRow(line, cols));
    return { lines };
  }

  /**
   * The snapshot's notice, the local error, and the local notice. A scoped
   * opt-in's own request acknowledgement (#1020) must never take the line its
   * selected control needs for the scope help: only that acknowledgement is
   * omitted, and only when doing so restores room for the row and its scope.
   * Coordinator notices and errors are always kept, and the scope is still
   * required to be drawn before the control can act.
   */
  private noticeLines(snapshot: PeerUiSnapshot, cols: number, room: number): string[] {
    const wrap = (notices: readonly (string | null | undefined)[]): string[] => {
      const shown = notices
        .filter((message): message is string => typeof message === "string" && message.trim().length > 0)
        .map((message) => `! ${sanitizeBounded(message, PEER_MESSAGE_MAX_CODEPOINTS)}`);
      return shown.length === 0 ? [] : wrapHintLines(shown, cols) ?? [];
    };
    const all = wrap([snapshot.notice, this.error, this.notice]);
    // An opt-in row's key is its kind.
    const key = this.list.highlightedKey;
    if (this.menu !== undefined || key === undefined || !isPeerOptInRowKind(key)) return all;
    const text = PEER_NETWORK_OPT_IN_TEXT[key];
    if (text.scope === null || text.requested === null
      || this.notice !== text.requested || room - all.length >= 2) return all;
    const withoutRequest = wrap([snapshot.notice, this.error]);
    return room - withoutRequest.length >= 2 ? withoutRequest : all;
  }

  /**
   * One key for the visible pane. Paste framing, reserved chords, and held-key
   * fences outrank it and were already applied. There is no text target here.
   */
  handlePaneInput(data: string, scene: PeerScene): void {
    const source = this.paneSource(scene);
    if (source === undefined || isKeyRelease(data)) return;
    const step = matchesKey(data, "up") ? -1 : matchesKey(data, "down") ? 1 : undefined;
    if (step !== undefined) {
      this.list.move(step, source);
      this.error = undefined;
      this.ports.invalidate();
      return;
    }
    if (matchesKey(data, "escape")) {
      // The held key is claimed so its repeat/release cannot hide the roster.
      // Leaving a field menu sends nothing and returns to the network rows.
      this.ports.claimEscape();
      if (this.menu !== undefined) {
        this.closeMenu();
        return;
      }
      this.close();
      this.ports.transition({ to: "origin" });
      return;
    }
    // Movement and Escape may repeat; every action needs a fresh press.
    if (isKeyRepeat(data)) return;
    if (matchesKey(data, "enter")) {
      this.activateHighlight(source, scene);
      return;
    }
    // The field menus show no destination or permission row, so the host-action
    // keys are not offered there and do nothing.
    if (this.menu !== undefined) return;
    switch (printableOf(data)?.toLowerCase()) {
      case "c":
        this.requestConnect(this.list.highlightedRow(source));
        return;
      case "x":
        this.requestDisconnect(this.list.highlightedRow(source));
        return;
      case "r":
        this.reviewRemoval(this.list.highlightedRow(source));
        return;
      case "v":
        this.reviewRevocation(this.list.highlightedRow(source));
        return;
    }
  }

  get pointerMap(): PeerPointerMap {
    const rows = this.list.pointer;
    return { rows, rowTargets: peerRowTargets(rows), consentTarget: this.consent.drawnTarget };
  }

  /**
   * Presses the exact network row a captured render drew at this coordinate: it
   * is highlighted and performs its ordinary Enter action once. Selecting a
   * destination, opening a menu, or opening a review decides nothing.
   */
  pressRowAt(pointer: PeerRowPointer, column: number, row: number, cols: number, rows: number, scene: PeerScene): boolean {
    const source = this.paneSource(scene);
    const pressed = source === undefined ? undefined : this.list.pressAt(pointer, column, row, cols, rows, source);
    if (pressed === undefined) return false;
    this.perform(pressed, scene);
    return true;
  }

  private activateHighlight(source: PeerRowSource, scene: PeerScene): void {
    const row = this.list.highlightedRow(source);
    if (row === undefined) {
      this.refuse("The network pane changed; review it before acting");
      return;
    }
    // A Network opt-in (#788) toggles from the keyboard only when the exact
    // highlight, complete row, and intent were actually written: a newer
    // candidate held behind the writer never acts on what the operator saw.
    if (isPeerOptInRowKind(row.kind) && !this.list.optInWrittenNow(source)) {
      this.refuse("The network pane changed or is not yet displayed; review it before acting");
      return;
    }
    this.perform(row, scene);
  }

  /**
   * The pane's single row-activation routine. Enter on the drawn highlight and a
   * press on a drawn row both arrive here with an already-authorized row.
   * Consent rows only OPEN their review, host/trusted/remote rows stay
   * informational, and removal and revoke keep their own confirmed keys.
   */
  private perform(row: PeerPaneRow, { snapshot }: PeerScene): void {
    const settings = snapshot?.settings ?? null;
    switch (row.kind) {
      case "toggle-hosting":
        this.requestListener(settings, settings?.hostingEnabled !== true);
        return;
      case "apply-hosting":
        this.requestListener(settings, settings?.hostingEnabled === true);
        return;
      case "edit-bind-host":
        this.openField("bind-host");
        return;
      case "edit-bind-port":
        this.openField("bind-port");
        return;
      case "toggle-auto":
        this.request({ type: "peer-auto-reconnect", enabled: settings?.autoReconnect !== true },
          "Auto reconnect change requested; the coordinator reports the saved setting");
        return;
      case "toggle-bell":
        this.request({ type: "peer-bell", enabled: settings?.bellEnabled !== true },
          "Bell change requested; the coordinator reports the saved setting");
        return;
      case "toggle-viewer-input":
        // Viewer side only: this sidebar's own remote pane. The drawn known state
        // is required, so an unknown or unavailable settings fact sends nothing.
        if (settings === null) {
          this.refuse("Network settings are unavailable; no remote input/copy change was sent");
          return;
        }
        this.request({ type: "peer-viewer-native-input", enabled: !settings.viewerNativeInputEnabled },
          "Remote input/copy change requested for this viewer only; the coordinator reports the saved setting");
        return;
      case "toggle-history-delete":
        // Owner side only: what this host exposes to its paired viewers. It never
        // changes local Saved deletion here.
        if (settings === null) {
          this.refuse("Network settings are unavailable; no history deletion change was sent");
          return;
        }
        this.request({ type: "peer-remote-history-delete", enabled: !settings.remoteHistoryDeleteEnabled },
          "Remote history deletion policy change requested for this host; the coordinator reports the saved setting");
        return;
      case "toggle-remote-review-settings":
        // Owner side only: this host's opt-in for later remote Review-settings
        // configuration. An older DTO without the fact is unavailable, never Off
        // authority to guess.
        if (settings?.remoteReviewSettingsEnabled === undefined) {
          this.refuse("Remote review configuration settings are unavailable; nothing was sent");
          return;
        }
        this.request({ type: "peer-remote-review-settings", enabled: !settings.remoteReviewSettingsEnabled },
          "Remote review configuration change requested for this host; the coordinator reports the saved setting");
        return;
      case "toggle-bidirectional-sync":
      case "toggle-relay-hosts":
      case "toggle-allow-host-relay":
      case "toggle-inter-session-communication": {
        // Saved Network opt-ins (#788, #1020). An older DTO without the fact is
        // unavailable, never Off authority to guess, and sends nothing.
        const text = PEER_NETWORK_OPT_IN_TEXT[row.kind];
        const value = settings?.[text.setting];
        if (value === undefined) {
          this.refuse(`${text.label} is unavailable; nothing was sent`);
          return;
        }
        this.request({ type: text.command, enabled: !value },
          text.requested ?? `${text.label} change requested; the coordinator reports the saved setting`);
        return;
      }
      case "repair-storage":
        this.reviewRepair(snapshot);
        return;
      case "add-host":
        this.openMenu("add");
        return;
      case "edit-add-label":
        this.openField("add-label");
        return;
      case "edit-add-host":
        this.openField("add-host");
        return;
      case "edit-add-port":
        this.openField("add-port");
        return;
      case "apply-add":
        this.requestAdd();
        return;
      case "edit-host-address":
        this.openField("edit-host");
        return;
      case "apply-edit-host":
        this.requestAddressEdit();
        return;
      case "host":
        this.inform(`Selected ${labelOf(row.host)}; c connect, x disconnect, r remove`);
        return;
      case "edit-host":
        // The row carries the destination it was drawn for, so the frozen edit
        // target is the row the operator activated, never whatever is
        // highlighted now. The menu opens without an earlier request's notice.
        this.drafts.beginEdit(row.host);
        this.notice = undefined;
        this.openMenu("edit");
        return;
      case "trusted":
        this.inform(`Receiving permission for ${labelOf(row.peer)}${
          row.peer.hasInboundGrant ? "" : " (no grant observed)"}; v revoke`);
        return;
      case "consent":
        this.reviewConsent(row.consent);
        return;
      case "remote":
        // Metadata-only: no local select/resume/create/stop/remove/rename
        // action, no focus change, and the native content owner is untouched.
        this.inform(`Remote session metadata only (${row.rosterState}): local display is not available in this version`);
        return;
    }
  }

  /** Nothing was sent, and why. */
  private refuse(reason: string): void {
    this.error = reason;
    this.ports.invalidate();
  }

  private inform(notice: string): void {
    this.error = undefined;
    this.notice = notice;
    this.ports.invalidate();
  }

  /** Send one settings change, then say that it was only requested. */
  private request(action: PeerUiAction, notice: string): void {
    this.ports.emit(action);
    this.inform(notice);
  }

  /** Say what is being requested, then send it: a synchronous answer may replace the notice. */
  private announce(notice: string, action: PeerUiAction): void {
    this.error = undefined;
    this.notice = notice;
    this.ports.emit(action);
    this.ports.invalidate();
  }

  private requestListener(settings: PeerUiSettings | null, enabled: boolean): void {
    // Fail closed on availability, not just on text shape: an unknown,
    // unavailable, or unsafe settings document is never authority for a
    // listener request, even when a valid local draft (including the prefilled
    // suggestion) is retained for display.
    if (settings === null) {
      this.refuse("Network settings are unavailable; no hosting change was sent");
      return;
    }
    const listen = this.drafts.listenRequest();
    if ("error" in listen) {
      this.refuse(listen.error);
      return;
    }
    this.announce(enabled
      ? "Listen request sent; the coordinator reports the actual binding"
      : "Hosting disable requested; the remembered settings stay saved",
    { type: "peer-listener", enabled, ...listen.request });
  }

  private requestConnect(row: PeerPaneRow | undefined): void {
    if (row?.kind !== "host") {
      this.refuse("Select a destination to connect");
      return;
    }
    const { host } = row;
    if (host.state === "connected") {
      this.refuse("This destination is already connected");
      return;
    }
    if (host.state === "pairing" || host.state === "connecting") {
      this.refuse("This destination is already connecting");
      return;
    }
    const verb = host.reconnectSuppressed || host.previouslyConnected ? "Retry" : "Connect";
    this.announce(`${verb} requested for ${labelOf(host)}; the coordinator decides the outcome`,
      { type: "peer-connect", hostId: host.id });
  }

  private requestDisconnect(row: PeerPaneRow | undefined): void {
    if (row?.kind !== "host") {
      this.refuse("Select a destination to disconnect");
      return;
    }
    const { state } = row.host;
    if (state !== "connected" && state !== "connecting" && state !== "pairing" && state !== "retrying") {
      this.refuse("This destination is not connected");
      return;
    }
    this.announce(`Disconnect requested for ${labelOf(row.host)}; the association and its suppression are kept`,
      { type: "peer-disconnect", hostId: row.host.id });
  }

  // --- Field menus and the one text field. ---

  /** Opening a menu sends nothing; only its own single request action does. */
  private openMenu(menu: PeerMenu): void {
    this.menu = menu;
    this.error = undefined;
    this.list.highlight(menu === "add" ? "edit-add-label" : "edit-host-address");
    this.ports.invalidate();
  }

  /**
   * Leaves the open menu for the network rows without sending anything. The Add
   * draft stays local and unsent; an address edit is discarded.
   */
  private closeMenu(): void {
    const edited = this.menu === "edit" ? this.drafts.values.edit?.target : undefined;
    this.menu = undefined;
    this.drafts.endEdit();
    this.error = undefined;
    this.list.highlight(edited === undefined ? "add-host" : `edit-host:${edited.hostId}`);
    this.ports.invalidate();
  }

  /**
   * The one Add action: exactly one unchanged peer-add for a whole valid draft.
   * A partially edited draft is refused locally and can never be sent.
   */
  private requestAdd(): void {
    const add = this.drafts.takeAddRequest();
    if ("error" in add) {
      this.refuse(add.error);
      return;
    }
    this.notice = "Destination add requested; the coordinator validates and saves it";
    this.closeMenu();
    this.ports.emit({ type: "peer-add", ...add.request });
  }

  /**
   * The one Save address and reconnect action: exactly one command carrying the
   * frozen endpoint the form was drawn with, so a destination that was removed,
   * replaced, or re-addressed while the form was open cannot be retargeted.
   */
  private requestAddressEdit(): void {
    const edit = this.drafts.editRequest();
    if ("error" in edit) {
      this.refuse(edit.error);
      return;
    }
    const { target, host } = edit.request;
    this.notice = `Address change requested for ${target.label}; the coordinator saves it and reconnects`;
    this.closeMenu();
    this.ports.emit({
      type: "peer-edit-host",
      hostId: target.hostId,
      expectedHost: target.host,
      expectedPort: target.port,
      host,
    });
  }

  private openField(purpose: PeerFieldPurpose): void {
    this.fieldPurpose = purpose;
    this.ports.transition({ to: "field", text: this.drafts.text(purpose) });
  }

  /** Identity of the open field as a pointer target. */
  get fieldSlot(): string {
    return `peer:${this.fieldPurpose ?? ""}`;
  }

  /**
   * The field submitted its text. A usable value is kept locally and the field
   * closes; an unusable one is never stored. Nothing is sent either way.
   */
  submitField(value: string): void {
    const purpose = this.fieldPurpose;
    if (purpose === undefined) return;
    const error = this.drafts.keep(purpose, value);
    if (error !== undefined) {
      this.ports.transition({ to: "field-again", text: value, error });
      return;
    }
    this.notice = PEER_FIELD_RULES[purpose].kept;
    this.error = undefined;
    this.ports.transition({ to: "field-done" });
  }

  /**
   * One editor holds and shows only the chosen field: there is no field cycling,
   * no implicit submit, and no read-only sibling rows beside the input.
   */
  renderField(slot: PeerFieldSlot, cols: number, rows: number): PeerFieldPane | undefined {
    if (this.fieldPurpose === undefined) return undefined;
    const { form, label } = PEER_FIELD_RULES[this.fieldPurpose];
    const { paint } = this.ports;
    const header = form === "edit" ? " Edit address " : form === "add" ? " Add destination " : " Network settings ";
    const contextLines = wrapHintLines([form === "edit"
      ? `${peerEditText(this.drafts.values.edit?.target)}. Only the address changes; saving it saves the new address and reconnects explicitly, and a changed server key is still refused.`
      : form === "add"
        ? "The destination is display data; the coordinator validates and saves it."
        : "Address and port are separate fields. \"*\" asks for one dual-stack listener (IPv4 and IPv6); \"0.0.0.0\" is IPv4 only. New hosts start with Hosting off. Edits stay local until Apply or Enable; no other address or port is substituted.",
    ], cols);
    const errorLines = slot.error === undefined ? [] : wrapHintLines([`! ${slot.error}`], cols);
    const footerLines = wrapHintLines([`${slot.submitHint} save`, `${slot.cancelHint} cancel`], cols);
    if (contextLines === undefined || errorLines === undefined || footerLines === undefined
      || visibleWidth(header) > cols) return undefined;
    const fieldRows = rows - (1 + contextLines.length + 1 + errorLines.length + footerLines.length);
    if (fieldRows < 1) return undefined;
    const prefix = `> ${label}: `;
    const prefixWidth = Math.min(visibleWidth(prefix), cols - 1);
    const frame = slot.field.render(Math.max(1, cols - prefixWidth), fieldRows);
    if (!frame.cursor.visible || frame.lines.length === 0) return undefined;
    const labeled = labeledFieldRows(frame, Math.min(fieldRows, frame.lines.length), prefix, prefixWidth, cols);
    if (labeled === undefined) return undefined;
    const lines = [wrapRow(header, cols, paint("header"))];
    for (const line of contextLines) lines.push(wrapRow(line, cols));
    const top = lines.length;
    lines.push(...labeled);
    lines.push(wrapRow(errorLines[0] ?? "", cols));
    for (const line of errorLines.slice(1)) lines.push(wrapRow(line, cols));
    lines.push(...blankLines(Math.max(0, rows - lines.length - footerLines.length)));
    for (const line of footerLines) lines.push(wrapRow(line, cols));
    return {
      lines,
      cursor: { column: Math.min(prefixWidth + frame.cursor.column, cols - 1), row: top + frame.cursor.row },
      drawn: { frame, prefix, prefixWidth, top, rows: labeled.length },
    };
  }

  // --- Confirmations. ---

  /** A confirmation replaces the pane, so none of the pane's rows may act behind it. */
  private showDialog(dialog: PeerDialog): void {
    this.list.forget();
    this.removalDrawn = false;
    this.dialog = dialog;
    this.ports.transition({ to: "dialog" });
  }

  /** Reviews ONE request; a later one never replaces this dialog in place. */
  private reviewConsent(consent: PeerUiConsent): void {
    this.consent.open(consent);
    this.showDialog({ kind: "consent" });
  }

  private reviewRepair(snapshot: PeerUiSnapshot | undefined): void {
    const storage = snapshot?.storage;
    if (storage === undefined || storage === null || storage.repair.state !== "offered") {
      this.refuse("The permission repair is not offered now; nothing was sent");
      return;
    }
    this.repair.open(storage.platform, storage.repair);
    this.showDialog({ kind: "repair" });
  }

  private reviewRemoval(row: PeerPaneRow | undefined): void {
    if (row?.kind !== "host") {
      this.refuse("Select a destination to remove");
      return;
    }
    const { host } = row;
    this.showDialog(Object.freeze({
      kind: "remove",
      id: host.id,
      label: labelOf(host),
      detail: `destination: ${sanitizeBounded(host.host, PEER_ADDRESS_MAX_CODEPOINTS)}:${host.port}`,
    }));
  }

  private reviewRevocation(row: PeerPaneRow | undefined): void {
    if (row?.kind !== "trusted") {
      this.refuse("Select a receiving permission to revoke");
      return;
    }
    const { peer } = row;
    if (!peer.hasInboundGrant) {
      this.refuse("No receiving grant is observed for this peer");
      return;
    }
    this.showDialog(Object.freeze({
      kind: "revoke",
      id: peer.id,
      label: labelOf(peer),
      detail: `key: ${sanitizeBounded(peer.fingerprint, PEER_FINGERPRINT_MAX_CODEPOINTS)}`,
    }));
  }

  /** Draws the open confirmation whole, or returns undefined and authorizes nothing. */
  renderDialog(cols: number, rows: number, snapshot: PeerUiSnapshot | undefined): { lines: string[] } | undefined {
    const dialog = this.dialog;
    if (dialog === undefined) return undefined;
    switch (dialog.kind) {
      case "consent":
        return this.consent.render(cols, rows, snapshot?.consents ?? [], this.ports.paint);
      case "repair":
        return this.repair.render(cols, rows, snapshot?.storage, this.ports.paint);
      default:
        return this.renderRemoval(dialog, cols, rows);
    }
  }

  private renderRemoval(removal: PeerRemoval, cols: number, rows: number): { lines: string[] } | undefined {
    this.removalDrawn = false;
    const text = REMOVAL_TEXT[removal.kind];
    const name = wrapExactField(`name: ${removal.label}`, cols, 4);
    const detail = wrapExactField(removal.detail, cols, 4);
    const warnings = wrapHintLines(text.warnings, cols);
    const hints = wrapHintLines(text.hints, cols);
    if (name === undefined || detail === undefined || warnings === undefined || hints === undefined) return undefined;
    const drawn = drawPeerDialog({
      header: text.header,
      body: [...name, ...detail, ...warnings].map((line) => ({ text: line })),
      controls: [],
      hints,
    }, cols, rows, this.ports.paint);
    if (drawn === undefined) return undefined;
    this.removalDrawn = true;
    return { lines: drawn.lines };
  }

  /** One key for the open confirmation; paste, reserved chords, and held keys never reach it. */
  handleDialogInput(data: string, { snapshot }: PeerScene): void {
    const dialog = this.dialog;
    if (dialog === undefined) return;
    switch (dialog.kind) {
      case "consent":
        this.handleConsentKey(data, snapshot?.consents ?? []);
        return;
      case "repair":
        this.handleRepairKey(data, snapshot);
        return;
      default:
        this.handleRemovalKey(data, dialog);
        return;
    }
  }

  private handleConsentKey(data: string, pending: readonly PeerUiConsent[]): void {
    switch (peerDialogKeyOf(data)) {
      case "cancel":
        this.ports.claimEscape();
        this.dismissConsent();
        return;
      case "toggle":
        if (this.consent.toggle()) this.ports.invalidate();
        return;
      case "yes":
        if (this.consent.choose("approve")) this.ports.invalidate();
        return;
      case "no":
        if (this.consent.choose("deny")) this.ports.invalidate();
        return;
      case "apply": {
        const decision = this.consent.decide(pending);
        if (decision === undefined) {
          this.ports.invalidate();
          return;
        }
        this.ports.claimHeldAction(data);
        // Dispatch while this exact frame is still current: Main's independent
        // synchronous guard rechecks the token during its onAction handling and
        // must observe a live, current consent presentation.
        this.ports.emit({
          type: "peer-consent",
          consentId: decision.review.id,
          decision: decision.decision,
          renderToken: decision.renderToken,
        });
        // Close only the same review this decision came from. A callback that
        // already replaced it (a newer review, dismissal, or hide) keeps its own.
        if (this.consent.owns(decision)) this.dismissConsent();
        return;
      }
    }
  }

  /**
   * Closes the review without inventing any decision. The coordinator still owns
   * the request; the persistent alert keeps showing it while it is pending.
   */
  private dismissConsent(): void {
    this.consent.close();
    this.dialog = undefined;
    this.ports.transition({ to: "roster" });
  }

  private handleRepairKey(data: string, snapshot: PeerUiSnapshot | undefined): void {
    switch (peerDialogKeyOf(data)) {
      case "cancel":
        this.ports.claimEscape();
        this.returnFromRepair("Repair cancelled; nothing was changed");
        return;
      case "toggle":
        if (this.repair.toggle()) this.ports.invalidate();
        return;
      case "yes":
        if (this.repair.choose("repair")) this.ports.invalidate();
        return;
      case "no":
        if (this.repair.choose("cancel")) this.ports.invalidate();
        return;
      case "apply": {
        const decision = this.repair.decide(snapshot?.storage);
        if (decision.kind === "cancel") {
          this.returnFromRepair("Repair cancelled; nothing was changed");
          return;
        }
        if (decision.kind === "refused") {
          this.ports.invalidate();
          return;
        }
        const { request } = decision;
        // The held key is fenced so a repeat or release cannot send twice.
        this.ports.claimHeldAction(data);
        // Dispatched while the frame is still current, for the same reason as a
        // consent decision, and closed only if a callback did not replace it.
        this.ports.emit({
          type: "peer-storage-repair",
          generation: request.assessment.generation,
          renderToken: request.renderToken,
        });
        if (this.repair.owns(request)) {
          this.returnFromRepair("Repair requested; the coordinator reports the outcome");
        }
        return;
      }
    }
  }

  private returnFromRepair(notice: string): void {
    this.repair.close();
    this.dialog = undefined;
    this.error = undefined;
    this.notice = notice;
    this.ports.transition({ to: "pane" });
  }

  /** Remove and revoke confirm only while the complete warning is on screen; cancelling always works. */
  private handleRemovalKey(data: string, removal: PeerRemoval): void {
    const key = peerDialogKeyOf(data);
    const confirmed = (key === "apply" || key === "yes") && this.removalDrawn;
    if (!confirmed && key !== "cancel" && key !== "no") return;
    this.dialog = undefined;
    this.removalDrawn = false;
    this.ports.transition({ to: "pane" });
    if (!confirmed) return;
    if (removal.kind === "remove") {
      this.notice = `Remove requested for ${removal.label}; the coordinator forgets the saved destination and local key`;
      this.ports.emit({ type: "peer-remove", hostId: removal.id });
      return;
    }
    this.notice = `Revoke requested for ${removal.label}; the coordinator reports the current receiving permission`;
    this.ports.emit({ type: "peer-revoke", peerId: removal.id });
  }

  // --- A press on the roster beside an open Network surface. ---

  /** Closes the pane with any menu in it, exactly as its own Escapes would; sends nothing. */
  dismissPane(): void {
    if (this.menu !== undefined) this.closeMenu();
    this.close();
    this.ports.transition({ to: "closed" });
  }

  /**
   * Cancels the confirmation that shares the screen with the roster; never a
   * decision or request. False for remove and revoke, which replace the roster.
   */
  dismissSideDialog(): boolean {
    if (this.dialog?.kind === "consent") {
      // The pending request stays in the snapshot and its alert band.
      this.dismissConsent();
      return true;
    }
    if (this.dialog?.kind !== "repair") return false;
    this.close();
    this.ports.transition({ to: "closed" });
    return true;
  }
}

function labelOf(named: PeerUiHost | PeerUiTrustedPeer): string {
  return sanitizeBounded(named.label, PEER_LABEL_MAX_CODEPOINTS);
}

function peerStatusSegments(snapshot: PeerUiSnapshot): string[] {
  const { settings, listener } = snapshot;
  const segments = [
    settings === null
      ? "hosting: unknown (settings unavailable)"
      : `hosting: ${settings.hostingEnabled ? "enabled" : "disabled"}`,
  ];
  if (listener.state === "listening") {
    // A bound IPv6 address is bracketed so the endpoint reads `[::]:8088`
    // rather than the ambiguous `:::8088`. Display-only formatting.
    const host = listener.host === null ? "" : ` on ${peerBracketHost(listener.host)}`;
    const port = listener.port === null ? "" : `:${listener.port}`;
    segments.push(`listener: listening${host}${port}`);
  } else if (listener.state === "error") {
    const message = listener.message === null
      ? ""
      : ` (${sanitizeBounded(listener.message, PEER_MESSAGE_MAX_CODEPOINTS)})`;
    segments.push(`listener: error${message}`);
  } else {
    segments.push(`listener: ${listener.state}`);
  }
  segments.push(`auto: ${settings === null ? "unknown" : settings.autoReconnect ? "on" : "off"}`);
  segments.push(`bell: ${settings === null ? "unknown" : settings.bellEnabled ? "on" : "off"}`);
  const managedHosts = peerManagedHosts(snapshot);
  segments.push(managedHosts === null ? "destinations: unavailable" : `destinations: ${managedHosts.length}`);
  segments.push(snapshot.trustedPeers === null
    ? "receiving: unavailable"
    : `receiving: ${snapshot.trustedPeers.length}`);
  return segments;
}

function peerIdentityText(snapshot: PeerUiSnapshot): string {
  if (snapshot.identityFingerprint === null) {
    return snapshot.status === "loading" ? "identity key: loading" : "identity key: unavailable";
  }
  return `identity key: ${sanitizeBounded(snapshot.identityFingerprint, PEER_FINGERPRINT_MAX_CODEPOINTS)}`;
}

/** The one line that names the destination an open address edit acts on. */
function peerEditText(target: PeerEditTarget | undefined): string {
  if (target === undefined) return "No destination is selected for an address edit";
  return `${target.label} ${peerBracketHost(target.host)}:${target.port} — name, port, history, and remembered key stay fixed`;
}
