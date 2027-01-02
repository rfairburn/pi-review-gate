/**
 * What every native text field in the sidebar's form slot shares: the factory
 * contract Main may supply, the fixed notice for a rejected edit, the bracketed
 * paste markers, and the pointer target one complete render retains for a field.
 * No state, no I/O, and no import of the sidebar.
 */
import { visibleWidth } from "pi-session-host-tui";

import type { NativeTextFieldRegion } from "../text-field-mouse";
import type {
  SessionHostFieldRejection,
  SessionHostFieldRender,
  SessionHostFieldSubmission,
  SessionHostTextField,
} from "./field-editor";

export const BRACKETED_PASTE_START = "\x1b[200~";
export const BRACKETED_PASTE_END = "\x1b[201~";

export interface SidebarFieldFactoryOptions {
  /**
   * `plain` is bounded OWNER text: the ordinary workspace field bound (the same
   * 2048 code points the rowless create contract carries) with no local
   * filesystem completion at all. It exists so a remote workspace can be typed
   * as canonical raw text for the OWNER's filesystem without the rename field's
   * tighter name bound and without this machine reading any path.
   *
   * `text` is one generic settings value (#653): the shared field's `text`
   * kind with its own default bound, multi-line when `multiline` is true.
   */
  readonly kind: "name" | "path" | "plain" | "text";
  /** Only for `text`: allow line breaks inside the value. */
  readonly multiline?: boolean;
  /**
   * Which New-form Git clone row a factory-created field belongs to (#857),
   * so a host's factory can size or label each field distinctly. Absent means
   * the form's primary field.
   */
  readonly purpose?: "cloneUrl" | "cloneBranch";
  readonly initialText: string;
  readonly onInvalidate: () => void;
  readonly onSubmit: (submission: SessionHostFieldSubmission) => void;
  readonly onCancel: () => void;
  readonly onReject: (reason: SessionHostFieldRejection) => void;
  /**
   * Called after the field ACCEPTED a changed value (typed, pasted, completed,
   * or an asynchronous external-editor replacement) — never for a rejected
   * replacement or cursor-only movement.
   */
  readonly onChange?: (value: string) => void;
}

export interface SidebarFieldFactoryResult {
  readonly field: SessionHostTextField;
  readonly matchesCancel?: (data: string) => boolean;
  /**
   * Optional matcher for the field's effective submit key. The submission
   * provenance fence consumes the held submit key's repeat/release, so it must
   * follow the native field's configured binding (e.g. `tui.input.submit`),
   * not assume unmodified Enter.
   */
  readonly matchesSubmit?: (data: string) => boolean;
  readonly notice?: string;
  readonly hints?: {
    readonly submit: string;
    readonly cancel: string;
    readonly complete: string;
    readonly clear: string;
    readonly externalEditor: string;
  };
}

/**
 * One text field as a complete render drew it: the live field instance (an
 * identity, never a copy of its text or caret), the pane geometry, the region of
 * the field's own rows, and the field's own render key. A press may place the
 * native caret only while all of it still describes the field's last render.
 */
export interface DrawnTextField {
  readonly field: SessionHostTextField;
  readonly cols: number;
  readonly rows: number;
  readonly region: NativeTextFieldRegion;
  readonly frameKey: string;
}

/**
 * The pointer target of one drawn field. A label wider than its reserved gutter
 * (clipped by the row writer) leaves no trustworthy column origin, and a field
 * without the optional mouse methods stays keyboard-only, so neither has one.
 */
export function drawnTextField(
  field: SessionHostTextField,
  frame: SessionHostFieldRender,
  prefix: string,
  prefixWidth: number,
  top: number,
  drawnRows: number,
  cols: number,
  rows: number,
  firstRow = 0,
): DrawnTextField | undefined {
  if (visibleWidth(prefix) !== prefixWidth || drawnRows < 1 || frame.lines.length < drawnRows) return undefined;
  if (typeof field.mouseFrameKey !== "function" || typeof field.handleMouse !== "function") return undefined;
  const frameKey = field.mouseFrameKey();
  if (frameKey === undefined) return undefined;
  return Object.freeze({
    field,
    cols,
    rows,
    region: Object.freeze({
      left: prefixWidth,
      top,
      width: Math.max(1, cols - prefixWidth),
      rows: drawnRows,
      firstRow,
      height: frame.lines.length,
    }),
    frameKey,
  });
}

export function fieldRejectionNotice(reason: SessionHostFieldRejection): string {
  switch (reason) {
    case "unsafe-text": return "Unsafe terminal text was rejected";
    case "text-limit": return "Field value exceeds its limit";
    case "paste-limit": return "Pasted text exceeds the field limit";
    case "input-chunk-limit": return "Input chunk exceeds the field limit";
    case "completion-limit": return "Native completion exceeds the field limit";
    case "external-editor-failed": return "External editor did not complete; the field was not changed";
  }
}
