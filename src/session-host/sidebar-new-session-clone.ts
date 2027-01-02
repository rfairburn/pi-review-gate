/**
 * The New form's Git clone intent: the repository and branch-or-tag drafts, the
 * two native fields that edit them, which of their rows are on screen, and the one
 * bracketed paste that may be on its way into them.
 *
 * Draft text is never trimmed, repaired, or echoed back: it is one well-formed
 * request or it is refused. No I/O and no import of the sidebar.
 */
import {
  createSessionHostTextField,
  type SessionHostFieldRejection,
  type SessionHostFieldRender,
  type SessionHostTextField,
} from "./field-editor";
import {
  BRACKETED_PASTE_END,
  BRACKETED_PASTE_START,
  drawnTextField,
  fieldRejectionNotice,
  type DrawnTextField,
  type SidebarFieldFactoryOptions,
  type SidebarFieldFactoryResult,
} from "./sidebar-form-field";
import { wrapRow } from "./sidebar-pane-support";
import {
  CLONE_BRANCH_MAX_BYTES,
  CLONE_URL_MAX_BYTES,
  parseWorkspaceCreation,
  type WorkspaceClone,
} from "./workspace-creation";

/** The two plain-text field rows, in drawn order (#857). */
export type CloneSlot = "cloneUrl" | "cloneBranch";
export const CLONE_SLOTS: readonly CloneSlot[] = ["cloneUrl", "cloneBranch"];

/** Each row's label (plain text, never a path) and byte bound. */
const SLOTS: Readonly<Record<CloneSlot, { readonly label: string; readonly maxBytes: number }>> = {
  cloneUrl: { label: "Repository", maxBytes: CLONE_URL_MAX_BYTES },
  cloneBranch: { label: "Branch/tag", maxBytes: CLONE_BRANCH_MAX_BYTES },
};

const MAX_MEASURED_ROWS = 1000;

/** The exact drafts of one drawn frame, and whether each was shown whole. */
export interface DrawnCloneText {
  readonly url: string;
  readonly branch: string;
  readonly urlDrawn: boolean;
  readonly branchDrawn: boolean;
}

/** One field's rows before the form decides how many of them it can spend. */
export interface MeasuredCloneField {
  readonly slot: CloneSlot;
  readonly field: SessionHostTextField;
  readonly frame: SessionHostFieldRender;
  readonly body: readonly string[];
}

export interface CloneFieldEvents {
  /** The field reported a submit; the form takes that key first, so it only moves on. */
  submitted(slot: CloneSlot): void;
  cancelled(): void;
  /** A field could not open, or rejected an edit. */
  refused(notice: string): void;
  invalidate(): void;
}

/** How one paste chunk ended. Only a complete well-formed paste is ever delivered. */
export type ClonePasteOutcome = "buffering" | "delivered" | "dropped" | "malformed";

/** One shared parse of a URL and branch pair, so live drafts and drawn frames agree. */
export function parseCloneText(url: string, branch: string): WorkspaceClone | undefined {
  try {
    const parsed = parseWorkspaceCreation(branch.length === 0 ? { clone: { url } } : { clone: { url, branch } });
    return parsed === true ? undefined : parsed;
  } catch {
    return undefined;
  }
}

/**
 * The drawn rows ARE this exact request: same URL, same branch or tag (a drawn empty
 * row means the Git default), and nothing of it hidden from the operator.
 */
export function drawnCloneIs(drawn: DrawnCloneText, intent: WorkspaceClone): boolean {
  return drawn.urlDrawn && drawn.branchDrawn
    && drawn.url === intent.clone.url && drawn.branch === (intent.clone.branch ?? "");
}

export class CloneDraft {
  /** Per slot: its live field (only while Clone is selected), its draft, and its last drawn state. */
  private readonly slots: Record<CloneSlot, { field?: SessionHostTextField; draft: string; hidden: boolean }> = {
    cloneUrl: { draft: "", hidden: false },
    cloneBranch: { draft: "", hidden: false },
  };
  /** Retires every callback an earlier pair of fields may still deliver. */
  private generation = 0;
  /**
   * One bracketed paste, buffered WHOLE before any of it reaches a field: the shared
   * editor latches into paste mode once it sees an opener, so a fragment and a
   * swallowed closer would wedge it (#857 review). The field captured at the open is
   * the only delivery target.
   */
  private paste: {
    readonly field: SessionHostTextField | undefined;
    readonly limit: number;
    packet: string;
    overflow: boolean;
  } | undefined;

  constructor(
    private readonly createField: ((options: SidebarFieldFactoryOptions) => SidebarFieldFactoryResult) | undefined,
    private readonly events: CloneFieldEvents,
  ) {}

