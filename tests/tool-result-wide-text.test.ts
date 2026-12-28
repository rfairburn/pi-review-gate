// Terminal-cell widths of the tool_search and ApplyPatch result cards (#1443).
// Rows are measured with the pinned pi-tui, the measurement Pi applies to every
// rendered row, and written to a real xterm buffer as wide as the pane.
import assert from "node:assert/strict";
import test, { afterEach, beforeEach } from "node:test";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { Terminal } from "@xterm/headless";
import { visibleWidth, wrapTextWithAnsi } from "pi-session-host-tui";
import { renderApplyPatchResult, renderExpandedApplyPatchResult } from "../src/apply-patch/result-renderer";
import { renderDeferredToolResult, renderExpandedDeferredToolResult } from "../src/deferred-tools-result-renderer";
import { setNativeExpansionHost } from "../src/presentation-hints";
import { wrapPreserving } from "../src/tool-result-wrap";

const theme = { bold: (text: string) => text, fg: (_color: string, text: string) => text };
const CJK = "端末の幅を超える長い検索語".repeat(6);
const CHECKS = "✅".repeat(60);
const FAMILY = "👨‍👩‍👧";
const PANES = [12, 13, 20, 40];

beforeEach(() => setNativeExpansionHost({ visibleWidth, wrapTextWithAnsi }));
afterEach(() => setNativeExpansionHost(undefined));

/** Every row fits the pane by the host's count and stays on one xterm line. */
async function assertRowsFit(rows: readonly string[], pane: number): Promise<void> {
  for (const row of rows) {
    assert.ok(visibleWidth(row) <= pane, `${visibleWidth(row)} cells in a ${pane}-column pane: ${row}`);
    const terminal = new Terminal({ cols: pane, rows: 4, allowProposedApi: true });
    try {
      terminal.loadAddon(new Unicode11Addon());
      terminal.unicode.activeVersion = "11";
      await new Promise<void>((resolve) => terminal.write(row, resolve));
      assert.equal(terminal.buffer.active.cursorY, 0, `the terminal wrapped a row at ${pane} columns: ${row}`);
      assert.equal(terminal.buffer.active.getLine(0)?.translateToString(true).trimEnd(), row.trimEnd());
    } finally {
      terminal.dispose();
    }
  }
}

function search(query: string, expanded: boolean, pane: number): string[] {
  const value = {
    content: [{ type: "text", text: "Activated: Runner." }],
    details: { matched: ["Runner"], activated: ["Runner"], alreadyActive: [], omitted: 0 },
  };
  const renderer = expanded ? renderExpandedDeferredToolResult : renderDeferredToolResult;
  return renderer(value, { expanded }, theme, { args: { query } }).render(pane);
}

function patch(text: string, expanded: boolean, pane: number): string[] {
  const value = {
    content: [{ type: "text", text: "ok" }],
    details: {
      operations: [{ operation: "update_file", path: `${text}.md`, addedLines: 1, removedLines: 0 }],
      finalDiff: `+final ${text}`,
    },
  };
  const renderer = expanded ? renderExpandedApplyPatchResult : renderApplyPatchResult;
  return renderer(value, { expanded }, theme, { args: { patch: `+requested ${text}` } }).render(pane);
}

test("tool_search keeps a wide query on one collapsed row and shows all of it expanded", async () => {
  for (const query of [CJK, CHECKS, FAMILY.repeat(12)]) {
    for (const pane of PANES) {
      const collapsed = search(query, false, pane);
      assert.equal(collapsed.length, 1);
      assert.match(collapsed[0]!, /^tool_sear.*…$/u);
      // At most one cell is left over where a two-cell character did not fit.
      if (query !== FAMILY.repeat(12)) assert.ok(visibleWidth(collapsed[0]!) >= pane - 3, collapsed[0]);
      await assertRowsFit(collapsed, pane);

      const expanded = search(query, true, pane);
      assert.ok(expanded.join("").includes(`Query: ${query}`));
      await assertRowsFit(expanded, pane);
    }
  }
});

