/**
 * The Edit form of the session-host sidebar: one rename of one session, local
 * or on a paired host, from the row it was opened on to the reply that settles
 * it.
 *
 * It owns the frozen target, the single-use Codex admission, the remote frame it
 * last drew with that frame's written receipt, the one outstanding request, what
 * is said about a refusal, and the pane's drawing. A target is never retargeted:
 * when its row, owner run, conversation, or Codex selection moves, this form can
 * only refuse. A new name is shown nowhere from here; the roster's own metadata
 * stays its sole source.
 *
 * The sidebar keeps what every form shares: visibility, focus, the form slot
 * with its one native field and generation, the slot's error text, request ids,
 * the canonical peer snapshot, and the roster. They are read live through
 * {@link NameEditHost}; nothing here imports the sidebar or performs I/O.
 */
import { truncateToWidth, visibleWidth } from "pi-session-host-tui";

import type { SessionHostFieldRender, SessionHostTextField } from "./field-editor";
import type { NativeCodexNameEdit, NativeCodexNameEditResult } from "./native-codex-name-edit";
import { isNativeNameSelection } from "./network/peer-rename";
import type { PeerUiHost, PeerUiSnapshot } from "./peer-ui-protocol";
import { isValidNativeSessionId, isValidRenameName, type SessionHostNativeSession } from "./protocol";
import type { SidebarMenuKeybindingsManager } from "./review-settings-ui";
import { isNativeDisplayName, MAX_NATIVE_DISPLAY_NAME_CHARS, sessionBackendDisplayLabel } from "./session-backend";
import { blankLines, labeledFieldRows, wrapHintLines, wrapRow } from "./sidebar-pane-support";
import { isRemoteNativeNameTargetCurrent, isRemotePiNameTargetCurrent } from "./sidebar-roster-names";
import type { SidebarItem, SidebarRemoteEntry, SidebarRemoteNativeEditRow } from "./sidebar-roster-types";
import { sanitizeBounded } from "./sidebar-text";
import type { SidebarThemeRole } from "./sidebar-theme";

/**
 * Fixed, bounded notices for a remote name edit this side refuses BEFORE
 * anything is sent: a row that is not the completely drawn current highlight, a
 * stale or run-replaced observation, and a form frame the writer never reported
 * written. None claims an owner outcome, a retry, a reconnect, a fallback
 * rename, or a path.
 */
export const REMOTE_EDIT_UNWRITTEN_NOTICE =
  "That rename form is not the displayed form; nothing was sent";
export const REMOTE_EDIT_CHANGED_NOTICE =
  "That remote session changed; reopen Edit before renaming";
export const REMOTE_NATIVE_NAME_NOT_DRAWN_NOTICE =
  "Highlight a completely displayed native remote row to open Edit";

const OWNED_CODEX_REFUSED_NOTICE = "Codex rename not sent; reopen Edit from the current row";
const OWNED_CODEX_UNCONFIRMED_NOTICE = "Name may have changed; Codex rename unconfirmed. Check before retrying";
const CLAUDE_GUIDANCE =
  "Direct editing of a Claude session name from the sidebar is unsupported. Use /rename from within the session instead.";

const CURRENT_NAME_MAX_CODEPOINTS = 256;
const FIELD_PREFIX = "> New name: ";

/** One submitted name, in the terms of the session it was typed for. */
export type SidebarNameEditAction =
  | {
      readonly type: "rename";
      readonly requestId: number;
      readonly id: string;
      readonly expectedSessionId: string;
      readonly expectedSessionEpoch: number;
      readonly name: string;
    }
  // Main takes the admission from this exact pending form, not from an action DTO.
  | { readonly type: "rename-owned-codex"; readonly requestId: number; readonly name: string }
  /**
   * One deliberate REMOTE rename of the OWNER's Pi CONVERSATION name. It names
   * exactly the frozen owner target and native tuple this Edit form opened on, the
   * operator's complete replacement name, and the frozen id of the Edit frame
   * the writer actually wrote. It is never a local `rename`, never a local item
   * id, and Main never re-derives any of it from a later roster index or label.
   */
  | {
      readonly type: "rename-remote";
      readonly requestId: number;
      readonly formGeneration: number;
      readonly renderToken: number;
      readonly hostId: string;
      readonly hostRunId: string;
      readonly rowId: string;
      readonly nativeSessionId: string;
      readonly nativeSessionEpoch: number;
      readonly name: string;
    }
  /** Rename the exact provider selection pinned by the written Codex Edit form. */
  | {
      readonly type: "rename-codex-remote";
      readonly requestId: number;
      readonly formGeneration: number;
      readonly renderToken: number;
      readonly hostId: string;
      readonly hostRunId: string;
      readonly rowId: string;
      readonly backend: "codex";
      readonly nativeNameSelection: string;
      readonly name: string;
    };