  // --- The two fields. ---

  /** Open both fields on their kept drafts. */
  open(): void {
    this.close();
    const { generation } = this;
    const current = (): boolean => generation === this.generation;
    for (const slot of CLONE_SLOTS) {
      const options: SidebarFieldFactoryOptions = {
        kind: "text",
        multiline: false,
        purpose: slot,
        initialText: this.slots[slot].draft,
        onInvalidate: () => {
          if (current()) this.events.invalidate();
        },
        onSubmit: () => {
          if (current()) this.events.submitted(slot);
        },
        onCancel: () => {
          if (current()) this.events.cancelled();
        },
        onReject: (reason: SessionHostFieldRejection) => {
          if (!current()) return;
          this.events.refused(fieldRejectionNotice(reason));
          this.events.invalidate();
        },
      };
      try {
        this.slots[slot].field = this.createField !== undefined
          ? this.createField(options).field
          : createSessionHostTextField({ ...options, kind: "text", maxTextBytes: SLOTS[slot].maxBytes });
      } catch {
        this.events.refused("Session host field could not be opened");
      }
    }
  }

  /** Dispose both fields; their drafts stay. */
  close(): void {
    this.generation += 1;
    for (const slot of CLONE_SLOTS) {
      try { this.slots[slot].field?.dispose(); } catch { /* independent field cleanup */ }
      this.slots[slot].field = undefined;
    }
  }

  /** Forget the whole intent: no form remembers an earlier one. */
  reset(): void {
    this.close();
    for (const slot of CLONE_SLOTS) this.slots[slot].draft = "";
    this.assumeShown();
  }

  /**
   * The shared single-line field settles after one submit, so every refusal that
   * leaves the form open needs fresh fields on the same text (#857).
   */
  rearm(): void {
    if (CLONE_SLOTS.every((slot) => this.slots[slot].field === undefined)) return;
    this.keepText();
    this.open();
  }

  /** Copy the live fields' exact text into the drafts. */
  keepText(): void {
    for (const slot of CLONE_SLOTS) {
      const { field } = this.slots[slot];
      if (field !== undefined) this.slots[slot].draft = field.getValue();
    }
  }

  /** The exact current text of both rows. */
  text(): { readonly url: string; readonly branch: string } {
    this.keepText();
    return { url: this.slots.cloneUrl.draft, branch: this.slots.cloneBranch.draft };
  }

  field(slot: CloneSlot): SessionHostTextField | undefined {
    return this.slots[slot].field;
  }

  // --- Which rows are on screen. ---

  shown(slot: CloneSlot): boolean {
    return !this.slots[slot].hidden;
  }

  /** No complete frame is behind the rows any more, so neither may take input. */
  hide(): void {
    for (const slot of CLONE_SLOTS) this.slots[slot].hidden = true;
  }

  /** Rows that were never laid out count as shown until a render of their own says otherwise. */
  assumeShown(): void {
    for (const slot of CLONE_SLOTS) this.slots[slot].hidden = false;
  }

  /**
   * Both fields at this width. Pi's editor shows at most 30% of its virtual height as
   * editable rows, so the height is scaled up to reveal as much of a draft as fits.
   */
  measure(width: number, freeRows: number): MeasuredCloneField[] {
    const height = Math.min(MAX_MEASURED_ROWS, Math.max(8, Math.ceil((freeRows + 1) / 0.3)));
    const measured: MeasuredCloneField[] = [];
    for (const slot of CLONE_SLOTS) {
      const { field } = this.slots[slot];
      if (field === undefined) continue;
      const frame = field.render(width, height);
      const body = frame.lines.slice(frame.contentRow, -1);
      if (frame.contentRow >= 0 && body.length > 0) measured.push({ slot, field, frame, body });
    }
    return measured;
  }

