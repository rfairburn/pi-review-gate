import { Buffer } from "node:buffer";
import { decodePrintableKey } from "pi-session-host-tui/dist/keys.js";
import { MAX_RENAME_NAME_BYTES } from "./protocol";
import { MAX_NATIVE_CONFIG_BYTES } from "./launch";
import { completeNativeMouseEvent, type TextFieldMouseEvent, type TextFieldMouseResult } from "../text-field-mouse";
import {
  CombinedAutocompleteProvider,
  CURSOR_MARKER,
  Editor,
  getKeybindings,
  matchesKey,
  parseKey,
  renderFakeCursor,
  setKeybindings,
  sliceByColumn,
  TuiMainScreen,
  TUI_KEYBINDINGS,
  visibleWidth,
  type AutocompleteItem,
  type AutocompleteProvider,
  type AutocompleteSuggestions,
  type EditorTheme,
  type KeybindingsManager,
  type Terminal,
} from "pi-session-host-tui";

const DEFAULT_NAME_MAX_BYTES = MAX_RENAME_NAME_BYTES;
// The pinned native Editor wraps its rendered caret grapheme in exact
// BEL-terminated APC fake-cursor markers. Only those exact wrappers, derived
// from the public renderer, are removed from trusted Editor render output; the
// enclosed grapheme and the following text stay, and everything else still
// passes through the unchanged fail-closed single-line sanitizer.
const NATIVE_FAKE_CURSOR_WRAPPERS = nativeFakeCursorWrappers();
/**
 * The pinned public Editor renders `render(width)` as: top border, one row per
 * visible layout line, bottom border, then any autocomplete rows. Its editable
 * body therefore always starts at row 1, independently of the caret position.
 */
const NATIVE_EDITOR_CONTENT_ROW = 1;
/**
 * A zero-width APC string the field's Editor subclass prepends to the row its
 * PROTECTED `renderBottomBorder` hook returns (see `BodyBoundaryEditor`). The
 * row that carries it is the Editor's own bottom border, so every row between
 * the top border and it is editable body and every row after it belongs to the
 * native completion list. The marker never survives into pane text.
 */
const NATIVE_EDITOR_BODY_END_MARKER = "\x1b_pi-review-gate:editor-body-end\x07";
const PATH_MAX_CODE_POINTS = 2048;
/**
 * The UTF-8-byte bound of one generic `text` field (issue #653).
 *
 * This is not a new product limit: it IS the existing size bound of the
 * persisted review-gate config file (`MAX_NATIVE_CONFIG_BYTES`) that every
 * settings text value lives in, so no currently valid config value — a long
 * scheduled instruction or a long shared URL blocklist — can ever be refused,
 * trimmed, or truncated by the field. The field keeps the shared fail-closed
 * rule (over-limit input is rejected, never truncated), and the existing
 * single-line name/path bounds and the paste/input-chunk bound are untouched.
 *
 * It is exported so a host can name the same bound when it sizes its external
 * editor's temporary file (`runNativeExternalEditor({ maxTextBytes })`).
 */
export const MAX_TEXT_FIELD_BYTES = MAX_NATIVE_CONFIG_BYTES;
const MAX_PASTE_BYTES = 8192;
const BRACKETED_PASTE_START = "\x1b[200~";
const BRACKETED_PASTE_END = "\x1b[201~";
const ABSOLUTE_PREFIX_MASK = "\u0000";
const MAX_FIELD_DIMENSION = 1000;
const CLEAR_ACTION = "app.clear";
const TUI_COPY_ACTION = "tui.input.copy";
const SUBMIT_ACTION = "tui.input.submit";
const CANCEL_ACTION = "tui.select.cancel";
const EXTERNAL_EDITOR_ACTION = "app.editor.external";

type FieldKind = "name" | "path" | "text";
type ForcedNativeAction = "tui.select.confirm" | "tui.select.cancel" | "tui.editor.undo" | "tui.editor.cursorLineStart" | "tui.editor.cursorRight" | "tui.input.newLine";

/** The live public pi-tui keybinding manager supplied by the native host. */
export interface SessionHostFieldKeybindings {
  matches(data: string, keybinding: string): boolean;
  getDefinition?(keybinding: string): unknown;
  getKeys?(keybinding: string): readonly string[];
}

/** Effective chords of one form: how its keys match, and how its footer names them. */
export interface SessionHostFieldBindings {
  readonly matchesCancel: (data: string) => boolean;
  readonly matchesSubmit: (data: string) => boolean;
  readonly hints: {
    readonly submit: string;
    readonly cancel: string;
    readonly complete: string;
    readonly clear: string;
    readonly externalEditor: string;
  };
}

/**
 * Resolve the form chords from one keybinding manager, for forms with or
 * without a native text field. A hint leaves out every key that an earlier
 * action in the field's own order (Clear, external editor, Cancel, Submit,
 * Complete) already takes.
 */
export function resolveSessionHostFieldBindings(manager: SessionHostFieldKeybindings): SessionHostFieldBindings {
  const hint = (action: string, fallback: string, excludedActions: readonly string[] = []): string => {
    try {
      const keys = manager.getKeys?.(action);
      if (!Array.isArray(keys)) return fallback;
      const excluded = new Set(excludedActions.flatMap((binding) => manager.getKeys?.(binding) ?? []));
      const effective = keys.filter((key) => !excluded.has(key));
      return effective.length === 0 ? "unbound" : effective.join("/");
    } catch {
      return fallback;
    }
  };
  return {
    matchesCancel: (data) => !manager.matches(data, "app.clear")
      && !manager.matches(data, "app.editor.external")
      && manager.matches(data, "app.interrupt"),
    // Mirror the field's own effective submit resolution: the configured
    // `tui.input.submit` binding when it is defined, otherwise Enter. The
    // submission provenance fence uses this to consume the held key.
    matchesSubmit: (data) => {
      try {
        const defined = typeof manager.getDefinition === "function"
          ? manager.getDefinition("tui.input.submit") !== undefined
          : true;
        return defined ? manager.matches(data, "tui.input.submit") : matchesKey(data, "enter");
      } catch {
        return matchesKey(data, "enter");
      }
    },
    hints: {
      submit: hint("tui.input.submit", "enter", ["app.clear", "app.editor.external", "app.interrupt"]),
      cancel: hint("app.interrupt", "esc", ["app.clear", "app.editor.external"]),
      complete: hint("tui.input.tab", "tab", ["app.clear", "app.editor.external", "app.interrupt", "tui.input.submit"]),
      clear: hint("app.clear", "ctrl+c"),
      externalEditor: hint("app.editor.external", "ctrl+g", ["app.clear"]),
    },
  };
}

export interface SessionHostFieldSubmission {
  /** Safe value for the caller. For a completed path this is the provider's actual path, not its quoted insertion syntax. */
  readonly value: string;
  /** Exact expanded text shown/stored by the native Editor. Never shell-evaluated or normalized. */
  readonly text: string;
  /** `native-completion` is provenance from a successful native provider application. */
  readonly source: "typed" | "native-completion";
}

export type SessionHostFieldRejection =
  | "unsafe-text"
  | "text-limit"
  | "paste-limit"
  | "input-chunk-limit"
  | "completion-limit"
  | "external-editor-failed";

interface CommonFieldOptions {
  readonly kind: FieldKind;
  readonly initialText?: string;
  /** Live manager from the host, including the user's active keybindings. */
  readonly keybindings?: SessionHostFieldKeybindings;
  /** App-level action IDs may be overridden by the native host. */
  readonly actionBindings?: {
    readonly clear?: string;
    readonly submit?: string;
    readonly cancel?: string;
    readonly externalEditor?: string;
  };
  readonly onChange?: (text: string) => void;
  /** Called when async native editor/provider work requests a host redraw. */
  readonly onInvalidate?: () => void;
  readonly onSubmit?: (submission: SessionHostFieldSubmission) => void;
  readonly onCancel?: () => void;
  readonly onClear?: () => void;
  /**
   * The host owns external-editor process execution; returned text is safely
   * applied via Editor.setText.
   *
   * For a generic `text` field only, the field also reports its own effective
   * UTF-8-byte bound (issue #653), so a host can size the external editor's
   * temporary-file bound to the value it is actually editing instead of
   * raising one global limit for every field. Name and path fields keep the
   * original single-argument call exactly as it was.
   *
   * That same `text`-only call also reports whether the value is multi-line,
   * which is the host's signal to ask the external editor to preserve a final
   * line terminator (`runNativeExternalEditor({ preserveFinalLineTerminator })`).
   * Only the field knows its own line shape, and a trailing newline is real
   * content in a multi-line value, so without this report a host's unchanged
   * open-and-save round trip would silently drop it.
   */
  readonly onExternalEditor?: (
    text: string,
    maxTextBytes?: number,
    preserveFinalLineTerminator?: boolean,
  ) => string | undefined | Promise<string | undefined>;
  readonly onReject?: (reason: SessionHostFieldRejection) => void;
}

