/**
 * Issue #796: the per-session owner of browser interaction effects. This
 * module owns the bounded per-operation capture (dialogs, downloads, popup
 * tabs, network requests and their containment settlements), the active
 * capture lifecycle, the bounded accounting window, and the interaction-effect
 * report shape. The manager still wires browser events into this owner and
 * remains responsible for approvals, dispatch, actual browser actions,
 * resources, and invalidation.
 */
import type { BrowserClickButton, BrowserConsequence, BrowserFormOperation } from "./browser-interaction-policy.js";
import type { OperationDeadline } from "./browser-operations.js";
import { settleBrowserReads, within } from "./browser-operations.js";

export type BrowserInteractionEffectState = "not_started" | "started" | "completed" | "unknown";
export type InteractionAccounting = "bounded_stable" | "bounded_uncertain";

export interface BrowserInteractionEffects {
  navigation: "observed" | "not_observed";
  observedPopupTabs: number;
  observedOverflowPopupsClosed: number;
  observedDialogsDismissed: number;
  download: "not_observed" | "canceled" | "retained";
  /** Handles of downloads retained as pending during this interaction (issue #27). */
  retainedDownloadHandles?: string[];
  network: "not_observed" | "observed";
  accounting: InteractionAccounting;
}

export interface BrowserInteractionResult {
  session: string;
  tab: string;
  generation: string;
  operation: "hover" | "click" | BrowserFormOperation | "upload" | "download_save";
  /** Selected mouse button; present only for click operations, including controlled navigation. */
  button?: BrowserClickButton;
  /** Coordinate clicks (issue #141): the dispatched viewport-image point. Absent for ref clicks. */
  coordinate?: { x: number; y: number };
  consequence: BrowserConsequence | "observational";
  /** True only for interactive human confirmation, never automatic approval. */
  confirmed: boolean;
  approval: "not_required" | "human" | "automatic";
  effect: BrowserInteractionEffectState;
  effects: BrowserInteractionEffects;
  url: string;
  /** Upload operations (issue #27): verified source file count and total bytes. Metadata only; no content is ever exposed. */
  uploadedFiles?: number;
  uploadedBytes?: number;
  /** Download-save operations (issue #27): the verified destination path and saved byte count. */
  savedDestination?: string;
  savedBytes?: number;
}

/** The operation families which can own one active interaction capture. */
export type InteractionCaptureKind = "upload" | "form" | "click";

/**
 * Opaque identity of one operation capture. The owner keeps the ledger in a
 * WeakMap; callers can hold the token but cannot read or mutate the capture.
 * The brand carries only the operation family for type-safe result checks.
 */
export interface InteractionCaptureToken<
  Kind extends InteractionCaptureKind = InteractionCaptureKind,
> {
  readonly __browserInteractionCaptureToken: Kind;
}

/** Browser events which the session owner can fan into its active capture. */
export type BrowserInteractionEffectEvent =
  | { readonly kind: "request" }
  | { readonly kind: "navigation" }
  | { readonly kind: "dialog" }
  | { readonly kind: "download" }
  | { readonly kind: "popup"; readonly tab?: string };

/**
 * Opaque identity of an observation which may need a later settlement or
 * retained-download stamp. It is bound to the capture active at event entry,
 * even if a re-entrant callback starts another operation.
 */
export interface InteractionObservationToken {
  readonly __browserInteractionObservationToken: true;
}

/** Mutable ledger state private to the per-session effect owner. */
interface InteractionCapture {
  dialogs: number;
  downloads: number;
  /** Handles of downloads retained as pending during this interaction (issue #27). */
  retainedDownloads: string[];
  popupTabs: Set<string>;
  overflowPopups: number;
  networkRequests: number;
  events: number;
  settlements: Promise<void>[];
}

interface InteractionObservationState {
  readonly capture: InteractionCapture;
  readonly kind: BrowserInteractionEffectEvent["kind"];
}

interface InteractionIdentity {
  readonly session: string;
  readonly tab: string;
  readonly generation: string;
  readonly url: string;
}

const INTERACTION_ACCOUNTING_MIN_MS = 200;
const INTERACTION_ACCOUNTING_MAX_MS = 250;
const INTERACTION_ACCOUNTING_QUIET_MS = 50;

function emptyInteractionCapture(): InteractionCapture {
  return {
    dialogs: 0,
    downloads: 0,
    retainedDownloads: [],
    popupTabs: new Set(),
    overflowPopups: 0,
    networkRequests: 0,
    events: 0,
    settlements: [],
  };
}

