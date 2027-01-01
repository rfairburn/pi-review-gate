/**
 * The one owner of feature-frame receipts: which drawn dialog, form, or picker
 * the operator's terminal actually showed, and so which one a confirming action
 * may still name.
 *
 * Nine features have a receipt. Each follows the same life: the Sidebar's drawn
 * presentation becomes the candidate of one composition, an identical repaint
 * keeps the candidate, anything else starts unsettled and demands an actual
 * write, the writer's answer settles it, and it ends by being consumed once or
 * revoked. Resizes, editor handoffs, and layout changes advance the epochs a
 * candidate was drawn in, so returning to the same size revives nothing.
 *
 * A receipt proves rendering and nothing more. Main still composes and submits
 * the frame, and the domain that acts on a proof still decides whether its
 * target, controller, and owner allow the action.
 *
 * `facts()` and `screen()` are read live at each decision, because a Sidebar call
 * can synchronously re-enter Main and this owner.
 */
import type { HostLayout, HostPaneRect } from "./compositor";
import type { SessionHostFrameDisposition } from "./frame-writer";
import { formSlotRect, samePaneGeometry } from "./mouse-presentation";
import type { PeerConsentPresentation, PeerStorageRepairPresentation } from "./peer-ui-protocol";
import type {
  SidebarController,
  SidebarCreateFormPresentation,
  SidebarEditFormPresentation,
  SidebarPeerOptInPresentation,
  SidebarReviewSettingsPresentation,
  SidebarSavedPickerPresentation,
} from "./sidebar";
import { isWorkspaceClone } from "./workspace-creation";

/** The drawn presentations, their currency, and their settlement; never the Sidebar's drafts. */
export type FeatureFrameSidebar = Pick<SidebarController,
  | "focus"
  | "visible"
  | "peerConsentConfirmationActive"
  | "capturePeerConsentPresentation"
  | "isPeerConsentRenderCurrent"
  | "settlePeerConsentRender"
  | "invalidatePeerConsentDisplay"
  | "peerRepairConfirmationActive"
  | "capturePeerRepairPresentation"
  | "isPeerRepairRenderCurrent"
  | "settlePeerRepairRender"
  | "invalidatePeerRepairDisplay"
  | "capturePeerOptInPresentation"
  | "isPeerOptInRenderCurrent"
  | "settlePeerOptInRender"
  | "invalidatePeerOptInDisplay"
  | "remoteCloseConfirmationActive"
  | "captureRemoteCloseConfirmationPresentation"
  | "isRemoteCloseConfirmationRenderCurrent"
  | "settleRemoteCloseConfirmationRender"
  | "invalidateRemoteCloseConfirmationDisplay"
  | "captureCreateFormPresentation"
  | "isCreateFormRenderCurrent"
  | "settleCreateFormRender"
  | "invalidateCreateFormPresentation"
  | "captureEditFormPresentation"
  | "isEditFormRenderCurrent"
  | "settleEditFormRender"
  | "invalidateEditFormPresentation"
  | "captureReviewSettingsPresentation"
  | "isReviewSettingsRenderCurrent"
  | "settleReviewSettingsRender"
  | "invalidateReviewSettingsPresentation"
  | "captureSavedPickerPresentation"
  | "isSavedPickerRenderCurrent"
  | "settleSavedPickerRender"
  | "savedRemoteContext"
  | "savedDeleteConfirmationActive"
  | "savedDeleteConfirmationRenderTokenNumber"
  | "isSavedDeleteConfirmationRenderCurrent"
  | "settleSavedDeleteConfirmationRender"
  | "invalidateSavedDeleteConfirmationDisplay"
>;

interface ScreenSize {
  readonly cols: number;
  readonly rows: number;
}

export interface FeatureFrameFacts {
  /** "suspended" while an external editor has the terminal; "stopped" from shutdown on. */
  readonly phase: "active" | "suspended" | "stopped";
  readonly terminalStarted: boolean;
  readonly sidebar: FeatureFrameSidebar | undefined;
}

export interface FeatureFramePorts {
  facts(): FeatureFrameFacts;
  /** The outer terminal's size right now, or undefined without a terminal. */
  screen(): ScreenSize | undefined;
  /** The layout the current Sidebar state asks for at that outer size. */
  layoutAt(cols: number, rows: number): HostLayout;
  /** The owner Delete target currently prepared for the open remote dialog. */
  preparedDelete(): RemoteDeleteTarget | undefined;
  /** Identical bytes would prove nothing: the next frame has to be written whole. */
  requireWrite(): void;
}

/**
 * The owner entry one remote Saved Delete dialog is about. Each preparation is a
 * new object, and its identity is what distinguishes two dialogs for one entry.
 */