export type SessionHostFieldOptions = CommonFieldOptions & (
  | {
    readonly kind: "name";
    readonly workspaceBasePath?: never;
    /** Optional tighter 1..1024 UTF-8-byte limit; defaults to the persisted rename limit. */
    readonly maxNameBytes?: number;
  }
  | { readonly kind: "path"; readonly workspaceBasePath: string; readonly maxNameBytes?: never }
  | {
    readonly kind: "text";
    readonly workspaceBasePath?: never;
    readonly maxNameBytes?: never;
    /**
     * Allow line breaks inside the value (issue #653: the persisted-settings
     * scheduled instructions and the shared URL blocklist are multi-line).
     * Absent or false keeps the field exactly as strict a single line as the
     * existing kinds: every control byte, every terminal sequence, and every
     * line break is stripped or rejected, and Enter stays the submit chord.
     * Either way a TAB is stored as the native Editor stores it — four spaces
     * — rather than refused or deleted.
     */
    readonly multiline?: boolean;
    /**
     * Optional explicit UTF-8-byte bound, 1 through the persisted review-gate
     * config file's own size bound (`MAX_NATIVE_CONFIG_BYTES`). Absent, the
     * field accepts any value that file could ever hold, so an existing long
     * scheduled instruction or URL blocklist is never refused or truncated.
     */
    readonly maxTextBytes?: number;
  }
);

export interface SessionHostFieldRender {
  /** Sanitized text rows (single-line-safe for every kind except a multi-line `text` field), clipped and padded to `cols`. */
  readonly lines: string[];
  /** Zero-based cursor position. It is hidden if the native marker is outside the bounded frame. */
  readonly cursor: { readonly column: number; readonly row: number; readonly visible: boolean };
  /**
   * Zero-based index into `lines` where the Editor's editable body starts.
   *
   * The pinned public Editor always renders its top border first (a full-width
   * rule, or a scroll-indicator border when the value has scrolled) and its
   * editable rows after it, so the body row is stable and never depends on where
   * the caret currently sits. A host that labels the field places its label
   * beside this row. The row is present in `lines` only when the bounded frame
   * had room for it; a frame clipped to the border alone reports a `contentRow`
   * outside `lines`, which is not a renderable field.
   */
  readonly contentRow: number;
}

/**
 * The real public TUI implementation used by Editor, with only its public
 * requestRender seam delegated to the session host. Its public Terminal port
 * has no process streams and write() is a counted no-op; Main remains the only
 * real terminal owner and frame writer.
 */
export class SessionHostFieldTUI extends TuiMainScreen {
  private invalidateHost?: () => void;
  private closed = false;

  constructor(private readonly port: FieldTerminalPort, invalidateHost: () => void) {
    // TuiMainScreen is the public implementation of the public TUI interface.
    // This port is local to the field; no ProcessTerminal is constructed or started.
    super(port, false);
    this.invalidateHost = invalidateHost;
  }

  requestRender(_force?: boolean): void {
    if (this.closed) return;
    try {
      this.invalidateHost?.();
    } catch {
      // Host redraw scheduling must not escape through native editor input.
    }
  }

  resize(cols: number, rows: number): void {
    this.port.resize(cols, rows);
  }

  get terminalWriteAttempts(): number {
    return this.port.writeAttempts;
  }

  close(): void {
    this.closed = true;
    this.invalidateHost = undefined;
  }
}

/**
 * The pinned public Editor with one PROTECTED render hook observed: its bottom
 * border row is tagged with {@link NATIVE_EDITOR_BODY_END_MARKER}. Nothing else
 * changes — the border text, the body, the completion rows, and every editing,
 * caret, and mouse rule are the Editor's own — and no private member is read.
 * The host uses the tagged row only to tell drawn body rows from drawn
 * completion rows, so a host-synthesized caret click can never land on (and so
 * never apply or confirm) a completion item while the list is visible.
 */
class BodyBoundaryEditor extends Editor {
  protected override renderBottomBorder(width: number, hiddenLineCount: number): string {
    return NATIVE_EDITOR_BODY_END_MARKER + super.renderBottomBorder(width, hiddenLineCount);
  }
}

/**
 * Reusable text-field adapter backed by the pinned public pi-tui Editor. The
 * wrapper adds field limits, single-line paste/control safety and app actions;
 * all cursor, word, kill/yank, undo, grapheme, paste, and completion editing
 * remains in Editor itself.
 */
export class SessionHostTextField {
  readonly tui: SessionHostFieldTUI;
  /** The actual public Editor instance; callers should prefer this field's bounded methods. */
  readonly editor: Editor;
  /** The actual native path provider (absent for name fields). */
  readonly nativeAutocompleteProvider?: CombinedAutocompleteProvider;
  /** The public provider seam installed on Editor (decorated only for absolute-path routing). */
  readonly autocompleteProvider?: AutocompleteProvider;
  readonly workspaceBasePath?: string;

  private readonly options: SessionHostFieldOptions;
  private readonly actionBindings: Required<NonNullable<SessionHostFieldOptions["actionBindings"]>>;
  private readonly liveKeybindings?: SessionHostFieldKeybindings;
  private readonly maxNameBytes: number;
  /** Effective UTF-8-byte bound of a generic `text` field; unused by other kinds. */
  private readonly maxTextBytes: number;
  /** True only for an explicitly multi-line generic `text` field. */
  private readonly multiline: boolean;
  private acceptedText = "";
  private acceptedStoredText = "";
  private acceptedCursor = { line: 0, col: 0 };
  private suppressNativeChange = false;
  private settled = false;
  private disposed = false;
  private pasteStartCarry = "";
  private pasteEndCarry = "";
  private pasteParts: string[] | undefined;
  private pasteBytes = 0;
  private pasteOverflow = false;
  private pendingCompletion?: CompletionProvenance;
  private activeCompletion?: CompletionProvenance;
  private lastAutocompleteMaxVisible = -1;
  private revision = 0;
  private nativeJumpTargetPending = false;
  /**
   * Geometry of the last bounded native render, used only to fence mouse
   * input to the frame the host actually drew. It holds no text or caret of
   * its own: the Editor stays the single source of truth for both.
   */
  private mouseFrame?: {
    readonly cols: number;
    readonly drawnRows: number;
    readonly renderedRows: number;
    /** The Editor's own bottom-border row in that render, or -1 when it was not identified exactly once. */
    readonly bottomBorderRow: number;
    readonly key: string;
  };
  /** True once anything may have changed the Editor's layout since that render. */
  private mouseFrameDirty = true;

  constructor(options: SessionHostFieldOptions) {
    const requestedNameLimit = options.kind === "name" ? options.maxNameBytes : undefined;
    this.maxNameBytes = requestedNameLimit === undefined ? DEFAULT_NAME_MAX_BYTES : requestedNameLimit;
    if (!Number.isSafeInteger(this.maxNameBytes) || this.maxNameBytes < 1 || this.maxNameBytes > DEFAULT_NAME_MAX_BYTES) {
      throw new Error(`Session host field maxNameBytes must be an integer between 1 and ${DEFAULT_NAME_MAX_BYTES}`);
    }
    this.multiline = options.kind === "text" && options.multiline === true;
    const requestedTextLimit = options.kind === "text" ? options.maxTextBytes : undefined;
    this.maxTextBytes = requestedTextLimit === undefined ? MAX_TEXT_FIELD_BYTES : requestedTextLimit;
    if (!Number.isSafeInteger(this.maxTextBytes)
      || this.maxTextBytes < 1
      || this.maxTextBytes > MAX_TEXT_FIELD_BYTES) {
      throw new Error(`Session host field maxTextBytes must be an integer between 1 and ${MAX_TEXT_FIELD_BYTES}`);
    }

    // The one input boundary of a field value. A generic `text` field applies
    // the pinned native Editor's own storage normalization (TAB to four
    // spaces; CR and CRLF to LF when multi-line) BEFORE the safety
    // comparison, the limit check, and the Editor write below, so a valid
    // value spelled with tabs or Windows line endings opens instead of being
    // refused for the very normalization the Editor performs. Name and path
    // fields get their input verbatim.
    const initialText = normalizeFieldInput(options.kind, this.multiline, options.initialText ?? "");
    const safeInitial = sanitizeForKind(options.kind, this.multiline, initialText);
    if (safeInitial !== initialText) {
      throw new Error(this.multiline
        ? "Session host field initial text must be safe text without terminal controls"
        : "Session host field initial text must be safe single-line text");
    }
    if (!this.isWithinLimit(options.kind, initialText)) {
      throw new Error(`Session host field initial text exceeds its ${options.kind} limit`);
    }
    if (options.kind === "path") {
      const safeBase = sanitizeSingleLine(options.workspaceBasePath);
      if (safeBase !== options.workspaceBasePath || options.workspaceBasePath.length === 0
        || codePointLength(options.workspaceBasePath) > PATH_MAX_CODE_POINTS) {
        throw new Error("Session host field workspaceBasePath must be safe, bounded, single-line text");
      }
      this.workspaceBasePath = options.workspaceBasePath;
    }

    this.options = options;
    this.actionBindings = {
      clear: options.actionBindings?.clear ?? CLEAR_ACTION,
      submit: options.actionBindings?.submit ?? SUBMIT_ACTION,
      cancel: options.actionBindings?.cancel ?? CANCEL_ACTION,
      externalEditor: options.actionBindings?.externalEditor ?? EXTERNAL_EDITOR_ACTION,
    };
    this.liveKeybindings = options.keybindings ?? getKeybindings();

    const port = new FieldTerminalPort();
    this.tui = new SessionHostFieldTUI(port, () => {
      // Any native redraw request (typing, async completion, setText) means the
      // last drawn frame no longer proves where the Editor's rows are.
      this.mouseFrameDirty = true;
      if (!this.disposed && !this.settled) options.onInvalidate?.();
    });
    try {
      this.editor = new BodyBoundaryEditor(this.tui, IDENTITY_EDITOR_THEME);
      this.editor.focused = true;
      this.editor.disableSubmit = true;
      this.editor.onChange = (text) => this.handleNativeChange(text);
      this.suppressNativeChange = true;
      this.editor.setText(initialText);
      this.suppressNativeChange = false;
      this.acceptedText = this.expandedEditorText();
      this.acceptedStoredText = this.editor.getText();
      this.acceptedCursor = this.editor.getCursor();

      if (options.kind === "path") {
        const provider = new CombinedAutocompleteProvider([], options.workspaceBasePath, null);
        this.nativeAutocompleteProvider = provider;
        this.autocompleteProvider = decorateAbsolutePathProvider(provider, (surfaceText, pathValue) => {
          if (sanitizeSingleLine(pathValue) === pathValue) {
            this.pendingCompletion = { surfaceText, pathValue };
          }
        });
        this.editor.setAutocompleteProvider(this.autocompleteProvider);
      }
    } catch (error) {
      this.suppressNativeChange = false;
      this.tui.close();
      throw error;
    }
  }

