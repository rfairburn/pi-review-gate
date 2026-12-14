/** #823: native cards and slash notices for post-effect save failures. */
import assert from "node:assert/strict";
import test from "node:test";
import { normalizeConfig } from "../src/config";
import { renderSubtaskResultCollapsed } from "../src/execution/subtask-result-collapsed";
import { renderSubtaskResultExpanded } from "../src/execution/subtask-result-expanded";
import { ExecutionToolManager } from "../src/execution/tool";
import { createState } from "../src/state";
import { SUBTASK_TOOL_NAMES } from "./managed-tool-fixtures";

const EXECUTION_ID = "exec-durability-823";
const TASK_ID = "task-durability-823";
const WARNING = "DURABLE-WARNING-823: the interrupt was confirmed but its durable record could not be written; merge NOT attempted. Do not resend this request. Diagnostic: EIO writing C:\\state\\group.json";
const THEME = { bold: (text: string) => text, fg: (_color: string, text: string) => text };

type CommandHandler = (args: string, ctx: unknown) => Promise<void>;

/** A synthetic inspection shaped as the controller returns it. */
function inspection(options: { warning?: string; state?: string; instructionId?: string; mode?: string } = {}): Record<string, any> {
  return {
    executionId: EXECUTION_ID,
    kind: "execute",
    activeCount: 0,
    tasks: [{
      taskId: TASK_ID,
      definition: { title: "Durability task", instructions: "do the work" },
      state: options.state ?? "interrupted",
      commands: [{
        action: "interrupt",
        instructionId: options.instructionId ?? "call-823",
        mode: options.mode ?? "interrupt_with_merge",
        status: "acknowledged",
        actor: "model",
        deliveredAt: "2026-12-13T00:00:00.500Z",
      }],
      activity: [],
      timing: { totalMs: 0, queueMs: 0, captureMs: 0, executionMs: 0, reviewMs: 0, landingMs: 0 },
    }],
    ...(options.warning === undefined ? {} : { durabilityWarning: options.warning }),
  };
}

function piHarness() {
  const commands = new Map<string, CommandHandler>();
  const sent: unknown[] = [];
  const pi: Record<string, any> = {
    registerTool() {},
    registerCommand(name: string, options: { handler: CommandHandler }) { commands.set(name, options.handler); },
    setToolActive() {},
    getActiveTools: () => ["read", "bash", ...SUBTASK_TOOL_NAMES],
    sendMessage(message: unknown) { sent.push(message); },
  };
  const manager = new ExecutionToolManager({ pi, config: normalizeConfig({ enabled: true }), state: createState(), cwd: () => process.cwd(), notify: () => {} });
  manager.sync();
  const controller = (manager as unknown as { controller: Record<string, unknown> }).controller;
  const command = (name: string): CommandHandler => {
    const handler = commands.get(name);
    assert.ok(handler, `/${name} was not registered`);
    return handler;
  };
  return { manager, controller, command, sent };
}

function collapsed(value: unknown, args: unknown, width = 120): string[] {
  const component = renderSubtaskResultCollapsed(value, { expanded: false }, THEME, { args }) as { render(w: number): string[] };
  const rows = component.render(width);
  for (const row of rows) assert.ok(row.length <= width, `collapsed row must fit ${width} columns: ${row}`);
  return rows;
}

function expanded(value: unknown, args: unknown, width = 120): string {
  const component = renderSubtaskResultExpanded(value, { expanded: true }, THEME, { args }) as { render(w: number): string[] };
  return component.render(width).join("\n");
}

/** Notice capture for a slash command's native ctx.ui.notify. */
function noticeContext() {
  const notices: Array<{ message: string; level: string }> = [];
  return { notices, ctx: { ui: { notify: (message: string, level: string) => { notices.push({ message, level }); } } } };
}

test("collapsed cards show the warning under the header without failed wording or an attempt claim", () => {
  const args = { executionId: EXECUTION_ID, taskId: TASK_ID, interruptMode: "interrupt_with_merge" };
  const warned = { content: [{ type: "text", text: "x" }], details: { action: "interrupt", ...inspection({ warning: WARNING }) }, isError: false };
  const rows = collapsed(warned, args);
  assert.match(rows[0], /^SubtasksInterrupt · task-durability-823 · stopped; see durability warning$/);
  assert.match(rows[1], /^ ⚠ Durability warning: DURABLE-WARNING-823/);
  const joined = rows.join(" ").replace(/\s+/g, " ");
  assert.match(joined, /merge NOT attempted/);
  assert.match(joined, /Do not resend this request/);
  assert.doesNotMatch(joined, /\bfailed\b|landing attempted/i);

  // Narrow widths wrap within the row budget and keep the width contract.
  const narrow = collapsed(warned, args, 40);
  assert.ok(narrow.length > 2 && narrow.length <= 1 + 6, `narrow rows: ${narrow.length}`);

  // No warning: the card is unchanged.
  const normal = { content: [{ type: "text", text: "x" }], details: { action: "interrupt", ...inspection() }, isError: false };
  assert.deepEqual(collapsed(normal, args), ["SubtasksInterrupt · task-durability-823 · checkpoint landing attempted"]);

  const markClean = { content: [{ type: "text", text: "x" }], details: { cleared: true, paths: ["src/a.ts"], durabilityWarning: WARNING }, isError: false };
  const markRows = collapsed(markClean, {});
  assert.equal(markRows[0], "SubtasksMarkClean · conflict gate cleared");
  assert.match(markRows[1], /^ ⚠ Durability warning:/);
  assert.equal(markRows.at(-1), " src/a.ts");
  assert.deepEqual(collapsed({ ...markClean, details: { cleared: true, paths: ["src/a.ts"] } }, {}), ["SubtasksMarkClean · conflict gate cleared", " src/a.ts"]);
});