/** The frozen values of one remote Pi rename that its last-instant proof compares. */
export type RemotePiRename = Omit<Extract<SidebarNameEditAction, { type: "rename-remote" }>, "type" | "renderToken">;
/** The frozen values of one remote Codex rename that its last-instant proof compares. */
export type RemoteCodexRename = Omit<Extract<SidebarNameEditAction, { type: "rename-codex-remote" }>, "type" | "renderToken">;

/** The frozen public description of one drawn REMOTE Edit-form frame. */
export type SidebarEditFormPresentation = {
  readonly formGeneration: number;
  readonly renderToken: number;
  readonly hostId: string;
  readonly hostRunId: string;
  readonly rowId: string;
  /** The replacement name draft that frame actually displayed. */
  readonly name: string;
  readonly cols: number;
  readonly rows: number;
} & (
  | {
      readonly kind: "pi";
      readonly nativeSessionId: string;
      readonly nativeSessionEpoch: number;
    }
  | {
      readonly kind: "codex";
      readonly backend: "codex";
      readonly nativeNameSelection: string;
    }
);

/** A local Pi conversation, named by the tuple observed when the form opened. */
export interface LocalNameTarget {
  readonly id: string;
  readonly nativeSession: SessionHostNativeSession;
  readonly currentName: string;
}

/** A paired host's Pi conversation on one exact owner run. */
export interface RemotePiEditTarget {
  readonly hostId: string;
  readonly hostRunId: string;
  readonly rowId: string;
  readonly nativeSession: { readonly sessionId: string; readonly epoch: number };
  readonly currentName: string;
}

/** A paired host's native CLI row, with its exact Codex selection when it has one. */
export type RemoteNativeEditTarget = Pick<SidebarRemoteNativeEditRow,
  "hostId" | "hostRunId" | "rowId" | "backend" | "nativeNameSelection"> & { readonly currentName: string };

/** Which session of a paired host a remote form renames. Neither lane can authorize the other. */
type RemoteSubject =
  | {
      readonly kind: "pi";
      readonly hostId: string;
      readonly hostRunId: string;
      readonly rowId: string;
      readonly nativeSession: { readonly sessionId: string; readonly epoch: number };
    }
  | {
      readonly kind: "codex";
      readonly hostId: string;
      readonly hostRunId: string;
      readonly rowId: string;
      readonly backend: "codex";
      readonly nativeNameSelection: string;
    };

interface RemoteTarget {
  readonly kind: "remote";
  readonly subject: RemoteSubject;
  readonly currentName: string;
  /** Bounded owner label drawn in the header (UI text only). */
  readonly hostLabel: string;
  /** Once an observation breaks a Codex scope, the same values cannot revive it. */
  retired: boolean;
}

interface OwnedCodexTarget {
  readonly kind: "owned-codex";
  readonly id: string;
  readonly currentName: string;
  admission?: NativeCodexNameEdit;
  /** How the handed-off proof ended. It outlives every later validation of the draft. */
  outcome?: Exclude<NativeCodexNameEditResult, "renamed">;
}

/** Claude Edit is display-only, local or remote: it has no field and nothing to send. */
interface ClaudeTarget {
  readonly kind: "claude";
  readonly currentName: string;
  readonly hostLabel?: string;
  /** The operator's configured cancel chord, read once per open. */
  cancels?: (data: string) => boolean;
}

/**
 * What the open form renames. `currentName` is a display snapshot taken at the
 * open, and a remote target never carries a local item id.
 */
type NameTarget = ({ readonly kind: "local" } & LocalNameTarget) | OwnedCodexTarget | ClaudeTarget | RemoteTarget;

/**
 * The remote form one complete render drew. Only `written`, which Main's frame
 * writer reports for this exact token, lets its name be sent.
 */
