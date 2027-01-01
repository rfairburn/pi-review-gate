/**
 * One roster row's wording, height, and drawn lines. The status, title, and
 * background text here is the single source for every surface that states it:
 * the cards, the Network activity summary, and the application log. Everything
 * is a pure function of the row and of the presentation it is drawn in.
 */
import { visibleWidth } from "pi-session-host-tui";

import {
  nativeCallbackDeliveryCardValue,
} from "./native-callback-delivery-state";
import {
  isNativeCategoryUnsupported,
  observedForegroundAtRest,
  NATIVE_STATUS_NOT_APPLICABLE_TEXT,
  type NativeStatusSupportMap,
} from "./native-status";
import type { SavedRowRecovery } from "./network/peer-recover";
import { NO_MESSAGES_CAPTION } from "./saved-sessions";
import {
  isNativeCliBackend,
  PI_SESSION_NAME_UNAVAILABLE_LABEL,
  PI_SESSION_STARTING_LABEL,
  sessionBackendDisplayLabel,
  type SessionBackend,
} from "./session-backend";
import { ITEM_LABEL_INPUT_MAX_CODEPOINTS, callbackDeliveryOf, sanitizeCount } from "./sidebar-dto-fields";
import { wrapRow } from "./sidebar-pane-support";
import { PEER_LABEL_MAX_CODEPOINTS } from "./sidebar-peer-form-rules";
import {
  offersNativeRowRetry,
  remoteRecoveryOffer,
  type RosterEntry,
} from "./sidebar-roster-rows";
import type {
  SidebarItem,
  SidebarMainOwnerKey,
  SidebarRemoteEntry,
  SidebarRemoteRosterRow,
} from "./sidebar-roster-types";
import { sanitizeBounded, sanitizeCellText } from "./sidebar-text";
import type { SidebarThemeRole } from "./sidebar-theme";
import { terminalDiagnosticsFailurePhrase } from "./terminal-diagnostics";

/** One palette role's complete SGR sequence for the current appearance. */
export type RosterPaint = (role: SidebarThemeRole) => string;

/** Native-session card heights: title, status, background (+2 activity). */
const CARD_COLLAPSED_ROWS = 3;
const CARD_EXPANDED_ROWS = 5;
const ACTIVITY_LINES_MAX = CARD_EXPANDED_ROWS - CARD_COLLAPSED_ROWS;
/** Projected remote cards add exactly one indented owner-host line under the title. */
const REMOTE_CARD_COLLAPSED_ROWS = CARD_COLLAPSED_ROWS + 1;
const REMOTE_CARD_EXPANDED_ROWS = CARD_EXPANDED_ROWS + 1;
/** Fixed height of the host-owned terminal diagnostics warning entry. */
const DIAGNOSTICS_ENTRY_ROWS = 3;
const ACTIVITY_INPUT_MAX_CODEPOINTS = 400;

/**
 * #953: the two fixed lines of a row Main is waiting to restore. The status
 * line replaces the lifecycle word, and the fixed explanation is its OWN row
 * directly under it — both collapsed and expanded, because the reason must
 * survive a collapsed card. They are complete at the production card widths
 * (35 columns, and 34 with the scrollbar lane) and never carry a conversation
 * id, a path, a pid, or any provider text.
 */
const CLAUDE_RESTORE_WAITING_STATUS = "waiting to restore";
const CLAUDE_RESTORE_WAITING_DETAIL = "  Claude still reports it open";

/**
 * #953: the ONE eligibility rule for the waiting presentation, applied to every
 * renderer and to the height count so they cannot drift. Main is the authority
 * that a row is its own automatic Claude restoration that is waiting; the
 * sidebar fails closed around that flag — a flag on a Pi or Codex row, on a row
 * this host reports as holding a live process, or on a row that already settled
 * keeps its existing card exactly, so a mis-set flag can never hide a real
 * process or dress up another provider's row.
 */
function offersClaudeRestoreWait(item: SessionStatusFacts): boolean {
  return item.restoreWaiting === true
    && item.backend === "claude"
    && item.hasLiveProcess !== true
    && item.lifecycle === "starting";
}

/**
 * #912: the dedicated Retry affordance row drawn on a flagged exact restore, local
 * or on a paired card (#922). `Retry` leads so truncation in a narrow pane can never hide the offer.
 */
const NATIVE_ROW_RETRY_AFFORDANCE = "  Retry (enter to retry)";

/**
 * #912: the same dedicated action on a flagged proved EXACT row that stopped with
 * no owned live PTY. The operator is opening that remembered conversation again, so the row says `Resume`; the emitted action, its pending
 * state, its cancellation, and its settlement are identical — only the words.
 */
const NATIVE_ROW_RESUME_AFFORDANCE = "  Resume (enter to resume)";

/**
 * Truthful card status text (the line below the title): lifecycle or
 * observed/unknown agent state, plus observed/unknown input state for live
 * rows. Unknown (null) is never rendered as if it were false.
 */
