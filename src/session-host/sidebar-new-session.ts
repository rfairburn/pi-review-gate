/**
 * The New session form: one draft of one session, from the open to the reply that
 * settles it.
 *
 * It owns the workspace draft and how that workspace comes to exist, the Host and
 * Provider selections, which control has the form's one keyboard focus, the frame it
 * last drew with that frame's written receipt, the one submitted request, and the
 * pane's drawing and pointer targets. Selecting never submits: only the Create
 * session button does. A request is never retargeted; when its destination, run, or
 * catalog moves, this form can only refuse it or report its outcome as uncertain.
 *
 * The sidebar keeps what every form shares: visibility, focus, the form slot with its
 * one native field and generation, the slot's error text, bracketed-paste framing,
 * held-key fences, request ids, the canonical peer snapshot, and the roster. They are
 * read live through {@link NewSessionFormHost}; nothing here imports the sidebar or
 * performs I/O.
 */
import { isKeyRelease, isKeyRepeat, matchesKey, parseKey, truncateToWidth, visibleWidth, type KeyId } from "pi-session-host-tui";

import { hostCaretEvent, nativeMouseHandled, routeNativeTextFieldMouse } from "../text-field-mouse";
import type { SessionHostTextField } from "./field-editor";
import type { PeerUiHost, PeerUiSnapshot } from "./peer-ui-protocol";
import type { NativeCliBackend } from "./session-backend";
import type { SidebarNativeCliTarget } from "./sidebar-dto-fields";
import {
  drawnTextField,
  type DrawnTextField,
  type SidebarFieldFactoryOptions,
  type SidebarFieldFactoryResult,
} from "./sidebar-form-field";
import {
  CLONE_SLOTS,
  CloneDraft,
  drawnCloneIs,
  parseCloneText,
  type CloneSlot,
  type DrawnCloneText,
} from "./sidebar-new-session-clone";
import { HostPicker, HostSelection, type DrawnHostPicker, type NewSessionHostOption } from "./sidebar-new-session-host";
import { ProviderSelection, type SidebarNativeRefreshResult } from "./sidebar-new-session-provider";
import { blankLines, labeledFieldRows, matchesShiftTab, validHitGeometry, wrapHintLines, wrapRow } from "./sidebar-pane-support";
import type { SidebarSavedQueryInput } from "./sidebar-saved-types";
import { countCodePoints, sanitizeBounded, sanitizeCellText } from "./sidebar-text";
import type { SidebarThemeRole } from "./sidebar-theme";
import { parseWorkspaceCreation, type WorkspaceClone, type WorkspaceCreation } from "./workspace-creation";

/**
 * Fixed, bounded notices for a remote New submission this side refuses BEFORE
 * anything is sent. They describe only what is known locally: the form that was
 * not the written one, a destination that is no longer connected, and an owner
 * run that was never observed. No dialog, path, exception text, reconnect,
 * regrant, or retry is claimed or offered.
 */
export const CREATE_ON_PEER_UNWRITTEN_NOTICE =
  "That New session form is not the displayed form; nothing was sent";
export const CREATE_ON_PEER_TARGET_CHANGED_NOTICE =
  "That destination is disconnected or gone; nothing was sent";
export const CREATE_ON_PEER_NO_RUN_NOTICE =
  "That destination's owner run was not observed; nothing was sent";
export const CREATE_ON_PEER_OTHER_RUN_NOTICE =
  "The remote host reported a different owner run; nothing was selected";
export const CREATE_ON_PEER_UNCERTAIN_NOTICE =
  "UNCERTAIN: the remote create may have been handed off; outcome unknown";
/**
 * The fixed, bounded notice for a deliberate New whose noncreating workspace
 * was positively missing before any row existed (issue #919): nothing was
 * started, created, listed, or remembered. It names no path and no exception.
 */
export const CREATE_MISSING_WORKSPACE_NOTICE =
  "That workspace does not exist; nothing was started";
export const NATIVE_REMOTE_PROVIDER_UNAVAILABLE_NOTICE =
  "That destination does not offer native sessions; choose Local or Pi";
/**
 * A Provider line this host offers but this pane cannot fit was never drawn, so it
 * is not part of what the writer committed. A native submission therefore says so
 * instead of riding a frame that showed no provider at all.
 */
export const NATIVE_PROVIDER_NOT_DRAWN_NOTICE =
  "No Provider line is drawn here; make the pane taller, then submit again";
export const CREATE_WORKSPACE_NOT_DRAWN_NOTICE =
  "Make the pane taller to show the Workspace selection";
export function createWorkspaceUnsupportedNotice(hostLabel: string): string {
  return `${hostLabel} cannot create a missing workspace directory; change Workspace or Host`;
}
export const CLONE_WORKSPACE_NOT_DRAWN_NOTICE =
  "Enlarge the pane to show the full repository and branch/tag";
export function cloneWorkspaceUnsupportedNotice(hostLabel: string): string {
  return `${hostLabel} cannot clone a Git repository; change Workspace or Host`;
}
/**
 * The fixed text of a clone request whose drawn URL or branch-or-tag text is
 * not one well-formed value. It never echoes either draft back and never
 * trims, repairs, or silently drops the operator's intent.
 */
export const CLONE_WORKSPACE_INVALID_NOTICE =
  "Git clone needs a valid HTTPS or SSH repository URL and an optional branch or tag; nothing was sent";

/** What the New form asks Main to do. */
export type SidebarNewSessionAction =
  /**
   * One deliberate LOCAL New submission. `backend` and `nativeCliTarget` are
   * present only when the operator actually chose a native provider in the New
   * form's Provider line; an ordinary Pi submission keeps the exact existing
   * `{ requestId, workspace }` shape, and absence means Pi. The target is the
   * unchanged selected target id, never a command, path, or argument.
   *
   * Creation requires the exact written Workspace choice and its frame token.
   */
  | {
      readonly type: "create";
      readonly requestId: number;
      readonly workspace: string;
      readonly backend?: NativeCliBackend;
      readonly nativeCliTarget?: string;
      readonly createWorkspace?: true | WorkspaceClone;
      readonly formGeneration?: number;
      readonly renderToken?: number;
    }
  /**
   * One deliberate REMOTE New submission: exactly the destination host, the
   * exact owner run this form's Host line named, the canonical workspace text
   * the form held, and the frozen id of the New-form frame the writer actually
   * wrote. It is never a local `create`, never a connect, and Main never
   * re-derives any field of it from a later roster index, label, or selection.
   */
  | {
      readonly type: "create-on-peer";
      readonly requestId: number;
      readonly formGeneration: number;
      readonly renderToken: number;
      readonly hostId: string;
      readonly hostRunId: string;
      readonly workspace: string;
      readonly createWorkspace?: true | WorkspaceClone;
    }
  /**
   * One deliberate REMOTE New submission of a NATIVE session on the explicitly
   * selected owner: exactly the destination host, the exact owner run this form's
   * Host line named, the canonical workspace text the form held (forwarded
   * verbatim — the owner resolves it against its OWN home and cwd), and the exact
   * OWNER-ADVERTISED backend and target id the Provider line drew. It is never a
   * local `create`, never a Pi create, and never a requester-side configured
   * target id reinterpreted as the owner's same-named one. `createWorkspace` has
   * the same creation intent as on `create-on-peer`.
   */
  | {
      readonly type: "create-native-on-peer";
      readonly requestId: number;
      readonly formGeneration: number;
      readonly renderToken: number;
      readonly hostId: string;
      readonly hostRunId: string;
      readonly workspace: string;
      readonly backend: NativeCliBackend;
      readonly targetId: string;
      readonly createWorkspace?: true | WorkspaceClone;
    }
  /**
   * Ask Main for one FRESH native launch observation for the open New form's
   * current Host choice (only with `SidebarControllerOptions.freshNativeTargets`).
   * Emitted when a New form opens and on every ACTUAL Host change; absent
   * `hostId` means this host (Local). It is a read-only refresh request: it
   * selects, submits, connects, and focuses nothing, and Main answers only
   * through `SidebarController.settleNewFormNativeRefresh` with the same id.
   */
  | { readonly type: "new-form-native-refresh"; readonly refreshId: number; readonly hostId?: string };