interface DrawnFrame {
  readonly token: number;
  readonly target: RemoteTarget;
  readonly generation: number;
  readonly name: string;
  readonly cols: number;
  readonly rows: number;
  written: boolean;
}

/**
 * Where the form slot goes next. The sidebar has moved the slot and the keyboard
 * when it returns.
 */
export type NameEditTransition =
  /** Edit takes the slot, empty. A remote form also starts a generation of its own. */
  | { readonly to: "form"; readonly remote: boolean }
  /** The rename is done: the slot closes and the roster has the keyboard. */
  | { readonly to: "roster" };

/** What the form asks of the sidebar that hosts it. Values are read live, never copied. */
export interface NameEditHost {
  /** The roster is shown and has the keyboard: the only place Edit opens from. */
  rosterFocused(): boolean;
  /** Edit holds the form slot. */
  isOpen(): boolean;
  /** Edit holds the form slot, is shown, and has the keyboard. */
  ownsInput(): boolean;
  /** The hosts of the canonical peer snapshot. */
  peers(): readonly PeerUiHost[];
  /** One listed card of a paired host. */
  remoteRow(hostId: string, rowId: string): SidebarRemoteEntry | undefined;
  highlightedItem(): SidebarItem | undefined;
  highlightedRemote(): SidebarRemoteEntry | undefined;
  /** The form slot's one native field, holding the typed name. */
  field(): Pick<SessionHostTextField, "getValue" | "render"> | undefined;
  /** Replaces the slot's field with a fresh one; the slot itself reports a field it cannot open. */
  openField(text: string): void;
  /** Identity of the slot's current field; it never repeats. */
  fieldGeneration(): number;
  /** Retain the slot's field, as this frame drew it, as a caret target. */
  captureField(
    frame: SessionHostFieldRender,
    prefix: string,
    prefixWidth: number,
    top: number,
    drawnRows: number,
    cols: number,
    rows: number,
  ): void;
  hints(): {
    readonly submit: string;
    readonly cancel: string;
    readonly clear: string;
    readonly externalEditor: string;
  };
  /** What the native field reported about its own setup. */
  fieldNotice(): string | undefined;
  /** The form slot's one error text, which the slot also uses for a rejected keystroke or paste. */
  error(): string | undefined;
  setError(message: string | undefined): void;
  /** The operator's native keybindings, when the host can read them. May throw. */
  loadKeybindings(): SidebarMenuKeybindingsManager | undefined;
  nextRequestId(): number;
  transition(next: NameEditTransition): void;
  emit(action: SidebarNameEditAction): void;
  invalidate(): void;
  paint(role: SidebarThemeRole): string;
  renderTooSmall(cols: number, rows: number): { lines: string[] };
}

export class NameEdit {
  private target: NameTarget | undefined;
  /** The one outstanding request, with the name it sent. */
  private pending: { readonly requestId: number; readonly name: string } | undefined;
  private frame: DrawnFrame | undefined;
  private nextFrameToken = 1;

  constructor(private readonly host: NameEditHost) {}

  // --- Opening. ---

  /** Opens on the exact native conversation observed on a local row. */
  openLocal(target: LocalNameTarget): boolean {
    if (!this.host.rosterFocused() || !target.id || !target.nativeSession
      || !isValidNativeSessionId(target.nativeSession.sessionId)
      || !Number.isSafeInteger(target.nativeSession.epoch) || target.nativeSession.epoch < 1
      || !isValidRenameName(target.nativeSession.name)) return false;
    return this.open({
      kind: "local",
      id: target.id,
      nativeSession: { ...target.nativeSession },
      currentName: sanitizeBounded(target.currentName, CURRENT_NAME_MAX_CODEPOINTS),
    });
  }

  /** Opens on the highlighted local Codex row with the proof Main obtained for this key press. */
  openOwnedCodex(id: string, admission: NativeCodexNameEdit): boolean {
    const item = this.host.highlightedItem();
    if (!this.host.rosterFocused() || item?.id !== id
      || item.backend !== "codex" || item.unavailable === true) return false;
    const target: OwnedCodexTarget = {
      kind: "owned-codex",
      id,
      admission,
      currentName: sanitizeBounded(
        item.label.trim() || sessionBackendDisplayLabel("codex"), CURRENT_NAME_MAX_CODEPOINTS,
      ),
    };
    const opened = this.open(target);
    if (!opened) delete target.admission;
    return opened;
  }