  /** Exact safe text, with native paste markers expanded. Never trims or shell-decodes typed text. */
  getText(): string {
    return this.expandedEditorText();
  }

  /**
   * Value for submit/backend validation. Typed paths pass through unchanged;
   * only an unchanged, accepted native completion carries decoded-path provenance.
   */
  getValue(): string {
    const text = this.editor.getText();
    if (this.options.kind === "path") {
      const completion = this.completionFor(text);
      if (completion) return completion.pathValue;
    }
    return this.expandedEditorText();
  }

  getCursor(): ReturnType<Editor["getCursor"]> {
    return this.editor.getCursor();
  }

  isShowingAutocomplete(): boolean {
    return this.editor.isShowingAutocomplete();
  }

  /** Drop a completion list or one still in flight, for a host moving focus elsewhere. */
  cancelCompletion(): void {
    if (!this.disposed && !this.settled) this.cancelNativeAutocomplete();
  }

  /** Replace the complete field value through the public native Editor API. Over-limit input is rejected, never truncated. */
  setText(text: string): boolean {
    if (this.disposed || this.settled || typeof text !== "string") return false;
    // Same boundary rule as construction: an external editor (or any host)
    // returning tabs or CR/CRLF line endings to a generic `text` field has
    // them normalized exactly as the native Editor stores them before the
    // comparison, the limit check, and the Editor write, so an ordinary
    // editor result is applied rather than silently refused.
    const input = this.safeInput(text);
    if (input === undefined || !this.withinLimitOrReject(input)) return false;
    const changed = this.expandedEditorText() !== input;
    this.suppressNativeChange = true;
    try {
      this.editor.setText(input);
    } finally {
      this.suppressNativeChange = false;
    }
    this.acceptedText = input;
    this.acceptedStoredText = this.editor.getText();
    this.acceptedCursor = this.editor.getCursor();
    this.pendingCompletion = undefined;
    this.activeCompletion = undefined;
    if (changed) {
      this.revision += 1;
      this.safeCallback(() => this.options.onChange?.(input));
    }
    this.invalidate();
    return true;
  }

  /**
   * Inserts single-line text at the caret LITERALLY, bypassing the pinned
   * native editor's large-paste marker (#857 review): a Git clone field must
   * show exactly the pasted bytes or not accept them — a `[paste #…]` marker
   * would let a host certify text the operator never saw. The combined value
   * passes the same normalization, sanitization, and limit rejection as
   * {@link setText}; a refused insertion leaves the value unchanged. The
   * Editor's own insert keeps the caret after the text and records one undo.
   */
  insertLiteralText(text: string): boolean {
    if (this.disposed || this.settled || this.multiline
      || typeof text !== "string" || text.length === 0) return false;
    const input = this.safeInput(text);
    if (input === undefined) return false;
    // An old paste marker would make the preflight and the insertion speak
    // different texts, so refuse rather than guess.
    const current = this.editor.getText();
    if (current !== this.expandedEditorText()) {
      this.reject("unsafe-text");
      return false;
    }
    const cursor = this.editor.getCursor();
    const at = cursor.line === 0 ? Math.max(0, Math.min(current.length, cursor.col)) : current.length;
    const combined = current.slice(0, at) + input + current.slice(at);
    if (!this.withinLimitOrReject(combined)) return false;
    this.editor.insertTextAtCursor(input);
    this.invalidate();
    return this.editor.getText() === combined;
  }

  /** Route one key/paste packet to the real Editor, with app-level actions handled explicitly. */
  handleInput(data: string): void {
    if (this.disposed || this.settled || typeof data !== "string" || data.length === 0) return;
    this.mouseFrameDirty = true;
    if (this.pasteParts !== undefined) {
      this.consumePaste(data);
      return;
    }
    this.feedOutsidePaste(data);
  }

  /** Explicit host invalidation; the TUI never writes to the terminal. */
  invalidate(): void {
    if (this.disposed || this.settled) return;
    this.editor.invalidate();
    this.tui.requestRender();
  }

  /**
   * Bounded native render. CURSOR_MARKER becomes the cursor DTO and never
   * appears in pane text; `contentRow` reports the Editor's own editable body
   * row so a labeling host never has to guess it from the caret.
   */
  render(cols: number, rows: number): SessionHostFieldRender {
    validateDimension(cols, "cols");
    validateDimension(rows, "rows");
    this.tui.resize(cols, rows);
    // Editor clamps this public setting to at least three; the frame is still clipped to the host rows below.
    const maxVisible = Math.max(3, Math.min(20, rows - 1));
    if (maxVisible !== this.lastAutocompleteMaxVisible) {
      this.editor.setAutocompleteMaxVisible(maxVisible);
      this.lastAutocompleteMaxVisible = maxVisible;
    }

    // The rows belong to the Editor, not to this adapter. Pi's public Component
    // contract documents render output as read-only — a component may hand back
    // the same cached array while nothing changed, and callers must copy before
    // modifying — so this seam only ever reads it. The body-boundary tag is
    // removed where each row is consumed below, never written back.
    const rendered: readonly string[] = this.editor.render(cols);
    // The one row the protected bottom-border hook tagged. Anything other than
    // exactly one tagged row leaves no trustworthy body boundary, so the frame
    // then accepts no caret click at all (keyboard editing is unaffected).
    let bottomBorderRow = -1;
    let bottomBorderTags = 0;
    for (let row = 0; row < rendered.length; row += 1) {
      const source = rendered[row] ?? "";
      if (!source.includes(NATIVE_EDITOR_BODY_END_MARKER)) continue;
      bottomBorderTags += source.split(NATIVE_EDITOR_BODY_END_MARKER).length - 1;
      bottomBorderRow = row;
    }
    if (bottomBorderTags !== 1 || bottomBorderRow < NATIVE_EDITOR_CONTENT_ROW) bottomBorderRow = -1;
    const lines: string[] = [];
    let cursor: SessionHostFieldRender["cursor"] = { column: 0, row: 0, visible: false };
    for (let row = 0; row < rendered.length && row < rows; row += 1) {
      const source = stripBodyBoundaryMarker(rendered[row] ?? "");
      const markerIndex = source.indexOf(CURSOR_MARKER);
      if (markerIndex >= 0 && !cursor.visible) {
        const beforeMarker = sanitizeSingleLine(stripNativeFakeCursor(source.slice(0, markerIndex)));
        cursor = {
          column: Math.min(Math.max(visibleWidth(beforeMarker), 0), cols - 1),
          row,
          visible: true,
        };
      }
      const withoutMarker = stripNativeFakeCursor(source.split(CURSOR_MARKER).join(""));
      const safe = sanitizeSingleLine(withoutMarker);
      const clipped = sliceByColumn(safe, 0, cols, true);
      const used = Math.min(visibleWidth(clipped), cols);
      lines.push(clipped + " ".repeat(cols - used));
    }
    this.mouseFrame = {
      cols,
      drawnRows: lines.length,
      renderedRows: rendered.length,
      bottomBorderRow,
      key: JSON.stringify([cols, rows, rendered.length, bottomBorderRow, lines, cursor]),
    };
    this.mouseFrameDirty = false;
    return { lines, cursor, contentRow: NATIVE_EDITOR_CONTENT_ROW };
  }