export interface SessionStatusFacts {
  readonly lifecycle: SidebarItem["lifecycle"];
  readonly busy: boolean | null;
  readonly pendingInput: boolean | null;
  readonly inputSurface: boolean;
  readonly activeTasks?: number | null;
  readonly activeShells?: number | null;
  /**
   * The same declared applicability the row carries, for the SAME classification.
   * Absence is the legacy path: every category is treated as reportable, so Pi and
   * every pre-native row renders byte-for-byte as before.
   */
  readonly statusSupport?: NativeStatusSupportMap;
  readonly exitCode?: number;
  /**
   * #953: the same presentation-only waiting fact a local row carries. Absence
   * is every other card — every Pi row, every remote card, and the Network
   * activity summary — and keeps the existing status classification unchanged.
   */
  readonly restoreWaiting?: true;
  /**
   * The row's own typed backend, for the harness label and the waiting rule's
   * fail-closed guard. Absence means Pi unless `backendReported` is `false`.
   */
  readonly backend?: SessionBackend;
  /** `false` only for a remote row whose channel could not report a backend. */
  readonly backendReported?: boolean;
  /** True only while the host still owns the instance's native process handle. */
  readonly hasLiveProcess?: boolean;
}

/**
 * One independently paintable part of the truthful status row. `label` is the
 * wording before the state: the row's harness name, whose `labelRole` paints it,
 * or a neutral word the palette never paints (`input `, and `agent ` when the
 * harness was not reported). `value` is the status word a role MAY paint, and
 * `role` chooses that foreground (`null` keeps the value on the neutral canvas
 * too). `label + value` is the exact plaintext.
 */
interface CardStatusSegment {
  readonly label: string;
  readonly labelRole?: SidebarThemeRole;
  readonly value: string;
  readonly role: SidebarThemeRole | null;
}

/** The generic label of a row whose harness was never reported. */
const GENERIC_AGENT_LABEL = "agent ";

const HARNESS_LABEL_ROLES: Readonly<Record<SessionBackend, SidebarThemeRole>> = Object.freeze({
  pi: "harnessPi",
  codex: "harnessCodex",
  claude: "harnessClaude",
});

/**
 * #1132: a starting (#841) or live row's agent label is its harness name, from
 * the typed backend only. Absence means Pi, except on a remote row whose channel
 * could not report a backend: that harness is unknown, so the label stays generic
 * and unpainted.
 */
function harnessLabel(item: SessionStatusFacts): Pick<CardStatusSegment, "label" | "labelRole"> {
  if (item.backend === undefined && item.backendReported === false) return { label: GENERIC_AGENT_LABEL };
  const backend = item.backend ?? "pi";
  return { label: `${sessionBackendDisplayLabel(backend)} `, labelRole: HARNESS_LABEL_ROLES[backend] };
}

/**
 * The aggregate a row with NO applicability declaration reads as rest: Pi and
 * every pre-native row. It is deliberately unchanged, so a supported but
 * unobserved category still blocks rest exactly as it did before this native
 * foreground composition existed.
 *
 * A hosted provider row that declared its own applicability is classified by
 * `observedForegroundAtRest` instead, where that provider's background counts are
 * display facts rather than foreground facts. This helper itself is unchanged.
 *
 * This is DISPLAY ONLY. The stop/remove confirmation gate is `isCompleteIdle`, a
 * separate classification that keeps requiring every conservative ownership count
 * to be a positively observed zero: a not-applicable category is never treated as
 * zero, idle, or safe-to-stop there.
 */
function agentAtRest(item: SessionStatusFacts): boolean {
  if (item.busy !== false) return false;
  if (!isNativeCategoryUnsupported(item.statusSupport, "input") && item.pendingInput !== false) return false;
  if (!isNativeCategoryUnsupported(item.statusSupport, "tasks") && sanitizeCount(item.activeTasks) !== 0) return false;
  if (!isNativeCategoryUnsupported(item.statusSupport, "shells") && sanitizeCount(item.activeShells) !== 0) return false;
  return true;
}

/**
 * True only for a row carrying its own observer's applicability declaration. Only
 * a hosted provider row's observer declares one — the Pi status path never does,
 * and an absent declaration is documented as the unchanged legacy path — so this
 * existing source fact selects the native foreground composition below. A row
 * without a declaration keeps the legacy classification byte for byte.
 */
function hasNativeStatusDeclaration(item: SessionStatusFacts): boolean {
  return item.statusSupport !== undefined;
}

/**
 * The agent line's running claim. A positively observed busy foreground always
 * reads running, with or without background work. Positive activity-intent counts
 * keep their existing running reading for a foreground that is not positively at
 * rest (unknown, or holding an open input); beside a foreground that IS at rest
 * they are background-only work, which `backgroundOnlyWork` names instead.
 */
function foregroundRunning(item: SessionStatusFacts): boolean {
  if (item.busy === true) return true;
  const counts = (sanitizeCount(item.activeTasks) ?? 0) > 0
    || (sanitizeCount(item.activeShells) ?? 0) > 0;
  return counts && !observedForegroundAtRest(item);
}

/**
 * #1180: background-only activity, the same rule for every harness: the
 * foreground is positively at rest and at least one count the row can report is
 * an observed positive number. It holds while either category is positive, and a
 * lost or not-applicable count is never read as work.
 *
 * DISPLAY ONLY, like every claim here: it reads the activity-intent counts, and
 * `isCompleteIdle` alone remains the stop/remove gate.
 */