export interface RemoteDeleteTarget {
  readonly pickerId: number;
  readonly revision: number;
  readonly hostId: string;
  readonly hostRunId: string;
  readonly catalogId: string;
  readonly resultId: string;
  readonly entryId: string;
}

export interface RemoteCloseTarget {
  readonly hostId: string;
  readonly hostRunId: string;
  readonly rowId: string;
}

/**
 * Where a New, Edit, or Review-settings form was drawn. The pane is deliberately
 * separate from the terminal: it is the form rect of a wide layout or the overlay
 * of a narrow one, never the outer size.
 */
export interface FormGeometry {
  readonly terminalCols: number;
  readonly terminalRows: number;
  readonly paneCols: number;
  readonly paneRows: number;
  readonly epoch: number;
}

/** Where a remote Saved picker or Delete dialog was drawn, including its exact position. */
export interface SavedGeometry {
  readonly terminalCols: number;
  readonly terminalRows: number;
  readonly pane: HostPaneRect;
  readonly epoch: number;
}

export type PeerConsentProof = Readonly<PeerConsentPresentation & ScreenSize>;
export type PeerRepairProof = Readonly<PeerStorageRepairPresentation & ScreenSize>;
type PeerOptInProof = Readonly<SidebarPeerOptInPresentation & ScreenSize>;

export interface RemoteCloseProof extends ScreenSize {
  readonly target: RemoteCloseTarget;
  /** Bounded display title of the frozen target. Never part of its identity on the wire. */
  readonly title: string;
  readonly generation: number;
  readonly renderToken: number;
}

interface FormProof<P> {
  readonly drawn: P;
  readonly geometry: FormGeometry;
}
export type CreateFormProof = FormProof<SidebarCreateFormPresentation>;
export type EditFormProof = FormProof<SidebarEditFormPresentation>;

export interface SavedPickerProof {
  readonly drawn: SidebarSavedPickerPresentation;
  readonly geometry: SavedGeometry;
}

export interface RemoteDeleteProof {
  readonly target: RemoteDeleteTarget;
  readonly geometry: SavedGeometry;
}

/** What one New submission says it saw. Anything the form did not draw refuses it. */
export type CreateFormClaim = {
  readonly renderToken: number | undefined;
  readonly formGeneration: number | undefined;
  readonly workspace: string;
  /** `pi`, or `native:<target id>`; a form without a Provider line counts as `pi`. */
  readonly providerKey: string;
  readonly createWorkspace: SidebarCreateFormPresentation["createWorkspace"];
} & (
  | { readonly hostKind: "local" }
  | { readonly hostKind: "remote"; readonly hostId: string; readonly hostRunId: string }
);

type WithoutPane<T> = T extends unknown ? Omit<T, "cols" | "rows"> : never;
/** What one remote Edit submission says it saw. */
export type EditFormClaim = WithoutPane<SidebarEditFormPresentation>;

/** What one remote Saved Resume or Delete-prepare says it saw. */
export interface SavedPickerClaim extends RemoteDeleteTarget {
  readonly renderToken: number;
  /** The entry may only be prepared for deletion from a frame that offered it. */
  readonly needsDelete: boolean;
}

/** The domain's own last check: it runs after the render proof and before consumption. */
type Admit = () => boolean;

/** One composition's features, as the Sidebar drew them. */
export interface DrawnFeatures {
  /** Makes them the current candidates. Submit the composed frame right after. */
  offer(): {
    /** The writer's answer for exactly this frame. */
    settle(disposition: SessionHostFrameDisposition): void;
  };
}

export interface FeatureFrameOwner {
  /** Reads what the Sidebar just drew; call it between rendering and composing. */
  capture(sidebar: FeatureFrameSidebar, layout: HostLayout): DrawnFeatures;

  // --- Events that end receipts. ---

  /** The layout was recomputed; a moved form slot retires all remote Saved geometry. */
  layoutChanged(next: HostLayout): void;
  /** The terminal reflowed, even if it returns to the same size. */
  reflow(): void;
  /** The terminal is being handed to another program. */
  suspend(): void;
  /** The sidebar was shown or hidden. */
  visibilityChanged(): void;
  /** The Sidebar changed on its own. */
  sidebarInvalidated(): void;
  /** Pairing or repair state changed: drops a dialog that no longer matches it. */
  peerStateChanged(): void;
  /** A Saved list, query, or dialog is being replaced. */
  revokeSavedDelete(): void;
  /** Drops the remote Close dialog. */
  revokeRemoteClose(): void;
  /** Drops the remote Close dialog if its target is gone; true when it did. */
  revokeRemoteCloseIf(isGone: (target: RemoteCloseTarget) => boolean): boolean;
  /** That remote Saved picker stopped owning the pane. */
  savedPickerDismissed(pickerId: number): void;
  /** Teardown: nothing drawn so far can authorize anything. */
  dispose(): void;