  /**
   * Draw the rows `budget` allows, marking every slot it cannot show as hidden. A draft
   * that does not fit whole is shown as its caret's one row and never counts as drawn.
   */
  draw(measured: readonly MeasuredCloneField[], layout: {
    readonly cols: number;
    readonly rows: number;
    readonly left: number;
    /** Pane row of the first drawn line. */
    readonly top: number;
    readonly budget: number;
    /** Keep one of those rows for the branch, however long the repository is. */
    readonly reserveBranchRow: boolean;
    readonly focus: CloneSlot | undefined;
    readonly label: (name: string, focused: boolean) => string;
    /** The rule above a field, when there is room for rules. */
    readonly rule: ((highlight: boolean) => string) | undefined;
    readonly placeholderSgr: string;
  }): {
    readonly lines: readonly string[];
    readonly targets: readonly (DrawnTextField & { readonly slot: CloneSlot })[];
    readonly cursor: { readonly column: number; readonly row: number } | undefined;
    readonly whole: Readonly<Record<CloneSlot, boolean>>;
  } {
    const { cols, rows, left, focus, rule } = layout;
    const lines: string[] = [];
    const targets: (DrawnTextField & { slot: CloneSlot })[] = [];
    const whole = { cloneUrl: false, cloneBranch: false };
    let cursor: { column: number; row: number } | undefined;
    let { budget } = layout;
    for (const slot of CLONE_SLOTS) {
      const item = measured.find((candidate) => candidate.slot === slot);
      const focused = focus === slot;
      const hidden = item === undefined || budget < 1 || (focused && !item.frame.cursor.visible);
      this.slots[slot].hidden = hidden;
      if (item === undefined || hidden) {
        budget = 0;
        continue;
      }
      const { field, frame, body } = item;
      const value = field.getValue();
      // Scrolled text and paste markers must never certify a hidden value.
      const reserve = slot === "cloneUrl" && layout.reserveBranchRow ? 1 : 0;
      whole[slot] = body.length <= budget - reserve && body.map((line) => line.trimEnd()).join("") === value;
      const caret = focused ? frame.cursor.row - frame.contentRow : 0;
      const first = whole[slot] ? 0 : Math.max(0, Math.min(caret, body.length - 1));
      const count = whole[slot] ? body.length : 1;
      if (rule !== undefined) lines.push(rule(focused || (slot === "cloneBranch" && focus === "cloneUrl")));
      const top = layout.top + lines.length;
      const prefix = layout.label(SLOTS[slot].label, focused);
      for (let index = 0; index < count; index += 1) {
        const content = slot === "cloneBranch" && !value ? `${layout.placeholderSgr}(default)` : body[first + index];
        lines.push(wrapRow((index === 0 ? prefix : " ".repeat(left)) + content, cols));
      }
      const target = drawnTextField(field, frame, prefix, left, top, count, cols, rows, frame.contentRow + first);
      if (target !== undefined) targets.push(Object.freeze({ ...target, slot }));
      if (focused) cursor = { column: Math.min(left + frame.cursor.column, cols - 1), row: top + caret - first };
      budget -= count;
    }
    return { lines, targets, cursor, whole };
  }

  // --- The paste on its way in. ---

  /** An open stream keeps every byte until its closing marker, whatever has focus by then. */
  get pasting(): boolean {
    return this.paste !== undefined;
  }

  /** The framing turned out not to be a paste. */
  abandonPaste(): void {
    this.paste = undefined;
  }

  /**
   * Buffer one chunk, and deliver the paste only once `complete`, only to the field that
   * was the receiver when it opened and still is, and only as one well-formed packet
   * inside the slot's byte bound with nothing the single-line editor would silently
   * rewrite. Anything else drops the whole paste (#857 review).
   */
  feedPaste(data: string, receiver: CloneSlot | undefined, complete: boolean): ClonePasteOutcome {
    const field = receiver === undefined ? undefined : this.slots[receiver].field;
    const paste = this.paste ??= { field, limit: SLOTS[receiver ?? "cloneUrl"].maxBytes, packet: "", overflow: false };
    const framingBytes = BRACKETED_PASTE_START.length + BRACKETED_PASTE_END.length;
    if (paste.packet.length + data.length > paste.limit + framingBytes) paste.overflow = true;
    if (paste.overflow) paste.packet = "";
    else paste.packet += data;
    if (!complete) return "buffering";
    this.paste = undefined;
    if (paste.field === undefined || paste.field !== field) return "dropped";
    const { packet } = paste;
    const end = packet.indexOf(BRACKETED_PASTE_END, BRACKETED_PASTE_START.length);
    const body = packet.slice(BRACKETED_PASTE_START.length, end);
    if (paste.overflow || !packet.startsWith(BRACKETED_PASTE_START)
      || end < 0 || end + BRACKETED_PASTE_END.length !== packet.length
      || /[\u0000-\u001f\u007f-\u009f\u2028\u2029\ud800-\udfff]/u.test(body)
      || Buffer.byteLength(body, "utf8") > paste.limit) return "malformed";
    // The pinned editor replaces a paste over 1,000 characters with a visible marker
    // whose expansion `getValue()` still carries, so a receipt could certify bytes the
    // operator never saw (#857 review). Insert the body literally instead.
    if (typeof paste.field.insertLiteralText === "function") paste.field.insertLiteralText(body);
    else paste.field.handleInput(packet);
    return "delivered";
  }
}