function backgroundOnlyWork(item: SessionStatusFacts): boolean {
  if (!observedForegroundAtRest(item)) return false;
  const positive = (category: "tasks" | "shells", count: unknown): boolean =>
    !isNativeCategoryUnsupported(item.statusSupport, category) && (sanitizeCount(count) ?? 0) > 0;
  return positive("tasks", item.activeTasks) || positive("shells", item.activeShells);
}

/** The agent line's rest claim, selected by the row's own source facts. */
function foregroundAtRest(item: SessionStatusFacts): boolean {
  return hasNativeStatusDeclaration(item) ? observedForegroundAtRest(item) : agentAtRest(item);
}

/**
 * The status row's exact text and semantic roles. Classification stays here and
 * nowhere else: the agent/lifecycle part and the input part are produced
 * independently, so `Pi running | input pending` can color both facts
 * without either one overriding the other. A label word never takes a status
 * colour: only the observed VALUE does, and the harness name has its own role.
 *
 * A category the row's observer declared unreportable renders the shared
 * not-applicable word on the neutral canvas instead of a status word: it is a
 * different fact from `unknown`, and it is never painted as if it were rest.
 */
function cardStatusSegments(item: SessionStatusFacts): CardStatusSegment[] {
  const parts: CardStatusSegment[] = [];
  // #953: a row Main is waiting to restore says exactly that, and nothing else.
  // It is not an error and not a lifecycle: the agent/input classification below
  // describes a session this host does not have yet, so no part of it is drawn
  // for a waiting row. Every other row reaches the unchanged classification.
  if (offersClaudeRestoreWait(item)) {
    return [{ label: "", value: CLAUDE_RESTORE_WAITING_STATUS, role: "statusWaiting" }];
  }
  const inputUnreportable = isNativeCategoryUnsupported(item.statusSupport, "input");
  switch (item.lifecycle) {
    case "starting":
      parts.push({ ...harnessLabel(item), value: "starting", role: "statusStarting" });
      break;
    case "alive": {
      const harness = harnessLabel(item);
      parts.push(
        isNativeCategoryUnsupported(item.statusSupport, "agent")
          ? { ...harness, value: NATIVE_STATUS_NOT_APPLICABLE_TEXT, role: null }
          : foregroundRunning(item)
            ? { ...harness, value: "running", role: "statusRunning" }
            : backgroundOnlyWork(item)
              ? { ...harness, value: "bg work", role: "statusBackground" }
              : item.pendingInput === true || item.inputSurface === true
                ? { ...harness, value: "waiting", role: "statusWaiting" }
                : foregroundAtRest(item)
                  ? { ...harness, value: "idle", role: "statusIdle" }
                  : { ...harness, value: "unknown", role: "statusUnknown" },
      );
      break;
    }
    case "exited":
      parts.push(
        typeof item.exitCode === "number"
          ? { label: "", value: `exited (code ${Math.trunc(item.exitCode)})`, role: "statusExited" }
          : { label: "", value: "exited", role: "statusExited" },
      );
      break;
    case "error":
      parts.push(
        typeof item.exitCode === "number"
          ? { label: "", value: `error (code ${Math.trunc(item.exitCode)})`, role: "statusError" }
          : { label: "", value: "error", role: "statusError" },
      );
      break;
  }
  if (item.lifecycle === "starting" || item.lifecycle === "alive") {
    parts.push(
      inputUnreportable
        ? { label: "input ", value: NATIVE_STATUS_NOT_APPLICABLE_TEXT, role: null }
        : item.pendingInput === true || item.inputSurface === true
          ? { label: "input ", value: "pending", role: "inputPending" }
          : item.pendingInput === false
            // `none` is a VALUE like `idle`: the label stays neutral and the word
            // takes the same muted, unbolded role as a positively idle agent.
            ? { label: "input ", value: "none", role: "statusIdle" }
            : { label: "input ", value: "unknown", role: "statusUnknown" },
    );
  }
  return parts;
}

/** Log the card's actual classification, never its rendered text or title. */
export function applicationStatus(item: SessionStatusFacts): NonNullable<import("./application-events").ApplicationEvent["current"]> {
  switch (cardStatusSegments(item)[0]?.role) {
    case "statusWaiting": return "waiting";
    case "statusStarting": return "starting";
    case "statusRunning": return "running";
    case "statusBackground": return "background";
    case "statusIdle": return "idle";
    case "statusExited": return "exited";
    case "statusError": return "error";
    case null: return "unsupported";
    default: return "unknown";
  }
}

/** The complete plaintext status row; this remains the single source of truth. */
export function cardStatusText(item: SessionStatusFacts): string {
  return cardStatusSegments(item).map((segment) => `${segment.label}${segment.value}`).join(" | ");
}

/**
 * One independently paintable part of the honest ACTIVITY-INTENT count row.
 * Same shape and same contract as `CardStatusSegment`: `label` is the neutral
 * wording the palette never paints (`bg tasks ` / `shells `), `value` is the
 * count a role MAY paint, and `role` chooses that foreground (`null` keeps the
 * value on the neutral canvas too). Joined with `" | "`, `label + value` is the
 * exact background plaintext, so this stays the single source of truth for both
 * the painted card row and the plain Network activity summary.
 */
interface CardBackgroundSegment {
  readonly label: string;
  readonly value: string;
  readonly role: SidebarThemeRole | null;
}