/**
 * Single source of truth for the effect report shared by every interaction
 * result (click/hover and form/upload/save paths), kept in one place so the
 * retained-vs-canceled download classification cannot drift between call
 * sites. With model download saving enabled a triggered download is retained
 * (staged privately) instead of canceled; its opaque handles are reported so
 * BrowserDownloadSave can name one explicitly.
 */
function projectInteractionEffects(
  capture: InteractionCapture,
  navigated: boolean,
  accounting: InteractionAccounting,
): BrowserInteractionResult["effects"] {
  return {
    navigation: navigated ? "observed" : "not_observed",
    observedPopupTabs: capture.popupTabs.size,
    observedOverflowPopupsClosed: capture.overflowPopups,
    observedDialogsDismissed: capture.dialogs,
    download: capture.retainedDownloads.length > 0 ? "retained" : capture.downloads > 0 ? "canceled" : "not_observed",
    ...(capture.retainedDownloads.length > 0 ? { retainedDownloadHandles: [...capture.retainedDownloads] } : {}),
    network: capture.networkRequests > 0 ? "observed" : "not_observed",
    accounting,
  };
}

function buildInteractionResult(
  identity: InteractionIdentity,
  operation: BrowserInteractionResult["operation"],
  consequence: BrowserInteractionResult["consequence"],
  approval: BrowserInteractionResult["approval"],
  capture: InteractionCapture,
  accounting: InteractionAccounting,
  navigated: boolean,
): BrowserInteractionResult {
  return {
    session: identity.session,
    tab: identity.tab,
    generation: identity.generation,
    operation,
    consequence,
    confirmed: approval === "human",
    approval,
    effect: "completed",
    effects: projectInteractionEffects(capture, navigated, accounting),
    url: identity.url,
  };
}

/**
 * Sole owner of one session's active interaction capture and event fan-in.
 * Operation tokens and observation tokens are capabilities, not mutable
 * ledger views. A token remains usable for its own result/accounting after a
 * re-entrant operation replaces the active capture; `finish` only clears the
 * active slot when its token is still the current one.
 */
export class BrowserInteractionEffectLifecycle {
  private readonly captures = new WeakMap<InteractionCaptureToken, InteractionCapture>();
  private readonly observations = new WeakMap<InteractionObservationToken, InteractionObservationState>();
  private active: InteractionCaptureToken | undefined;

  beginUpload(): InteractionCaptureToken<"upload"> {
    return this.begin("upload");
  }

  beginForm(): InteractionCaptureToken<"form"> {
    return this.begin("form");
  }

  beginClick(): InteractionCaptureToken<"click"> {
    return this.begin("click");
  }

  private begin<Kind extends InteractionCaptureKind>(kind: Kind): InteractionCaptureToken<Kind> {
    const token: InteractionCaptureToken<Kind> = { __browserInteractionCaptureToken: kind };
    Object.freeze(token);
    this.captures.set(token, emptyInteractionCapture());
    this.active = token;
    return token;
  }

  /** Clear only this operation's active slot; stale/re-entrant finishes are harmless. */
  finish(token: InteractionCaptureToken | undefined): void {
    if (token !== undefined && this.active === token) this.active = undefined;
  }

  /** Drain this token's capture, including settlements added while draining. */
  async account(
    token: InteractionCaptureToken,
    operation: OperationDeadline,
  ): Promise<InteractionAccounting> {
    const capture = this.capture(token);
    const startedAt = Date.now();
    const accountingDeadline = startedAt + Math.min(
      INTERACTION_ACCOUNTING_MAX_MS,
      Math.max(1, operation.remainingMs() - 1),
    );
    let cursor = 0;
    let observedEvents = capture.events;
    let stableSince = startedAt;

    while (true) {
      while (cursor < capture.settlements.length) {
        const batch = capture.settlements.slice(cursor);
        cursor = capture.settlements.length;
        const remaining = accountingDeadline - Date.now();
        if (remaining <= 0) throw new Error("Interaction side-effect containment exceeded its bounded accounting window.");
        await operation.run(within(
          settleBrowserReads(batch).then(() => undefined),
          remaining,
          "interaction side-effect containment",
          operation.signal,
        ), "interaction side-effect containment");
      }

      const now = Date.now();
      if (capture.events !== observedEvents) {
        observedEvents = capture.events;
        stableSince = now;
      }
      const minimumObserved = now - startedAt >= INTERACTION_ACCOUNTING_MIN_MS;
      const stable = now - stableSince >= INTERACTION_ACCOUNTING_QUIET_MS;
      if (minimumObserved && stable && cursor === capture.settlements.length) return "bounded_stable";
      if (now >= accountingDeadline) return "bounded_uncertain";

      const delayMs = Math.max(1, Math.min(25, accountingDeadline - now));
      await operation.run(new Promise<void>((resolve) => setTimeout(resolve, delayMs)), "interaction effect observation");
    }
  }