  /**
   * Opens on one exact owner row, without selecting it. The projection must
   * still describe that row, run, and native tuple, and its owner must still be
   * connected and report rename support. Otherwise nothing opens: no sibling
   * row, no older run, no local fallback, and no reconnect.
   */
  openRemotePi(target: RemotePiEditTarget): boolean {
    if (!this.host.rosterFocused()) return false;
    if (typeof target.hostId !== "string" || target.hostId.length === 0) return false;
    if (typeof target.hostRunId !== "string" || target.hostRunId.length === 0) return false;
    if (typeof target.rowId !== "string" || target.rowId.length === 0) return false;
    const native = target.nativeSession;
    if (native === undefined || native === null
      || !isValidNativeSessionId(native.sessionId)
      || !Number.isSafeInteger(native.epoch) || native.epoch < 1) return false;
    if (typeof target.currentName !== "string") return false;
    const remote = this.host.remoteRow(target.hostId, target.rowId);
    if (remote === undefined || remote.rosterState !== "current" || remote.hostRunId !== target.hostRunId) return false;
    if (!isRemotePiNameTargetCurrent(this.host.peers(), target)) return false;
    return this.open({
      kind: "remote",
      subject: {
        kind: "pi",
        hostId: target.hostId,
        hostRunId: target.hostRunId,
        rowId: target.rowId,
        nativeSession: { sessionId: native.sessionId, epoch: native.epoch },
      },
      currentName: sanitizeBounded(target.currentName, CURRENT_NAME_MAX_CODEPOINTS),
      hostLabel: remote.hostLabel,
      retired: false,
    });
  }

  /** Opens the highlighted native CLI row of a paired host: Codex on its exact selection, Claude read-only. */
  openRemoteNative(target: RemoteNativeEditTarget): boolean {
    if (!this.host.rosterFocused() || typeof target.currentName !== "string") return false;
    const remote = this.host.highlightedRemote();
    if (remote?.hostId !== target.hostId || remote.row.id !== target.rowId
      || !isRemoteNativeNameTargetCurrent(this.host.peers(), target)) return false;
    const currentName = sanitizeBounded(
      target.currentName.trim() || sessionBackendDisplayLabel(target.backend), CURRENT_NAME_MAX_CODEPOINTS,
    );
    if (target.backend === "claude") return this.openClaude(currentName, remote.hostLabel);
    if (!isNativeNameSelection(target.nativeNameSelection)) return false;
    return this.open({
      kind: "remote",
      subject: {
        kind: "codex",
        hostId: target.hostId,
        hostRunId: target.hostRunId,
        rowId: target.rowId,
        backend: "codex",
        nativeNameSelection: target.nativeNameSelection,
      },
      currentName,
      hostLabel: remote.hostLabel,
      retired: false,
    });
  }

  /** Shows a Claude session's name, which cannot be edited from here. */
  openClaude(currentName: string, hostLabel?: string): boolean {
    const target: ClaudeTarget = { kind: "claude", currentName, hostLabel };
    this.take(target);
    target.cancels = this.configuredCancel();
    this.host.invalidate();
    return true;
  }

  private open(target: Exclude<NameTarget, ClaudeTarget>): boolean {
    this.take(target);
    this.host.openField("");
    return this.host.field() !== undefined;
  }

  private take(target: NameTarget): void {
    this.pending = undefined;
    this.host.transition({ to: "form", remote: target.kind === "remote" });
    this.target = target;
  }

  /**
   * The native field's Cancel chord for a form that has no field. Clear and the
   * external editor keep their precedence over it, as they have in the field.
   */
  private configuredCancel(): ((data: string) => boolean) | undefined {
    try {
      const manager = this.host.loadKeybindings();
      return manager === undefined ? undefined : (data) => !manager.matches(data, "app.clear")
        && !manager.matches(data, "app.editor.external") && manager.matches(data, "app.interrupt");
    } catch {
      return undefined; // Escape stays available if keybindings cannot be loaded.
    }
  }

  // --- Leaving, and what the rest of the sidebar observes. ---