  /**
   * Identity of the last bounded render while it still describes the Editor's
   * layout exactly, or undefined once any input, redraw request, settle, or
   * disposal happened after it. A host that captured this key beside a written
   * frame compares it at press time, so a caret click can only ever act on the
   * frame the operator actually saw.
   */
  mouseFrameKey(): string | undefined {
    if (this.disposed || this.settled || this.mouseFrameDirty) return undefined;
    return this.mouseFrame?.key;
  }

  /**
   * Optional native caret placement (#714) for a HOST-OWNED, already authorized
   * press, delivered as the pinned Editor's own completed left `click` in this
   * field's frame coordinates (see `hostCaretEvent`). All caret mapping —
   * wrapped visual lines, graphemes, wide/combining/emoji cells, paste markers,
   * padding, and the scroll window — is the public `Editor.handleMouse` itself.
   *
   * Fail closed: nothing happens (undefined) unless the field is live, the last
   * render is still current, the event is a left click at that render's width
   * on a drawn editable body row, and no bracketed paste is being assembled.
   * Body rows are exactly the rows between the Editor's top border and the
   * bottom border its protected render hook tagged in that render, so a click
   * works on the editable text while a native completion list is visible, yet a
   * host-synthesized click can never reach a completion row (it never applies,
   * selects, or confirms an item). As in Pi's own prompt, the Editor refreshes a
   * visible list for the new caret itself. A caret click never edits text; if
   * the Editor ever reported a change it is reconciled through the field's
   * ordinary change path.
   */
  handleMouse(event: TextFieldMouseEvent): TextFieldMouseResult | undefined {
    if (this.disposed || this.settled || this.mouseFrameDirty) return undefined;
    const frame = this.mouseFrame;
    if (frame === undefined || typeof event !== "object" || event === null) return undefined;
    if (event.type !== "click" || event.button !== "left" || event.width !== frame.cols) return undefined;
    if (this.pasteParts !== undefined || this.pasteStartCarry.length > 0 || this.pasteEndCarry.length > 0) return undefined;
    if (frame.bottomBorderRow < 0) return undefined;
    const { x, y } = event;
    if (!Number.isSafeInteger(x) || !Number.isSafeInteger(y) || x < 0 || x >= frame.cols) return undefined;
    // Editable body rows are between the Editor's own borders (never a
    // completion row below the bottom border), and only the rows the bounded
    // frame actually drew.
    const lastBodyRow = Math.min(frame.bottomBorderRow - 1, frame.drawnRows - 1);
    if (y < NATIVE_EDITOR_CONTENT_ROW || y > lastBodyRow) return undefined;
    const previousStoredText = this.editor.getText();
    let result: TextFieldMouseResult | undefined;
    try {
      result = this.editor.handleMouse(completeNativeMouseEvent({
        ...event,
        x,
        y,
        width: frame.cols,
        height: frame.renderedRows,
        clickCount: typeof event.clickCount === "number" ? event.clickCount : 1,
      }));
    } catch {
      return undefined;
    }
    this.reconcileEditorChange(previousStoredText);
    if (this.editor.getText() === this.acceptedStoredText && this.expandedEditorText() === this.acceptedText) {
      // The clicked caret is the accepted caret a later rejected edit rolls back to.
      this.acceptedCursor = this.editor.getCursor();
    }
    this.tui.requestRender();
    return result;
  }

  /**
   * True when this field's own input routing takes the packet as its clear or
   * external-editor action, through the same effective binding and fallback
   * resolution it routes with, whether or not an external editor is
   * available. A host offering a shortcut of its own over the field checks
   * this so its shortcut never shadows either action.
   */
  claimsClearOrExternalEditor(data: string): boolean {
    return this.matchesAction(data, this.actionBindings.clear, TUI_COPY_ACTION)
      || this.matchesAction(data, this.actionBindings.externalEditor);
  }

