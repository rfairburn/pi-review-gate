/**
 * Operator decisions for calls the tool-protection gate denied (issue #1129).
 *
 * A denied call stays held while its entry is pending here. Every entry has its
 * own absolute deadline, counted from the denial, whether or not it was ever
 * displayed. Only an explicit, in-time Allow once on the displayed entry — Ctrl+X
 * O, Enter on the selected button, or a click on it — allows it; every other
 * ending — Keep blocked, expiry, {@link ToolProtectionOverrideQueue.clear}, a
 * host without a custom UI, or a host that closes the modal — keeps the call
 * blocked.
 *
 * One custom overlay stays open for as long as the queue is nonempty and
 * advances in place. Pi brackets each `ui.custom` with `ui_prompt_start` and
 * `ui_prompt_end`, which the session-host reporter already presents as Input, so
 * that indicator covers exactly the pending period without a second signal.
 */

import {
  isKeyRelease, isKeyRepeat, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi,
  type TuiMouseEvent, type TuiMouseEventResult,
} from "pi-session-host-tui";
import { publishForegroundEscape } from "../foreground-escape";
import { isEscapeTerminalInput } from "../pi";
import { isRecord } from "../record-guard";
import { visibleTerminalText } from "../tool-result-text";
import { auditDisplayTheme, type AuditDisplayColor } from "./display";

import type { ToolProtectionOverrideProposal } from "./coordinator";

interface PendingOverride {
  readonly proposal: ToolProtectionOverrideProposal;
  readonly deadline: number;
  readonly callId: string | undefined;
  readonly resolve: (allowed: boolean) => void;
}

interface OverrideSurface {
  /** Redraw the current queue head and rearm the countdown. */
  refresh(): void;
  close(): void;
}

/** The members of Pi's live TUI that the modal uses. */
interface OverrideTui {
  readonly terminal: { readonly rows: number };
  requestRender(): void;
}

/** The last rendered frame, which is what the operator sees and points at. */
interface DrawnFrame {
  readonly entry: PendingOverride;
  readonly width: number;
  readonly height: number;
}

const MODAL_WIDTH = 72;
const MAX_OPERATION_ROWS = 12;
const MAX_REASON_ROWS = 6;
/** The decision buttons, drawn in this order directly above the bottom border. */
const BUTTONS = [
  { allow: true, label: "[Allow once]    Ctrl+X O" },
  { allow: false, label: "[Keep blocked]  Esc     " },
] as const;
/** Columns before a button: the modal's left border and padding. */
const BUTTON_LEFT = 2;
/** A selection marker column pair, then the equally wide labels. */
const BUTTON_WIDTH = 2 + BUTTONS[0].label.length;
/**
 * A double-click must not answer the next call under the same button.
 */
const POINTER_GUARD_MS = 500;
/** Borders, header and buttons; three spacer rows are added when they fit. */
const FIXED_ROWS = 3 + BUTTONS.length;
const SPACER_ROWS = 3;

export class ToolProtectionOverrideQueue {
  /** FIFO; the head is the displayed entry. */
  private readonly pending: PendingOverride[] = [];
  private surface: OverrideSurface | undefined;

  /** Resolves `true` only when the operator allows this exact call in time. */
  request(ctx: unknown, proposal: ToolProtectionOverrideProposal, timeoutMs: number, signal?: AbortSignal, callId?: string): Promise<boolean> {
    if (signal?.aborted) return Promise.resolve(false);
    return new Promise((resolve) => {
      const abort = () => this.settle(entry, false);
      const entry: PendingOverride = {
        proposal,
        callId,
        deadline: Date.now() + timeoutMs,
        resolve: allowed => {
          signal?.removeEventListener("abort", abort);
          resolve(allowed);
        },
      };
      signal?.addEventListener("abort", abort, { once: true });
      this.pending.push(entry);
      if (this.surface) this.surface.refresh();
      else this.open(ctx);
    });
  }

  /** An ended native invocation can no longer be released. */
  retire(callId: string | undefined): void {
    if (!callId) return;
    const entry = this.pending.find(item => item.callId === callId);
    if (entry) this.settle(entry, false);
  }

  /** Keep every pending call blocked and close the modal. */
  clear(): void {
    const abandoned = this.pending.splice(0);
    this.surface?.close();
    for (const entry of abandoned) entry.resolve(false);
  }

  private settle(entry: PendingOverride, allow: boolean): void {
    const index = this.pending.indexOf(entry);
    if (index < 0) return;
    this.pending.splice(index, 1);
    // A key can be dispatched before an already-due expiry timer.
    entry.resolve(allow && Date.now() < entry.deadline);
    if (this.pending.length === 0) this.surface?.close();
    else this.surface?.refresh();
  }