/**
 * The emphasis band one OBSERVED activity-intent count is drawn with. These are
 * RPM-style ACTIVITY bands on a card that already says what it is doing: more
 * concurrent work reads hotter, up to and past the busiest bands, and the number
 * is never capped or rounded. The bands REUSE the status roles the palette
 * already owns (idle muted, running success, waiting warning) and the red of
 * `7+` is activity intensity ONLY — it is not an error, it never reclassifies
 * the row's status, notice, lifecycle, or routing, and it never makes a busy
 * card read as failed.
 */
function countEmphasisRole(count: number): SidebarThemeRole {
  if (count <= 0) return "statusIdle";
  if (count <= 2) return "statusRunning";
  if (count <= 6) return "statusWaiting";
  return "statusError";
}

/**
 * The count row's exact text and semantic roles, classified once for every
 * renderer. A missing/invalid count stays `unknown` in its existing exact
 * plaintext and takes the shared dim `statusUnknown` role, the same one
 * an unknown agent state and `input unknown` use; only an OBSERVED NUMBER takes an
 * activity band, and each of the two counts is banded independently. A category
 * the row's observer declared unreportable renders the shared not-applicable word
 * instead, also ordinary pane text and never a zero. Both labeled cells are always
 * drawn, including when neither category was observed; there is no combined
 * fallback row, and no role changes the row's text, width, or layout.
 */
function cardBackgroundSegments(item: SessionStatusFacts): CardBackgroundSegment[] {
  const tasksReportable = !isNativeCategoryUnsupported(item.statusSupport, "tasks");
  const shellsReportable = !isNativeCategoryUnsupported(item.statusSupport, "shells");
  const tasks = tasksReportable ? sanitizeCount(item.activeTasks) : null;
  const shells = shellsReportable ? sanitizeCount(item.activeShells) : null;
  return [
    tasks === null
      ? {
        label: "bg tasks ",
        value: tasksReportable ? "unknown" : NATIVE_STATUS_NOT_APPLICABLE_TEXT,
        role: tasksReportable ? "statusUnknown" : null,
      }
      : { label: "bg tasks ", value: String(tasks), role: countEmphasisRole(tasks) },
    shells === null
      ? {
        label: "shells ",
        value: shellsReportable ? "unknown" : NATIVE_STATUS_NOT_APPLICABLE_TEXT,
        role: shellsReportable ? "statusUnknown" : null,
      }
      : { label: "shells ", value: String(shells), role: countEmphasisRole(shells) },
  ];
}

/**
 * The ANSI-FREE background row text — the single source of truth for the plain
 * rows this host draws outside its palette, such as the Network activity
 * summary. It carries no escape sequence of any kind.
 */
export function cardBackgroundText(item: SessionStatusFacts): string {
  return cardBackgroundSegments(item).map((segment) => `${segment.label}${segment.value}`).join(" | ");
}

/**
 * The existing card status facts one remote roster DTO exposes. This adapter is
 * the only seam between a remote row and the local card renderer: the same
 * lifecycle/input/activity/unknown facts, no fabricated `SidebarItem` fields
 * (no agent dir, current file, ownership, or exit authority).
 */
export function remoteSessionStatusFacts(
  row: SidebarRemoteRosterRow,
  backendReported: boolean | undefined,
): SessionStatusFacts {
  return {
    lifecycle: row.lifecycle,
    busy: row.busy,
    pendingInput: row.pendingInput,
    inputSurface: row.inputSurface,
    activeTasks: row.activeTasks,
    activeShells: row.activeShells,
    // The owner's own declaration, carried unchanged when the owner sent one.
    ...(row.statusSupport === undefined ? {} : { statusSupport: row.statusSupport }),
    ...(row.exitCode === undefined ? {} : { exitCode: row.exitCode }),
    ...(row.backend === undefined ? {} : { backend: row.backend }),
    ...(backendReported === undefined ? {} : { backendReported }),
  };
}

/** Canonical card title facts shared by local items and projected remote rows. */
interface CardTitleFacts {
  readonly label: string;
  readonly nativeSession?: { readonly name: string } | null;
  /** Absence (or `pi`) keeps the existing label/native-name title. */
  readonly backend?: SessionBackend;
  /** `false` only for a remote row whose channel could not report a backend. */
  readonly backendReported?: boolean;
  readonly lifecycle?: SidebarItem["lifecycle"];
  readonly unavailable?: boolean;
}

/**
 * #841: true when a Pi row's caption only states that no conversation title
 * exists yet, including Pi's own empty-conversation caption (and, by the same
 * rule, a stored name that is literally that text). The reporter's
 * name-unavailable caption counts only while the row is starting or alive: on a
 * finished row it is the truthful disconnected state. Card title only: the
 * reported name, Main's header, and saved captions keep the original text.
 */
function isUntitledPiCaption(caption: string, item: CardTitleFacts): boolean {
  return (caption === PI_SESSION_STARTING_LABEL && item.nativeSession == null)
    || caption === NO_MESSAGES_CAPTION
    || (caption === PI_SESSION_NAME_UNAVAILABLE_LABEL
      && (item.lifecycle === "starting" || item.lifecycle === "alive"));
}