  /** Release host redraw and keybinding ownership; no TUI or terminal stop/start is performed. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.mouseFrame = undefined;
    this.mouseFrameDirty = true;
    this.cancelNativeAutocomplete();
    this.pasteParts = undefined;
    this.pasteStartCarry = "";
    this.pasteEndCarry = "";
    this.pendingCompletion = undefined;
    this.activeCompletion = undefined;
    this.tui.close();
  }

  private feedOutsidePaste(data: string): void {
    if (this.pasteStartCarry.length === 0 && this.matchesAction(data, this.actionBindings.clear, TUI_COPY_ACTION)) {
      this.setText("");
      this.safeCallback(() => this.options.onClear?.());
      return;
    }

    if (this.pasteStartCarry.length === 0 && this.matchesAction(data, this.actionBindings.externalEditor)) {
      this.openExternalEditor();
      return;
    }

    if (this.pasteStartCarry.length === 0 && this.matchesAction(data, this.actionBindings.cancel)) {
      if (this.editor.isShowingAutocomplete()) {
        this.forwardToEditor(data, "tui.select.cancel"); // Native first Escape dismisses the list.
      } else {
        this.settled = true;
        this.cancelNativeAutocomplete();
        this.resetPasteState();
        this.safeCallback(() => this.options.onCancel?.());
      }
      return;
    }

    if (this.pasteStartCarry.length === 0 && this.matchesAction(data, this.actionBindings.submit)) {
      if (this.multiline && data === "\n") {
        // A bare LF is ctrl+J: Pi's other published `tui.input.newLine` chord,
        // and the one newline keystroke every terminal can actually deliver. In
        // an explicitly multi-line field it inserts the break instead of
        // submitting. Enter stays the submit chord, and no single-line kind can
        // reach here, so every existing field keeps its exact behaviour.
        this.forwardToEditor(data, "tui.input.newLine");
        return;
      }
      if (this.editor.isShowingAutocomplete()) {
        this.forwardToEditor(data, "tui.select.confirm"); // Native Enter/action accepts the highlighted completion.
      } else {
        this.submit();
      }
      return;
    }

    const combined = this.pasteStartCarry + data;
    this.pasteStartCarry = "";
    const startIndex = combined.indexOf(BRACKETED_PASTE_START);
    if (startIndex >= 0) {
      const prefix = combined.slice(0, startIndex);
      if (prefix.length > 0) this.forwardToEditor(prefix);
      this.beginPaste();
      this.consumePaste(combined.slice(startIndex + BRACKETED_PASTE_START.length));
      return;
    }
    const carryLength = markerPrefixSuffixLength(combined, BRACKETED_PASTE_START);
    const ordinary = combined.slice(0, combined.length - carryLength);
    this.pasteStartCarry = combined.slice(combined.length - carryLength);
    if (ordinary.length > 0) this.forwardToEditor(ordinary);
  }

  private beginPaste(): void {
    this.pasteParts = [];
    this.pasteBytes = 0;
    this.pasteOverflow = false;
    this.pasteEndCarry = "";
    this.pendingCompletion = undefined;
  }

  private consumePaste(data: string): void {
    const combined = this.pasteEndCarry + data;
    const endIndex = combined.indexOf(BRACKETED_PASTE_END);
    const body = endIndex >= 0 ? combined.slice(0, endIndex) : combined;
    const carryLength = endIndex >= 0 ? 0 : markerPrefixSuffixLength(body, BRACKETED_PASTE_END);
    this.appendPasteBytes(body.slice(0, body.length - carryLength));
    this.pasteEndCarry = endIndex >= 0 ? "" : body.slice(body.length - carryLength);
    if (endIndex < 0) return;

    const remainder = combined.slice(endIndex + BRACKETED_PASTE_END.length);
    if (this.pasteOverflow) {
      this.reject("paste-limit");
    } else {
      // A generic `text` field expands pasted tabs (and, when multi-line,
      // CR/CRLF) the way the native Editor's own paste does BEFORE the
      // control sanitizer runs, so a tab joining two words becomes the
      // native four spaces instead of being silently deleted. Name and path
      // pastes reach the unchanged sanitizer verbatim.
      const pasted = normalizeFieldInput(this.options.kind, this.multiline, (this.pasteParts ?? []).join(""));
      const safePaste = sanitizeForKind(this.options.kind, this.multiline, pasted);
      if (this.preflightInsertion(safePaste)) {
        this.forwardToEditor(`${BRACKETED_PASTE_START}${safePaste}${BRACKETED_PASTE_END}`);
      }
    }
    this.resetPasteState();
    if (remainder.length > 0) this.feedOutsidePaste(remainder);
  }

  private appendPasteBytes(text: string): void {
    if (this.pasteOverflow || text.length === 0 || this.pasteParts === undefined) return;
    for (const character of text) {
      const bytes = Buffer.byteLength(character, "utf8");
      if (this.pasteBytes + bytes > MAX_PASTE_BYTES) {
        this.pasteOverflow = true;
        this.pasteParts = [];
        return;
      }
      this.pasteParts.push(character);
      this.pasteBytes += bytes;
    }
  }

  private resetPasteState(): void {
    this.pasteParts = undefined;
    this.pasteBytes = 0;
    this.pasteOverflow = false;
    this.pasteEndCarry = "";
    this.pasteStartCarry = "";
  }

  private forwardToEditor(data: string, forceNativeAction?: ForcedNativeAction): void {
    if (data.length === 0) return;
    if (!data.includes(BRACKETED_PASTE_START) && Buffer.byteLength(data, "utf8") > MAX_PASTE_BYTES) {
      this.reject("input-chunk-limit");
      return;
    }
    if (forceNativeAction === undefined && !data.includes(BRACKETED_PASTE_START) && !this.preflightInput(data)) return;
    const previousStoredText = this.editor.getText();
    this.advanceNativeJumpState(data, forceNativeAction);
    // The pinned Editor reads the process-global keybinding manager, so the
    // field's own manager is installed only for this one synchronous call and
    // restored after it: a form holding several fields (#857) never leaves one
    // field's manager in place for a sibling or after disposal.
    const restore = this.options.keybindings === undefined
      ? undefined
      : installLiveKeybindings(this.options.keybindings);
    try {
      if (forceNativeAction) this.handleEditorInputAs(data, forceNativeAction);
      else this.editor.handleInput(data);
    } finally {
      restore?.();
    }
    this.reconcileEditorChange(previousStoredText);
    if (this.editor.getText() === this.acceptedStoredText && this.expandedEditorText() === this.acceptedText) {
      this.acceptedCursor = this.editor.getCursor();
    }
    this.tui.requestRender();
  }

  private reconcileEditorChange(previousStoredText: string): void {
    const storedText = this.editor.getText();
    if (storedText === previousStoredText && storedText === this.acceptedStoredText) return;
    this.handleNativeChange(storedText);
  }

  private advanceNativeJumpState(data: string, forced?: ForcedNativeAction): void {
    if (this.nativeJumpTargetPending) {
      this.nativeJumpTargetPending = false;
      return;
    }
    if (forced !== undefined || data.includes(BRACKETED_PASTE_START)) return;
    const manager = this.liveKeybindings ?? this.safeGetKeybindings();
    if (!manager) return;
    const matches = (binding: string): boolean => this.safeMatch(manager, data, binding);
    if (!matches("tui.editor.jumpForward") && !matches("tui.editor.jumpBackward")) return;

    // Editor checks these public bindings before it enters character-jump mode.
    const earlier = [
      "tui.input.copy", "tui.editor.undo", "tui.input.tab",
      "tui.editor.deleteToLineEnd", "tui.editor.deleteToLineStart",
      "tui.editor.deleteWordBackward", "tui.editor.deleteWordForward",
      "tui.editor.deleteCharBackward", "tui.editor.deleteCharForward",
      "tui.editor.yank", "tui.editor.yankPop",
      "tui.editor.historyPrevious", "tui.editor.historyNext",
      "tui.editor.cursorLineStart", "tui.editor.cursorLineEnd",
      "tui.editor.cursorWordLeft", "tui.editor.cursorWordRight",
      "tui.input.newLine", "tui.input.submit",
      "tui.editor.cursorUp", "tui.editor.cursorDown",
      "tui.editor.cursorRight", "tui.editor.cursorLeft",
      "tui.editor.pageUp", "tui.editor.pageDown",
    ];
    if (earlier.some(matches)
      || matchesKey(data, "shift+backspace")
      || matchesKey(data, "shift+delete")) return;
    if (this.editor.isShowingAutocomplete() && [
      "tui.select.cancel", "tui.select.up", "tui.select.down", "tui.select.confirm",
    ].some(matches)) return;
    this.nativeJumpTargetPending = true;
  }

  private preflightInput(data: string): boolean {
    // A bare LF is the native `tui.input.newLine` chord (ctrl+j). It reaches
    // the Editor only for an explicitly multi-line field; every other control
    // byte, and every CR, keeps the existing single-line refusal.
    if (data.includes("\r") || (data.includes("\n") && !(this.multiline && data === "\n"))) {
      this.reject("unsafe-text");
      return false;
    }

    if (this.matchesNativeEditorAction(data)) return true;

    const decoded = decodePrintableKey(data);
    if (this.nativeJumpTargetPending && (
      (decoded !== undefined && sanitizeSingleLine(decoded) === decoded)
      || sanitizeSingleLine(data) === data
    )) return true;
    if (decoded !== undefined) return this.preflightInsertion(decoded);
    if (matchesKey(data, "shift+space")) return this.preflightInsertion(" ");

    const parsed = parseKey(data);
    const safe = sanitizeSingleLine(data);
    if (safe !== data) {
      if (parsed === undefined) {
        this.reject("unsafe-text");
        return false;
      }
      if (parsed.startsWith("shift+")) return this.preflightInsertion(parsed.slice("shift+".length));
      return true;
    }

    const codePoint = data.codePointAt(0);
    if (codePoint === undefined || codePoint < 0x20 || codePoint === 0x7f) {
      this.reject("unsafe-text");
      return false;
    }
    return this.preflightInsertion(data);
  }

  private preflightInsertion(insertion: string): boolean {
    if (this.isWithinLimit(this.options.kind, this.acceptedText + insertion)) return true;
    this.reject("text-limit");
    return false;
  }

  private matchesNativeEditorAction(data: string): boolean {
    const manager = this.liveKeybindings ?? this.safeGetKeybindings();
    if (manager && Object.keys(TUI_KEYBINDINGS).some((binding) => this.safeMatch(manager, data, binding))) return true;
    return matchesKey(data, "shift+backspace") || matchesKey(data, "shift+delete");
  }

  private handleEditorInputAs(data: string, action: ForcedNativeAction): void {
    this.nativeJumpTargetPending = false;
    let current: KeybindingsManager;
    try {
      current = getKeybindings();
    } catch {
      this.editor.handleInput(data);
      return;
    }
    const bridge = new Proxy(current, {
      get(target, property) {
        if (property === "matches") {
          return (input: string, keybinding: string) => input === data
            ? keybinding === action
            : target.matches(input, keybinding as never);
        }
        const value = Reflect.get(target, property, target) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    try {
      setKeybindings(bridge);
    } catch {
      this.editor.handleInput(data);
      return;
    }
    try {
      this.editor.handleInput(data);
    } finally {
      try {
        if (getKeybindings() === bridge) setKeybindings(current);
      } catch {
        // Do not overwrite a newer manager installed by the host during a callback.
      }
    }
  }

  private cancelNativeAutocomplete(): void {
    if (!this.autocompleteProvider) return;
    try {
      // Public setter cancels pending requests and clears the native completion UI.
      this.editor.setAutocompleteProvider(this.autocompleteProvider);
    } catch {
      // Cancellation remains fail-closed at the field lifetime boundary.
    }
  }

  private handleNativeChange(_storedText: string): void {
    if (this.suppressNativeChange || this.disposed || this.settled) return;
    const expanded = this.expandedEditorText();
    const safe = sanitizeForKind(this.options.kind, this.multiline, expanded);
    if (safe !== expanded) {
      this.reject("unsafe-text");
      this.restoreAcceptedText();
      return;
    }

    const storedText = this.editor.getText();
    const pending = this.pendingCompletion;
    const isPendingCompletion = pending !== undefined && pending.surfaceText === storedText;
    const completionValue = isPendingCompletion ? pending.pathValue : undefined;
    if (completionValue !== undefined && !this.isWithinLimit(this.options.kind, completionValue)) {
      this.pendingCompletion = undefined;
      this.reject("completion-limit");
      this.restoreAcceptedText();
      return;
    }
    if (!this.isWithinLimit(this.options.kind, safe)) {
      this.pendingCompletion = undefined;
      this.reject("text-limit");
      this.restoreAcceptedText();
      return;
    }

    if (isPendingCompletion && completionValue !== undefined) {
      this.activeCompletion = { surfaceText: storedText, pathValue: completionValue };
      this.pendingCompletion = undefined;
    } else if (safe !== this.acceptedText || storedText !== this.acceptedStoredText) {
      this.activeCompletion = undefined;
      this.pendingCompletion = undefined;
    }
    if (safe === this.acceptedText && storedText === this.acceptedStoredText) {
      this.acceptedCursor = this.editor.getCursor();
      return;
    }
    this.acceptedText = safe;
    this.acceptedStoredText = storedText;
    this.acceptedCursor = this.editor.getCursor();
    this.revision += 1;
    this.safeCallback(() => this.options.onChange?.(safe));
  }

  private restoreAcceptedText(): void {
    this.pendingCompletion = undefined;
    this.suppressNativeChange = true;
    try {
      // Revert the just-rejected native transaction first; this consumes its undo snapshot.
      this.handleEditorInputAs("\x1f", "tui.editor.undo");
    } finally {
      this.suppressNativeChange = false;
    }

    if (this.expandedEditorText() === this.acceptedText) {
      this.acceptedStoredText = this.editor.getText();
      this.acceptedCursor = this.editor.getCursor();
      this.invalidate();
      return;
    }

    // A fallback setter is safe only after Undo removed the rejected state and left valid text.
    const currentText = this.expandedEditorText();
    if (sanitizeForKind(this.options.kind, this.multiline, currentText) === currentText
      && this.isWithinLimit(this.options.kind, currentText)) {
      this.suppressNativeChange = true;
      try {
        this.editor.setText(this.acceptedText);
        this.acceptedStoredText = this.editor.getText();
        this.restoreAcceptedCursor();
        this.acceptedCursor = this.editor.getCursor();
      } finally {
        this.suppressNativeChange = false;
      }
    } else {
      // No public Editor API can safely overwrite an unsafe state without another undo snapshot.
      this.settled = true;
      this.cancelNativeAutocomplete();
    }
    this.invalidate();
  }

  private restoreAcceptedCursor(): void {
    const targetCol = Math.min(this.acceptedCursor.col, this.editor.getText().length);
    this.handleEditorInputAs("\x01", "tui.editor.cursorLineStart");
    for (let count = 0; this.editor.getCursor().col < targetCol && count <= targetCol; count += 1) {
      const before = this.editor.getCursor().col;
      this.handleEditorInputAs("\x1b[C", "tui.editor.cursorRight");
      if (this.editor.getCursor().col <= before) break;
    }
  }

  private submit(): void {
    const text = this.expandedEditorText();
    const completion = this.options.kind === "path" ? this.completionFor(this.editor.getText()) : undefined;
    this.settled = true;
    this.cancelNativeAutocomplete();
    this.resetPasteState();
    this.safeCallback(() => this.options.onSubmit?.({
      text,
      value: completion?.pathValue ?? text,
      source: completion ? "native-completion" : "typed",
    }));
  }

  private openExternalEditor(): void {
    const handler = this.options.onExternalEditor;
    if (!handler) return;
    const text = this.expandedEditorText();
    const startingRevision = this.revision;
    let result: string | undefined | Promise<string | undefined>;
    try {
      // Only a generic `text` field reports a bound: it is the one field whose
      // value can legitimately be larger than the shared 8192-byte editor
      // limit, and the host needs the number to size its temporary file.
      // Every existing kind keeps the original one-argument call.
      result = this.options.kind === "text"
        ? handler(text, this.maxTextBytes, this.multiline)
        : handler(text);
    } catch {
      this.reject("external-editor-failed");
      return;
    }
    void Promise.resolve(result).then((replacement) => {
      if (typeof replacement === "string" && !this.disposed && !this.settled && this.revision === startingRevision) {
        this.setText(replacement);
      }
    }).catch(() => this.reject("external-editor-failed"));
  }

  private completionFor(storedText: string): CompletionProvenance | undefined {
    if (this.activeCompletion?.surfaceText === storedText) return this.activeCompletion;
    if (this.pendingCompletion?.surfaceText === storedText) return this.pendingCompletion;
    return undefined;
  }

  private matchesAction(data: string, binding: string, fallbackBinding?: string): boolean {
    const manager = this.liveKeybindings ?? this.safeGetKeybindings();
    if (manager) {
      if (this.actionIsDefined(manager, binding)) return this.safeMatch(manager, data, binding);
      if (fallbackBinding && this.actionIsDefined(manager, fallbackBinding)) {
        return this.safeMatch(manager, data, fallbackBinding);
      }
      // Host-only actions such as external-editor may not exist in pi-tui's base key table.
      if (binding === this.actionBindings.externalEditor) return matchesKey(data, "ctrl+g");
      if (binding === this.actionBindings.clear && fallbackBinding === TUI_COPY_ACTION) {
        return this.safeMatch(manager, data, fallbackBinding);
      }
      if (binding === this.actionBindings.submit) return matchesKey(data, "enter");
      if (binding === this.actionBindings.cancel) return matchesKey(data, "escape");
      return false;
    }
    if (binding === this.actionBindings.submit) return matchesKey(data, "enter");
    if (binding === this.actionBindings.cancel) return matchesKey(data, "escape");
    if (binding === this.actionBindings.externalEditor) return matchesKey(data, "ctrl+g");
    if (binding === this.actionBindings.clear) return matchesKey(data, "ctrl+c");
    return false;
  }

  private actionIsDefined(manager: SessionHostFieldKeybindings, binding: string): boolean {
    if (typeof manager.getDefinition !== "function") return true;
    try {
      return manager.getDefinition(binding) !== undefined;
    } catch {
      return false;
    }
  }

  private safeMatch(manager: SessionHostFieldKeybindings, data: string, binding: string): boolean {
    try {
      return Boolean(manager.matches(data, binding));
    } catch {
      return false;
    }
  }

  private safeGetKeybindings(): SessionHostFieldKeybindings | undefined {
    try {
      return getKeybindings();
    } catch {
      return undefined;
    }
  }

  private expandedEditorText(): string {
    return this.editor.getExpandedText();
  }

  /** Normalize text exactly as the native Editor stores it, or reject it as unsafe. */
  private safeInput(text: string): string | undefined {
    const input = normalizeFieldInput(this.options.kind, this.multiline, text);
    if (sanitizeForKind(this.options.kind, this.multiline, input) === input) return input;
    this.reject("unsafe-text");
    return undefined;
  }