  /**
   * Another pane or the roster takes the slot: the target, its admission, and
   * the claim on any late reply end here. The drawn frame is retired by whichever
   * render covers it.
   */
  release(): void {
    this.target = undefined;
    this.pending = undefined;
  }

  /** A submitted name has not been settled yet. */
  get saving(): boolean {
    return this.pending !== undefined;
  }

  /** Whether this is the configured cancel chord of an open form that has no field to recognize it. */
  cancelsReadOnly(data: string): boolean {
    return this.host.isOpen() && this.target?.kind === "claude" && this.target.cancels?.(data) === true;
  }

  /** A Codex form whose row left the host keeps its text but can no longer submit. */
  observeRows(rows: readonly SidebarItem[]): void {
    const target = this.target;
    if (target?.kind === "owned-codex" && target.admission !== undefined
      && !rows.some((item) => item.id === target.id && item.backend === "codex" && item.unavailable !== true)) {
      delete target.admission;
      target.outcome = "refused";
    }
  }

  /**
   * Retires a remote Codex form as soon as its scope moves, even if the observed
   * values return before the next redraw or send.
   */
  observePeers(previous: PeerUiSnapshot | undefined, next: PeerUiSnapshot): void {
    const target = this.target;
    if (target?.kind !== "remote" || target.subject.kind !== "codex" || target.retired) return;
    const { hostId } = target.subject;
    const ownerKey = (snapshot: PeerUiSnapshot | undefined) =>
      snapshot?.hosts?.find((host) => host.id === hostId)?.fingerprint;
    if (isRemoteNativeNameTargetCurrent(next.hosts ?? [], target.subject)
      && previous?.identityFingerprint === next.identityFingerprint
      && ownerKey(previous) === ownerKey(next)) return;
    target.retired = true;
    this.forgetFrame();
  }

  // --- Submitting. ---

  /** The native field submitted this text. */
  submit(name: string): void {
    const target = this.target;
    if (this.pending !== undefined || !this.host.isOpen() || target === undefined || target.kind === "claude") return;
    if (target.kind === "owned-codex" && target.admission === undefined) {
      target.outcome ??= "refused";
      this.host.openField(name);
      return;
    }
    const invalid = nameProblem(target, name);
    if (invalid !== undefined) {
      this.reopen(name, invalid);
      return;
    }
    switch (target.kind) {
      case "remote":
        this.submitRemote(target, name);
        return;
      case "owned-codex":
        this.host.emit({ type: "rename-owned-codex", requestId: this.begin(name), name });
        return;
      case "local":
        this.host.emit({
          type: "rename",
          requestId: this.begin(name),
          id: target.id,
          expectedSessionId: target.nativeSession.sessionId,
          expectedSessionEpoch: target.nativeSession.epoch,
          name,
        });
    }
  }

  /**
   * Sends nothing unless the live projection still names this exact target and
   * the writer reported this exact form, with this same name, as written. A
   * too-small, covered, queued, held, or since-changed frame sends nothing, and a
   * refusal never substitutes another row, run, destination, or a local rename.
   */
  private submitRemote(target: RemoteTarget, name: string): void {
    if (!this.targetStillHighlighted(target)) {
      this.reopen(name, REMOTE_EDIT_CHANGED_NOTICE);
      return;
    }
    const drawn = this.frame;
    if (drawn === undefined || !drawn.written || drawn.target !== target
      || drawn.generation !== this.host.fieldGeneration() || drawn.name !== name) {
      this.reopen(name, REMOTE_EDIT_UNWRITTEN_NOTICE);
      return;
    }
    const { subject } = target;
    const sent = {
      requestId: this.begin(name),
      formGeneration: drawn.generation,
      renderToken: drawn.token,
      hostId: subject.hostId,
      hostRunId: subject.hostRunId,
      rowId: subject.rowId,
      name,
    };
    if (subject.kind === "pi") {
      this.host.emit({
        type: "rename-remote",
        ...sent,
        nativeSessionId: subject.nativeSession.sessionId,
        nativeSessionEpoch: subject.nativeSession.epoch,
      });
    } else {
      this.host.emit({
        type: "rename-codex-remote",
        ...sent,
        backend: subject.backend,
        nativeNameSelection: subject.nativeNameSelection,
      });
    }
  }

  /** Records the request before it is emitted, so a reply inside that emit finds it. */
  private begin(name: string): number {
    const requestId = this.host.nextRequestId();
    this.pending = { requestId, name };
    this.host.setError(undefined);
    return requestId;
  }

