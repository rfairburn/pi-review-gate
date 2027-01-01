/**
 * The review of ONE pending Network request (issue #482): its latched identity,
 * the Approve/Deny choice, its drawing, and the written frame that alone lets a
 * decision be sent. The notification band for pending requests lives here too,
 * because it shows the same identity; it can decide nothing.
 *
 * The latest pending requests are always passed in as a value. A newer request
 * never retargets an open review. No I/O and no import of the sidebar.
 */
import type { PeerConsentPresentation, PeerUiConsent } from "./peer-ui-protocol";
import { wrapExactField, wrapHintLines, wrapRow } from "./sidebar-pane-support";
import { drawPeerDialog, PeerDialogFrame, type PeerPaint } from "./sidebar-peer-dialog";
import {
  PEER_ENDPOINT_MAX_CODEPOINTS,
  PEER_FINGERPRINT_MAX_CODEPOINTS,
  PEER_LABEL_MAX_CODEPOINTS,
} from "./sidebar-peer-form-rules";
import { PEER_MAX_CONSENTS } from "./sidebar-peer-snapshot";
import { sanitizeBounded, sanitizeCellText } from "./sidebar-text";

type PeerConsentChoice = "approve" | "deny";

/**
 * Fixed height of the prominent pending-request band: heading, name, key
 * fingerprint, origin endpoint, remaining human window, and the review hint.
 * The roster reserves it OUTSIDE its scrolling list, so it stays visible while
 * later rows are selected; it never collapses into a tiny indicator.
 */
export const PEER_CONSENT_ALERT_ROWS = 6;

/** Pending requests, oldest first, bounded; ordering never latches a target. */
export function orderedPeerConsents(consents: readonly PeerUiConsent[]): readonly PeerUiConsent[] {
  return [...consents]
    .sort((left, right) => left.requestedAt - right.requestedAt || left.id.localeCompare(right.id))
    .slice(0, PEER_MAX_CONSENTS);
}

export function peerConsentWindowText(consent: PeerUiConsent, now: () => number): string {
  const remaining = consent.expiresAt - now();
  if (!Number.isFinite(remaining) || remaining <= 0) return "approval window: ended";
  return `approval window: ${Math.max(1, Math.ceil(remaining / 1000))}s remaining`;
}

/**
 * The pending-request band, or no lines at all without a request. Notification
 * only: it has no control and no token, and a band too short for the whole
 * identity keeps its most important lines and the review hint.
 */
export function peerConsentAlertLines(
  pending: readonly PeerUiConsent[],
  cols: number,
  rows: number,
  now: () => number,
  paint: PeerPaint,
): string[] {
  const consents = orderedPeerConsents(pending);
  const oldest = consents[0];
  if (oldest === undefined) return [];
  const heading = oldest.kind === "incoming"
    ? "! Incoming connection request"
    : "! Server key confirmation needed";
  const count = consents.length > 1 ? ` (${consents.length})` : "";
  const hint = consents.length > 1
    // Grouping moved the entry point, not the notification: the band still
    // names where the review lives now that Network sits under Settings.
    ? `open Settings > Network to review ${consents.length} pending requests`
    : "open Settings > Network or the sidebar to review before approving";
  const identityLines = [
    `name: ${sanitizeBounded(oldest.label, PEER_LABEL_MAX_CODEPOINTS)}`,
    `key: ${sanitizeBounded(oldest.fingerprint, PEER_FINGERPRINT_MAX_CODEPOINTS)}`,
    `from: ${oldest.endpoint === null
      ? "endpoint not provided"
      : sanitizeBounded(oldest.endpoint, PEER_ENDPOINT_MAX_CODEPOINTS)}`,
    peerConsentWindowText(oldest, now),
  ];
  const capacity = Math.min(rows, PEER_CONSENT_ALERT_ROWS);
  const lines: string[] = [];
  if (capacity === 1) {
    // A single row cannot show identity; it only points at the real review
    // surface. Nothing here can be approved.
    lines.push(wrapRow(`${heading}${count} — review`, cols, paint("notice")));
  } else {
    lines.push(wrapRow(`${heading}${count}`, cols, paint("notice")));
    for (const line of identityLines.slice(0, capacity - 2)) lines.push(wrapRow(line, cols, paint("secondary")));
    lines.push(wrapRow(hint, cols, paint("hint")));
  }
  while (lines.length < rows) lines.push("");
  return lines;
}

/** What one drawn review showed and where its two controls landed. */
interface DrawnConsentFacts {
  readonly consentId: string;
  readonly choice: PeerConsentChoice;
  readonly cols: number;
  readonly rows: number;
  readonly approveRow: number;
  readonly denyRow: number;
}

