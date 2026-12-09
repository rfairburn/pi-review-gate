/**
 * Focused tests for the removed input-framing marker on the shared bootstrap
 * contract (src/session-host/protocol.ts).
 *
 * The per-keystroke input framing and its closed bootstrap marker were removed
 * (issue #933). What stays under test is the fail-closed shape of the shared
 * contract: a bootstrap without the marker parses exactly as it always did, and
 * a bootstrap that still carries it — with ANY value, the old mode value
 * included — is refused whole rather than accepted and quietly ignored, so a
 * stale field can never describe an input path that no longer exists. Nothing
 * here is a claim that the marker ever granted anything.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { randomUUID } from "node:crypto";

import { parseBootstrap } from "../src/session-host/protocol";

function baseBootstrap(): Record<string, unknown> {
  return {
    version: 1,
    socketPath: "/tmp/prg-protocol-bootstrap.sock",
    token: "ab".repeat(32),
    instanceId: "11111111-1111-4111-8111-111111111111",
    generation: randomUUID(),
  };
}

describe("the removed input-framing bootstrap marker", () => {
  it("leaves an ordinary bootstrap exactly as it was", () => {
    const parsed = parseBootstrap(baseBootstrap());
    assert.ok(parsed, "the ordinary bootstrap still parses");
    assert.equal(Object.hasOwn(parsed, "inputOriginFraming"), false,
      "the parser never invents the removed marker");
    assert.equal(JSON.parse(JSON.stringify(parsed)).inputOriginFraming, undefined,
      "an ordinary bootstrap round-trips without acquiring the marker");
  });

  it("refuses the whole bootstrap for every present marker shape", () => {
    // The old admitted value is refused exactly like every other shape: there is
    // no mode left to admit, so a stale field is a protocol-shape failure.
    for (const mode of [1, 0, 2, -1, 1.5, Number.NaN, "1", "", true, false, null, {}, [], [1], { value: 1 }]) {
      assert.equal(parseBootstrap({ ...baseBootstrap(), inputOriginFraming: mode }), undefined,
        `a bootstrap carrying inputOriginFraming=${JSON.stringify(mode)} is refused rather than guessed at`);
    }
  });

  it("treats an explicitly absent marker as absence, never as a grant", () => {
    // A key explicitly set to `undefined` is indistinguishable from absence on
    // this contract (and JSON transport drops it), so it parses and never
    // acquires the field.
    const parsed = parseBootstrap({ ...baseBootstrap(), inputOriginFraming: undefined });
    assert.ok(parsed, "an explicitly undefined marker is absence, not a malformed mode");
    assert.equal(Object.hasOwn(parsed, "inputOriginFraming"), false);
  });

  it("changes nothing else about bootstrap validation", () => {
    // An unrelated or differently spelled marker stays an ordinary unknown
    // field: dropped by the parser, never read as the removed mode.
    const withUnknown = parseBootstrap({ ...baseBootstrap(), inputOriginFramingMode: 1 });
    assert.ok(withUnknown, "an unknown field does not by itself refuse the bootstrap");
    assert.equal(Object.hasOwn(withUnknown, "inputOriginFraming"), false);

    // A bootstrap that is invalid for another reason stays invalid beside the
    // stale marker: the refusal order never rescues it.
    for (const broken of [
      { version: 2 },
      { socketPath: "relative.sock" },
      { token: "not-a-token" },
      { instanceId: "" },
      { payloadDir: "relative/namespace" },
    ]) {
      assert.equal(parseBootstrap({ ...baseBootstrap(), ...broken }), undefined,
        `an otherwise invalid bootstrap (${Object.keys(broken)[0]}) stays refused`);
    }
  });
});