  /** The native field is one-shot after a submit: the same text needs a fresh one. */
  private reopen(text: string, error: string): void {
    this.host.setError(error);
    this.host.openField(text);
  }

  private targetStillHighlighted(target: RemoteTarget): boolean {
    const { subject } = target;
    const selected = this.host.highlightedRemote();
    if (target.retired || selected?.hostId !== subject.hostId || selected.hostRunId !== subject.hostRunId
      || selected.row.id !== subject.rowId) return false;
    return subject.kind === "pi"
      ? isRemotePiNameTargetCurrent(this.host.peers(), subject)
      : isRemoteNativeNameTargetCurrent(this.host.peers(), subject);
  }

  // --- The outstanding request. ---

  /** Hands the proof off once, synchronously, to the handler of this form's exact request. */
  takeAdmission(requestId: number): NativeCodexNameEdit | undefined {
    const target = this.target;
    if (!this.host.ownsInput() || target?.kind !== "owned-codex"
      || this.pending?.requestId !== requestId) return undefined;
    const { admission } = target;
    delete target.admission;
    return admission;
  }

  discardAdmission(): void {
    if (this.target?.kind === "owned-codex") delete this.target.admission;
  }

  /** Settles only the form that handed off the proof; no label is written here. */
  settleOwnedCodex(requestId: number, result: NativeCodexNameEditResult): boolean {
    const target = this.target;
    if (target?.kind !== "owned-codex" || !this.awaits(requestId)) return false;
    delete target.admission;
    if (result === "renamed") {
      this.finish();
    } else {
      target.outcome = result;
      this.host.openField(this.takePendingText());
    }
    return true;
  }

  /** Settles a rename from its reported status, only while that request still owns the open form. */
  complete(requestId: number, status: string): void {
    if (!this.awaits(requestId)) return;
    if (status === "renamed") this.finish();
    else this.reopen(this.takePendingText(), renameFailureNotice(status));
  }

  /** Shows a bounded error only while this request still owns the open form. */
  fail(requestId: number, message: string): void {
    if (!this.awaits(requestId)) return;
    // A settled refusal/unknown leaves the draft, not its consumed send receipt.
    if (this.target?.kind === "remote") this.forgetFrame();
    this.reopen(this.takePendingText(), message);
  }

  /**
   * The caller's last-instant proof for one frozen remote Pi rename: the action
   * Main is holding still matches this open, pending form, and the owner still
   * reports that exact run, row, and native tuple. Nothing is re-derived from a
   * later roster index, label, or selection.
   */
  piRenameStillCurrent(submission: RemotePiRename): boolean {
    const target = this.pendingRemoteTarget(submission);
    return target?.subject.kind === "pi"
      && target.subject.nativeSession.sessionId === submission.nativeSessionId
      && target.subject.nativeSession.epoch === submission.nativeSessionEpoch
      && this.targetStillHighlighted(target);
  }

  /** The same last-instant proof for one frozen remote Codex rename and its exact selection. */
  codexRenameStillCurrent(submission: RemoteCodexRename): boolean {
    const target = this.pendingRemoteTarget(submission);
    return target?.subject.kind === "codex"
      && target.subject.backend === submission.backend
      && target.subject.nativeNameSelection === submission.nativeNameSelection
      && this.targetStillHighlighted(target);
  }

  /** The open target, while it, its request, its field, and its text are all the submitted ones. */
  private pendingRemoteTarget(submission: RemotePiRename | RemoteCodexRename): RemoteTarget | undefined {
    const target = this.target;
    return this.host.ownsInput() && target?.kind === "remote"
      && this.pending?.requestId === submission.requestId && this.pending.name === submission.name
      && this.host.fieldGeneration() === submission.formGeneration
      && target.subject.hostId === submission.hostId
      && target.subject.hostRunId === submission.hostRunId
      && target.subject.rowId === submission.rowId
      && this.host.field()?.getValue() === submission.name ? target : undefined;
  }

  private awaits(requestId: number): boolean {
    return this.pending?.requestId === requestId && this.host.isOpen();
  }

  /** Ends the request and returns the text to keep: the field's, or the sent name without a field. */
  private takePendingText(): string {
    const text = this.host.field()?.getValue() ?? this.pending?.name ?? "";
    this.pending = undefined;
    return text;
  }

