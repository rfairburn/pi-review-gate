/**
 * Which provider a new session will use: the New form's one provider selection,
 * the native targets that may back it, and the one fresh check of the chosen Host
 * that decides whether those targets may be offered.
 *
 * The offered set is always the CHOSEN Host's: this host's own targets for Local,
 * and a current supported owner's advertised targets for that destination, never a
 * blend. Selecting a provider never submits, launches, or falls back. No I/O and no
 * import of the sidebar.
 */
import { projectNativeCliNewSessionTargets, type SessionBackend } from "./session-backend";
import { normalizeNativeCliTargets, type SidebarNativeCliTarget } from "./sidebar-dto-fields";
import type { HostSelection } from "./sidebar-new-session-host";

/** Drawn while the operator has to choose: nothing selected is offered by the chosen Host. */
const NO_PROVIDER_LABEL = "choose";

/**
 * Main's answer to one `new-form-native-refresh` request.
 *
 * - `local`: this host's freshly probed native targets (Local Host choice only).
 * - `remote`: the destination completed a fresh owner observation of `hostRunId`;
 *   the choices are then read from its CURRENT probed projection.
 * - `unavailable`: no fresh observation exists (a busy, failed, unsupported, or
 *   legacy owner, or no probe). No native choice is offered; nothing falls back.
 */
export type SidebarNativeRefreshResult =
  | { readonly kind: "local"; readonly targets: readonly SidebarNativeCliTarget[] }
  | { readonly kind: "remote"; readonly hostRunId: string }
  | { readonly kind: "unavailable" };

/** One provider choice. `targetId` is present only for a native one. */
export interface ProviderOption {
  readonly backend: SessionBackend;
  readonly targetId?: string;
  /** The drawn NAME of this choice. */
  readonly label: string;
}

const PI: ProviderOption = Object.freeze({ backend: "pi", label: "Pi" });

function optionKey(option: ProviderOption): string {
  return option.backend === "pi" ? "pi" : `native:${option.targetId ?? ""}`;
}

/** What applying the one selection rule did. */
export type ProviderReconciliation =
  /** What the Host offers is not known yet, or there is still nothing to select. */
  | "unsettled"
  /** The selection is offered. */
  | "offered"
  /** This form changed the selection itself. */
  | "changed";

export class ProviderSelection {
  /** Pi at EVERY form opening; `undefined` when the operator has to choose. */
  private selected: ProviderOption | undefined = PI;
  /** How this form last changed the selection itself; drawn beside any other error. */
  private changeNotice: string | undefined;
  /** The last refusal to create with the selection, so settling it can clear it. */
  private refusal: string | undefined;
  private reselected = false;
  /**
   * This host's own targets. With fresh checks they are only the display projection
   * of the latest settled probe for the open Local form, never an authority.
   */
  private localTargets: readonly SidebarNativeCliTarget[];
  private lastRefreshId = 0;
  /**
   * The one native check of the chosen Host. It belongs to the exact owner run last
   * observed when it was asked (null for Local, or without one), so a replaced run
   * is checked once like a newly chosen Host, and a failed check is that run's
   * answer: nothing here asks again for the same run.
   */
  private check: {
    readonly refreshId: number;
    readonly hostRunId: string | null;
    readonly state: "pending" | "answered" | "failed";
  } | undefined;

  constructor(
    private readonly host: HostSelection,
    localTargets: readonly SidebarNativeCliTarget[] | undefined,
    /** Main owns fresh native choices: none is offered before its own check settles. */
    private readonly checksFresh: boolean,
    private readonly formIsOpen: () => boolean,
    private readonly requestCheck: (refreshId: number, hostId: string | undefined) => void,
  ) {
    this.localTargets = normalizeNativeCliTargets(localTargets);
  }

  /** A native choice is never a remembered default. */
  reset(): void {
    this.selected = PI;
    this.changeNotice = undefined;
    this.reselected = false;
  }

  // --- What the chosen Host offers. ---

  /**
   * Start one fresh native observation of the CURRENT Host choice. Any earlier one
   * is forgotten first, so no native choice is offered until THIS request settles.
   */
  refresh(): void {
    if (!this.checksFresh || !this.formIsOpen()) return;
    if (this.host.remoteId === undefined) this.localTargets = Object.freeze([]);
    const refreshId = ++this.lastRefreshId;
    this.check = { refreshId, hostRunId: this.observedRunId, state: "pending" };
    this.requestCheck(refreshId, this.host.remoteId);
  }

  /** Accepts only the outstanding check; the caller then reconciles the selection. */
  settle(refreshId: number, result: SidebarNativeRefreshResult): boolean {
    const { check } = this;
    if (!this.checksFresh || check?.state !== "pending" || check.refreshId !== refreshId) return false;
    const local = this.host.remoteId === undefined;
    if (result?.kind === "local" && local) {
      this.localTargets = normalizeNativeCliTargets(result.targets);
      this.check = { ...check, state: "answered" };
    } else if (result?.kind === "remote" && !local && result.hostRunId === (check.hostRunId ?? result.hostRunId)) {
      this.check = { ...check, hostRunId: result.hostRunId, state: "answered" };
    } else {
      this.check = { ...check, state: "failed" };
    }
    return true;
  }

  private get observedRunId(): string | null {
    return this.host.peer?.roster.hostRunId ?? null;
  }

