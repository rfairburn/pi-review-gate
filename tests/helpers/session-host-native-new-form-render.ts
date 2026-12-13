/**
 * Test-only: the REAL production New form pane (#857), drawn by the public
 * `SidebarController` with the real native Path field, so the synthetic
 * witness suites can prove their witnesses accept what production actually
 * draws instead of only hand-written fixture rows. No PTY, host, or child is
 * involved; the field's base path does not exist, so no filesystem completion
 * is ever offered.
 */
import { createSessionHostTextField } from "../../src/session-host/field-editor";
import { SidebarController, type SidebarNativeCliTarget } from "../../src/session-host/sidebar";
import { stripGeneratedSgr } from "../../src/session-host/terminal-surface";

const MISSING_BASE = "/pi-review-gate-test-missing-workspace";

/**
 * The New form pane rows exactly as production renders them at `cols`x`rows`,
 * after typing `typed` into the initially focused Path field and then sending
 * each of `keys`.
 */
export function renderRealNewFormPane(options: {
  readonly cols: number;
  readonly rows: number;
  readonly typed?: string;
  readonly keys?: readonly string[];
  readonly nativeCliTargets?: readonly SidebarNativeCliTarget[];
}): string[] {
  const controller = new SidebarController({
    workspaceBasePath: MISSING_BASE,
    initialVisible: false,
    ...(options.nativeCliTargets === undefined ? {} : { nativeCliTargets: options.nativeCliTargets }),
    createTextField: (field) => ({
      field: createSessionHostTextField({
        kind: "path",
        workspaceBasePath: MISSING_BASE,
        initialText: field.initialText,
        onInvalidate: field.onInvalidate,
        onSubmit: field.onSubmit,
        onCancel: field.onCancel,
        onReject: field.onReject,
      }),
    }),
    onAction: () => undefined,
  });
  controller.updateItems([]);
  controller.handleInput("\x1b[1;3D"); // reveal the roster, which selects New session
  void controller.render(40, 20);
  controller.handleInput("\r"); // open the New form
  if (controller.focus !== "form") throw new Error("the real New form did not open");
  void controller.render(options.cols, options.rows);
  if (options.typed !== undefined) controller.handleInput(options.typed);
  for (const key of options.keys ?? []) {
    controller.handleInput(key);
    void controller.render(options.cols, options.rows);
  }
  return controller.render(options.cols, options.rows).lines.map(stripGeneratedSgr);
}