test("a wide tool_search diagnostic is clipped collapsed and complete expanded", async () => {
  for (const text of [CJK, CHECKS, FAMILY.repeat(12)]) {
    const value = { content: [{ type: "text", text }], isError: true };
    // Four columns leave two cells, too few for a wide character and an ellipsis.
    for (const pane of [4, ...PANES]) {
      const collapsed = renderDeferredToolResult(value, {}, theme).render(pane);
      assert.equal(collapsed.length, 2);
      assert.ok(collapsed[1]!.endsWith("…"));
      await assertRowsFit(collapsed, pane);
      const expanded = renderExpandedDeferredToolResult(value, { expanded: true }, theme).render(pane);
      assert.ok(expanded.join("").includes(text));
      await assertRowsFit(expanded, pane);
    }
  }
});

test("ApplyPatch wraps wide paths and patch text to the pane without losing characters", async () => {
  for (const text of [CJK, CHECKS, FAMILY.repeat(12)]) {
    for (const pane of PANES) {
      const collapsed = patch(text, false, pane);
      assert.ok(collapsed.join("").includes(`M ${text}.md · +1 −0`));
      await assertRowsFit(collapsed, pane);

      const expanded = patch(text, true, pane);
      const shown = expanded.join("");
      for (const part of [`+requested ${text}`, `M ${text}.md · +1 −0`, `+final ${text}`]) {
        assert.ok(shown.includes(part), `missing at ${pane} columns: ${part}`);
      }
      await assertRowsFit(expanded, pane);
    }
  }
});

test("result wrapping keeps emoji sequences whole and every character of mixed text", () => {
  // Six cells where the terminal draws each person, so two families need twelve.
  assert.deepEqual(wrapPreserving(FAMILY.repeat(3), 13), [FAMILY.repeat(2), FAMILY]);
  assert.deepEqual(wrapPreserving(`abc${FAMILY}`, 8), ["abc", FAMILY]);
  assert.deepEqual(wrapPreserving(FAMILY, 4), ["👨‍👩‍", "👧"]);
  const mixed = `\tif ok:  ${CHECKS}❤️e\u0301 ${CJK}🇯🇵🇫🇷${FAMILY}  end`;
  for (let width = 3; width <= 40; width += 1) {
    const rows = wrapPreserving(mixed, width);
    assert.equal(rows.join(""), mixed);
    for (const row of rows) assert.ok(visibleWidth(row) <= width, `${visibleWidth(row)} > ${width}`);
  }
  // One cell cannot hold a wide character: it is still shown, one to a row.
  assert.deepEqual(wrapPreserving("漢✅", 1), ["漢", "✅"]);
});

test("ASCII results and text that already fits are laid out as before", () => {
  assert.deepEqual(wrapPreserving("ab  cd efg", 4), ["ab  ", "cd e", "fg"]);
  assert.deepEqual(wrapPreserving("abcd", 4), ["abcd"]);
  assert.deepEqual(wrapPreserving("", 4), [""]);
  assert.deepEqual(wrapPreserving("漢字✅", 6), ["漢字✅"]);
  assert.deepEqual(search("find a runner", false, 22), ['tool_search · "find…']);
  assert.deepEqual(search("find", false, 80), ['tool_search · "find" · activated Runner']);
  assert.deepEqual(search("漢字✅", false, 80), ['tool_search · "漢字✅" · activated Runner']);
  // Without a resolvable host the shared count is conservative, and ASCII is unchanged.
  setNativeExpansionHost(undefined);
  assert.deepEqual(wrapPreserving("ab  cd efg", 4), ["ab  ", "cd e", "fg"]);
  assert.deepEqual(wrapPreserving(CHECKS, 10), Array.from({ length: 12 }, () => "✅".repeat(5)));
});