  /**
   * The native targets the chosen Host can honestly offer. A remote destination
   * contributes only the NEW-session view of its own advertised catalog, and only
   * while it is connected, supported, and currently observed (#493). With fresh
   * checks an owner that did not negotiate availability offers nothing, and a probed
   * owner only after the check completed for the exact run still observed.
   */
  private nativeTargets(): readonly SidebarNativeCliTarget[] {
    if (this.host.remoteId === undefined) {
      return !this.checksFresh || this.check?.state === "answered" ? this.localTargets : [];
    }
    const { peer } = this.host;
    if (peer?.state !== "connected" || peer.roster.state !== "current") return [];
    const native = peer.nativeCli;
    if (native === undefined || native.supported !== true) return [];
    if (this.checksFresh && (native.availability !== "probed"
      || this.check?.state !== "answered" || this.check.hostRunId !== peer.roster.hostRunId)) return [];
    return projectNativeCliNewSessionTargets(native.targets);
  }

  /**
   * Whether the chosen Host has said what it offers: it is connected, and its last
   * observed run was checked. A failed check says so even when it left the roster
   * stale; otherwise a roster between two observations says nothing yet.
   */
  private get known(): boolean {
    const { check } = this;
    if (check?.state === "pending") return false;
    if (this.host.remoteId === undefined) return true;
    const { peer } = this.host;
    if (peer?.state !== "connected") return false;
    if (check !== undefined && check.hostRunId !== this.observedRunId) return false;
    return peer.roster.state === "current" || check?.state === "failed";
  }

  /** Pi first, then every native target in the order it was supplied. */
  private options(): ProviderOption[] {
    return [
      ...(this.host.offersPi ? [PI] : []),
      ...this.nativeTargets().map((target) => ({ backend: target.backend, targetId: target.id, label: target.label })),
    ];
  }

  // --- The selection. ---

  get current(): ProviderOption | undefined {
    return this.selected;
  }

  get key(): string {
    return this.selected === undefined ? "none" : optionKey(this.selected);
  }

  /** Identity of the whole drawn option list plus its choice. */
  get listKey(): string {
    return JSON.stringify([
      this.options().map((option) => [optionKey(option), option.backend, option.label]),
      this.key,
    ]);
  }

  /** The chosen Host offers the current selection now. */
  get offered(): boolean {
    return this.offeredOption !== undefined;
  }

  /** The chosen Host's own entry for the current selection. */
  private get offeredOption(): ProviderOption | undefined {
    const { key } = this;
    return this.options().find((option) => optionKey(option) === key);
  }

  /** No line means Pi, and that it can be created: anything else is always drawn. */
  get needsLine(): boolean {
    return !this.offered || this.nativeTargets().length > 0;
  }

  get label(): string {
    if (this.selected === undefined) return NO_PROVIDER_LABEL;
    // Reconciling keeps a selection that is not offered only until the Host has said.
    return this.offered ? this.selected.label : `${this.selected.label} (checking)`;
  }

  /** True once this form changed the selection itself: from then on only a written form creates. */
  get changedItself(): boolean {
    return this.reselected;
  }

  get notice(): string | undefined {
    return this.changeNotice;
  }

  clearNotice(): void {
    this.changeNotice = undefined;
  }

  /**
   * The operator's next choice; false when it stays the same. A single offered
   * choice is still selectable: when the owner cannot create Pi, its sole native
   * target must be reachable by the operator's own gesture.
   */
  cycle(direction: 1 | -1): boolean {
    const options = this.options();
    const index = options.findIndex((option) => optionKey(option) === this.key);
    const next = options[index < 0 ? 0 : (index + direction + options.length) % options.length];
    if (next === undefined || optionKey(next) === this.key) return false;
    this.selected = next;
    this.changeNotice = undefined;
    return true;
  }

  /**
   * The one rule, applied whenever availability may have changed: keep the selection
   * while the chosen Host offers it, otherwise select Pi if it is offered, otherwise
   * require a selection. While what the Host offers is not known the selection stays,
   * and cannot be created. A run that has not been checked is checked here once,
   * exactly like a newly chosen Host.
   */
  reconcile(): ProviderReconciliation {
    const { peer } = this.host;
    if (peer?.state === "connected" && peer.roster.state === "current" && this.check !== undefined
      && this.check.state !== "pending" && this.check.hostRunId !== this.observedRunId) this.refresh();
    const offered = this.offeredOption;
    if (offered !== undefined) {
      // The same choice, as its Host describes it now.
      this.selected = offered;
      return "offered";
    }
    const previous = this.selected;
    if (previous !== undefined && !this.known) return "unsettled";
    const next = this.host.offersPi ? PI : undefined;
    if (next === undefined && previous === undefined) return "unsettled";
    this.selected = next;
    this.reselected = true;
    this.changeNotice = (next === undefined ? "Choose a provider" : `Provider changed to ${next.label}`)
      + (previous === undefined ? "" : `: ${previous.label} was not available on ${this.host.current.label}`);
    return "changed";
  }

  // --- Refusing to create with it. ---

  /** Why the current selection cannot create, or undefined when it is offered. */
  refuse(): string | undefined {
    if (this.selected !== undefined && this.offered) return undefined;
    this.refusal = this.selected === undefined ? this.noPiNotice
      : `Still checking whether ${this.host.current.label} offers ${this.selected.label}; nothing was sent`;
    return this.refusal;
  }

  /** The owner did not negotiate the blank Pi create; the request never becomes another one. */
  get noPiNotice(): string {
    return `${this.host.current.label} cannot start a Pi session; choose Local or another provider`;
  }

  /** Whether this is the last refusal to create with the selection. */
  isRefusal(error: string | undefined): boolean {
    return error !== undefined && error === this.refusal;
  }
}