  // --- Proofs. ---

  /** The written pairing decision. It stays valid while drawn: the coordinator is one-shot. */
  provePeerConsent(claim: PeerConsentPresentation): PeerConsentProof | undefined;
  /** The written Saved-delete warning of a Local picker; it stays valid while drawn. */
  provesLocalSavedDelete(): boolean;

  consumePeerRepair(claim: PeerStorageRepairPresentation): PeerRepairProof | undefined;
  /** "none" when no dialog is drawn; a claim that fails revokes the dialog it missed. */
  consumeRemoteClose(
    claim: RemoteCloseTarget & { readonly generation: number; readonly renderToken: number },
  ): RemoteCloseProof | "none" | "stale";
  consumeCreateForm(claim: CreateFormClaim): CreateFormProof | undefined;
  /** "repeated" when this or a newer drawn Edit form was already submitted. */
  consumeEditForm(claim: EditFormClaim, admit: Admit): EditFormProof | "repeated" | "unproved";
  consumeSavedPicker(claim: SavedPickerClaim, admit: Admit): SavedPickerProof | undefined;
  consumeRemoteDelete(
    claim: { readonly renderToken: number; readonly target: RemoteDeleteTarget },
    admit: Admit,
  ): RemoteDeleteProof | undefined;

  // --- Re-proofs of consumed receipts, for work that has not been sent yet. ---

  /** The consumed Edit form is still drawn, in the same place. */
  editFormIsCurrent(proof: EditFormProof): boolean;
  /** Nothing moved since the form was written. Lifecycle stays the caller's check. */
  formGeometryIsCurrent(geometry: FormGeometry): boolean;
  /** Nothing moved since the picker or dialog was written. Lifecycle stays the caller's check. */
  savedGeometryIsCurrent(geometry: SavedGeometry): boolean;
}

/** Compares the creation method and both clone fields; equal intents rarely share identity. */
function sameCreation(a: unknown, b: unknown): boolean {
  if (isWorkspaceClone(a)) {
    return isWorkspaceClone(b) && a.clone.url === b.clone.url && a.clone.branch === b.clone.branch;
  }
  if (a === true) return b === true;
  return (a === undefined || a === false) && (b === undefined || b === false);
}

function sameRemoteCloseTarget(a: RemoteCloseTarget, b: RemoteCloseTarget): boolean {
  return a.hostId === b.hostId && a.hostRunId === b.hostRunId && a.rowId === b.rowId;
}

function sameScreen(a: ScreenSize, b: ScreenSize): boolean {
  return a.cols === b.cols && a.rows === b.rows;
}

/** Same outer size in the same epoch; the pane belongs to the drawn presentation. */
function sameTerminalEpoch(a: FormGeometry | SavedGeometry, b: FormGeometry | SavedGeometry): boolean {
  return a.terminalCols === b.terminalCols && a.terminalRows === b.terminalRows && a.epoch === b.epoch;
}

function sameDrawnCreateForm(a: SidebarCreateFormPresentation, b: SidebarCreateFormPresentation): boolean {
  return a.renderToken === b.renderToken
    && a.formGeneration === b.formGeneration
    && a.hostKind === b.hostKind
    && a.hostId === b.hostId
    && a.hostRunId === b.hostRunId
    && a.workspace === b.workspace
    && a.providerKey === b.providerKey
    && sameCreation(a.createWorkspace, b.createWorkspace)
    && a.cols === b.cols
    && a.rows === b.rows;
}

function drewClaimedCreateForm(drawn: SidebarCreateFormPresentation, claim: CreateFormClaim): boolean {
  return drawn.renderToken === claim.renderToken
    && drawn.formGeneration === claim.formGeneration
    && drawn.hostKind === claim.hostKind
    && (claim.hostKind === "local"
      || (drawn.hostId === claim.hostId && drawn.hostRunId === claim.hostRunId))
    && drawn.workspace === claim.workspace
    && (drawn.providerKey ?? "pi") === claim.providerKey
    && sameCreation(drawn.createWorkspace, claim.createWorkspace);
}

function drewClaimedEditForm(drawn: SidebarEditFormPresentation, claim: EditFormClaim): boolean {
  if (drawn.renderToken !== claim.renderToken || drawn.formGeneration !== claim.formGeneration
    || drawn.hostId !== claim.hostId || drawn.hostRunId !== claim.hostRunId || drawn.rowId !== claim.rowId
    || drawn.name !== claim.name) return false;
  return drawn.kind === "pi"
    ? claim.kind === "pi" && drawn.nativeSessionId === claim.nativeSessionId
      && drawn.nativeSessionEpoch === claim.nativeSessionEpoch
    : claim.kind === "codex" && drawn.backend === claim.backend
      && drawn.nativeNameSelection === claim.nativeNameSelection;
}

