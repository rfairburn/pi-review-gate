import assert from "node:assert/strict";
import test from "node:test";
import { extractFetchedDocument, extractWebPage } from "../src/web/page";

/**
 * linkedom asks for htmlparser2 10, whose domutils 3 has no fixed release. The
 * package.json override gives it htmlparser2 11 instead. Version 12 is not used
 * because it reads everything after a self-closed <script/> as script text.
 */
test("fetched pages are read with the overridden HTML parser", () => {
  const page = extractWebPage("<body><p>before</p><!-- note --!><p>after</p></body>", "https://example.com/");
  assert.deepEqual(page.blocks.map((block) => block.markdown), ["before", "after"],
    "htmlparser2 10 loses the text after a comment closed with --!>");
});

test("XHTML pages with self-closed head elements keep their content", () => {
  for (const element of ['<script src="a.js" />', '<style type="text/css"/>']) {
    const page = extractFetchedDocument("application/xhtml+xml",
      `<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Title</title>${element}</head><body><p>one</p><p>two</p></body></html>`,
      "https://example.com/");
    assert.equal(page.title, "Title", element);
    assert.deepEqual(page.blocks.map((block) => block.markdown), ["one", "two"], element);
  }
});
