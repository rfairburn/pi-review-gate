import assert from "node:assert/strict";
import test from "node:test";
import {
  isNativeProviderTitle,
  projectNativeProviderTitleLabel,
} from "../src/session-host/native-provider-title";
import { isValidNativeDisplayName } from "../src/session-host/protocol";

test("native provider titles stay exact when they fit the display label", () => {
  for (const title of ["Review Cafe\u0301 🦀", "x".repeat(256), "🦀".repeat(256)]) {
    assert.equal(isNativeProviderTitle(title), true);
    assert.equal(projectNativeProviderTitleLabel(title), title);
  }
});

test("valid long native titles project to whole code points and an ellipsis", () => {
  for (const [prefix, suffix] of [["x".repeat(255), "y".repeat(769)], ["🦀".repeat(255), "abcd"]]) {
    const title = prefix + suffix;
    assert.equal(Buffer.byteLength(title, "utf8"), 1024);
    assert.equal(isNativeProviderTitle(title), true);
    assert.equal(isValidNativeDisplayName(title), false, "the published label bound is unchanged");
    const label = projectNativeProviderTitleLabel(title);
    assert.equal(label, `${prefix}…`);
    assert.equal(isValidNativeDisplayName(label), true);
  }
});

test("native provider text can preserve U+FEFF while its display label stays canonical", () => {
  const title = "\uFEFF exact \uFEFF";
  assert.equal(isNativeProviderTitle(title), true);
  assert.equal(projectNativeProviderTitleLabel(title), "exact");
  assert.equal(isValidNativeDisplayName(projectNativeProviderTitleLabel(title)), true);
});

test("malformed native titles stay unavailable instead of being repaired or cut to fit", () => {
  for (const title of [
    undefined, null, false, 42, {}, "", " \u00a0", "\uFEFF \uFEFF", " padded", "padded ",
    "nul\u0000inside", "line\nbreak", "tab\there", "escape\u001binside", "x\u007fy", "x\u0085y",
    "x\u2028y", "x\u2029y", "x\ud800y", "x\udc00y", "x".repeat(1025), "🦀".repeat(257),
    `${"x".repeat(300)}\ud800`,
  ]) {
    assert.equal(isNativeProviderTitle(title), false);
    assert.equal(projectNativeProviderTitleLabel(title), undefined);
  }
});