/** The frozen public description of one drawn New-form candidate. */
export interface SidebarCreateFormPresentation {
  readonly formGeneration: number;
  readonly renderToken: number;
  readonly hostKind: "local" | "remote";
  readonly hostId: string;
  readonly hostRunId: string | null;
  readonly workspace: string;
  /**
   * The drawn Provider line's choice identity, in the same form the submission
   * echoes it: `pi`, or `backend:targetId`. It is part of what the writer
   * committed, so a native remote submission can only ever be made for the
   * provider this operator actually SAW, and a provider change retires the
   * previous frame's receipt instead of letting it authorize a different launch.
   * Absent means a form that drew no Provider line at all.
   */
  readonly providerKey?: string;
  /**
   * The written Workspace choice. Only fully displayed Git fields can
   * authorize a clone. An absent selector cannot authorize creation.
   */
  readonly createWorkspace?: WorkspaceCreation;
  readonly cols: number;
  readonly rows: number;
}

/** The frozen values of one local submission that its last-instant proof compares. */
export interface LocalCreateSubmission {
  readonly requestId: number;
  readonly formGeneration: number;
  readonly workspace: string;
  /** The submitted workspace-creation intent (#493). Absent means an ordinary request. */
  readonly createWorkspace?: WorkspaceCreation;
}

/** The frozen values of one remote submission that its last-instant proof compares. */
export interface RemoteCreateSubmission extends LocalCreateSubmission {
  readonly hostId: string;
  readonly hostRunId: string;
}

/** Where the form slot goes next. The sidebar has moved the slot and the keyboard when it returns. */
export type NewSessionTransition =
  /** New takes the slot, empty. */
  | { readonly to: "form" }
  /** The session started. The slot closes, and its row is shown only while the form still has the keyboard. */
  | { readonly to: "created"; readonly id: string }
  | { readonly to: "created-on-peer"; readonly hostId: string; readonly hostRunId: string; readonly rowId: string };

/** What the form asks of the sidebar that hosts it. Values are read live, never copied. */
export interface NewSessionFormHost {
  /** New holds the form slot. */
  isOpen(): boolean;
  /** New holds the form slot, is shown, and has the keyboard. */
  ownsInput(): boolean;
  /** The hosts of the canonical peer snapshot. */
  peers(): readonly PeerUiHost[];
  /** The form slot's one native field, holding the typed path. */
  field(): SessionHostTextField | undefined;
  /**
   * Replaces the slot's field with a fresh one; the slot itself reports a field it
   * cannot open. A remote path is `plain` owner text: this machine never completes,
   * lists, or resolves it.
   */
  openField(text: string): void;
  disposeField(): void;
  /** Identity of the slot's current field; it never repeats. */
  fieldGeneration(): number;
  /** The field's effective submit key. */
  submits(data: string): boolean;
  hints(): { readonly submit: string; readonly cancel: string; readonly complete: string };
  /** What the native field reported about its own setup. */
  fieldNotice(): string | undefined;
  /** The form slot's one error text, which the slot also uses for a rejected keystroke or paste. */
  error(): string | undefined;
  setError(message: string | undefined): void;
  /** Shared paste framing: outside one, holding a possible opener's first bytes, or inside one. */
  pasteState(): "idle" | "prefix" | "open";
  dropPastePrefix(): void;
  /** Fence the held Escape that closed part of this form. */
  claimEscape(): void;
  /** Fence the held key that submitted, so it never reaches the new session. A pointer has none. */
  claimSubmit(matches: ((data: string) => boolean) | undefined): void;
  /** The operator cancelled the form from one of its own fields. */
  cancel(): void;
  nextRequestId(): number;
  transition(next: NewSessionTransition): void;
  emit(action: SidebarNewSessionAction): void;
  invalidate(): void;
  paint(role: SidebarThemeRole): string;
  renderTooSmall(cols: number, rows: number): { lines: string[] };
}

export interface NewSessionFormOptions {
  /** Suggested editable workspace path. */
  readonly initialWorkspace?: string;
  readonly nativeCliTargets?: readonly SidebarNativeCliTarget[];
  readonly freshNativeTargets?: boolean;
  readonly cloneWorkspaceSupported?: boolean;
  readonly createTextField?: (options: SidebarFieldFactoryOptions) => SidebarFieldFactoryResult;
  readonly createQueryInput?: () => SidebarSavedQueryInput;
}

const WORKSPACE_MODES = {
  existing: "Use existing directory",
  directory: "Create directory",
  clone: "Clone Git repository",
} as const;
type WorkspaceMode = keyof typeof WORKSPACE_MODES;

/** Which control or text field has the form's one keyboard focus. */
type Focus = "workspace" | "host" | "provider" | "mode" | "create" | CloneSlot;

function isCloneSlot(focus: Focus): focus is CloneSlot {
  return focus === "cloneUrl" || focus === "cloneBranch";
}

const PATH_MAX_CODEPOINTS = 2048;
const ERROR_TEXT_MAX_CODEPOINTS = 300;
/** The form's one control that creates; Enter in a text field only moves on. */
const CREATE_BUTTON = "[ Create session ]";
/**
 * The visible value columns a clone row must leave beside its label (#857): with
 * fewer its text is invisible, so it is not drawn and can never authorize a submit.
 */
const CLONE_MIN_VALUE_WIDTH = 4;

/**
 * One control drawn completely: its pane geometry, its row, and the column span of its
 * value. `optionKey` binds the drawn options and selection, so a press can never act on
 * a list that changed behind the frame the operator saw.
 */
interface DrawnButton {
  readonly cols: number;
  readonly rows: number;
  readonly row: number;
  readonly valueStart: number;
  readonly valueEnd: number;
  readonly formGeneration: number;
}
interface DrawnSelector extends DrawnButton {
  readonly optionKey: string;
}
interface DrawnWorkspaceMode extends DrawnSelector {
  readonly hostKey: string;
}
export interface DrawnNewSessionField extends DrawnTextField {
  readonly slot: "workspace" | CloneSlot;
  readonly formGeneration: number;
}

/** Everything one complete render of the form can be pressed on. */
interface DrawnControls {
  readonly host?: DrawnSelector;
  readonly provider?: DrawnSelector;
  readonly mode?: DrawnWorkspaceMode;
  readonly create?: DrawnButton;
  readonly fields: readonly DrawnNewSessionField[];
}
const NOTHING_DRAWN: DrawnControls = Object.freeze({ fields: Object.freeze([]) });

/** The pointer targets of one render, captured beside the frame that drew them. */
export interface NewSessionPointerMap extends DrawnControls {
  readonly hostPicker: DrawnHostPicker | undefined;
}

/**
 * The form one complete render drew, kept so a submission can require the writer's own
 * receipt for it. `written` becomes true only when Main's frame writer reports THIS
 * frame. `workspace` is the field's value, so a change whose visible bytes were clipped
 * away still needs its own written frame.
 */
interface DrawnForm {
  readonly token: number;
  /** Complete identity of the drawn form; an identical redraw keeps its receipt. */
  readonly identity: string;
  readonly formGeneration: number;
  readonly hostKind: "local" | "remote";
  readonly hostId: string;
  readonly hostRunId: string | null;
  readonly workspace: string;
  /** Undefined when no Provider line was drawn. */
  readonly providerKey: string | undefined;
  /** Whether the Workspace selector showed Create directory; undefined when it was not drawn. */
  readonly createsDirectory: boolean | undefined;
  readonly clone: DrawnCloneText | undefined;
  readonly cols: number;
  readonly rows: number;
  written: boolean;
}

