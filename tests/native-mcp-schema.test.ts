import assert from "node:assert/strict";
import test from "node:test";
import { isMcpInputSchemaDeclarable } from "../src/native-mcp-schema";

test("MCP direct declarations require portable property names at every schema depth", () => {
  const portable = { "with.dot-dash_01": { type: "string" }, ["a".repeat(64)]: {} };
  assert.equal(isMcpInputSchemaDeclarable({ properties: portable }), true);
  for (const name of ["$filter", "before<", "", "a".repeat(65), "é"]) {
    assert.equal(isMcpInputSchemaDeclarable({ properties: { [name]: {} } }), false, name);
    assert.equal(isMcpInputSchemaDeclarable({ anyOf: [{ items: { properties: { [name]: {} } } }] }), false, name);
  }
});

test("MCP schema checking does not mistake literal JSON values for subschemas", () => {
  const literal = { properties: { $filter: "fixture value" } };
  assert.equal(isMcpInputSchemaDeclarable({ const: literal, examples: [literal], default: literal, enum: [literal] }), true);
  assert.equal(isMcpInputSchemaDeclarable({ const: literal, $defs: { schema: literal } }), false);
});
