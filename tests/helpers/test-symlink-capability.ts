// Issue #833: the one shared capability probe for test cases whose assertions
// require a real symlink, of the requested kind, to exist.
//
// The exact, locally observed Windows EPERM creation refusal is the only
// condition that skips a case here. POSIX always returns true, and GitHub
// Actions always returns true without probing, so a CI run that lost the
// capability fails its real operations instead of quietly skipping them.
// Every other outcome throws: an unexpected errno or syscall, a probe root
// that is not the real directory this call allocated, an entry that is not a
// real symbolic link, or a link that does not resolve to its exact target.
// Nothing is faked and no junction is used, because a junction is a different
// reparse-point form and would report a capability the host does not have.
//
// The verdict is never cached or shared between calls: each call re-observes
// the live host, so a capability change during a run cannot hide behind an
// earlier result.
//
// Note the polarity: true means "the real symlink operations must run" and
// the caller continues; false means this call has registered the skip for the
// calling test, which then skips its symlink-dependent assertions.
import assert from "node:assert/strict";
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";

import { disposableFixtureBase } from "./scratch-fixture-base";

/** A probe that threw `undefined` is still a failed probe, so the absence of a
 *  body failure needs its own sentinel. */
const NO_PROBE_ERROR = Symbol("no-probe-error");

/** The calling test's context, narrowed to what this helper needs. Node
 *  exposes the settled pass state as `t.passed`, but the published
 *  `TestContext` types may not declare it, so the structural member and the
 *  `typeof` check in `deferSkip` are the authoritative narrowing. */
type SymlinkCapabilityContext = Pick<TestContext, "skip" | "after"> & {
  readonly passed?: unknown;
};

/**
 * Whether the calling test's real `type` symlink operations must run.
 *
 * Returns true on every POSIX host, on every GitHub Actions run (never
 * probed — the real operations are expected to succeed there), and on a
 * locally capable Windows host after planting, through `lstat` and exact
 * `realpath` verification, one real probe symlink of that kind. Returns false
 * only after the local Windows EPERM creation refusal has registered this
 * test's skip.
 */
export function canCreateTestSymlink(t: SymlinkCapabilityContext, type: "file" | "dir"): boolean {
  if (process.platform !== "win32") return true;
  // On GitHub Actions there is nothing to skip and nothing to probe: a real
  // operation that cannot work there is a failure this run must report.
  if (process.env.GITHUB_ACTIONS === "true") return true;

  // A fresh tree this call allocated, under the runner's disposable base, so
  // the probe never adopts, writes into, or removes anything it did not create.
  const root = mkdtempSync(join(disposableFixtureBase(), `test-symlink-capability-${type}-`));
  let probeError: unknown = NO_PROBE_ERROR;
  let capable = false;
  try {
    capable = probeSymlink(root, type);
  } catch (error) {
    probeError = error;
  }
  // The probe tree is this call's own, so it is removed on every outcome —
  // capable, refused, or a failed probe — and a removal failure is reported
  // rather than swallowed: the probe's own failure stays primary and carries
  // a simultaneous cleanup failure so the report still names the owned tree
  // this call could not remove, and a cleanup failure on its own still fails
  // a probe that otherwise passed.
  let cleanupError: unknown;
  try {
    rmSync(root, { recursive: true });
  } catch (error) {
    cleanupError = error;
  }
  if (probeError !== NO_PROBE_ERROR) {
    if (cleanupError === undefined) throw probeError;
    throw new AggregateError([probeError, cleanupError],
      `symlink capability probe and its cleanup both failed: ${root}`, { cause: probeError });
  }
  if (cleanupError !== undefined) throw cleanupError;
  // The skip is registered only now, once this call's own tree is confirmed
  // gone, so a persistent cleanup failure fails the test outright rather than
  // reaching the summary as a skip that also errored.
  if (!capable) deferSkip(t, `Windows cannot create ${type} symlinks (EPERM)`);
  return capable;
}

/**
 * Report the skip only once the test body has settled. On every supported
 * Node release a test that skips and then throws still counts as a skip, so
 * marking the skip inside the body would let a later assertion failure in a
 * mixed test body masquerade as a skip. The after hook marks the skip only
 * when the settled `t.passed` is true, keeping a real failure visible. A
 * context whose pass state never settled to a boolean fails closed: the hook
 * throws, so an unprovable state surfaces as a test failure and never as a
 * skip that could hide one. The state it guards is the settled body: a
 * teardown hook a caller registers after the gate, and that then fails while
 * the skip is marked, keeps the exposure the eager skip always had.
 */
function deferSkip(t: SymlinkCapabilityContext, reason: string): void {
  t.after(() => {
    if (typeof t.passed !== "boolean") {
      throw new Error(`symlink capability skip refused without a settled boolean pass state: ${reason}`);
    }
    if (t.passed) t.skip(reason);
  });
}

/**
 * Plant and verify one real `type` symlink inside the freshly allocated
 * `root`: a real target of the matching kind, `symlinkSync` of the requested
 * kind to an absent link name, then `lstat` for the symbolic-link identity
 * and the exact `realpath` target. Returns false only for the local Windows
 * EPERM creation refusal, which the caller turns into the deferred skip only
 * after its owned cleanup succeeded; every other problem throws so no setup
 * failure can masquerade as a passing skip.
 */
function probeSymlink(root: string, type: "file" | "dir"): boolean {
  const allocated = lstatSync(root);
  if (allocated.isSymbolicLink() || !allocated.isDirectory()) {
    throw new Error(`symlink capability probe root is not a real directory: ${root}`);
  }
  const target = join(root, `target-${type}`);
  if (type === "dir") {
    mkdirSync(target);
  } else {
    writeFileSync(target, "symlink capability probe target\n", { encoding: "utf8" });
  }
  const link = join(root, `link-${type}`);
  try {
    symlinkSync(target, link, type);
  } catch (error) {
    const failure = error as NodeJS.ErrnoException;
    // Exactly this syscall, this code, from this creation call is a skip.
    if (failure.code === "EPERM" && failure.syscall === "symlink") {
      return false;
    }
    throw error;
  }
  assert.ok(lstatSync(link).isSymbolicLink(), `the probe entry is a real symbolic link: ${link}`);
  assert.equal(realpathSync(link), realpathSync(target), `the probe symlink resolves to its target: ${link}`);
  return true;
}