test("expanded views show the full warning after the heading and keep existing detail lines", () => {
  const args = { executionId: EXECUTION_ID, taskId: TASK_ID };
  const interruptValue = { content: [{ type: "text", text: "x" }], details: { action: "interrupt", ...inspection({ warning: WARNING }) }, isError: false };
  const text = expanded(interruptValue, args, 400);
  const rows = text.split("\n");
  assert.equal(rows[0], `SubtasksInterrupt · ${TASK_ID}`);
  assert.equal(rows[1], `⚠ Durability warning (this call): ${WARNING.replaceAll("\\", "\\\\")}`);
  assert.match(text, /Requested mode: interrupt_with_merge/);
  assert.doesNotMatch(text, /\bfailed\b/i);
  const normalText = expanded({ ...interruptValue, details: { action: "interrupt", ...inspection() } }, args, 400);
  assert.deepEqual(rows.filter((_row, index) => index !== 1), normalText.split("\n"));

  const forceValue = { content: [{ type: "text", text: "x" }], details: { action: "force_merge", ...inspection({ warning: WARNING, state: "interrupted" }) }, isError: false };
  const forceText = expanded(forceValue, args, 400);
  assert.match(forceText, /Result: interrupted \(see the durability warning above\)/);
  assert.doesNotMatch(forceText, /landing attempt did not complete/);
  assert.match(forceText, /Manual workspace inspection is still required/);
  const normalForce = expanded({ ...forceValue, details: { action: "force_merge", ...inspection({ state: "interrupted" }) } }, args, 400);
  assert.match(normalForce, /Result: interrupted \(landing attempt did not complete\)/);

  const markValue = { content: [{ type: "text", text: "x" }], details: { cleared: true, paths: ["src/a.ts"], durabilityWarning: `${WARNING}\u001b[31m` }, isError: false };
  const markText = expanded(markValue, {}, 400);
  assert.match(markText, /^SubtasksMarkClean\n⚠ Durability warning \(this call\): DURABLE-WARNING-823/);
  // Terminal controls and literal backslashes use the same encoding as other records.
  assert.match(markText, /\\u001b\[31m/);
  assert.ok(markText.includes("C:\\\\state\\\\group.json"));
  assert.match(markText, /Validated paths: src\/a\.ts/);
});

test("/subtask-interrupt and /subtask-mark-clean notices lead with the warning at warning level", async () => {
  const { manager, controller, command, sent } = piHarness();
  try {
    let inspects = 0;
    controller.inspect = () => {
      inspects += 1;
      return inspection({ instructionId: "re-inspected" });
    };
    controller.interrupt = async (request: { instructionId: string }) => inspection({ warning: WARNING, instructionId: request.instructionId });
    const interrupt = noticeContext();
    await command("subtask-interrupt")(`${EXECUTION_ID} ${TASK_ID} merge`, interrupt.ctx);
    assert.equal(interrupt.notices.length, 1);
    assert.equal(interrupt.notices[0].level, "warning");
    assert.ok(interrupt.notices[0].message.startsWith(`DURABILITY WARNING (this call): ${WARNING}\nreview gate subtasks:\n`), interrupt.notices[0].message);
    assert.doesNotMatch(interrupt.notices[0].message, /\/subtask-interrupt failed/);
    // The settlement reads the controller's own returned inspection: only the
    // pre-request target lookup re-inspects.
    assert.equal(inspects, 1);
    assert.ok(sent.length >= 1, "interrupt feedback was queued for the model");

    // A thrown request falls back to a fresh inspection for its settlement.
    controller.interrupt = async () => { throw new Error("INTERRUPT-THREW-823"); };
    inspects = 0;
    const thrown = noticeContext();
    await command("subtask-interrupt")(`${EXECUTION_ID} ${TASK_ID} merge`, thrown.ctx);
    assert.equal(inspects, 2);
    assert.equal(thrown.notices[0].level, "error");

    controller.markClean = async () => ({ cleared: true, paths: ["src/a.ts"], durabilityWarning: WARNING });
    const clean = noticeContext();
    await command("subtask-mark-clean")("", clean.ctx);
    assert.equal(clean.notices[0].level, "warning");
    assert.ok(clean.notices[0].message.startsWith(`DURABILITY WARNING (this call): ${WARNING}\nreview gate subtasks: `));

    controller.markClean = async () => ({ cleared: true, paths: ["src/a.ts"] });
    const normal = noticeContext();
    await command("subtask-mark-clean")("", normal.ctx);
    assert.deepEqual(normal.notices, [{ message: 'review gate subtasks: {"cleared":true,"paths":["src/a.ts"]}', level: "info" }]);
  } finally {
    await manager.shutdown();
  }
});
