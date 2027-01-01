/**
 * What the Network confirmations share: their key grammar, their complete-or-
 * nothing layout, and the written-frame receipt that alone lets one act.
 *
 * Nothing here knows which request a dialog is about, and nothing performs I/O
 * or imports the sidebar.
 */
import { isKeyRelease, isKeyRepeat, matchesKey, visibleWidth } from "pi-session-host-tui";

import { blankLines, printableOf, wrapRow } from "./sidebar-pane-support";
import type { SidebarThemeRole } from "./sidebar-theme";

export type PeerPaint = (role: SidebarThemeRole) => string;

export type PeerDialogKey = "cancel" | "toggle" | "apply" | "yes" | "no";

/** The deliberate initial press one chunk is, if any; held repeats and releases never are. */
export function peerDialogKeyOf(data: string): PeerDialogKey | undefined {
  if (isKeyRelease(data) || isKeyRepeat(data)) return undefined;
  if (matchesKey(data, "escape")) return "cancel";
  if (matchesKey(data, "up") || matchesKey(data, "down") || matchesKey(data, "tab")) return "toggle";
  if (matchesKey(data, "enter")) return "apply";
  const printable = printableOf(data);
  if (printable === "y" || printable === "Y") return "yes";
  if (printable === "n" || printable === "N") return "no";
  return undefined;
}

export interface PeerDialogLayout {
  readonly header: string;
  /** Already wrapped to the pane width. */
  readonly body: readonly { readonly text: string; readonly role?: SidebarThemeRole }[];
  readonly controls: readonly { readonly label: string; readonly selected: boolean }[];
  /** Already wrapped; drawn on the bottom rows. */
  readonly hints: readonly string[];
}

/**
 * Draws one whole dialog, or nothing at all: a layout that does not fit returns
 * undefined, so no partial dialog can ever be confirmed.
 */
export function drawPeerDialog(
  layout: PeerDialogLayout,
  cols: number,
  rows: number,
  paint: PeerPaint,
): { readonly lines: string[]; readonly controlRows: readonly number[] } | undefined {
  const { header, body, controls, hints } = layout;
  if (visibleWidth(header) > cols || 1 + body.length + controls.length + hints.length > rows) return undefined;
  const lines = [wrapRow(header, cols, paint("header"))];
  for (const { text, role } of body) lines.push(wrapRow(text, cols, role === undefined ? undefined : paint(role)));
  const controlRows: number[] = [];
  for (const { label, selected } of controls) {
    controlRows.push(lines.length);
    lines.push(wrapRow(`${selected ? "> " : "  "}${label}`, cols, selected ? paint("selected") : undefined));
  }
  lines.push(...blankLines(Math.max(0, rows - lines.length - hints.length)));
  for (const line of hints) lines.push(wrapRow(line, cols));
  return { lines, controlRows };
}

/**
 * The one candidate frame of a confirmation and its writer receipt.
 *
 * `identity` names the semantic target; `key` additionally covers the rendered
 * lines, so any content or position change mints a new token instead of
 * inheriting a written proof. Tokens never restart, so a reopened dialog cannot
 * reuse an earlier frame's token.
 */
export class PeerDialogFrame<Facts> {
  private candidate:
    | { readonly identity: string; readonly key: string; readonly token: number; readonly facts: Facts }
    | undefined;
  /** True only while the last render drew this exact complete dialog. */
  private drawn = false;
  /** Token Main reported as actually written; the ONLY authority to act. */
  private writtenToken: number | undefined;
  private nextToken = 1;

  /** The candidate the last render drew, for whoever presents it. */
  get shown(): { readonly token: number; readonly facts: Facts } | undefined {
    return this.drawn ? this.candidate : undefined;
  }

  /** A new frame starts without this dialog drawn; an identical redraw keeps its receipt. */
  beginFrame(): void {
    this.drawn = false;
  }

  /** Drops the candidate and any written proof. */
  revoke(): void {
    this.candidate = undefined;
    this.drawn = false;
    this.writtenToken = undefined;
  }

  /** Records one complete drawing. Identical bytes for the identical target keep their token. */
  offer(identity: string, key: string, facts: Facts): void {
    this.drawn = true;
    if (this.candidate?.key === key) return;
    this.candidate = { identity, key, token: this.nextToken++, facts };
    this.writtenToken = undefined;
  }

  /** Whether `token` is the drawn candidate and still names what `identityOf` would draw there now. */
  isCurrent(token: number, identityOf: (facts: Facts) => string): boolean {
    const shown = this.shown;
    return shown !== undefined && shown.token === token
      && this.candidate?.identity === identityOf(shown.facts);
  }

  /** Main's writer wrote the frame; the caller has just proved that it is current. */
  recordWritten(token: number): void {
    this.writtenToken = token;
  }

  isWritten(token: number): boolean {
    return this.writtenToken === token;
  }
}