function drewClaimedEntry(drawn: SidebarSavedPickerPresentation, claim: SavedPickerClaim): boolean {
  return drawn.renderToken === claim.renderToken
    && drawn.pickerId === claim.pickerId
    && drawn.revision === claim.revision
    && drawn.hostId === claim.hostId
    && drawn.hostRunId === claim.hostRunId
    && drawn.catalogId === claim.catalogId
    && drawn.resultId === claim.resultId
    && drawn.drawn.some((row) => row.entryId === claim.entryId)
    && (!claim.needsDelete || drawn.deleteExposed);
}

interface ReceiptRules<P> {
  /** An identical repaint, which keeps what its first drawing earned. */
  same(shown: P, next: P): boolean;
  /** The Sidebar still draws it, in the place it was written. */
  isCurrent(proof: P): boolean;
  /** Tells the Sidebar that drew it. False when that Sidebar has moved on. */
  settle(sidebar: FeatureFrameSidebar, proof: P): boolean;
}

type Settle = (disposition: SessionHostFrameDisposition) => void;

interface Receipt<P extends object> {
  offer(sidebar: FeatureFrameSidebar, next: P | undefined): Settle;
  /** The current candidate matches, settled or not. */
  shows(names: (proof: P) => boolean): boolean;
  /** There is a candidate, but it is no longer what the Sidebar draws. */
  isStale(): boolean;
  /**
   * The settled, still-current proof a claim names. A failed claim changes
   * nothing by itself; `onStale` runs when only its currency failed.
   */
  prove(names: (proof: P) => boolean, onStale?: () => void): P | undefined;
  /** {@link prove}, then the domain's own check, then the receipt is spent. */
  consume(names: (proof: P) => boolean, admit?: Admit): P | undefined;
  revoke(): void;
}

function createReceipt<P extends object>(rules: ReceiptRules<P>, requireWrite: () => void): Receipt<P> {
  let shown: { readonly proof: Readonly<P>; settled: boolean } | undefined;

  function prove(names: (proof: P) => boolean, onStale?: () => void): P | undefined {
    const candidate = shown;
    if (candidate === undefined || !candidate.settled || !names(candidate.proof)) return undefined;
    if (rules.isCurrent(candidate.proof)) return candidate.proof;
    onStale?.();
    return undefined;
  }

  return {
    offer(sidebar, next) {
      if (next === undefined) {
        shown = undefined;
        return () => {};
      }
      let candidate = shown;
      if (candidate === undefined || !rules.same(candidate.proof, next)) {
        candidate = { proof: Object.freeze(next), settled: false };
        // Identical rendered text is not proof that THIS target, choice, or form
        // was written.
        requireWrite();
      }
      const offered = candidate;
      shown = offered;
      return (disposition) => {
        if (shown !== offered || !rules.isCurrent(offered.proof)) return;
        // "unchanged" only repeats what an earlier write of this candidate proved.
        if (disposition !== "written" && !(disposition === "unchanged" && offered.settled)) return;
        if (rules.settle(sidebar, offered.proof)) offered.settled = true;
      };
    },
    shows: (names) => shown !== undefined && names(shown.proof),
    isStale: () => shown !== undefined && !rules.isCurrent(shown.proof),
    prove,
    consume(names, admit) {
      const proof = prove(names);
      if (proof === undefined || admit?.() === false) return undefined;
      shown = undefined;
      return proof;
    },
    revoke: () => { shown = undefined; },
  };
}

/** One Saved-delete warning. Only a remote picker's warning carries a target and a place. */
interface SavedDeleteProof extends ScreenSize {
  readonly renderToken: number;
  readonly remote: RemoteDeleteProof | undefined;
}