/** One decision the written frame authorizes, for exactly the request it showed. */
export interface PeerConsentDecision {
  readonly review: PeerUiConsent;
  readonly decision: PeerConsentChoice;
  readonly renderToken: number;
}

export class PeerConsentReview {
  /** Immutable copy of the reviewed request; snapshot reordering never retargets it. */
  private latch: PeerUiConsent | undefined;
  private choice: PeerConsentChoice = "deny";
  /** Bounded local notice shown inside the dialog (never a decision). */
  private notice: string | undefined;
  private readonly frame = new PeerDialogFrame<DrawnConsentFacts>();

  /** The clock only displays and fences the bounded human approval window. */
  constructor(private readonly now: () => number) {}

  /** Latch one request on Deny; sends nothing. */
  open(consent: PeerUiConsent): void {
    this.latch = Object.freeze({
      id: consent.id,
      kind: consent.kind,
      label: consent.label,
      fingerprint: consent.fingerprint,
      endpoint: consent.endpoint,
      requestedAt: consent.requestedAt,
      expiresAt: consent.expiresAt,
    });
    this.choice = "deny";
    this.notice = undefined;
    this.frame.revoke();
  }

  /** Drop the review without deciding anything; the coordinator still owns the request. */
  close(): void {
    this.latch = undefined;
    this.notice = undefined;
    this.frame.revoke();
  }

  beginFrame(): void {
    this.frame.beginFrame();
  }

  revokeFrame(): void {
    this.frame.revoke();
  }

  /**
   * Arrival is never authority: a latched request that ended (removed,
   * superseded, or past its human window) loses its frame and written proof.
   * Unrelated snapshot metadata deliberately leaves an unchanged frame alone.
   */
  observe(pending: readonly PeerUiConsent[]): void {
    if (this.latch === undefined || this.stillPending(this.latch, pending)) return;
    this.frame.revoke();
    this.notice = "This request is no longer pending; no decision was sent";
  }

  /**
   * The latched request's live state, re-derived from the current requests. A
   * removed request or any changed identity fact ends the latch; expiry is
   * decided by the injected clock, never assumed.
   */
  private stillPending(latch: PeerUiConsent, pending: readonly PeerUiConsent[]): boolean {
    const live = pending.find((consent) => consent.id === latch.id);
    if (live === undefined || live.kind !== latch.kind || live.label !== latch.label
      || live.fingerprint !== latch.fingerprint || live.endpoint !== latch.endpoint
      || live.expiresAt !== latch.expiresAt) return false;
    const now = this.now();
    return Number.isFinite(now) && now < latch.expiresAt;
  }

  /**
   * The exact semantic target: latched request facts, decision, geometry, and
   * control rows. Unrelated snapshot metadata is deliberately absent, so an
   * unchanged dialog keeps its written proof, while a moved control cannot.
   */
  private identity(latch: PeerUiConsent, at: Omit<DrawnConsentFacts, "consentId" | "choice">): string {
    return JSON.stringify([
      latch.id, latch.kind, latch.label, latch.fingerprint, latch.endpoint,
      latch.expiresAt, this.choice, at.cols, at.rows, at.approveRow, at.denyRow,
    ]);
  }

  /** Superseded, dropped, too-small, expired, and retargeted frames are never current. */
  isCurrent(token: number, pending: readonly PeerUiConsent[]): boolean {
    const latch = this.latch;
    return latch !== undefined && this.stillPending(latch, pending)
      && this.frame.isCurrent(token, (facts) => this.identity(latch, facts));
  }

  /** The current complete candidate; capturing authorizes nothing by itself. */
  capture(pending: readonly PeerUiConsent[]): PeerConsentPresentation | undefined {
    const shown = this.frame.shown;
    if (shown === undefined || !this.isCurrent(shown.token, pending)) return undefined;
    return { consentId: shown.facts.consentId, decision: shown.facts.choice, renderToken: shown.token };
  }

  recordWritten(token: number): void {
    this.frame.recordWritten(token);
  }

  /** The drawn decision geometry, as part of a pointer frame's authorization identity. */
  get drawnTarget(): readonly unknown[] | null {
    const shown = this.frame.shown;
    if (shown === undefined) return null;
    const { consentId, choice, cols, rows, approveRow, denyRow } = shown.facts;
    return [shown.token, consentId, choice, cols, rows, approveRow, denyRow];
  }

  toggle(): boolean {
    return this.choose(this.choice === "approve" ? "deny" : "approve");
  }