/** The one submitted request. */
interface PendingCreate {
  readonly requestId: number;
  /** Every last-instant proof compares it with the form's CURRENT selector (#493). */
  readonly createWorkspace?: true | WorkspaceClone;
  /** The frozen remote target; absent for a local create. */
  readonly peer?: {
    readonly hostId: string;
    readonly hostRunId: string;
    /** Present only for an explicit native submission. */
    readonly backend?: NativeCliBackend;
  };
}

interface PaneFrame {
  lines: string[];
  cursor?: { column: number; row: number };
}

export class NewSessionForm {
  /** The typed path. It outlives the form, whichever Host it was last shown under. */
  private draft: string;
  private readonly destination: HostSelection;
  private readonly provider: ProviderSelection;
  private readonly picker: HostPicker;
  private readonly clone: CloneDraft;
  /** Kept across Host changes, even to a Host that does not support it. */
  private mode: WorkspaceMode = "existing";
  /** Clearing Clone still needs a written frame showing the new choice. */
  private cloneWasSelected = false;
  private focus: Focus = "workspace";
  /**
   * Controls the last render had no room for. One the operator cannot see may neither
   * hold the keyboard nor create. A fresh form starts with none, so keys delivered
   * before its first render meet the ordinary focus ring.
   */
  private readonly unseen = new Set<"provider" | "mode" | "create">();
  private pending: PendingCreate | undefined;
  private frame: DrawnForm | undefined;
  private nextFrameToken = 1;
  private drawn: DrawnControls = NOTHING_DRAWN;

  constructor(private readonly host: NewSessionFormHost, options: NewSessionFormOptions = {}) {
    this.draft = sanitizeCellText(options.initialWorkspace ?? "");
    if (countCodePoints(this.draft) > PATH_MAX_CODEPOINTS) {
      throw new Error(`initialWorkspace exceeds the ${PATH_MAX_CODEPOINTS}-character limit`);
    }
    this.destination = new HostSelection(() => host.peers(), options.cloneWorkspaceSupported === true);
    this.provider = new ProviderSelection(
      this.destination, options.nativeCliTargets, options.freshNativeTargets === true,
      () => host.isOpen(),
      (refreshId, hostId) => host.emit({
        type: "new-form-native-refresh", refreshId, ...(hostId === undefined ? {} : { hostId }),
      }),
    );
    this.picker = new HostPicker(this.destination, options.createQueryInput, {
      chosen: (option) => this.selectHost(option),
      escaped: () => {
        host.claimEscape();
        host.dropPastePrefix();
      },
      invalidate: () => host.invalidate(),
    });
    this.clone = new CloneDraft(options.createTextField, {
      submitted: (slot) => {
        if (!host.isOpen() || this.pending !== undefined) return;
        this.clone.rearm();
        this.stepFocus(slot, 1);
      },
      cancelled: () => host.cancel(),
      refused: (notice) => host.setError(notice),
      invalidate: () => host.invalidate(),
    });
  }

  // --- Opening and leaving. ---

  /** Every form opens on Local, Pi, and an existing directory; only the path is kept. */
  open(): void {
    this.pending = undefined;
    this.host.transition({ to: "form" });
    this.destination.reset();
    this.provider.reset();
    this.forgetWorkspaceChoice();
    this.unseen.clear();
    this.openPathField();
    this.provider.refresh();
  }

  /** The operator or another pane leaves the form: its path is kept, its choices and request are not. */
  abandon(): void {
    if (this.host.isOpen()) this.keepPath();
    this.pending = undefined;
    this.forgetWorkspaceChoice();
  }

  /** Another pane takes the slot: the claim on any late reply ends here. */
  releaseRequest(): void {
    this.pending = undefined;
  }

  /** The slot is replacing its field: every refusal re-arms the Git fields with it. */
  rearmCloneFields(): void {
    this.clone.rearm();
  }

  /** The Host list belongs to the field that is being replaced. */
  closeHostPicker(): void {
    this.picker.close();
  }

  private forgetWorkspaceChoice(): void {
    this.clone.reset();
    this.mode = "existing";
    this.cloneWasSelected = false;
    this.focus = "workspace";
  }

  private keepPath(): void {
    this.draft = this.host.field()?.getValue() ?? this.draft;
  }

  get workspaceFieldKind(): "path" | "plain" {
    return this.destination.remoteId === undefined ? "path" : "plain";
  }

  private openPathField(): void {
    this.host.openField(this.draft);
  }

  // --- Host and provider. ---

  /**
   * One ACTUAL Host change keeps everything the operator entered: the path, the
   * Workspace choice, and both Git drafts. Only the field kind follows the Host.
   */
  private selectHost(option: NewSessionHostOption): void {
    if (!this.host.isOpen() || this.pending !== undefined || !this.destination.select(option)) return;
    this.keepPath();
    this.host.setError(undefined);
    this.provider.clearNotice();
    this.openPathField();
    const unsupported = this.unsupportedModeNotice();
    if (unsupported !== undefined) this.host.setError(unsupported);
    this.provider.refresh();
    this.reconcileProvider();
  }

  /** The kept Workspace choice stays visible and clearable on a Host that cannot do it. */
  private unsupportedModeNotice(): string | undefined {
    const { label } = this.destination.current;
    if (this.mode === "directory" && !this.destination.createsWorkspaces) return createWorkspaceUnsupportedNotice(label);
    if (this.mode === "clone" && !this.destination.clonesWorkspaces) return cloneWorkspaceUnsupportedNotice(label);
    return undefined;
  }

  private reconcileProvider(): void {
    const outcome = this.provider.reconcile();
    if (outcome === "unsettled") return;
    if (this.provider.isRefusal(this.host.error())) this.host.setError(undefined);
    if (outcome === "offered") return;
    // Keys already on their way were meant for the old selection: leave the
    // button, and create only from a form written after this change.
    this.forgetFrame();
    if (this.focus === "create") this.focus = "workspace";
  }

  /**
   * Main's answer to one native check. A late answer for a closed form, another Host,
   * or a superseded check changes nothing. Accepting it never submits.
   */
  settleNativeRefresh(refreshId: number, result: SidebarNativeRefreshResult): boolean {
    if (!this.host.isOpen() || !this.provider.settle(refreshId, result)) return false;
    this.reconcileProvider();
    this.host.invalidate();
    return true;
  }

  /** The operator's own choice: nothing else of the draft moves, and nothing is emitted. */
  private cycleProvider(direction: 1 | -1): void {
    if (!this.provider.needsLine || this.pending !== undefined) return;
    if (this.provider.cycle(direction)) this.host.setError(undefined);
  }

  /**
   * The canonical snapshot moved. Comparing present values is not enough: a run,
   * connection, or capability that returns to its earlier value (A -> B -> A) must never
   * revive a receipt written before the transition, so any observed move of what the
   * drawn form committed retires its frame at once. A request in flight loses its proof
   * with it. Dispatch may already have happened, so only uncertainty is claimed; the
   * owner's accepted work is never cancelled, re-sent, or retargeted.
   */
  observePeers(previous: PeerUiSnapshot | undefined, next: PeerUiSnapshot): void {
    const hostId = this.host.isOpen() ? this.destination.remoteId : undefined;
    if (hostId === undefined) return;
    const before = previous?.hosts?.find((host) => host.id === hostId);
    const after = next.hosts?.find((host) => host.id === hostId);
    const moved = (fact: (host: PeerUiHost | undefined) => unknown): boolean => fact(before) !== fact(after);
    const creates = (host: PeerUiHost | undefined): boolean => host?.createWorkspaceSupported === true;

    if (moved(creates)) this.retire((pending) => pending.createWorkspace === true);
    // Git clone needs BOTH owner capabilities (#857 review), and a clone over Pi an
    // affirmative Pi lane: losing either is as decisive.
    if (moved((host) => creates(host) && host?.cloneWorkspaceSupported === true)
      || (this.mode === "clone" && this.provider.current?.backend === "pi"
        && moved((host) => host?.createSupported === true))) {
      this.retire((pending) => typeof pending.createWorkspace === "object");
    }
    // A moved catalog retires an in-flight NATIVE create: its target may have been
    // withdrawn and advertised again. A Pi submission is untouched by it.
    if (previous?.identityFingerprint !== next.identityFingerprint
      || moved((host) => host?.state) || moved((host) => host?.roster.hostRunId) || moved((host) => host?.fingerprint)
      || (this.provider.current?.backend !== "pi" && moved(nativeScopeOf))) {
      this.retire(() => true);
    }
    this.reconcileProvider();
  }