  private withinLimitOrReject(value: string): boolean {
    if (this.isWithinLimit(this.options.kind, value)) return true;
    this.reject("text-limit");
    return false;
  }

  private isWithinLimit(kind: FieldKind, value: string): boolean {
    if (kind === "name") return Buffer.byteLength(value, "utf8") <= this.maxNameBytes;
    if (kind === "text") return Buffer.byteLength(value, "utf8") <= this.maxTextBytes;
    return codePointLength(value) <= PATH_MAX_CODE_POINTS;
  }

  private reject(reason: SessionHostFieldRejection): void {
    this.safeCallback(() => this.options.onReject?.(reason));
  }

  private safeCallback(callback: () => void): void {
    try {
      callback();
    } catch {
      // UI callbacks cannot interrupt native editor input/rendering.
    }
  }
}

/** Construct one bounded field backed by the actual pinned pi-tui Editor. */
export function createSessionHostTextField(options: SessionHostFieldOptions): SessionHostTextField {
  return new SessionHostTextField(options);
}

interface CompletionProvenance {
  readonly surfaceText: string;
  readonly pathValue: string;
}

interface CompletionApplication {
  readonly surfaceText: string;
  readonly pathValue: string;
}

interface NativeSuggestionContext {
  readonly lines: string;
  readonly cursorLine: number;
  readonly cursorCol: number;
  readonly prefix: string;
  readonly application?: CompletionApplication;
}

function decorateAbsolutePathProvider(
  provider: CombinedAutocompleteProvider,
  onApplied: (surfaceText: string, pathValue: string) => void,
): AutocompleteProvider {
  const base = provider as AutocompleteProvider;
  const nativeSuggestionContext = new WeakMap<AutocompleteItem, NativeSuggestionContext>();
  return {
    get triggerCharacters() {
      return base.triggerCharacters;
    },
    async getSuggestions(lines, cursorLine, cursorCol, options) {
      const windows = windowsAbsolutePathContext(lines, cursorLine, cursorCol);
      if (windows) {
        return windowsAbsoluteSuggestions(base, lines, cursorLine, cursorCol, windows, nativeSuggestionContext, options);
      }
      const forceFileBranch = isAbsolutePathContext(lines, cursorLine, cursorCol);
      const suggestions = await base.getSuggestions(lines, cursorLine, cursorCol, forceFileBranch
        ? { ...options, force: true }
        : options);
      if (!suggestions) return suggestions;
      const result = forceFileBranch
        ? {
          ...suggestions,
          // A same-width neutral prefix keeps Editor.applyCompletion on its file-path branch.
          prefix: suggestions.prefix.startsWith("/")
            ? `${ABSOLUTE_PREFIX_MASK}${suggestions.prefix.slice(1)}`
            : suggestions.prefix,
        }
        : suggestions;
      const acceptedItems: AutocompleteItem[] = [];
      for (const item of result.items) {
        const application = nativeCompletionApplication(base, lines, cursorLine, cursorCol, item, result.prefix);
        if (application && (sanitizeSingleLine(application.pathValue) !== application.pathValue
          || sanitizeSingleLine(application.surfaceText) !== application.surfaceText
          || codePointLength(application.pathValue) > PATH_MAX_CODE_POINTS
          || codePointLength(application.surfaceText) > PATH_MAX_CODE_POINTS)) {
          continue;
        }
        nativeSuggestionContext.set(item, {
          lines: lines.join("\n"),
          cursorLine,
          cursorCol,
          prefix: result.prefix,
          ...(application ? { application } : {}),
        });
        acceptedItems.push(item);
      }
      return { ...result, items: acceptedItems };
    },
    applyCompletion(lines, cursorLine, cursorCol, item, prefix) {
      const result = base.applyCompletion(lines, cursorLine, cursorCol, item, prefix);
      const context = nativeSuggestionContext.get(item);
      if (context?.lines === lines.join("\n")
        && context.cursorLine === cursorLine
        && context.cursorCol === cursorCol
        && context.prefix === prefix
        && context.application?.surfaceText === result.lines.join("\n")) {
        onApplied(context.application.surfaceText, context.application.pathValue);
      }
      return result;
    },
    shouldTriggerFileCompletion(lines, cursorLine, cursorCol) {
      if (isAbsolutePathContext(lines, cursorLine, cursorCol)) return true;
      if (windowsAbsolutePathContext(lines, cursorLine, cursorCol)) return true;
      return base.shouldTriggerFileCompletion?.(lines, cursorLine, cursorCol) ?? true;
    },
  };
}