/**
 * Canonical card title: validated native name, else the row label, else (#841) the
 * harness name while a Pi row has no title. A remote row whose owner could not
 * report its backend keeps its own caption: its harness is unknown. A native CLI
 * row is titled by the label this host owns for it and nothing else (issue
 * #277): that label IS the stable provider label until the operator captions the
 * row, and their caption afterwards. It has no Pi conversation name to show, so
 * the card can never display an invented provider conversation name or fall back
 * to Pi-flavoured text. A remembered native row that is not a live session also
 * says so in its title, so an unavailable slot can never be mistaken for a
 * working provider session.
 */
export function cardTitle(item: CardTitleFacts): string {
  if (isNativeCliBackend(item.backend)) {
    const provider = sessionBackendDisplayLabel(item.backend);
    const label = item.label.trim();
    const caption = label.length > 0 ? label : provider;
    const title = item.unavailable === true || item.lifecycle === "error"
      ? `${caption} (unavailable)`
      : caption;
    return sanitizeBounded(title, ITEM_LABEL_INPUT_MAX_CODEPOINTS);
  }
  const caption = item.nativeSession?.name ?? item.label;
  const untitled = item.backendReported !== false && isUntitledPiCaption(caption, item);
  return sanitizeBounded(untitled ? sessionBackendDisplayLabel("pi") : caption, ITEM_LABEL_INPUT_MAX_CODEPOINTS);
}

/** One projected remote card's title, with the entry's own backend provenance. */
export function remoteCardTitle(remote: Pick<SidebarRemoteEntry, "row" | "backendReported">): string {
  return cardTitle({
    ...remote.row,
    ...(remote.backendReported === undefined ? {} : { backendReported: remote.backendReported }),
  });
}

/**
 * #912: the state-specific WORDING of that one dedicated recovery action. An
 * unavailable placeholder is retried; a proved stopped row is resumed/attached.
 * Both draw exactly one row and emit the same `retry-native-row` action with the
 * same pending, cancellation, and settlement semantics. The words come from item
 * state alone, so a pending request never resizes a card.
 */
export function nativeRowRecoveryWords(item: SidebarItem): { readonly affordance: string; readonly notice: string } {
  return recoveryWords(item.unavailable === true ? "retry" : "resume");
}

/** The words of one recovery offer, the same on a local row and a paired card. */
export function recoveryWords(recovery: SavedRowRecovery): { readonly affordance: string; readonly notice: string } {
  return recovery === "retry"
    ? { affordance: NATIVE_ROW_RETRY_AFFORDANCE, notice: "Retrying this conversation" }
    : { affordance: NATIVE_ROW_RESUME_AFFORDANCE, notice: "Opening this conversation" };
}

/**
 * The row's own bounded failure reason — its first non-empty activity line — or
 * honest absence. It is pure item state, never a width, so the number of rows a
 * flagged card draws cannot change with the pane.
 */
function rowFailureReason(item: SidebarItem): string | undefined {
  return item.activity.map((line) => sanitizeCellText(line)).find((line) => line.length > 0);
}

/**
 * #912: the first failure line of a flagged restore, in the width it actually
 * has. The full text is used whenever it fits; otherwise the subject the card
 * title already identifies is dropped so the row's whole budget carries what
 * actually went wrong instead of clipping it, and the blank prefix shrinks only
 * as far as it must (presentation, never a field) so the diagnostic words
 * themselves survive the narrowest supported pane. It is always one row.
 */
function renderNativeRestoreFailure(reason: string, cols: number, indent: string): string {
  const bounded = sanitizeBounded(reason, ACTIVITY_INPUT_MAX_CODEPOINTS);
  const full = `${indent}${bounded}`;
  if (visibleWidth(full) <= cols) return wrapRow(full, cols);
  const diagnostic = bounded.replace(/^This (?:Claude )?conversation /, "");
  const width = visibleWidth(diagnostic);
  const prefix = width + visibleWidth(indent) <= cols
    ? indent
    : " ".repeat(Math.max(0, cols - width));
  return wrapRow(`${prefix}${diagnostic}`, cols);
}

function renderActivityLines(activity: readonly string[], cols: number): string[] {
  return activity
    .map((line) => sanitizeCellText(line))
    .filter((line) => line.length > 0)
    .slice(0, ACTIVITY_LINES_MAX)
    .map((line) =>
      wrapRow(`    ${sanitizeBounded(line, ACTIVITY_INPUT_MAX_CODEPOINTS)}`, cols),
    );
}

/**
 * The truthful status text with the harness name and each semantic VALUE
 * painted independently. The `input ` label word, the generic `agent ` label,
 * the space after a harness name, and the separator are emitted with no
 * generated sequence of their own, so they read in the pane canvas foreground
 * the row wrapper restores after every generated reset. Only finite palette
 * roles add colour.
 *
 * The plaintext is `cardStatusText`, with one exception (#1132): when the row,
 * two-cell marker included, would not fit `cols` and its label is longer than
 * the generic one, the separator gives up its leading space. A `Claude` row's
 * text after the label then starts at the same cell as an `agent` row's.
 */