  private retire(affects: (pending: PendingCreate) => boolean): void {
    this.forgetFrame();
    const { pending } = this;
    if (pending?.peer !== undefined && affects(pending)) this.fail(pending.requestId, CREATE_ON_PEER_UNCERTAIN_NOTICE);
  }

  // --- How the workspace comes to exist. ---

  private get modeShown(): boolean {
    return this.mode !== "existing" || this.destination.createsWorkspaces;
  }

  private get modeDrawn(): boolean {
    return this.modeShown && !this.unseen.has("mode");
  }

  private get modeKey(): string {
    return JSON.stringify([this.mode, this.destination.createsWorkspaces, this.destination.clonesWorkspaces]);
  }

  private cloneSlotDrawn(slot: Focus): slot is CloneSlot {
    return isCloneSlot(slot) && this.host.isOpen() && this.mode === "clone" && this.modeDrawn && this.clone.shown(slot);
  }

  private cycleMode(direction: 1 | -1): void {
    const offered: WorkspaceMode[] = ["existing"];
    if (this.destination.createsWorkspaces) offered.push("directory");
    if (this.destination.clonesWorkspaces) offered.push("clone");
    const was = this.mode;
    const index = offered.indexOf(was);
    const now = index < 0 ? "existing" : offered[(index + direction + offered.length) % offered.length]!;
    this.mode = now;
    const { label } = this.destination.current;
    const stale = [
      CREATE_WORKSPACE_NOT_DRAWN_NOTICE, CLONE_WORKSPACE_NOT_DRAWN_NOTICE, CLONE_WORKSPACE_INVALID_NOTICE,
      ...(now === "directory" ? [] : [createWorkspaceUnsupportedNotice(label)]),
      ...(now === "clone" ? [] : [cloneWorkspaceUnsupportedNotice(label)]),
    ];
    const error = this.host.error();
    if (error !== undefined && stale.includes(error)) this.host.setError(undefined);
    if (now === "clone") {
      this.cloneWasSelected = true;
      this.clone.open();
    } else if (was === "clone") {
      this.clone.keepText();
      this.clone.close();
      if (isCloneSlot(this.focus)) this.focus = "workspace";
    }
    if (!this.modeShown && this.focus === "mode") this.focus = "workspace";
    this.host.invalidate();
  }

  // --- The form's one keyboard focus. ---

  /** The drawn marker always names the control the keys act on. */
  private focusOn(target: Focus): void {
    if (isCloneSlot(this.focus)) this.clone.keepText();
    this.focus = target;
  }

  /** Move to the next (or previous) drawn control, wrapping. */
  private stepFocus(from: Focus, step: 1 | -1): void {
    const ring: Focus[] = ["host"];
    if (this.providerLineDrawn) ring.push("provider");
    if (this.modeDrawn) ring.push("mode");
    for (const slot of CLONE_SLOTS) if (this.cloneSlotDrawn(slot)) ring.push(slot);
    ring.push("workspace");
    if (!this.unseen.has("create")) ring.push("create");
    this.focusOn(ring[(ring.indexOf(from) + step + ring.length) % ring.length]!);
    this.host.invalidate();
  }

  private get providerLineDrawn(): boolean {
    return this.provider.needsLine && !this.unseen.has("provider");
  }

  /** Tab moves on everywhere except in a Local path, where it completes. */
  private get tabAdvances(): boolean {
    return this.focus !== "workspace" || this.destination.remoteId !== undefined;
  }

  /** Nothing of a form the pane could not show may act or keep the keyboard. */
  unshowable(): void {
    this.forgetFrame();
    this.unseen.add("create").add("mode");
    this.picker.suppress();
    if (this.focus === "create" || this.focus === "mode" || isCloneSlot(this.focus)) this.focusOn("workspace");
  }

  // --- Keys and paste. ---

  /** One key while the Host list covers the form; false when it is closed. */
  handleHostPickerKey(data: string): boolean {
    if (!this.picker.isOpen) return false;
    this.picker.handleKey(data);
    return true;
  }

  /** One key for a control or Git field; false when it belongs to the path field. */
  handleKey(data: string): boolean {
    if ((this.focus === "provider" && !this.providerLineDrawn) || (this.focus === "mode" && !this.modeDrawn)) {
      this.focus = "workspace";
    }
    if (this.picker.isOpen) return true;
    const { focus } = this;
    // A hidden Git row consumes its key: input is never retargeted to the path, and
    // the next render resolves the focus.
    if (isCloneSlot(focus) && !this.cloneSlotDrawn(focus)) return true;
    const back = matchesShiftTab(data);
    const tab = matchesKey(data, "tab");
    const held = isKeyRelease(data) || isKeyRepeat(data);
    // A Tab press can move from a selector into a field where Tab submits.
    if ((back || tab) && held) return true;
    if (back || (tab && this.tabAdvances)) {
      this.stepFocus(focus, back ? -1 : 1);
      return true;
    }
    if (focus === "workspace") return this.leaveField(focus, this.host.field(), data);
    if (isCloneSlot(focus)) {
      const field = this.clone.field(focus);
      if (!this.leaveField(focus, field, data)) field?.handleInput(data);
      return true;
    }
    if (held) return true;
    if (matchesKey(data, "escape")) {
      this.focus = "workspace";
      this.host.invalidate();
      return true;
    }
    if (focus === "host" || focus === "create") {
      if (matchesKey(data, "enter") || this.host.submits(data)) {
        if (focus === "host") this.openHostPicker();
        else this.create(data);
        return true;
      }
      if (focus === "create") return true;
    }
    const previous = matchesKey(data, "up") || matchesKey(data, "left");
    if (!previous && !matchesKey(data, "down") && !matchesKey(data, "right")
      && !(focus === "mode" && matchesKey(data, "space"))) return true;
    const direction = previous ? -1 : 1;
    if (focus === "host") this.cycleHost(direction);
    else if (focus === "provider") this.cycleProvider(direction);
    else this.cycleMode(direction);
    return true;
  }

  /**
   * The submit key in a text field moves to the next control and never creates. An open
   * completion list still takes the key first. The field keeps its text, caret, and undo
   * history; only a completion still in flight is dropped, so it cannot rewrite the path
   * after the operator left it.
   */
  private leaveField(from: "workspace" | CloneSlot, field: SessionHostTextField | undefined, data: string): boolean {
    if (!this.host.submits(data) || field?.isShowingAutocomplete?.() === true) return false;
    if (isKeyRelease(data) || isKeyRepeat(data) || this.unseen.has("create")) return true;
    field?.cancelCompletion?.();
    this.stepFocus(from, 1);
    return true;
  }

  /** The path field reported a submit itself; it only moves on, like the submit key. */
  pathSubmitted(text: string): void {
    this.host.openField(text);
    this.stepFocus("workspace", 1);
  }

  private cycleHost(direction: 1 | -1): void {
    const next = this.pending === undefined ? this.destination.neighbour(direction) : undefined;
    if (next !== undefined) this.selectHost(next);
  }

  private openHostPicker(): boolean {
    if (!this.host.isOpen() || this.pending !== undefined || this.picker.isOpen || this.host.pasteState() === "open") return false;
    this.focusOn("host");
    this.picker.open();
    return true;
  }