function nativeCompletionApplication(
  provider: AutocompleteProvider,
  lines: string[],
  cursorLine: number,
  cursorCol: number,
  item: AutocompleteItem,
  prefix: string,
): CompletionApplication | undefined {
  if (item.value.startsWith("@")) return undefined;
  const pathInsertion = pathValueFromNativeCompletion(item);
  if (pathInsertion === undefined) return undefined;

  const result = provider.applyCompletion(lines, cursorLine, cursorCol, item, prefix);
  if (result.cursorLine !== cursorLine) return undefined;
  const currentLine = lines[cursorLine] ?? "";
  const beforePrefixLength = cursorCol - prefix.length;
  if (beforePrefixLength < 0) return undefined;
  const beforePrefix = currentLine.slice(0, beforePrefixLength);
  const afterCursor = currentLine.slice(cursorCol);
  const isQuotedPrefix = prefix.startsWith('"') || prefix.startsWith('@"');
  const adjustedSuffix = isQuotedPrefix && item.value.endsWith('"') && afterCursor.startsWith('"')
    ? afterCursor.slice(1)
    : afterCursor;
  const appliedLine = result.lines[cursorLine] ?? "";
  const insertedStart = beforePrefix.length;
  const insertedEnd = appliedLine.length - adjustedSuffix.length;
  if (insertedEnd < insertedStart
    || appliedLine.slice(0, insertedStart) !== beforePrefix
    || appliedLine.slice(insertedEnd) !== adjustedSuffix) {
    return undefined;
  }
  const insertedSurface = appliedLine.slice(insertedStart, insertedEnd);
  if (insertedSurface !== item.value) return undefined;
  const valueLine = `${beforePrefix}${pathInsertion}${adjustedSuffix}`;
  const valueLines = [...result.lines];
  valueLines[cursorLine] = valueLine;
  return { surfaceText: result.lines.join("\n"), pathValue: valueLines.join("\n") };
}

function isAbsolutePathContext(lines: string[], cursorLine: number, cursorCol: number): boolean {
  if (cursorLine !== 0) return false;
  return (lines[0] ?? "").slice(0, cursorCol).trimStart().startsWith("/");
}

/** Parsed parts of a complete Windows absolute path (drive-letter or UNC). */
export interface WindowsAbsolutePathParts {
  /** The intended directory, including its trailing separator. */
  readonly dirPart: string;
  /** The relative basename query after the last separator (may be empty). */
  readonly query: string;
}

/**
 * Parse a complete Windows absolute path into its intended directory and
 * relative basename query. Drive-letter paths require a separator immediately
 * after the colon (`C:\foo` or `C:/foo`); drive-relative forms such as `C:foo`
 * are not absolute and return undefined. Complete UNC paths start with two
 * separators and require nonempty server and share components (`\\server\share`, `//server/share`).
 */
export function parseWindowsAbsolutePath(token: string): WindowsAbsolutePathParts | undefined {
  const trimmed = token.trimStart();
  // Recognize the provider's generated outer quote context (a single opening
  // double quote with no closing quote yet) so continuing an already quoted
  // completion stays on the Windows absolute route. Manually submitted values
  // that carry a closing quote are left untouched.
  const inner = trimmed.startsWith('"') && !trimmed.endsWith('"') ? trimmed.slice(1) : trimmed;
  if (!isDriveLetterAbsolute(inner) && !isUncAbsolute(inner)) return undefined;
  // A complete bare share root (\\server\share or //server/share) scopes the
  // provider to that share directory with an empty basename query, rather than
  // splitting into a server directory plus a share-name query.
  if (isUncAbsolute(inner) && inner.slice(2).split(/[\\/]/).length === 2) {
    return { dirPart: inner + inner[0], query: "" };
  }
  let lastSeparator = -1;
  for (let index = inner.length - 1; index >= 0; index -= 1) {
    if (inner[index] === "\\" || inner[index] === "/") {
      lastSeparator = index;
      break;
    }
  }
  if (lastSeparator < 0) return undefined;
  return { dirPart: inner.slice(0, lastSeparator + 1), query: inner.slice(lastSeparator + 1) };
}

function isDriveLetterAbsolute(token: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(token);
}

function isUncAbsolute(token: string): boolean {
  if (!token.startsWith("\\\\") && !token.startsWith("//")) return false;
  const [server, share] = token.slice(2).split(/[\\/]/);
  return Boolean(server && share);
}

/** The complete Windows absolute path at the current cursor, if any. */
function windowsAbsolutePathContext(
  lines: string[],
  cursorLine: number,
  cursorCol: number,
): (WindowsAbsolutePathParts & { readonly token: string }) | undefined {
  // Windows absolute routing is only active on Windows hosts; on POSIX the
  // double-leading-slash prefix is a valid relative/absolute path form and
  // must keep its own provider behavior.
  if (process.platform !== "win32" || cursorLine !== 0) return undefined;
  const token = (lines[0] ?? "").slice(0, cursorCol).trimStart();
  const parts = parseWindowsAbsolutePath(token);
  return parts ? { ...parts, token } : undefined;
}

/** A native completion value needs the provider's generated outer quote pair when it contains whitespace. */
function needsShellQuotes(path: string): boolean {
  return /\s/.test(path);
}

/**
 * Route a complete Windows absolute path to the pinned public provider scoped
 * to its actual intended directory, with a relative basename query, and map
 * the provider's real suggestions back to absolute workspace insertion.
 */
async function windowsAbsoluteSuggestions(
  base: AutocompleteProvider,
  lines: string[],
  cursorLine: number,
  cursorCol: number,
  windows: WindowsAbsolutePathParts & { readonly token: string },
  nativeSuggestionContext: WeakMap<AutocompleteItem, NativeSuggestionContext>,
  options: { signal: AbortSignal; force?: boolean },
): Promise<AutocompleteSuggestions | null> {
  const scoped = new CombinedAutocompleteProvider([], windows.dirPart, null);
  // Represent the complete basename through the provider's public quoted-path
  // syntax so native token delimiters (spaces) inside the basename do not
  // truncate the query. The provider strips its own generated quote.
  const queryLine = `"./${windows.query}`;
  const suggestions = await scoped.getSuggestions([queryLine], 0, queryLine.length, {
    signal: options.signal,
    force: true,
  });
  if (!suggestions || suggestions.items.length === 0) return null;
  // Preserve the provider's native directory label marker (trailing "/") so
  // applyCompletion classifies directories correctly and positions the cursor
  // inside a quoted directory for nested editing. The absolute value uses the
  // provider's forward-slash display convention (matching toDisplayPath) plus
  // the native label suffix, which also lets pathValueFromNativeCompletion
  // prove the generated quote pair.
  const dirPartDisplay = windows.dirPart.replace(/\\/g, "/");
  // Editor treats every slash-prefixed suggestion as a command on Enter,
  // even complete //server/share paths. Reuse the same-width neutral mask
  // used for POSIX absolute paths; it is never inserted into field text.
  const prefix = windows.token.startsWith("/")
    ? `${ABSOLUTE_PREFIX_MASK}${windows.token.slice(1)}`
    : windows.token;
  const items: AutocompleteItem[] = [];
  for (const item of suggestions.items) {
    const absoluteRaw = dirPartDisplay + item.label;
    const value = needsShellQuotes(absoluteRaw) ? `"${absoluteRaw}"` : absoluteRaw;
    const mapped: AutocompleteItem = { ...item, value };
    const application = nativeCompletionApplication(base, lines, cursorLine, cursorCol, mapped, prefix);
    if (application && (sanitizeSingleLine(application.pathValue) !== application.pathValue
      || sanitizeSingleLine(application.surfaceText) !== application.surfaceText
      || codePointLength(application.pathValue) > PATH_MAX_CODE_POINTS
      || codePointLength(application.surfaceText) > PATH_MAX_CODE_POINTS)) {
      continue;
    }
    nativeSuggestionContext.set(mapped, {
      lines: lines.join("\n"),
      cursorLine,
      cursorCol,
      prefix,
      ...(application ? { application } : {}),
    });
    items.push(mapped);
  }
  return { items, prefix };
}