  private open(ctx: unknown): void {
    let tui: OverrideTui | undefined;
    let done: (() => void) | undefined;
    let overlay: { isFocused(): boolean } | undefined;
    let countdown: ReturnType<typeof setTimeout> | undefined;
    /** The entry Ctrl+X was pressed for; it never carries over to the next one. */
    let chordEntry: PendingOverride | undefined;
    /** The entry Allow once is selected for; any other head has Keep blocked selected. */
    let allowEntry: PendingOverride | undefined;
    let drawn: DrawnFrame | undefined;
    let repeatGuard: { entry: PendingOverride; allow: boolean; until: number } | undefined;
    /** The button a left press landed on, for the click that may complete it. */
    let pressed: { readonly entry: PendingOverride; readonly allow: boolean } | undefined;

    const isCurrent = (): boolean => this.surface === surface;
    const abandon = (): void => {
      if (isCurrent()) this.clear();
    };
    const handleInput = (data: string): void => {
      const head = this.pending[0];
      // A held key must not answer the entry that replaces the one it answered.
      if (!isCurrent() || !head || isKeyRelease(data) || isKeyRepeat(data)) return;
      const chordStarted = chordEntry === head;
      chordEntry = undefined;
      if (isEscapeTerminalInput(data)) this.settle(head, false);
      else if (matchesKey(data, "ctrl+x")) chordEntry = head;
      else if (chordStarted && (matchesKey(data, "o") || matchesKey(data, "shift+o"))) this.settle(head, true);
      // These answer what is on screen, so they wait until the head is drawn.
      else if (drawn?.entry !== head) return;
      else if (matchesKey(data, "up")) allowEntry = head;
      else if (matchesKey(data, "down")) allowEntry = undefined;
      else if (matchesKey(data, "enter")) this.settle(head, allowEntry === head);
    };
    /** Pi sends `click` only after a press and release on the same cell. */
    const handleMouse = (event: TuiMouseEvent): TuiMouseEventResult | undefined => {
      if (event.type !== "press" && event.type !== "click") return undefined;
      const started = pressed;
      pressed = undefined;
      const button = event.button === "left" && drawn ? buttonAt(drawn, event) : undefined;
      const head = this.pending[0];
      if (!isCurrent() || !head || !drawn || !button) return undefined;
      if (event.type === "press") {
        const repeat = repeatGuard?.entry === head && repeatGuard.allow === button.allow && Date.now() < repeatGuard.until;
        if (drawn.entry === head && !repeat) pressed = { entry: head, allow: button.allow };
      } else if (started?.entry === head && started.allow === button.allow) {
        this.settle(head, button.allow);
        const next = this.pending[0];
        if (next) repeatGuard = { entry: next, allow: button.allow, until: Date.now() + POINTER_GUARD_MS };
      }
      return { handled: true, render: false };
    };
    const surface: OverrideSurface = {
      refresh: () => {
        clearTimeout(countdown);
        if (!isCurrent()) return;
        // After suspend the wall clock may have advanced past one or more
        // deadlines before their relative timers had a chance to fire.
        const now = Date.now();
        let nextExpiry = Infinity;
        for (let i = this.pending.length - 1; i >= 0; i--) {
          const entry = this.pending[i]!;
          if (entry.deadline <= now) {
            this.pending.splice(i, 1);
            entry.resolve(false);
          } else nextExpiry = Math.min(nextExpiry, entry.deadline - now);
        }
        const head = this.pending[0];
        if (!head) return surface.close();
        tui?.requestRender();
        const nextSecond = (head.deadline - now) % 1000 || 1000;
        countdown = setTimeout(surface.refresh, Math.min(nextSecond, nextExpiry));
      },
      close: () => {
        this.surface = undefined;
        clearTimeout(countdown);
        retireEscape();
        done?.();
      },
    };
    this.surface = surface;
    // Review and command cancellation read raw Escape before the focused
    // overlay does; this lease makes them hand it to the modal instead.
    const retireEscape = publishForegroundEscape(ctx, {
      handleInput,
      isCurrent,
      isForeground: () => overlay?.isFocused() === true,
    });
    surface.refresh();
    if (!isCurrent()) return;

    try {
      const ui = isRecord(ctx) ? ctx.ui : undefined;
      if (!isRecord(ui) || typeof ui.custom !== "function") {
        abandon();
        return;
      }
      const closed: unknown = ui.custom(
        (hostTui: OverrideTui, theme: unknown, _keybindings: unknown, close: () => void) => {
          tui = hostTui;
          done = close;
          if (!isCurrent()) close();
          return {
            render: (width: number): string[] => {
              const head = this.pending[0];
              if (!head) return [];
              const lines = renderOverride(head, this.pending.length, allowEntry === head, width, hostTui.terminal.rows, theme);
              drawn = { entry: head, width, height: lines.length };
              return lines;
            },
            handleInput,
            handleMouse,
            invalidate: (): void => {},
            // Pi disposes without calling done() on reload and session switches.
            dispose: abandon,
          };
        },
        {
          overlay: true,
          overlayOptions: { width: MODAL_WIDTH, anchor: "center" },
          onHandle: (handle: { isFocused(): boolean }) => { overlay = handle; },
        },
      );
      // A host that ends the surface by itself has not recorded a decision.
      void Promise.resolve(closed).then(abandon, abandon);
    } catch {
      abandon();
    }
  }
}