  /**
   * One chunk of a bracketed paste; false when it belongs to the path field. A paste can
   * never edit a field the operator is not typing in, and while a clone request is
   * pending it can never move that request's proof (#857 review).
   */
  takePaste(data: string): boolean {
    if (this.picker.isOpen) {
      this.picker.edit(data);
      return true;
    }
    if (isCloneSlot(this.focus) || this.focus === "mode" || typeof this.pending?.createWorkspace === "object") {
      this.feedClonePaste(data);
      return true;
    }
    return this.focus !== "workspace";
  }

  /** A Git paste is still open: it keeps every byte until its closing marker, whatever has focus. */
  get holdsPaste(): boolean {
    return this.clone.pasting;
  }

  /** The next chunk of that paste; `framed` is false when the framing was not a paste after all. */
  continuePaste(data: string, framed: boolean): void {
    if (framed) this.feedClonePaste(data);
    else this.clone.abandonPaste();
  }

  private feedClonePaste(data: string): void {
    const { focus } = this;
    const receiver = this.pending === undefined && this.host.ownsInput() && this.cloneSlotDrawn(focus) ? focus : undefined;
    if (this.clone.feedPaste(data, receiver, this.host.pasteState() === "idle") !== "malformed") return;
    this.host.setError(CLONE_WORKSPACE_INVALID_NOTICE);
    this.host.invalidate();
  }

  // --- Pointer. ---

  /** The targets of the last render. Each press below still re-proves the one it was given. */
  get pointerMap(): NewSessionPointerMap {
    return Object.freeze({ ...this.drawn, hostPicker: this.picker.displayed });
  }

  /** One press anywhere in the pane the captured render drew. */
  pressAt(shown: NewSessionPointerMap, column: number, row: number, cols: number, rows: number): boolean {
    return (this.hostPickerTakesPointer && this.picker.pressAt(shown.hostPicker, column, row, cols, rows))
      || this.pressCreateAt(shown.create, column, row, cols, rows)
      || this.pressHostAt(shown, column, row, cols, rows)
      || this.pressProviderAt(shown, column, row, cols, rows)
      || this.pressModeAt(shown, column, row, cols, rows)
      || shown.fields.some((field) => this.placeCaretAt(field, column, row, cols, rows));
  }

  scrollHostPickerAt(
    shown: NewSessionPointerMap, column: number, row: number, cols: number, rows: number, direction: 1 | -1,
  ): boolean {
    return this.hostPickerTakesPointer && this.picker.scrollAt(shown.hostPicker, column, row, cols, rows, direction);
  }

  private get hostPickerTakesPointer(): boolean {
    return this.host.ownsInput() && this.host.pasteState() !== "open";
  }

  /** The drawn value opens the Host list; the rest of its row only focuses it. */
  pressHostAt({ host: shown }: NewSessionPointerMap, column: number, row: number, cols: number, rows: number): boolean {
    if (!this.pressHits(shown, column, row, cols, rows) || shown.optionKey !== this.destination.listKey) return false;
    if (column >= shown.valueStart && column < shown.valueEnd) return this.openHostPicker();
    this.focusOn("host");
    this.host.invalidate();
    return true;
  }

  /** The drawn value cycles the provider; the rest of its row only focuses it. */
  pressProviderAt({ provider: shown }: NewSessionPointerMap, column: number, row: number, cols: number, rows: number): boolean {
    if (!this.pressHits(shown, column, row, cols, rows) || !this.provider.needsLine
      || shown.optionKey !== this.provider.listKey) return false;
    if (column >= shown.valueStart && column < shown.valueEnd) {
      this.cycleProvider(1);
      return true;
    }
    this.focusOn("provider");
    this.host.invalidate();
    return true;
  }

  /** The Workspace selector cycles only from its written value, and only while it is still the drawn one. */
  pressModeAt({ mode: shown }: NewSessionPointerMap, column: number, row: number, cols: number, rows: number): boolean {
    const live = this.drawn.mode;
    if (live === undefined || live.cols !== cols || live.rows !== rows || live.row !== row
      || !this.pressHits(shown, column, row, cols, rows) || shown.hostKey !== this.destination.key
      || shown.optionKey !== this.modeKey || !this.modeDrawn) return false;
    if (!this.clone.pasting && this.host.pasteState() !== "idle") return false;
    if (column >= shown.valueStart && column < shown.valueEnd) {
      this.cycleMode(1);
      this.focusOn(this.mode === "clone" ? "cloneUrl" : "workspace");
    } else {
      this.focusOn("mode");
    }
    this.host.invalidate();
    return true;
  }

  /** A press on the drawn button creates once; anywhere else on its row does nothing. */
  private pressCreateAt(shown: DrawnButton | undefined, column: number, row: number, cols: number, rows: number): boolean {
    if (!this.pressHits(shown, column, row, cols, rows) || this.host.pasteState() === "open"
      || column < shown.valueStart || column >= shown.valueEnd) return false;
    this.focusOn("create");
    this.create();
    this.host.invalidate();
    return true;
  }

  /** The press lands on this drawn row of the form that is still open, uncovered, and editable. */
  private pressHits<T extends DrawnButton>(
    shown: T | undefined, column: number, row: number, cols: number, rows: number,
  ): shown is T {
    return shown !== undefined && this.host.ownsInput() && !this.picker.isOpen && this.pending === undefined
      && validHitGeometry(column, row, cols, rows) && shown.cols === cols && shown.rows === rows && shown.row === row
      && shown.formGeneration === this.host.fieldGeneration();
  }

  /**
   * Places the native caret for a press on a field's drawn text (#714), and hands that
   * field the form's focus exactly as Tab would. Refused unless that very field instance
   * last rendered this exact frame.
   */
  private placeCaretAt(shown: DrawnNewSessionField, column: number, row: number, cols: number, rows: number): boolean {
    const { slot } = shown;
    const field = slot === "workspace" ? this.host.field() : this.clone.field(slot);
    if (!this.host.ownsInput() || this.picker.isOpen || this.pending !== undefined || this.host.pasteState() !== "idle"
      || !validHitGeometry(column, row, cols, rows) || shown.cols !== cols || shown.rows !== rows
      || shown.formGeneration !== this.host.fieldGeneration()
      || field === undefined || field !== shown.field || field.mouseFrameKey?.() !== shown.frameKey
      || (slot !== "workspace" && !this.cloneSlotDrawn(slot))) return false;
    const result = routeNativeTextFieldMouse(field, hostCaretEvent("editor", column, row, cols, rows), shown.region);
    if (!nativeMouseHandled(result)) return false;
    this.focusOn(slot);
    this.host.invalidate();
    return true;
  }

  // --- Submitting. ---