/**
 * The provider's public `value` is its native insertion syntax (which may have
 * one generated outer quote pair). Decode only that pair when the raw native
 * label proves the suffix; never shell-parse or broadly unquote user text.
 */
function pathValueFromNativeCompletion(item: AutocompleteItem): string | undefined {
  const insertion = item.value;
  if (typeof insertion !== "string" || typeof item.label !== "string") return undefined;
  if (insertion.startsWith("@")) return undefined;
  if (insertion.startsWith('"') && insertion.endsWith('"') && insertion.length >= 2) {
    const unwrapped = insertion.slice(1, -1);
    if (item.label.length > 0 && unwrapped.endsWith(item.label)) return unwrapped;
  }
  // Keep @-attachment syntax and every non-wrapper value byte-for-byte; path fields do not reinterpret it.
  return insertion;
}

const IDENTITY = (text: string): string => text;
const IDENTITY_EDITOR_THEME: EditorTheme = {
  borderColor: IDENTITY,
  selectList: {
    selectedPrefix: IDENTITY,
    selectedText: IDENTITY,
    description: IDENTITY,
    scrollInfo: IDENTITY,
    noMatch: IDENTITY,
  },
};

function installLiveKeybindings(manager: SessionHostFieldKeybindings): () => void {
  let previous: KeybindingsManager | undefined;
  try {
    previous = getKeybindings();
    setKeybindings(manager as KeybindingsManager);
  } catch {
    return () => {};
  }
  let restored = false;
  return () => {
    if (restored) return;
    restored = true;
    try {
      if (getKeybindings() === manager && previous !== undefined) setKeybindings(previous);
    } catch {
      // Do not overwrite a newer host manager or let cleanup break the form.
    }
  };
}

class FieldTerminalPort implements Terminal {
  private cols = 80;
  private rowCount = 24;
  private writes = 0;

  get columns(): number { return this.cols; }
  get rows(): number { return this.rowCount; }
  get kittyProtocolActive(): boolean { return false; }
  get writeAttempts(): number { return this.writes; }

  resize(cols: number, rows: number): void {
    this.cols = cols;
    this.rowCount = rows;
  }

  start(_onInput: (data: string) => void, _onResize: () => void): void {
    throw new Error("SessionHostTextField never starts its local terminal port");
  }
  stop(): void {}
  async drainInput(_maxMs?: number, _idleMs?: number): Promise<void> {}
  write(data: string): void { if (data.length > 0) this.writes += 1; }
  moveBy(_lines: number): void {}
  hideCursor(): void {}
  showCursor(): void {}
  clearLine(): void {}
  clearFromCursor(): void {}
  clearScreen(): void {}
  setTitle(_title: string): void {}
  setProgress(_active: boolean): void {}
  // Pi 1.1.0's public Terminal adds OSC 7501 program status. This embedded
  // field owns no real terminal and never starts its local TUI, so neither
  // title/progress nor program-wide status may escape into the host writer.
  setProgramStatus(_status: unknown): void {}
}

function nativeFakeCursorWrappers(): readonly string[] {
  const sentinel = "\uE000";
  const parts = renderFakeCursor(sentinel).split(sentinel);
  if (parts.length !== 2) return [];
  return parts.filter((part) => part.length > 0 && part.startsWith("\x1b") && part !== CURSOR_MARKER);
}

/** Remove every body-boundary tag from one borrowed Editor row; the row object itself is never rewritten. */
function stripBodyBoundaryMarker(source: string): string {
  return source.includes(NATIVE_EDITOR_BODY_END_MARKER)
    ? source.split(NATIVE_EDITOR_BODY_END_MARKER).join("")
    : source;
}

function stripNativeFakeCursor(source: string): string {
  let result = source;
  for (const wrapper of NATIVE_FAKE_CURSOR_WRAPPERS) result = result.split(wrapper).join("");
  return result;
}

function sanitizeSingleLine(source: string): string {
  return sanitizeControls(source, false);
}

/**
 * The one field sanitizer. It strips every terminal control sequence and
 * control byte, so no rendered field row can carry an escape payload.
 *
 * `keepNewline` is set only for an explicitly multi-line generic `text` field:
 * line breaks survive, and a lone CR or a CRLF pair becomes one LF. Every
 * other character decision — ESC/CSI/OSC consumption, the C0/C1 and
 * line-separator ranges, and the surrogate rejection — is byte-for-byte the
 * existing single-line rule, so the name and path fields cannot change.
 */
function sanitizeControls(source: string, keepNewline: boolean): string {
  let result = "";
  let index = 0;
  while (index < source.length) {
    const code = source.codePointAt(index) ?? 0;
    const length = code > 0xffff ? 2 : 1;
    if (code === 0x1b) {
      const next = source.charCodeAt(index + 1);
      if (next === 0x5b) {
        index = consumeCsi(source, index + 2);
        continue;
      }
      if ([0x5d, 0x50, 0x5e, 0x5f, 0x58].includes(next)) {
        index = consumeStringControl(source, index + 2, next === 0x5d);
        continue;
      }
      index += 1;
      continue;
    }
    if (code === 0x9b) {
      index = consumeCsi(source, index + length);
      continue;
    }
    if ([0x90, 0x98, 0x9d, 0x9e, 0x9f].includes(code)) {
      index = consumeStringControl(source, index + length, code === 0x9d);
      continue;
    }
    if (code === 0x0a && keepNewline) {
      result += "\n";
      index += 1;
      continue;
    }
    if (code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f)
      || code === 0x2028 || code === 0x2029 || (code >= 0xd800 && code <= 0xdfff)) {
      index += length;
      continue;
    }
    result += source.slice(index, index + length);
    index += length;
  }
  return result;
}

/**
 * Sanitizes one field value under its kind's own rule: the generic multi-line
 * `text` field keeps line breaks (normalizing CR and CRLF to LF), and every
 * other field — including a single-line `text` field — gets the unchanged
 * single-line sanitizer.
 */
function sanitizeForKind(kind: FieldKind, multiline: boolean, source: string): string {
  if (kind !== "text" || !multiline) return sanitizeSingleLine(source);
  return sanitizeControls(source.replace(/\r\n?/g, "\n"), true);
}

/**
 * The pinned native Editor's TAB expansion: `Editor.normalizeText` stores every
 * TAB as four spaces when text is set, pasted, or inserted.
 */
const NATIVE_TAB_EXPANSION = "    ";

/**
 * The value one field actually stores, before any safety comparison.
 *
 * A generic `text` field (single- or multi-line) applies the pinned native
 * Editor's own storage normalization: every TAB becomes four spaces, and an
 * explicitly multi-line field also normalizes CR and CRLF to LF. A single-line
 * `text` field keeps CR/LF verbatim, so its existing strict line-break refusal
 * is unchanged. Name and path fields are returned verbatim, so their strict
 * comparison and rules cannot change. Normalizing here (rather than only
 * inside the sanitizer) is what makes the comparison meaningful: the sanitizer
 * is idempotent on the result, so a tab-spelled, Windows-prefilled, or
 * externally-edited value passes the safety check instead of tripping it for
 * the Editor's own normalization. No other control byte is admitted: ANSI,
 * C0, and C1 content still fails the comparison exactly as before.
 */
function normalizeFieldInput(kind: FieldKind, multiline: boolean, source: string): string {
  if (kind !== "text") return source;
  const expanded = source.replace(/\t/g, NATIVE_TAB_EXPANSION);
  return multiline ? expanded.replace(/\r\n?/g, "\n") : expanded;
}

function consumeCsi(source: string, start: number): number {
  let index = start;
  while (index < source.length) {
    const code = source.codePointAt(index) ?? 0;
    index += code > 0xffff ? 2 : 1;
    if (code >= 0x40 && code <= 0x7e) return index;
  }
  return source.length;
}

function consumeStringControl(source: string, start: number, bellTerminates: boolean): number {
  let index = start;
  while (index < source.length) {
    const code = source.codePointAt(index) ?? 0;
    if ((bellTerminates && code === 0x07) || code === 0x9c) return index + 1;
    if (code === 0x1b && source[index + 1] === "\\") return index + 2;
    index += code > 0xffff ? 2 : 1;
  }
  return source.length;
}

function markerPrefixSuffixLength(text: string, marker: string): number {
  const max = Math.min(text.length, marker.length - 1);
  for (let length = max; length > 0; length -= 1) {
    if (marker.startsWith(text.slice(-length))) return length;
  }
  return 0;
}

function codePointLength(value: string): number {
  return [...value].length;
}

function validateDimension(value: number, label: "cols" | "rows"): void {
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_FIELD_DIMENSION) {
    throw new Error(`Session host field ${label} must be an integer between 1 and ${MAX_FIELD_DIMENSION}`);
  }
}