  /** Project the capture's effects without changing operation result shape. */
  effects(
    token: InteractionCaptureToken,
    navigated: boolean,
    accounting: InteractionAccounting,
  ): BrowserInteractionResult["effects"] {
    return projectInteractionEffects(this.capture(token), navigated, accounting);
  }

  /** Project one upload/form operation's capture into the public result. */
  result(
    token: InteractionCaptureToken,
    identity: InteractionIdentity,
    operation: BrowserInteractionResult["operation"],
    consequence: BrowserInteractionResult["consequence"],
    approval: BrowserInteractionResult["approval"],
    accounting: InteractionAccounting,
    navigated: boolean,
  ): BrowserInteractionResult {
    const capture = this.capture(token);
    const kind = token.__browserInteractionCaptureToken;
    const matches = (kind === "upload" && operation === "upload")
      || (kind === "form" && (
        operation === "fill" || operation === "type" || operation === "select" || operation === "press"
      ));
    if (!matches) throw new Error("Browser interaction result operation does not match its capture token.");
    return buildInteractionResult(identity, operation, consequence, approval, capture, accounting, navigated);
  }

  /** A local download save has no page dispatch or observation window. */
  downloadSaveResult(
    identity: InteractionIdentity,
    approval: BrowserInteractionResult["approval"],
  ): BrowserInteractionResult {
    return buildInteractionResult(
      identity,
      "download_save",
      "file_download_save",
      approval,
      emptyInteractionCapture(),
      "bounded_stable",
      false,
    );
  }

  /**
   * Fan one browser event into the capture active at this synchronous entry.
   * Request/navigation observations need no later token. Dialog, download,
   * and popup observations return a token so their actual manager-owned
   * action can later stamp a settlement or retained handle to this capture.
   */
  observe(event: BrowserInteractionEffectEvent): InteractionObservationToken | undefined {
    const active = this.active;
    if (!active) return undefined;
    const capture = this.captures.get(active);
    if (!capture) throw new Error("Browser interaction capture token is not owned by this session.");

    switch (event.kind) {
      case "request":
        capture.networkRequests += 1;
        capture.events += 1;
        return undefined;
      case "navigation":
        capture.events += 1;
        return undefined;
      case "dialog":
        capture.dialogs += 1;
        capture.events += 1;
        break;
      case "download":
        capture.downloads += 1;
        capture.events += 1;
        break;
      case "popup":
        capture.events += 1;
        if (event.tab === undefined) capture.overflowPopups += 1;
        else capture.popupTabs.add(event.tab);
        break;
    }

    const observation: InteractionObservationToken = { __browserInteractionObservationToken: true };
    Object.freeze(observation);
    this.observations.set(observation, { capture, kind: event.kind });
    return observation;
  }

  /** Stamp a manager-owned containment settlement onto the observed capture. */
  settle(
    observation: InteractionObservationToken | undefined,
    settlement: Promise<void> | undefined,
  ): void {
    if (!observation || settlement === undefined) return;
    this.observation(observation).capture.settlements.push(settlement);
  }

  /** Stamp a retained download handle onto the capture which observed it. */
  retainDownload(
    observation: InteractionObservationToken | undefined,
    handle: string | undefined,
  ): void {
    if (!observation || handle === undefined) return;
    const state = this.observation(observation);
    if (state.kind !== "download") throw new Error("Browser interaction observation is not a download.");
    state.capture.retainedDownloads.push(handle);
  }

  private capture(token: InteractionCaptureToken): InteractionCapture {
    const capture = this.captures.get(token);
    if (!capture) throw new Error("Browser interaction capture token is not owned by this session.");
    return capture;
  }

  private observation(token: InteractionObservationToken): InteractionObservationState {
    const state = this.observations.get(token);
    if (!state) throw new Error("Browser interaction observation token is not owned by this session.");
    return state;
  }
}