export function createFeatureFrameOwner(ports: FeatureFramePorts): FeatureFrameOwner {
  const requireWrite = (): void => ports.requireWrite();
  // Advances when the terminal reflows or is handed over. Ordinary renders, roster
  // updates, and the pending repaint of a submitted form deliberately do not.
  let formEpoch = 0;
  // Also advances when the sidebar is shown or hidden and when the form slot moves.
  let savedEpoch = 0;
  let savedLayoutKey: string | undefined;
  /** The newest submitted Edit form. Its redraws never authorize another send. */
  let lastSubmittedEdit = 0;

  // --- Where a frame was drawn, and whether that is still where it would be. ---

  function screenIs(cols: number, rows: number): boolean {
    const screen = ports.screen();
    return screen !== undefined && screen.cols === cols && screen.rows === rows;
  }

  function formGeometryIsCurrent(geometry: FormGeometry): boolean {
    if (!screenIs(geometry.terminalCols, geometry.terminalRows) || geometry.epoch !== formEpoch) return false;
    const pane = formSlotRect(ports.layoutAt(geometry.terminalCols, geometry.terminalRows));
    return pane !== undefined && pane.cols === geometry.paneCols && pane.rows === geometry.paneRows;
  }

  function savedGeometryIsCurrent(geometry: SavedGeometry): boolean {
    return screenIs(geometry.terminalCols, geometry.terminalRows)
      && geometry.epoch === savedEpoch
      && samePaneGeometry(
        formSlotRect(ports.layoutAt(geometry.terminalCols, geometry.terminalRows)),
        geometry.pane,
      );
  }

  function formGeometry(layout: HostLayout, pane: ScreenSize): FormGeometry {
    return Object.freeze({
      terminalCols: layout.cols,
      terminalRows: layout.rows,
      paneCols: pane.cols,
      paneRows: pane.rows,
      epoch: formEpoch,
    });
  }

  function savedGeometry(layout: HostLayout, slot: HostPaneRect): SavedGeometry {
    return Object.freeze({
      terminalCols: layout.cols,
      terminalRows: layout.rows,
      pane: Object.freeze({ column: slot.column, row: slot.row, cols: slot.cols, rows: slot.rows }),
      epoch: savedEpoch,
    });
  }

  // --- Who may act on a drawn frame. ---

  /** The Sidebar whose Network pane may act; an editor handoff stops the terminal instead. */
  function peerSidebar(shown: ScreenSize): FeatureFrameSidebar | undefined {
    const { phase, terminalStarted, sidebar } = ports.facts();
    return phase !== "stopped" && terminalStarted && sidebar?.visible === true && screenIs(shown.cols, shown.rows)
      ? sidebar
      : undefined;
  }

  /** The Sidebar whose form pane may act. */
  function formSidebar(): FeatureFrameSidebar | undefined {
    const { phase, terminalStarted, sidebar } = ports.facts();
    return phase === "active" && terminalStarted && sidebar?.visible === true && sidebar.focus === "form"
      ? sidebar
      : undefined;
  }

  /** The Sidebar whose row dialog may act. Teardown revokes these instead. */
  function dialogSidebar(shown: ScreenSize): FeatureFrameSidebar | undefined {
    const { sidebar } = ports.facts();
    return sidebar?.visible === true && sidebar.focus === "confirm" && screenIs(shown.cols, shown.rows)
      ? sidebar
      : undefined;
  }

  // --- The eight features whose identical repaint keeps its receipt. ---

  const consent = createReceipt<PeerConsentProof>({
    same: (shown, next) => shown.consentId === next.consentId && shown.decision === next.decision
      && shown.renderToken === next.renderToken && sameScreen(shown, next),
    isCurrent: (proof) => {
      const sidebar = peerSidebar(proof);
      return sidebar !== undefined && sidebar.peerConsentConfirmationActive
        && sidebar.isPeerConsentRenderCurrent(proof.renderToken)
        && sidebar.capturePeerConsentPresentation()?.consentId === proof.consentId;
    },
    settle: (sidebar, proof) => sidebar.settlePeerConsentRender(proof.renderToken),
  }, requireWrite);

  const repair = createReceipt<PeerRepairProof>({
    same: (shown, next) => shown.generation === next.generation && shown.renderToken === next.renderToken
      && sameScreen(shown, next),
    isCurrent: (proof) => {
      const sidebar = peerSidebar(proof);
      if (sidebar === undefined || !sidebar.peerRepairConfirmationActive
        || !sidebar.isPeerRepairRenderCurrent(proof.renderToken)) return false;
      const current = sidebar.capturePeerRepairPresentation();
      return current?.renderToken === proof.renderToken && current.generation === proof.generation;
    },
    settle: (sidebar, proof) => sidebar.settlePeerRepairRender(proof.renderToken),
  }, requireWrite);

  // The Sidebar spends the opt-in and Review-settings receipts itself: settling
  // them is what unlocks the drawn control there.
  const optIn = createReceipt<PeerOptInProof>({
    same: (shown, next) => shown.renderToken === next.renderToken && sameScreen(shown, next),
    isCurrent: (proof) => peerSidebar(proof)?.isPeerOptInRenderCurrent(proof.renderToken) === true,
    settle: (sidebar, proof) => sidebar.settlePeerOptInRender(proof.renderToken),
  }, requireWrite);

  const remoteClose = createReceipt<RemoteCloseProof>({
    same: (shown, next) => shown.generation === next.generation && shown.renderToken === next.renderToken
      && sameRemoteCloseTarget(shown.target, next.target) && shown.title === next.title && sameScreen(shown, next),
    isCurrent: (proof) => {
      const sidebar = dialogSidebar(proof);
      return sidebar !== undefined && sidebar.remoteCloseConfirmationActive
        && sidebar.isRemoteCloseConfirmationRenderCurrent(proof.generation, proof.renderToken);
    },
    settle: (sidebar, proof) => sidebar.settleRemoteCloseConfirmationRender(proof.generation, proof.renderToken),
  }, requireWrite);

  const createForm = createReceipt<CreateFormProof>({
    same: (shown, next) => sameDrawnCreateForm(shown.drawn, next.drawn)
      && sameTerminalEpoch(shown.geometry, next.geometry),
    isCurrent: ({ drawn, geometry }) => {
      const sidebar = formSidebar();
      return sidebar !== undefined && formGeometryIsCurrent(geometry)
        && sidebar.isCreateFormRenderCurrent(drawn.renderToken);
    },
    settle: (sidebar, { drawn }) => sidebar.settleCreateFormRender(drawn.renderToken),
  }, requireWrite);

  function editFormIsCurrent({ drawn, geometry }: EditFormProof): boolean {
    const sidebar = formSidebar();
    return sidebar !== undefined && formGeometryIsCurrent(geometry)
      && sidebar.isEditFormRenderCurrent(drawn.renderToken);
  }

  const editForm = createReceipt<EditFormProof>({
    same: (shown, next) => shown.drawn.renderToken === next.drawn.renderToken
      && sameTerminalEpoch(shown.geometry, next.geometry),
    isCurrent: editFormIsCurrent,
    settle: (sidebar, { drawn }) => sidebar.settleEditFormRender(drawn.renderToken),
  }, requireWrite);

  const reviewSettings = createReceipt<FormProof<SidebarReviewSettingsPresentation>>({
    same: (shown, next) => shown.drawn.renderToken === next.drawn.renderToken
      && sameTerminalEpoch(shown.geometry, next.geometry),
    isCurrent: ({ drawn, geometry }) => {
      const sidebar = formSidebar();
      return sidebar !== undefined && formGeometryIsCurrent(geometry)
        && sidebar.isReviewSettingsRenderCurrent(drawn.renderToken);
    },
    settle: (sidebar, { drawn }) => sidebar.settleReviewSettingsRender(drawn.renderToken),
  }, requireWrite);

  const savedPicker = createReceipt<SavedPickerProof>({
    // The Sidebar keeps its token for the identical picker, query, destination,
    // run, catalog, result, selection, and drawn entries.
    same: (shown, next) => shown.drawn.renderToken === next.drawn.renderToken
      && sameTerminalEpoch(shown.geometry, next.geometry)
      && samePaneGeometry(shown.geometry.pane, next.geometry.pane),
    isCurrent: ({ drawn, geometry }) => {
      const sidebar = formSidebar();
      return sidebar !== undefined && savedGeometryIsCurrent(geometry)
        && geometry.pane.cols === drawn.cols && geometry.pane.rows === drawn.rows
        && sidebar.isSavedPickerRenderCurrent(drawn.renderToken);
    },
    settle: (sidebar, { drawn }) => sidebar.settleSavedPickerRender(drawn.renderToken),
  }, requireWrite);

  // --- The Saved-delete warning, whose every composition is a new candidate. ---

  let savedDelete: { readonly proof: SavedDeleteProof; settled: boolean } | undefined;
  /**
   * The remote dialog that was last actually written. Candidates do not outlive
   * one composition here, so this is what an unchanged repaint has to match.
   */
  let writtenDelete: RemoteDeleteProof | undefined;

  function revokeSavedDelete(): void {
    savedDelete = undefined;
    ports.facts().sidebar?.invalidateSavedDeleteConfirmationDisplay();
  }

  function isWrittenDelete(next: RemoteDeleteProof): boolean {
    return writtenDelete !== undefined && writtenDelete.target === next.target
      && sameTerminalEpoch(writtenDelete.geometry, next.geometry)
      && samePaneGeometry(writtenDelete.geometry.pane, next.geometry.pane);
  }

  /** The open remote dialog still names exactly the prepared target. */
  function dialogNames(sidebar: FeatureFrameSidebar | undefined, target: RemoteDeleteTarget): boolean {
    if (sidebar === undefined || !sidebar.savedDeleteConfirmationActive) return false;
    const context = sidebar.savedRemoteContext();
    return context !== undefined
      && context.pickerId === target.pickerId
      && context.revision === target.revision
      && context.hostId === target.hostId
      && context.hostRunId === target.hostRunId
      && context.catalogId === target.catalogId
      && context.resultId === target.resultId;
  }

  function warningIsCurrent(proof: SavedDeleteProof): boolean {
    return dialogSidebar(proof)?.isSavedDeleteConfirmationRenderCurrent(proof.renderToken) === true;
  }

  function remoteDeleteIsCurrent({ target, geometry }: RemoteDeleteProof): boolean {
    const { phase, terminalStarted, sidebar } = ports.facts();
    return phase === "active" && terminalStarted
      && ports.preparedDelete() === target
      && savedGeometryIsCurrent(geometry)
      && dialogNames(sidebar, target);
  }

  function offerSavedDelete(
    sidebar: FeatureFrameSidebar,
    layout: HostLayout,
    renderToken: number | undefined,
  ): Settle {
    let remote: RemoteDeleteProof | undefined;
    let proof: SavedDeleteProof | undefined;
    if (renderToken !== undefined) {
      const isRemote = sidebar.savedRemoteContext() !== undefined;
      const target = ports.preparedDelete();
      const slot = formSlotRect(layout);
      if (isRemote && target !== undefined && slot !== undefined && dialogNames(sidebar, target)) {
        remote = Object.freeze({ target, geometry: savedGeometry(layout, slot) });
        if (!isWrittenDelete(remote)) requireWrite();
      }
      // A remote dialog without its prepared target gets no candidate at all.
      if (!isRemote || remote !== undefined) {
        proof = Object.freeze({ renderToken, cols: layout.cols, rows: layout.rows, remote });
      }
    }
    const candidate = proof === undefined ? undefined : { proof, settled: false };
    savedDelete = candidate;
    return (disposition) => {
      if (candidate === undefined || savedDelete !== candidate) return;
      if (!warningIsCurrent(candidate.proof)) {
        revokeSavedDelete();
        return;
      }
      if (remote !== undefined && (!remoteDeleteIsCurrent(remote)
        || !(disposition === "written" || (disposition === "unchanged" && isWrittenDelete(remote))))) return;
      if (!sidebar.settleSavedDeleteConfirmationRender(candidate.proof.renderToken)) return;
      candidate.settled = true;
      if (remote !== undefined) writtenDelete = remote;
    };
  }

  // --- Revocations that the Sidebar has to hear about too. ---

  function revokeConsent(): void {
    consent.revoke();
    ports.facts().sidebar?.invalidatePeerConsentDisplay();
  }

  function revokeRepair(): void {
    repair.revoke();
    ports.facts().sidebar?.invalidatePeerRepairDisplay();
  }

  function revokeRemoteClose(): void {
    remoteClose.revoke();
    ports.facts().sidebar?.invalidateRemoteCloseConfirmationDisplay();
  }

  function retireFormGeometry(): void {
    formEpoch += 1;
    reviewSettings.revoke();
    ports.facts().sidebar?.invalidateReviewSettingsPresentation();
  }

  function retireSavedGeometry(): void {
    savedEpoch += 1;
    savedPicker.revoke();
  }

  return {
    capture(sidebar, layout) {
      const deleteToken = sidebar.savedDeleteConfirmationRenderTokenNumber;
      const closeDialog = sidebar.captureRemoteCloseConfirmationPresentation();
      const newForm = sidebar.captureCreateFormPresentation();
      const edit = sidebar.captureEditFormPresentation();
      const review = sidebar.captureReviewSettingsPresentation();
      // A Local picker has no frame of its own here.
      const picker = sidebar.captureSavedPickerPresentation();
      const slot = formSlotRect(layout);
      const screen: ScreenSize = { cols: layout.cols, rows: layout.rows };
      return {
        offer() {
          const settleDelete = offerSavedDelete(sidebar, layout, deleteToken);
          const consentDialog = sidebar.capturePeerConsentPresentation();
          const settleConsent = consent.offer(sidebar, consentDialog && { ...consentDialog, ...screen });
          const repairDialog = sidebar.capturePeerRepairPresentation();
          const settleRepair = repair.offer(sidebar, repairDialog && { ...repairDialog, ...screen });
          const optInRow = sidebar.capturePeerOptInPresentation();
          const settleOptIn = optIn.offer(sidebar, optInRow && { ...optInRow, ...screen });
          const settleClose = remoteClose.offer(sidebar, closeDialog && {
            target: Object.freeze({ ...closeDialog.target }),
            title: closeDialog.title,
            generation: closeDialog.generation,
            renderToken: closeDialog.renderToken,
            ...screen,
          });
          const settleCreate = createForm.offer(sidebar,
            newForm && { drawn: newForm, geometry: formGeometry(layout, newForm) });
          const settleEdit = editForm.offer(sidebar,
            edit && { drawn: edit, geometry: formGeometry(layout, edit) });
          const settleReview = reviewSettings.offer(sidebar,
            review && { drawn: review, geometry: formGeometry(layout, review) });
          const settlePicker = savedPicker.offer(sidebar,
            picker !== undefined && slot !== undefined && sameScreen(slot, picker)
              ? { drawn: picker, geometry: savedGeometry(layout, slot) }
              : undefined);
          return {
            settle(disposition) {
              settleConsent(disposition);
              settleRepair(disposition);
              settleOptIn(disposition);
              settleClose(disposition);
              settleCreate(disposition);
              settleEdit(disposition);
              settleReview(disposition);
              settlePicker(disposition);
              settleDelete(disposition);
            },
          };
        },
      };
    },

    layoutChanged(next) {
      const slot = formSlotRect(next);
      const key = JSON.stringify([
        next.cols, next.rows, next.sidebarOverlay,
        slot === undefined ? null : [slot.column, slot.row, slot.cols, slot.rows],
      ]);
      // A cover, a banner, or a layout switch cannot be undone by returning to
      // the earlier geometry.
      if (savedLayoutKey !== undefined && savedLayoutKey !== key) savedEpoch += 1;
      savedLayoutKey = key;
    },

    reflow() {
      revokeConsent();
      revokeRepair();
      optIn.revoke();
      ports.facts().sidebar?.invalidatePeerOptInDisplay();
      revokeSavedDelete();
      revokeRemoteClose();
      retireFormGeometry();
      retireSavedGeometry();
    },

    suspend() {
      retireFormGeometry();
      retireSavedGeometry();
    },

    visibilityChanged() {
      revokeSavedDelete();
      retireSavedGeometry();
    },

    sidebarInvalidated() {
      revokeSavedDelete();
      revokeRemoteClose();
    },

    peerStateChanged() {
      if (consent.isStale()) revokeConsent();
      if (repair.isStale()) revokeRepair();
    },

    revokeSavedDelete,
    revokeRemoteClose,

    revokeRemoteCloseIf(isGone) {
      if (!remoteClose.shows(({ target }) => isGone(target))) return false;
      revokeRemoteClose();
      return true;
    },

    savedPickerDismissed(pickerId) {
      if (savedPicker.shows(({ drawn }) => drawn.pickerId === pickerId)) savedPicker.revoke();
    },

    dispose() {
      revokeSavedDelete();
      revokeConsent();
      revokeRepair();
      revokeRemoteClose();
      createForm.revoke();
      ports.facts().sidebar?.invalidateCreateFormPresentation();
      editForm.revoke();
      ports.facts().sidebar?.invalidateEditFormPresentation();
      optIn.revoke();
      reviewSettings.revoke();
      retireSavedGeometry();
      writtenDelete = undefined;
    },

    provePeerConsent: (claim) => consent.prove((proof) => proof.consentId === claim.consentId
      && proof.renderToken === claim.renderToken && proof.decision === claim.decision, revokeConsent),

    provesLocalSavedDelete() {
      const shown = savedDelete;
      if (shown === undefined) return false;
      if (!warningIsCurrent(shown.proof)) {
        if (savedDelete === shown) revokeSavedDelete();
        return false;
      }
      return shown.settled && shown.proof.remote === undefined;
    },

    consumePeerRepair(claim) {
      const proof = repair.prove((shown) => shown.generation === claim.generation
        && shown.renderToken === claim.renderToken, revokeRepair);
      if (proof !== undefined) revokeRepair();
      return proof;
    },

    consumeRemoteClose(claim) {
      if (!remoteClose.shows(() => true)) return "none";
      const proof = remoteClose.consume((shown) => shown.generation === claim.generation
        && shown.renderToken === claim.renderToken && sameRemoteCloseTarget(shown.target, claim));
      if (proof !== undefined) return proof;
      revokeRemoteClose();
      return "stale";
    },

    consumeCreateForm: (claim) => createForm.consume(({ drawn }) => drewClaimedCreateForm(drawn, claim)),

    consumeEditForm(claim, admit) {
      if (claim.renderToken <= lastSubmittedEdit) return "repeated";
      const proof = editForm.consume(({ drawn }) => drewClaimedEditForm(drawn, claim), admit);
      if (proof === undefined) return "unproved";
      lastSubmittedEdit = claim.renderToken;
      return proof;
    },

    consumeSavedPicker: (claim, admit) =>
      savedPicker.consume(({ drawn }) => drewClaimedEntry(drawn, claim), admit),

    consumeRemoteDelete(claim, admit) {
      const shown = savedDelete;
      const remote = shown?.proof.remote;
      if (shown === undefined || !shown.settled || remote === undefined
        || remote.target !== claim.target || shown.proof.renderToken !== claim.renderToken
        || !warningIsCurrent(shown.proof) || !remoteDeleteIsCurrent(remote) || !admit()) return undefined;
      savedDelete = undefined;
      writtenDelete = undefined;
      return remote;
    },

    editFormIsCurrent,
    formGeometryIsCurrent,
    savedGeometryIsCurrent,
  };
}