  /**
   * The Create session button, the only thing here that creates. Nothing is sent unless
   * the form is complete and valid, its Host and provider still offer it, and, for any
   * remote or creating request, the writer reported this exact form as written.
   */
  private create(data?: string): void {
    if (!this.host.isOpen() || this.pending !== undefined || this.unseen.has("create")) return;
    const { destination, provider } = this;
    this.keepPath();
    const workspace = this.draft;
    const unavailable = provider.refuse()
      ?? (provider.current?.backend === "pi" && this.mode === "clone" && destination.remoteId !== undefined
        && destination.clonesWorkspaces && !destination.clonesOverPi ? provider.noPiNotice : undefined);
    if (unavailable !== undefined) {
      this.refuse(unavailable);
      this.host.invalidate();
      return;
    }
    const chosen = provider.current;
    if (chosen === undefined) return; // refused above
    const unsupported = this.unsupportedModeNotice();
    if (unsupported !== undefined) return this.refuse(unsupported);
    let creation: true | WorkspaceClone | undefined = this.mode === "directory" ? true : undefined;
    if (this.mode === "clone") {
      const { url, branch } = this.clone.text();
      creation = parseCloneText(url, branch);
      // Both drafts survive for the operator to correct; the intent is never downgraded.
      if (creation === undefined) return this.refuse(CLONE_WORKSPACE_INVALID_NOTICE);
    }
    if (!workspace) {
      this.focusOn("workspace");
      return this.refuse("Workspace is required");
    }
    if (sanitizeCellText(workspace) !== workspace || countCodePoints(workspace) > PATH_MAX_CODEPOINTS) {
      this.draft = this.host.field()?.getValue() ?? "";
      this.focusOn("workspace");
      return this.refuse(`Path exceeds ${PATH_MAX_CODEPOINTS} characters or contains unsafe text`);
    }

    // Remote paths are passed verbatim. Only the selected owner resolves them.
    let owner: { readonly hostId: string; readonly hostRunId: string } | undefined;
    if (destination.remoteId !== undefined) {
      const { connected, hostId, hostRunId } = destination.current;
      if (!connected) return this.refuse(CREATE_ON_PEER_TARGET_CHANGED_NOTICE);
      if (!hostRunId) return this.refuse(CREATE_ON_PEER_NO_RUN_NOTICE);
      owner = { hostId, hostRunId };
    }
    let receipt: { readonly formGeneration: number; readonly renderToken: number } | undefined;
    if (owner !== undefined || this.needsReceipt) {
      const drawn = this.frame;
      const unproved = this.receiptProblem(drawn, workspace, owner, creation);
      if (drawn === undefined || unproved !== undefined) return this.refuse(unproved ?? CREATE_ON_PEER_UNWRITTEN_NOTICE);
      receipt = { formGeneration: drawn.formGeneration, renderToken: drawn.token };
    }

    const requestId = this.host.nextRequestId();
    const intent = creation === undefined ? {} : { createWorkspace: creation };
    const native = chosen.backend === "pi" ? undefined : chosen.backend;
    // Recorded before it is emitted, so a reply inside that emit finds it.
    this.pending = {
      requestId, ...intent,
      ...(owner === undefined ? {} : { peer: { ...owner, ...(native === undefined ? {} : { backend: native }) } }),
    };
    this.host.setError(undefined);
    provider.clearNotice();
    const key = data === undefined ? undefined : parseKey(data) as KeyId | undefined;
    this.host.claimSubmit(key === undefined ? undefined : (candidate) => matchesKey(candidate, key));
    if (owner !== undefined && receipt !== undefined) {
      const sent = { requestId, ...owner, ...receipt, workspace };
      this.host.emit(native === undefined
        ? { type: "create-on-peer", ...sent, ...intent }
        : { type: "create-native-on-peer", ...sent, backend: native, targetId: chosen.targetId ?? "", ...intent });
      return;
    }
    this.host.emit({
      type: "create", requestId, workspace,
      ...(native === undefined ? {} : {
        backend: native, ...(chosen.targetId === undefined ? {} : { nativeCliTarget: chosen.targetId }),
      }),
      ...(creation === undefined ? {} : { ...intent, ...receipt }),
    });
  }

  /** The native field is one-shot after a submit, so every refusal reopens it on the same text. */
  private refuse(notice: string): void {
    this.host.setError(notice);
    this.openPathField();
  }

  /** Every remote request needs the written form, and so does a local one that is not an ordinary create. */
  private get needsReceipt(): boolean {
    return this.destination.remoteId !== undefined || this.mode === "directory" || this.cloneWasSelected
      || this.provider.changedItself;
  }

  /** Why this drawn form does not authorize the request, most helpful reason first. */
  private receiptProblem(
    drawn: DrawnForm | undefined,
    workspace: string,
    owner: { readonly hostId: string; readonly hostRunId: string } | undefined,
    creation: true | WorkspaceClone | undefined,
  ): string | undefined {
    if (drawn === undefined) return CREATE_ON_PEER_UNWRITTEN_NOTICE;
    const clone = typeof creation === "object" ? creation : undefined;
    const pi = this.provider.current?.backend === "pi";
    if (creation === true && drawn.createsDirectory === undefined) return CREATE_WORKSPACE_NOT_DRAWN_NOTICE;
    if (clone !== undefined && !(drawn.clone?.urlDrawn && drawn.clone.branchDrawn)) return CLONE_WORKSPACE_NOT_DRAWN_NOTICE;
    if (owner !== undefined && !pi && drawn.providerKey === undefined) return NATIVE_PROVIDER_NOT_DRAWN_NOTICE;
    const providerMatches = drawn.providerKey === undefined ? pi : drawn.providerKey === this.provider.key;
    const intentMatches = clone !== undefined
      ? drawn.clone !== undefined && drawnCloneIs(drawn.clone, clone)
      : drawn.clone === undefined && (drawn.createsDirectory === true) === (creation === true);
    const ownerMatches = owner === undefined ? drawn.hostKind === "local"
      : drawn.hostKind === "remote" && drawn.hostId === owner.hostId && drawn.hostRunId === owner.hostRunId;
    return drawn.written && drawn.formGeneration === this.host.fieldGeneration() && drawn.workspace === workspace
      && ownerMatches && providerMatches && intentMatches ? undefined : CREATE_ON_PEER_UNWRITTEN_NOTICE;
  }

  // --- The outstanding request. ---

  /** A submitted request has not been settled yet. */
  get creating(): boolean {
    return this.pending !== undefined;
  }

  /** A newer backend selection takes the request's claim on the form, not the launch itself. */
  supersedeRequest(): void {
    if (this.pending === undefined) return;
    this.pending = undefined;
    if (!this.host.isOpen()) return;
    this.keepPath();
    this.openPathField();
  }

  /** The session started. A late reply changes nothing. */
  complete(requestId: number, id: string): void {
    if (this.pending?.requestId !== requestId) return;
    this.abandon();
    this.host.transition({ to: "created", id });
  }

  /**
   * The OWNER reported the session started. Nothing local is created, and the returned
   * run must be the submitted one.
   */
  completeOnPeer(requestId: number, facts: { readonly hostRunId: string; readonly rowId: string }): void {
    const target = this.pending?.requestId === requestId ? this.pending.peer : undefined;
    if (target === undefined) return;
    if (facts.hostRunId !== target.hostRunId) {
      this.fail(requestId, CREATE_ON_PEER_OTHER_RUN_NOTICE);
      return;
    }
    this.abandon();
    this.host.transition({ to: "created-on-peer", hostId: target.hostId, hostRunId: facts.hostRunId, rowId: facts.rowId });
  }

  /** Shows a bounded error and keeps the draft, only while this request still owns the form. */
  fail(requestId: number, message: string): void {
    if (this.pending?.requestId !== requestId) return;
    this.pending = undefined;
    this.host.setError(sanitizeBounded(message, ERROR_TEXT_MAX_CODEPOINTS));
    if (!this.host.isOpen()) return;
    this.keepPath();
    // Retire the submitted generation before the replacement field takes its own.
    this.host.disposeField();
    this.openPathField();
  }

  /**
   * The caller's last-instant proof for one frozen remote submission: this EXACT request
   * still owns this form, whose destination, owner run, path, generation, and creation
   * intent are still the submitted ones. Nothing is re-derived from a later row or label.
   */
  remoteStillCurrent(submission: RemoteCreateSubmission): boolean {
    const { current, remoteId } = this.destination;
    return this.pending?.peer !== undefined && this.stillCurrent(submission)
      // A pending clone over Pi also owns the lane proof (#857 review).
      && !(typeof this.pending.createWorkspace === "object" && this.pending.peer.backend === undefined
        && !this.destination.clonesOverPi)
      && remoteId === submission.hostId && current.connected && current.hostRunId === submission.hostRunId;
  }

  /** The same proof for one LOCAL submission that carried a creation choice (#493). */
  localStillCurrent(submission: LocalCreateSubmission): boolean {
    return this.pending !== undefined && this.pending.peer === undefined && this.destination.remoteId === undefined
      && this.stillCurrent(submission);
  }