function cardStatusRuns(item: SessionStatusFacts, cols: number, paint: RosterPaint): string {
  const segments = cardStatusSegments(item);
  const reclaim = (segments[0]?.label.length ?? 0) > GENERIC_AGENT_LABEL.length
    && 2 + visibleWidth(cardStatusText(item)) > cols;
  return segments
    .map((segment) => {
      const label = segment.labelRole === undefined
        ? segment.label
        : `${paint(segment.labelRole)}${segment.label.trimEnd()}\x1b[0m `;
      return segment.role === null
        ? `${label}${segment.value}`
        : `${label}${paint(segment.role)}${segment.value}\x1b[0m`;
    })
    .join(reclaim ? "| " : " | ");
}

/**
 * The same honest count facts as `cardBackgroundText`, with ONLY the VALUE
 * painted. The `bg tasks ` / `shells ` labels and the ` | ` separator carry no
 * generated sequence of their own; an observed number takes its activity band,
 * an `unknown` value the shared dim `statusUnknown` role, and a declared
 * not-applicable word stays on the neutral canvas. Stripping the finite palette
 * sequences reproduces `cardBackgroundText` byte for byte.
 */
function cardBackgroundRuns(item: SessionStatusFacts, paint: RosterPaint): string {
  return cardBackgroundSegments(item)
    .map((segment) => segment.role === null
      ? `${segment.label}${segment.value}`
      : `${segment.label}${paint(segment.role)}${segment.value}\x1b[0m`)
    .join(" | ");
}

/**
 * The count row's leading spacer. The two-cell indent is presentation, not a
 * fixed field: when the pane leaves less room (for example the scrollbar lane
 * reserves one column), keep the complete labelled row in the available text
 * columns by reducing only that blank prefix. It never removes a label or
 * value, wraps the row, or alters the count text itself.
 */
function cardBackgroundLine(item: SessionStatusFacts, cols: number, paint: RosterPaint): string {
  const text = cardBackgroundRuns(item, paint);
  // Only the production wide list widths adapt: 35 without the lane and 34
  // with it. Narrow overlay panes keep the existing two-cell marker and
  // ellipsis behavior rather than moving the count row into the activity shape.
  const indent = cols >= 34 ? Math.min(2, Math.max(0, cols - visibleWidth(text))) : 2;
  return `${" ".repeat(indent)}${text}`;
}

/**
 * #822: the card's callback line, directly under the background counts and at
 * their indent, or nothing when the row has no such state. The `callbacks ` label
 * stays on the neutral canvas like every card label; only the value takes the
 * same `statusError` role as `error` and a 7+ activity count. A pause the user
 * chose (#1060) is not a fault, so its value takes the quiet `statusIdle` role.
 */
function cardCallbackLine(value: unknown, cols: number, paint: RosterPaint): string | undefined {
  const state = callbackDeliveryOf(value);
  if (state === undefined) return undefined;
  return wrapRow(`  callbacks ${paint(state.state === "paused" ? "statusIdle" : "statusError")}${nativeCallbackDeliveryCardValue(state)}\x1b[0m`, cols);
}

/**
 * #912: the flagged row's dedicated Retry affordance row, or nothing for every
 * row Main did not flag. The literal word `Retry` leads so a narrow pane's
 * truncation can never hide the offer, and the row's own first activity line —
 * the bounded failure reason Main already put on the row — is appended only
 * when the card is collapsed and would otherwise draw no reason at all, so the
 * reason is stated exactly once at every expansion. It is one row of pure item
 * state: a pending request, a notice, or a focus change never changes it.
 */
function cardRetryLines(item: SidebarItem, cols: number, collapsed: boolean): string[] {
  if (!offersNativeRowRetry(item)) return [];
  const lines = [wrapRow(nativeRowRecoveryWords(item).affordance, cols)];
  // A collapsed card draws no activity rows, so the failure reason this action
  // acts on gets its OWN bounded row: a narrow pane may truncate either row,
  // but the action label can never consume the reason.
  const reason = collapsed ? rowFailureReason(item) : undefined;
  if (reason !== undefined) {
    lines.push(item.unavailable === true
      ? renderNativeRestoreFailure(reason, cols, "  ")
      : wrapRow(`  ${sanitizeBounded(reason, ACTIVITY_INPUT_MAX_CODEPOINTS)}`, cols));
  }
  return lines;
}

/** True for a card Space can expand or collapse. */
export function isExpandableEntry(entry: RosterEntry): boolean {
  return entry.kind === "item" || entry.kind === "remote";
}

/**
 * Rendered height of one entry: local cards are 3/5 rows, remote cards 4/6,
 * actions 1. A card whose row reports callbacks down or paused (#822) is one row
 * taller, expanded or collapsed. This count is exactly what `rosterEntryLines`
 * draws, so the hit map and the height fence stay in step.
 */
export function rosterEntryHeight(entry: RosterEntry | undefined, collapsed: boolean): number {
  if (entry?.kind === "diagnostics") return DIAGNOSTICS_ENTRY_ROWS;
  if (entry?.kind === "remote") {
    const callback = entry.remote !== undefined && callbackDeliveryOf(entry.remote.row.callbackDelivery) !== undefined ? 1 : 0;
    return (collapsed ? REMOTE_CARD_COLLAPSED_ROWS : REMOTE_CARD_EXPANDED_ROWS) + callback
      + (entry.remote !== undefined && remoteRecoveryOffer(entry.remote) !== undefined ? 1 : 0);
  }
  if (entry?.kind !== "item" || entry.item === undefined) return 1;
  const callback = callbackDeliveryOf(entry.item.callbackDelivery) !== undefined ? 1 : 0;
  // #912: a flagged row draws its dedicated affordance row, and a collapsed
  // flagged row draws the failure reason as a second row of its own (an
  // expanded card already draws that reason in its activity rows).
  const retryRows = offersNativeRowRetry(entry.item)
    ? (collapsed && rowFailureReason(entry.item) !== undefined ? 2 : 1)
    : 0;
  // #953: a row Main is waiting to restore draws its one fixed explanation row,
  // collapsed or expanded.
  const waitingRows = offersClaudeRestoreWait(entry.item) ? 1 : 0;
  return (collapsed ? CARD_COLLAPSED_ROWS : CARD_EXPANDED_ROWS) + callback + retryRows + waitingRows;
}

