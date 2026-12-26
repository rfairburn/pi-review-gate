import assert from "node:assert/strict";
import test from "node:test";
import { extractWebPage } from "../src/web/page";

/**
 * linkedom asks for htmlparser2 10, whose domutils 3 has no fixed release. The
 * package.json override gives it htmlparser2 12 instead. That release follows
 * the HTML standard where 10 did not, so these pages show which one is in use.
 */
const blocksOf = (html: string): string[] =>
  extractWebPage(html, "https://example.com/").blocks.map((block) => block.markdown);

test("fetched pages are read with the overridden HTML parser", () => {
  assert.deepEqual(blocksOf("<body><h1>One<h2>Two</h2><p>text</p></body>"), ["One\n===", "Two\n---", "text"],
    "a heading ends where the next one starts");
  assert.deepEqual(blocksOf("<body><p>before</p><!-- note --!><p>after</p></body>"), ["before", "after"],
    "a comment closed with --!> does not swallow the rest of the page");
  assert.deepEqual(blocksOf('<body><p>before</p><iframe src="/x"><p>fallback</p></iframe><p>after</p></body>'), ["before", "after"],
    "iframe fallback markup is not page content");
});