  private stillCurrent(submission: LocalCreateSubmission): boolean {
    return this.host.ownsInput() && this.pending?.requestId === submission.requestId
      && this.intentStillCurrent(submission.createWorkspace)
      && this.host.fieldGeneration() === submission.formGeneration
      && this.draft === submission.workspace && this.host.field()?.getValue() === submission.workspace;
  }

  /**
   * The pending request, the supplied intent, and the form's CURRENT selector all agree,
   * and the Host still supports it. The supplied value goes through the strict parser
   * first: an explicit empty branch or an extra key is not the issued request.
   */
  private intentStillCurrent(submitted: WorkspaceCreation | undefined): boolean {
    let intent: true | WorkspaceClone | undefined;
    try {
      intent = parseWorkspaceCreation(submitted);
    } catch {
      return false;
    }
    const pending = this.pending?.createWorkspace;
    if (intent === undefined) return pending === undefined && this.mode === "existing";
    if (intent === true) return pending === true && this.mode === "directory" && this.destination.createsWorkspaces;
    // The written frame authorized dispatch. A pending status can displace a row, so
    // the drafts and the capability are re-checked independently of layout.
    if (typeof pending !== "object" || pending.clone.url !== intent.clone.url || pending.clone.branch !== intent.clone.branch
      || this.mode !== "clone" || !this.destination.clonesWorkspaces) return false;
    const { url, branch } = this.clone.text();
    return url === intent.clone.url && branch === (intent.clone.branch ?? "");
  }

  // --- The drawn form and its receipt. ---