  private finish(): void {
    this.release();
    this.host.transition({ to: "roster" });
  }

  // --- The drawn remote frame and its receipt. ---

  /**
   * The remote form last drawn completely. Main captures this beside the composed
   * frame and keeps it only while the writer reports THAT frame written. A local
   * form has none and needs no receipt.
   */
  captureFrame(): SidebarEditFormPresentation | undefined {
    const drawn = this.frame;
    if (drawn === undefined) return undefined;
    const { subject } = drawn.target;
    const shown = {
      formGeneration: drawn.generation,
      renderToken: drawn.token,
      hostId: subject.hostId,
      hostRunId: subject.hostRunId,
      rowId: subject.rowId,
      name: drawn.name,
      cols: drawn.cols,
      rows: drawn.rows,
    };
    return subject.kind === "pi"
      ? Object.freeze({
        kind: subject.kind,
        ...shown,
        nativeSessionId: subject.nativeSession.sessionId,
        nativeSessionEpoch: subject.nativeSession.epoch,
      })
      : Object.freeze({
        kind: subject.kind,
        ...shown,
        backend: subject.backend,
        nativeNameSelection: subject.nativeNameSelection,
      });
  }

  isFrameCurrent(token: number): boolean {
    return this.frame?.token === token;
  }

  /** Main's actual-writer receipt for the exact frame it read. */
  settleFrame(token: number): boolean {
    if (this.frame?.token !== token) return false;
    this.frame.written = true;
    return true;
  }

  /** The drawn form is no longer on screen: covered, resized, or dismissed. */
  forgetFrame(): void {
    this.frame = undefined;
  }

  /**
   * An identical redraw keeps the frame and the receipt it earned. Any change of
   * form, field, drawn name, or geometry is a new frame that starts unwritten.
   */
  private drew(target: NameTarget | undefined, generation: number, name: string, cols: number, rows: number): void {
    if (target?.kind !== "remote" || target.retired) {
      this.forgetFrame();
      return;
    }
    const last = this.frame;
    if (last !== undefined && last.target === target && last.generation === generation
      && last.name === name && last.cols === cols && last.rows === rows) return;
    this.frame = { token: this.nextFrameToken++, target, generation, name, cols, rows, written: false };
  }

  // --- Drawing. ---

  render(cols: number, rows: number): { lines: string[]; cursor?: { column: number; row: number } } {
    const target = this.target;
    // A remote form names its owner inside the one header row, so no row is added.
    const hostLabel = target?.kind === "remote" || target?.kind === "claude" ? target.hostLabel : undefined;
    const header = hostLabel === undefined
      ? " Edit native session name "
      : truncateToWidth(` Edit native session name - ${hostLabel} `, cols, "...", true);
    const currentName = target?.currentName ?? "";
    return (target?.kind === "claude" ? this.renderClaude(header, currentName, cols, rows)
      : this.renderField(target, header, currentName, cols, rows)) ?? this.renderTooSmall(cols, rows);
  }

  /** Nothing of an unshowable form may act. */
  private renderTooSmall(cols: number, rows: number): { lines: string[] } {
    this.forgetFrame();
    return this.host.renderTooSmall(cols, rows);
  }