  /**
   * True when the choice changed. The earlier frame and its written proof named
   * the other choice, so Apply stays refused until the new frame is written.
   */
  choose(choice: PeerConsentChoice): boolean {
    if (this.choice === choice) return false;
    this.choice = choice;
    this.frame.revoke();
    this.notice = "Decision changed; apply becomes available once this frame is written";
    return true;
  }

  /**
   * The decision the exact current, written frame authorizes. Undefined leaves a
   * notice saying why none was sent: no render, capture, arrival, or too-small
   * frame is enough.
   */
  decide(pending: readonly PeerUiConsent[]): PeerConsentDecision | undefined {
    const review = this.latch;
    const shown = this.frame.shown;
    if (review === undefined || shown === undefined || !this.isCurrent(shown.token, pending)) {
      this.notice = "No current dialog frame; no decision was sent";
      return undefined;
    }
    if (!this.frame.isWritten(shown.token)) {
      this.notice = "No written receipt for this frame yet; no decision was sent";
      return undefined;
    }
    return { review, decision: this.choice, renderToken: shown.token };
  }

  /** Whether the open review is still the very one that made `decision`. */
  owns(decision: PeerConsentDecision): boolean {
    return this.latch === decision.review;
  }

  /**
   * The complete dialog, or undefined when the whole identity and both controls
   * cannot be shown. Such a frame also revokes the candidate, so neither a
   * smaller render nor a later one can inherit authority.
   */
  render(
    cols: number,
    rows: number,
    pending: readonly PeerUiConsent[],
    paint: PeerPaint,
  ): { lines: string[] } | undefined {
    const latch = this.latch;
    const identityLines = latch === undefined ? undefined : this.identityLines(latch, cols);
    const windowLines = latch === undefined
      ? undefined
      : wrapHintLines([peerConsentWindowText(latch, this.now)], cols);
    const warningLines = wrapHintLines([
      latch?.kind === "incoming"
        ? "Approving allows this peer to connect here until you revoke it."
        : "Approving trusts this server key until you remove the destination.",
      "The bounded window is the approval window, not the grant lifetime.",
    ], cols);
    const hints = wrapHintLines(["up/down choose", "enter apply", "esc close"], cols);
    if (latch === undefined || identityLines === undefined || windowLines === undefined
      || warningLines === undefined || hints === undefined) {
      this.frame.revoke();
      return undefined;
    }
    const noticeLines = this.notice === undefined ? [] : wrapHintLines([`! ${this.notice}`], cols) ?? [];
    const drawn = drawPeerDialog({
      header: latch.kind === "incoming" ? " Approve incoming connection? " : " Trust this server key? ",
      body: [
        ...identityLines.map((text) => ({ text, role: "secondary" as const })),
        ...[...windowLines, ...warningLines].map((text) => ({ text })),
        ...noticeLines.map((text) => ({ text, role: "notice" as const })),
      ],
      controls: [
        { label: "Approve", selected: this.choice === "approve" },
        { label: "Deny", selected: this.choice === "deny" },
      ],
      hints,
    }, cols, rows, paint);
    if (drawn === undefined) {
      this.frame.revoke();
      return undefined;
    }
    const { lines } = drawn;
    if (!this.stillPending(latch, pending)) {
      // Ended or expired: the frame names no token and authorizes nothing.
      this.frame.revoke();
      return { lines };
    }
    const [approveRow = 0, denyRow = 0] = drawn.controlRows;
    const geometry = { cols, rows, approveRow, denyRow };
    const identity = this.identity(latch, geometry);
    // The live countdown is display metadata, not identity: it changes every
    // second and must not revoke a proven frame. Control positions are already
    // covered by the decision rows, so this placeholder cannot hide a shift.
    const windowRow = 1 + identityLines.length;
    const fixedLines = lines.map((line, index) =>
      index >= windowRow && index < windowRow + windowLines.length ? "<approval-window>" : line);
    this.frame.offer(identity, `${identity}\n${fixedLines.join("\n")}`,
      { consentId: latch.id, choice: this.choice, ...geometry });
    return { lines };
  }

  /** Never ellipsized: an unshowable label, key, or endpoint makes the dialog too small. */
  private identityLines(latch: PeerUiConsent, cols: number): string[] | undefined {
    const lines: string[] = [];
    for (const [label, value] of [
      ["name", latch.label],
      ["key", latch.fingerprint],
      ["from", latch.endpoint === null ? "endpoint not provided" : latch.endpoint],
    ] as const) {
      const wrapped = wrapExactField(`${label}: ${sanitizeCellText(value)}`, cols, 4);
      if (wrapped === undefined) return undefined;
      lines.push(...wrapped);
    }
    return lines;
  }
}