/**
 * Insertion markers of an unfinished move, drawn in rows the roster already
 * draws. `^`/`v` sit in the destination card's OWN marker column (the same two
 * cells the selection marker uses), so they are never clipped or ellipsized at
 * any pane width and add no row, no column, and no permanent layout. `^`
 * means the moved card lands above that card, `v` below it.
 */
const INSERTION_MARKERS = { before: "^ ", after: "v " } as const;

/** How one entry is presented in the frame being drawn. */
export interface RosterEntryLook {
  readonly cols: number;
  readonly selected: boolean;
  /** False while Main has the keyboard: the navigation highlight then yields. */
  readonly navigating: boolean;
  readonly collapsed: boolean;
  /** This is the card an unfinished move is carrying. */
  readonly moving: boolean;
  /** This is the destination card, and the side the moved card lands on. */
  readonly insertion: "before" | "after" | undefined;
  /** The conversation Main actually displays; never inferred from the highlight. */
  readonly mainOwner: SidebarMainOwnerKey | undefined;
  readonly paint: RosterPaint;
}

/**
 * One entry's rows. Native-session cards: a title line holding ONLY the
 * sanitized canonical title, a status line (selection marker plus
 * observed/unknown agent and input state), an honest background-count
 * line, and — when expanded — two generic sanitized activity rows. A remote
 * card inserts exactly one indented owner-host line directly under the title.
 */
export function rosterEntryLines(entry: RosterEntry, look: RosterEntryLook): string[] {
  const { cols, selected, navigating, collapsed, paint } = look;
  const marker = look.moving ? ">>" : selected ? "> " : "  ";
  if (entry.kind === "item" && entry.item !== undefined) return itemCardLines(entry.item, marker, look);
  if (entry.kind === "remote") {
    // A projected remote card always carries its structured facts; if one
    // somehow does not, draw an honest placeholder instead of falling
    // through to a host action row that could be mistaken for Quit host.
    return entry.remote === undefined
      ? [wrapRow(`${marker}Remote session unavailable`, cols)]
      : remoteCardLines(entry.remote, marker, look, collapsed);
  }
  if (entry.kind === "diagnostics" && entry.warning !== undefined) {
    const warning = entry.warning;
    const count = warning.count > 9999 ? "9999+" : String(warning.count);
    const title = warning.count > 0 ? `! Terminal diagnostics (${count})` : "! Terminal diagnostics";
    // Appends are queued asynchronously with no per-record acknowledgement,
    // so a healthy status only points at the log and never claims a save
    // completed. A known persistence failure is shown explicitly.
    const status = warning.logStatus === "ok"
      ? "details: diagnostics log"
      : `NOT saved: ${terminalDiagnosticsFailurePhrase(warning.logFailure)}`;
    return [
      wrapRow(`${marker}${title}`, cols, selected && navigating ? paint("selected") : paint("title")),
      wrapRow(`  ${status}`, cols, paint("secondary")),
      wrapRow("  enter clears warning", cols),
    ];
  }
  // ONE grouped Settings row (#613): there is no independent Network or Host
  // shortcuts row. Pending-request discoverability stays in the roster's own
  // bounded alert band, and the Network row inside Settings carries the count.
  const text = entry.kind === "saved"
    ? `${marker}Saved conversations`
    : entry.kind === "new"
      ? `${marker}New session`
      : entry.kind === "settings"
        ? `${marker}Settings`
        : `${marker}Quit host`;
  // Host-owned action rows take the palette's selection target while a
  // sidebar-owned surface has focus; they are never the native active owner.
  return [wrapRow(text, cols, selected && navigating ? paint("selected") : undefined)];
}

/**
 * The card's title style. The navigation target keeps its own highlight even
 * when that card is also the conversation that owns Main: the left highlight is
 * what the operator is pointing at, so it wins on the overlap. As soon as
 * navigation moves to another card, or Main has the keyboard, the owner
 * reclaims its brighter owner title. The two never merge on one card.
 */
function cardTitleStyle(ownsMain: boolean, { selected, navigating, paint }: RosterEntryLook): string {
  if (selected && navigating) return paint("selected");
  return ownsMain ? paint("activeMain") : paint("title");
}

/** The insertion marker of a previewed move reuses the destination card's own marker column. */
function statusMarker(marker: string, insertion: RosterEntryLook["insertion"]): string {
  return insertion === undefined ? marker : INSERTION_MARKERS[insertion];
}