  private renderField(
    target: NameTarget | undefined,
    header: string,
    currentName: string,
    cols: number,
    rows: number,
  ): { lines: string[]; cursor: { column: number; row: number } } | undefined {
    const field = this.host.field();
    const generation = this.host.fieldGeneration();
    const stillCurrent = () => this.target === target && this.host.field() === field
      && this.host.fieldGeneration() === generation;
    const hints = this.host.hints();
    const fieldNotice = this.host.fieldNotice();
    const footerLines = wrapHintLines([
      `${hints.submit} save`,
      `${hints.cancel} cancel`,
      `${hints.clear} clear`,
      `${hints.externalEditor} external editor`,
    ], cols);
    const noticeLines = fieldNotice === undefined ? [] : wrapHintLines([`! ${fieldNotice}`], cols);
    if (footerLines === undefined || noticeLines === undefined || visibleWidth(header) > cols
      || field === undefined) return undefined;
    // The header, the two current-name rows, the status, and one spare row are fixed.
    const fieldRows = rows - 5 - footerLines.length - noticeLines.length;
    if (fieldRows < 1) return undefined;
    const left = Math.min(cols - 1, FIELD_PREFIX.length);
    const frame = field.render(cols - left, fieldRows);
    // Rendering can synchronously complete one rename and open another.
    // Neither the caret nor the writer receipt belongs to the new field.
    if (!stillCurrent() || !frame.cursor.visible || frame.lines.length === 0) return undefined;
    const nameRows = labeledFieldRows(frame, Math.min(fieldRows, frame.lines.length), FIELD_PREFIX, left, cols);
    if (nameRows === undefined) return undefined;

    const lines = [
      wrapRow(header, cols, this.host.paint("header")),
      wrapRow(" Current name (display only; type a complete replacement): ", cols),
      wrapRow(sanitizeBounded(currentName, CURRENT_NAME_MAX_CODEPOINTS), cols),
    ];
    const top = lines.length;
    lines.push(...nameRows);
    this.host.captureField(frame, FIELD_PREFIX, left, top, nameRows.length, cols, rows);
    const status = this.status();
    if (status !== undefined) lines.push(wrapRow(status, cols));
    for (const line of noticeLines) lines.push(wrapRow(line, cols));
    lines.push(...blankLines(Math.max(0, rows - lines.length - footerLines.length)));
    for (const line of footerLines) lines.push(wrapRow(line, cols, this.host.paint("hint")));
    const name = field.getValue();
    if (!stillCurrent()) return undefined;
    this.drew(target, generation, name, cols, rows);
    return {
      lines,
      cursor: { column: Math.min(left + frame.cursor.column, cols - 1), row: top + frame.cursor.row },
    };
  }

  private status(): string | undefined {
    if (this.pending !== undefined) return " Saving native name... ";
    const outcome = this.target?.kind === "owned-codex" ? this.target.outcome : undefined;
    const error = outcome === "refused" ? OWNED_CODEX_REFUSED_NOTICE
      : outcome === "unconfirmed" ? OWNED_CODEX_UNCONFIRMED_NOTICE : this.host.error();
    return error === undefined ? undefined : ` ! ${error} `;
  }

  private renderClaude(header: string, currentName: string, cols: number, rows: number): { lines: string[] } | undefined {
    this.forgetFrame();
    const guidance = wrapHintLines([CLAUDE_GUIDANCE], cols);
    if (guidance === undefined || visibleWidth(header) > cols || rows < 4 + guidance.length) return undefined;
    const lines = [
      wrapRow(header, cols, this.host.paint("header")),
      wrapRow(" Current name (display only): ", cols),
      wrapRow(sanitizeBounded(currentName, CURRENT_NAME_MAX_CODEPOINTS), cols),
      ...guidance.map((line) => wrapRow(line, cols)),
    ];
    return {
      lines: [...lines, ...blankLines(rows - lines.length - 1), wrapRow("esc close", cols, this.host.paint("hint"))],
    };
  }
}

/** Why this text cannot be the target's name. Both Codex lanes also have the native name bound. */
function nameProblem(target: Exclude<NameTarget, ClaudeTarget>, name: string): string | undefined {
  if (name.length === 0) return "New name is required";
  if (!isValidRenameName(name)) return "New name must be valid and at most 1024 UTF-8 bytes";
  const codex = target.kind === "owned-codex" || (target.kind === "remote" && target.subject.kind === "codex");
  return codex && !isNativeDisplayName(name)
    ? `Name must be one line of at most ${MAX_NATIVE_DISPLAY_NAME_CHARS} characters` : undefined;
}

function renameFailureNotice(status: string): string {
  switch (status) {
    case "stale-session": return "Native conversation changed; reopen Edit before renaming";
    case "unavailable": return "Native session rename is unavailable";
    case "invalid-name": return "New name is invalid or exceeds 1024 UTF-8 bytes";
    case "setter-failed": return "Pi could not set the new session name";
    case "verification-failed": return "Pi could not verify the native session name";
    case "busy": return "Session name was not changed while Pi is busy";
    case "timeout": return "Session rename timed out; verify the session name before retrying";
    case "disconnected": return "Status connection closed; session name was not confirmed";
    case "invalid-request": return "Session rename request was rejected";
    default: return "Session name could not be changed";
  }
}