/** The button whose drawn cells contain the event, if any. */
function buttonAt(frame: DrawnFrame, event: TuiMouseEvent): typeof BUTTONS[number] | undefined {
  // Pi reports the bounds of the frame the press landed on.
  if (event.width !== frame.width || event.height !== frame.height) return undefined;
  const column = event.x - BUTTON_LEFT;
  if (column < 0 || column >= Math.min(BUTTON_WIDTH, frame.width - 2 * BUTTON_LEFT)) return undefined;
  return BUTTONS[event.y - (frame.height - 1 - BUTTONS.length)];
}

function renderOverride(
  entry: PendingOverride,
  total: number,
  allowSelected: boolean,
  width: number,
  terminalRows: number,
  themeValue: unknown,
): string[] {
  const theme = auditDisplayTheme(themeValue);
  const paint = (color: AuditDisplayColor, text: string): string => theme ? theme.fg(color, text) : text;
  const inner = Math.max(1, width - 2 * BUTTON_LEFT);
  const { proposal } = entry;

  const spacer = terminalRows >= FIXED_ROWS + SPACER_ROWS + 2 ? [""] : [];
  const buttons = BUTTONS.map(({ allow, label }) => {
    const button = allow === allowSelected ? paint("accent", `→ ${label}`) : `  ${label}`;
    const hint = allow ? "↑↓ Select" : "Enter Confirm";
    return inner >= BUTTON_WIDTH + 16 ? button + hint.padStart(inner - BUTTON_WIDTH) : button;
  });
  const contentRows = terminalRows - FIXED_ROWS - spacer.length * SPACER_ROWS;
  const reason = clipRows(
    `${proposal.auditorError ? "Auditor error" : "Auditor"}: ${proposal.reason}`,
    inner,
    Math.min(MAX_REASON_ROWS, Math.floor(contentRows / 2)),
  );
  const fields = operationFields(proposal.input);
  const operationRows = Math.min(MAX_OPERATION_ROWS, contentRows - reason.length);
  // Share the rows so one long field cannot push another out of sight.
  const operation = fields.length <= operationRows
    ? fields.flatMap((field) => clipRows(field, inner, Math.floor(operationRows / fields.length)))
    : clipRows(fields.join("\n"), inner, operationRows);

  const seconds = Math.max(0, Math.ceil((entry.deadline - Date.now()) / 1000));
  const status = `1 of ${total}    ${seconds}s`;
  const title = truncateToWidth(`BLOCKED · ${displayText(proposal.toolName)}`, Math.max(1, inner - visibleWidth(status) - 2), "…");
  const gap = " ".repeat(Math.max(1, inner - visibleWidth(title) - visibleWidth(status)));

  const row = (text: string): string => {
    const fitted = truncateToWidth(text, inner, "…");
    return `│ ${fitted}${" ".repeat(Math.max(0, inner - visibleWidth(fitted)))} │`;
  };
  const heading = truncateToWidth("─ Tool protection ", width - 2, "");
  return [
    `╭${heading}${"─".repeat(Math.max(0, width - 2 - visibleWidth(heading)))}╮`,
    row(`${paint("error", title)}${gap}${status}`),
    ...[...spacer, ...operation, ...spacer].map(row),
    ...reason.map((line) => row(paint(proposal.auditorError ? "warning" : "error", line))),
    ...[...spacer, ...buttons].map(row),
    `╰${"─".repeat(Math.max(0, width - 2))}╯`,
  ];
}

/** Every input field; a lone string argument such as `command` needs no label. */
function operationFields(input: unknown): string[] {
  if (!isRecord(input)) return [fieldText(input)];
  const fields = Object.entries(input);
  if (fields.length === 1 && typeof fields[0]![1] === "string") return [fields[0]![1]];
  return fields.map(([name, value]) => `${name}: ${fieldText(value)}`);
}

function fieldText(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return "(value cannot be displayed)";
  }
}

/** Wrap untrusted text to at most `maximum` rows, disclosing anything left out. */
function clipRows(text: string, width: number, maximum: number): string[] {
  const limit = Math.max(1, maximum);
  // Bounds the work per redraw; anything past it could not fit anyway.
  const bounded = text.slice(0, limit * width * 2);
  const rows = wrapTextWithAnsi(displayText(bounded), width);
  if (rows.length <= limit && bounded.length === text.length) return rows;
  const marker = "… (truncated)";
  return [...rows.slice(0, limit - 1), limit === 1 ? `${truncateToWidth(rows[0] ?? "", Math.max(1, width - marker.length - 1), "")} ${marker}` : marker];
}

/**
 * Visible notation for controls, and for format characters (bidi overrides,
 * zero-width) that could make the approved operation read differently.
 */
function displayText(text: string): string {
  return visibleTerminalText(text)
    .replaceAll("\t", "    ")
    .replace(/[\p{Cf}\p{Zl}\p{Zp}]/gu, (char) => `\\u{${char.codePointAt(0)!.toString(16)}}`);
}