  /**
   * The form last drawn completely. Main captures this beside the composed frame and
   * keeps it only while the writer reports THAT frame written. An ordinary local form
   * has none and needs no receipt.
   */
  captureFrame(): SidebarCreateFormPresentation | undefined {
    const { frame } = this;
    if (frame === undefined) return undefined;
    const { clone } = frame;
    const createWorkspace: WorkspaceCreation | undefined = clone === undefined ? frame.createsDirectory
      : clone.urlDrawn && clone.branchDrawn ? parseCloneText(clone.url, clone.branch) : undefined;
    return Object.freeze({
      formGeneration: frame.formGeneration,
      renderToken: frame.token,
      hostKind: frame.hostKind,
      hostId: frame.hostId,
      hostRunId: frame.hostRunId,
      workspace: frame.workspace,
      providerKey: frame.providerKey,
      ...(createWorkspace === undefined ? {} : { createWorkspace }),
      cols: frame.cols,
      rows: frame.rows,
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

  /**
   * The drawn form is no longer on screen: covered, resized, or dismissed. With no
   * complete render behind them both Git rows count as hidden until the next one.
   */
  forgetFrame(): void {
    this.coverFrame();
    this.picker.forgetDrawn();
    this.clone.hide();
  }

  /** The Host list covers the form: none of it stays a pointer or submit target. */
  private coverFrame(): void {
    this.frame = undefined;
    this.drawn = NOTHING_DRAWN;
  }

  /**
   * An identical redraw keeps the frame and the receipt it earned. Any change of
   * generation, Host, run, path, provider, creation choice, or geometry is a new frame
   * that starts unwritten. Only what THIS render put on screen is named: a line it
   * suppressed can never authorize the choice it would have shown.
   */
  private drew(
    workspace: string, cols: number, rows: number,
    shown: { readonly provider: boolean; readonly mode: boolean; readonly cloneRows: Readonly<Record<CloneSlot, boolean>> | undefined },
  ): void {
    if (!this.needsReceipt) {
      this.frame = undefined;
      return;
    }
    const { destination } = this;
    const hostId = destination.remoteId;
    const { hostRunId } = destination.current;
    const { url, branch } = this.clone.text();
    const described = {
      formGeneration: this.host.fieldGeneration(),
      hostKind: hostId === undefined ? "local" as const : "remote" as const,
      hostId: hostId ?? "",
      hostRunId,
      workspace,
      providerKey: shown.provider ? this.provider.key : undefined,
      createsDirectory: shown.mode ? this.mode === "directory" : undefined,
      clone: shown.cloneRows === undefined ? undefined : Object.freeze({
        url, branch, urlDrawn: shown.cloneRows.cloneUrl, branchDrawn: shown.cloneRows.cloneBranch,
      }),
      cols,
      rows,
    };
    const identity = JSON.stringify([described, destination.createsWorkspaces, destination.clonesWorkspaces]);
    if (this.frame?.identity === identity) return;
    this.frame = { ...described, token: this.nextFrameToken++, identity, written: false };
  }

  // --- Drawing. ---

  render(cols: number, rows: number): PaneFrame {
    if (this.picker.isOpen) {
      this.coverFrame();
      return this.picker.render(cols, rows, (role) => this.host.paint(role)) ?? this.renderTooSmall(cols, rows);
    }
    const field = this.host.isOpen() ? this.host.field() : undefined;
    return (field === undefined ? undefined : this.renderForm(field, cols, rows)) ?? this.renderTooSmall(cols, rows);
  }

  private renderTooSmall(cols: number, rows: number): PaneFrame {
    this.unshowable();
    return this.host.renderTooSmall(cols, rows);
  }

  private footerHints(cols: number, rows: number): string[] | undefined {
    const { focus, tabAdvances } = this;
    const { submit, cancel, complete } = this.host.hints();
    const cycles = focus === "host" || focus === "provider" || focus === "mode";
    const key = (name: string) => name === "escape" ? "Esc" : name.charAt(0).toUpperCase() + name.slice(1);
    const use = [
      ...(focus === "create" ? ["Enter create"] : focus === "host" ? ["Enter list"] : []),
      ...(cycles ? ["←/→ change"] : []),
    ];
    const narrow = cols < 60 && rows < 16;
    let hints: string[];
    if (cycles || focus === "create") {
      hints = narrow ? [...use, "Tab next", "Esc back"] : [...use, "Tab next", "Shift+Tab previous", "Esc back"];
    } else {
      const forward = tabAdvances ? "Tab next" : complete === "unbound" ? undefined : `${key(complete)} complete`;
      const actions = [`${key(submit)} next`, `${key(cancel)} cancel`];
      hints = narrow ? [tabAdvances ? "Tab/⇧Tab" : forward ?? "Shift+Tab previous", ...actions]
        // With submit bound to Tab both say the same thing.
        : [...(forward === undefined || actions.includes(forward) ? [] : [forward]), "Shift+Tab previous", ...actions];
    }
    return wrapHintLines(narrow ? hints : [" " + hints[0], ...hints.slice(1)], cols, " · ");
  }

  /**
   * The request or error under the form. A clone's failure carries advice that one
   * truncated row could hide, so a clone wraps every error and its rows are charged
   * before any control is drawn (#857 review). Other forms wrap only a notice about the
   * provider, and only where that pushes no selector out.
   */
  private statusRows(cols: number, available: number): readonly string[] {
    if (this.pending !== undefined) return [` Starting (request ${this.pending.requestId}) `];
    const slotError = this.host.error();
    const { notice } = this.provider;
    const error = notice === undefined ? slotError : [slotError, notice].filter((text) => text !== undefined).join("; ");
    if (error === undefined) return [];
    const clone = this.mode === "clone";
    const wrapped = clone || notice !== undefined || this.provider.isRefusal(error)
      ? wrapHintLines([`! ${error}`], cols) : undefined;
    return wrapped !== undefined && (clone
      || available - wrapped.length >= 6 + Number(this.provider.needsLine) + Number(this.modeShown))
      ? wrapped : [` ! ${error} `];
  }

  /** The whole form, or undefined when this pane cannot show the path, its button, and the keys. */
  private renderForm(field: SessionHostTextField, cols: number, rows: number): PaneFrame | undefined {
    const { clone, destination, provider } = this;
    const paint = (role: SidebarThemeRole) => this.host.paint(role);
    const header = " New session ";
    const footerLines = this.footerHints(cols, rows);
    const fieldNotice = this.host.fieldNotice();
    const noticeLines = fieldNotice === undefined ? [] : wrapHintLines([`! ${fieldNotice}`], cols);
    if (footerLines === undefined || noticeLines === undefined || visibleWidth(header) > cols) return undefined;
    // Only a COMPLETE render may leave a pointer map behind.
    this.drawn = NOTHING_DRAWN;
    const statusRows = this.statusRows(cols, rows - footerLines.length - noticeLines.length);
    const cloning = this.mode === "clone";
    // Reserve a visible path, status and footer before offering optional controls: the
    // title, Host, three rows for the path editor, and Create session. Share adjacent
    // rules between text fields. On short panes drop whitespace first, then omit the two
    // extra rules before dropping an input.
    const room = rows - footerLines.length - noticeLines.length - statusRows.length - 6;
    const showProvider = provider.needsLine && room >= 1;
    const showMode = this.modeShown && room > Number(showProvider);
    const spare = room - Number(showProvider) - Number(showMode);
    this.markSeen("provider", showProvider);
    this.markSeen("mode", showMode);
    const left = Math.min(cols - 1, cols >= 60 ? 17 : 14);
    const width = cols - left;
    const cloneMinimum = cloning && showMode && width >= CLONE_MIN_VALUE_WIDTH ? Math.min(2, spare) : 0;
    const fieldRows = 3 + spare - cloneMinimum;
    if (fieldRows < 1) return undefined;
    const fieldFrame = field.render(width, fieldRows);
    if (!fieldFrame.cursor.visible || fieldFrame.lines.length === 0) return undefined;

    // Measure both drafts before spending any free rows on rules or padding.
    const freeRows = 3 + spare - fieldFrame.lines.length;
    const measured = cloneMinimum ? clone.measure(width, freeRows) : [];
    const extraRows = freeRows - measured.reduce((sum, item) => sum + item.body.length, 0);
    const rules = cloning && extraRows >= 2;
    const spacing = rows >= 16 && extraRows >= (cloning ? 4 : 2);
    const lines = [wrapRow(header, cols, paint("header"))];
    const label = (name: string, focused: boolean) => ((focused ? "> " : "  ") + name).padEnd(left);
    const rule = (highlight: boolean) => wrapRow(" ".repeat(left) + "─".repeat(width), cols,
      paint(highlight ? "accent" : "hint"));
    const formGeneration = this.host.fieldGeneration();
    const drawSelector = (name: string, value: string, focused: boolean, optionKey: string): DrawnSelector => {
      const size = Math.min(width, Math.max(30, visibleWidth(value) + 4));
      const shown = size >= 5 ? `[ ${truncateToWidth(value, size - 4, "...", true)} ]` : value;
      const row = lines.length;
      lines.push(wrapRow(label(name, focused) + shown, cols, focused ? paint("accent") : undefined));
      return { cols, rows, row, valueStart: left, valueEnd: left + size, optionKey, formGeneration };
    };
    if (spacing) lines.push("");
    const host = drawSelector("Host", destination.current.label, this.focus === "host", destination.listKey);
    const providerLine = showProvider
      ? drawSelector("Provider", provider.label, this.focus === "provider", provider.listKey) : undefined;
    const value = WORKSPACE_MODES[this.mode];
    const mode = showMode ? {
      ...drawSelector("Workspace", this.unsupportedModeNotice() === undefined ? value : `${value} (unsupported here)`,
        this.focus === "mode", this.modeKey),
      hostKey: destination.key,
    } : undefined;
    if (spacing) lines.push("");

    const fields: DrawnNewSessionField[] = [];
    let cloneCursor: { column: number; row: number } | undefined;
    let cloneRows: Readonly<Record<CloneSlot, boolean>> | undefined;
    if (cloning) {
      const git = clone.draw(measured, {
        cols, rows, left, top: lines.length,
        budget: freeRows - (spacing ? 2 : 0) - (rules ? 2 : 0),
        reserveBranchRow: cloneMinimum === 2,
        focus: isCloneSlot(this.focus) ? this.focus : undefined,
        label,
        rule: rules ? rule : undefined,
        placeholderSgr: paint("hint"),
      });
      lines.push(...git.lines);
      fields.push(...git.targets.map((target) => Object.freeze({ ...target, formGeneration })));
      cloneCursor = git.cursor;
      if (showMode) cloneRows = git.whole;
    } else {
      clone.assumeShown();
    }
    if (isCloneSlot(this.focus) && !this.cloneSlotDrawn(this.focus)) this.focusOn("workspace");

    const typing = this.focus === "workspace";
    const prefix = label(cloning ? "Destination" : "Path", typing);
    const top = lines.length;
    const pathRows = labeledFieldRows(fieldFrame, Math.min(fieldRows, fieldFrame.lines.length), prefix, left, cols);
    if (pathRows === undefined) return undefined;
    if (fieldFrame.contentRow === 1) {
      // Preserve the native editor's scroll indicators and completion list.
      const border = "─".repeat(width);
      const bottom = fieldFrame.lines.indexOf(border, 2);
      if (fieldFrame.lines[0] === border) pathRows[0] = rule(typing || (rules && this.focus === "cloneBranch"));
      if (bottom >= 0 && bottom < pathRows.length) pathRows[bottom] = rule(typing);
    }
    lines.push(...pathRows);
    const path = drawnTextField(field, fieldFrame, prefix, left, top, pathRows.length, cols, rows);
    if (path !== undefined) fields.push(Object.freeze({ ...path, slot: "workspace", formGeneration }));
    const start = Math.min(left, Math.max(2, cols - CREATE_BUTTON.length));
    const create: DrawnButton = {
      cols, rows, row: lines.length, valueStart: start, valueEnd: Math.min(cols, start + CREATE_BUTTON.length), formGeneration,
    };
    lines.push(wrapRow((this.focus === "create" ? "> " : "  ").padEnd(start) + CREATE_BUTTON, cols,
      this.focus === "create" ? paint("accent") : undefined));
    this.markSeen("create", true);
    for (const status of statusRows) lines.push(wrapRow(status, cols));
    for (const noticeLine of noticeLines) lines.push(wrapRow(noticeLine, cols));
    lines.push(...blankLines(Math.max(0, rows - lines.length - footerLines.length)));
    for (const footerLine of footerLines) lines.push(wrapRow(footerLine, cols, paint("hint")));

    this.drawn = Object.freeze({ host, provider: providerLine, mode, create, fields: Object.freeze(fields) });
    this.drew(field.getValue(), cols, rows, { provider: showProvider, mode: showMode, cloneRows });

    const control = this.focus === "host" ? host : this.focus === "create" ? create
      : this.focus === "provider" ? providerLine : this.focus === "mode" ? mode : undefined;
    return {
      lines,
      cursor: control !== undefined ? { column: Math.min(control.valueStart + 1, cols - 1), row: control.row }
        : cloneCursor ?? { column: Math.min(left + fieldFrame.cursor.column, cols - 1), row: top + fieldFrame.cursor.row },
    };
  }

  /** A control this render has no room for gives up the keyboard. */
  private markSeen(control: "provider" | "mode" | "create", seen: boolean): void {
    if (seen) {
      this.unseen.delete(control);
      return;
    }
    this.unseen.add(control);
    if (this.focus === control) this.focus = "workspace";
  }
}

/**
 * Everything one observation says about the native providers of a destination. It is only
 * compared with itself across consecutive snapshots, never interpreted.
 */
function nativeScopeOf(host: PeerUiHost | undefined): string | undefined {
  return host === undefined ? undefined : JSON.stringify([
    host.state,
    host.roster?.state ?? null,
    host.roster?.hostRunId ?? null,
    host.fingerprint,
    host.nativeCli?.supported ?? null,
    host.nativeCli?.availability ?? null,
    (host.nativeCli?.targets ?? []).map((target) => [target.backend, target.id, target.label]),
    host.createSupported ?? null,
  ]);
}