/** Exactly two activity rows, blank when the row reported fewer. */
function activityRows(activity: readonly string[], cols: number): string[] {
  const lines = renderActivityLines(activity, cols);
  while (lines.length < ACTIVITY_LINES_MAX) lines.push(wrapRow("", cols));
  return lines;
}

function itemCardLines(item: SidebarItem, marker: string, look: RosterEntryLook): string[] {
  const { cols, collapsed, mainOwner, paint } = look;
  const ownsMain = mainOwner?.kind === "local" && mainOwner.id === item.id;
  const lines = [
    wrapRow(cardTitle(item), cols, cardTitleStyle(ownsMain, look)),
    wrapRow(`${statusMarker(marker, look.insertion)}${cardStatusRuns(item, cols, paint)}`, cols),
  ];
  // #953: the waiting row's fixed explanation is its own row, directly under
  // the status line and drawn collapsed or expanded, so the reason is never
  // hidden by a collapsed card. It is one fixed line of item state: a
  // pending request, a notice, or a focus change never changes it.
  if (offersClaudeRestoreWait(item)) lines.push(wrapRow(CLAUDE_RESTORE_WAITING_DETAIL, cols));
  lines.push(wrapRow(cardBackgroundLine(item, cols, paint), cols));
  const callback = cardCallbackLine(item.callbackDelivery, cols, paint);
  if (callback !== undefined) lines.push(callback);
  if (!collapsed) {
    const activity = activityRows(item.activity, cols);
    // #912: the flagged restore's first failure row gets the same width-aware
    // formatting as the collapsed card, in place and without changing height.
    const restoreReason = item.unavailable === true && offersNativeRowRetry(item)
      ? rowFailureReason(item)
      : undefined;
    if (restoreReason !== undefined) activity[0] = renderNativeRestoreFailure(restoreReason, cols, "    ");
    lines.push(...activity);
  }
  // The dedicated affordance is the card's last row (with the failure reason
  // as its own row when the card is collapsed), and it never replaces
  // another row.
  lines.push(...cardRetryLines(item, cols, collapsed));
  return lines;
}

/**
 * One projected remote card at the local card shape plus exactly one line:
 * an ordinary indented owner-host line directly under the canonical title.
 * It reuses the bounded title/status/background/activity wording through the
 * remote display-facts adapter, keeps the honest current-vs-stale mark on the
 * host line ahead of the variable-length friendly label, and never draws the
 * owner workspace path, invents a local status, agent dir, or current file.
 */
function remoteCardLines(remote: SidebarRemoteEntry, marker: string, look: RosterEntryLook, collapsed: boolean): string[] {
  const { cols, mainOwner, paint } = look;
  const facts = remoteSessionStatusFacts(remote.row, remote.backendReported);
  // Only Main's structured report of this exact card makes it the owner.
  const ownsMain = mainOwner?.kind === "remote"
    && mainOwner.hostId === remote.hostId
    && mainOwner.hostRunId === remote.hostRunId
    && mainOwner.rowId === remote.row.id;
  const hostLabel = sanitizeBounded(remote.hostLabel, PEER_LABEL_MAX_CODEPOINTS);
  // Staleness leads the variable-length owner label so clipping can never
  // hide the honest observation behind a long friendly name. Only the actual
  // sanitized hostname takes the palette's remote-host foreground; the
  // indentation, the `host ` word, and `[stale] ` stay ordinary pane text.
  const stale = remote.rosterState === "stale" ? "[stale] " : "";
  // The marker stays visible at every width. Only the optional hub name
  // yields space to the owner and its stale indicator.
  const relayLabel = remote.relayLabel === undefined
    ? undefined
    : sanitizeBounded(remote.relayLabel, PEER_LABEL_MAX_CODEPOINTS);
  const via = relayLabel === undefined ? "" : ` via ${relayLabel}`;
  // Leave space for the ellipsis after both markers on narrow overlays.
  let prefix = `  host ${stale}`;
  if (relayLabel !== undefined && stale !== "" && visibleWidth(`${prefix}~...`) > cols) {
    prefix = visibleWidth(`  ${stale}~...`) <= cols ? `  ${stale}` : stale;
  }
  const relayFits = relayLabel !== undefined && visibleWidth(`${prefix}~${hostLabel}${via}`) <= cols;
  const relayMarker = relayLabel === undefined ? "" : `${paint("secondary")}~\x1b[0m`;
  // The explicit reset closes the name's own run before the row's padding.
  const paintedHostLabel = `${paint("remoteHost")}${hostLabel}\x1b[0m`;
  const lines = [
    wrapRow(remoteCardTitle(remote), cols, cardTitleStyle(ownsMain, look)),
    wrapRow(`${prefix}${relayMarker}${paintedHostLabel}${relayFits ? via : ""}`, cols),
    wrapRow(`${statusMarker(marker, look.insertion)}${cardStatusRuns(facts, cols, paint)}`, cols),
    wrapRow(cardBackgroundLine(facts, cols, paint), cols),
  ];
  const callback = cardCallbackLine(remote.row.callbackDelivery, cols, paint);
  if (callback !== undefined) lines.push(callback);
  const recovery = remoteRecoveryOffer(remote);
  if (recovery !== undefined) lines.push(wrapRow(recoveryWords(recovery).affordance, cols));
  if (!collapsed) lines.push(...activityRows(remote.row.activity, cols));
  return lines;
}
