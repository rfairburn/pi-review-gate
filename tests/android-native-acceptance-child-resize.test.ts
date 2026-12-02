/**
 * Focused check on the synthetic native CLI child's own PTY behaviour.
 *
 * The device acceptance run depends on the owned child repainting when its terminal
 * really resizes, so this test proves that claim against the child ITSELF: the real
 * pinned `@lydell/node-pty`, the real program, its real journal, and the bytes it
 * actually writes to its own TTY. Nothing here involves the owner stack, a viewer, or
 * a device — it is the narrow witness that the redraw is child-produced content, which
 * no owner-side observation can supply.
 *
 * The run is owned and settled by `OwnedPtyRun`, whose teardown is registered before
 * anything this test creates, so a setup or assertion failure still releases the child
 * and reports where its evidence stayed. On Windows the child is spawned on the ConPTY
 * DLL bundled with the pinned addon — the same explicit request the shipped session host
 * makes — because that is the backend whose close releases the session by its native PTY
 * token and whose owned conout reader the product's reader-settlement adapter can
 * identify and release. `OwnedPtyRun` states the whole teardown contract and what each
 * step proves.
 */

import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import * as pty from "@lydell/node-pty";

import { OwnedPtyRun } from "./android-native-acceptance/owned-pty-run";

const SPAWN_BOUND_MS = 15_000;

function waitFor(condition: () => boolean, what: string, boundMs = SPAWN_BOUND_MS): Promise<void> {
  const deadline = Date.now() + boundMs;
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (condition()) return resolve();
      if (Date.now() > deadline) return reject(new Error(`timed out waiting for ${what}`));
      setTimeout(tick, 25);
    };
    tick();
  });
}

test("the owned child repaints its own TTY when the real PTY resizes", async (t) => {
  const run = new OwnedPtyRun("prg-child-resize-");
  // Registered first, so a setup or assertion failure still settles the owned child
  // and reports where its evidence stayed.
  t.after(() => run.settle(t));
  // The child fails closed unless the fixture's own files already exist.
  writeFileSync(run.journalPath, "");
  writeFileSync(run.controlPath, "");

  let output = "";
  const child = pty.spawn(
    process.execPath,
    [
      join(process.cwd(), "tests", "android-native-acceptance", "synthetic-native-cli.cjs"),
      "--backend", "claude",
      "--nonce", "childres1",
      "--journal", run.journalPath,
      "--control", run.controlPath,
    ],
    {
      name: "xterm-256color",
      cols: 80,
      rows: 24,
      cwd: process.cwd(),
      env: process.env,
      // Windows only, and the same explicit request the shipped session host makes: the
      // ConPTY DLL bundled with the pinned addon. That backend's close releases the
      // session by its native PTY token, and it is the only shape whose owned conout
      // reader the product's reader-settlement adapter can identify and release. The
      // default Windows backend instead enumerates and signals PIDs, so it is never
      // used here. POSIX options are unchanged.
      ...(process.platform === "win32" ? { useConptyDll: true } : {}),
    },
  );
  // Records the exact handle and captures the owned reader and the exact bundled
  // close before this run wires its own listeners.
  run.attach(child, (chunk) => { output += chunk; });

  await waitFor(() => output.includes("tty=80x24"), "the child's own 80x24 banner on its PTY");
  assert.ok(!output.includes("tty=96x32"), "the resized banner cannot exist before a resize");

  child.resize(96, 32);
  // This is the byte the CHILD writes, not anything a host injected or restated.
  await waitFor(() => output.includes("tty=96x32"), "the child's own redrawn 96x32 banner on its PTY");

  const records = readFileSync(run.journalPath, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as { event?: string; cols?: number; rows?: number });
  const resize = records.filter((record) => record.event === "tty-resize");
  assert.equal(resize.length, 1, "the child journalled exactly one real terminal resize");
  assert.deepEqual(
    { cols: resize[0]?.cols, rows: resize[0]?.rows },
    { cols: 96, rows: 32 },
    "the child journaled the size its own terminal reported, not an invented one",
  );
  assert.equal(records.filter((record) => record.event === "stdin-received").length, 0, "no PTY input was involved");
  assert.equal(records.filter((record) => record.event === "osc52-emitted").length, 0, "no copy was emitted");
  assert.ok(existsSync(run.controlPath), "the fixture's control file was left alone");
  run.assertionsPassed = true;
});

test("Windows resize fixture revalidates owned ConPTY before either close route", {
  skip: process.platform !== "win32",
}, (t) => {
  for (const ready of [false, true]) {
    for (const identity of ["intact", "replaced", "missing"] as const) {
      const run = new OwnedPtyRun("prg-resize-close-");
      // This handle is a stub: no process or reader was spawned.
      t.after(() => rmSync(run.root, { recursive: true }));
      let publicCalls = 0;
      let capturedCalls = 0;
      let replacementCalls = 0;
      function kill(this: unknown) {
        if (this === original) capturedCalls++;
        else if (this === replacement) replacementCalls++;
        else assert.fail("unexpected ConPTY close receiver");
      }
      const original = { _useConptyDll: true, _pty: 1, kill };
      // Change only the receiver: token, backend, and close function all match.
      const replacement = { ...original };
      const child = {
        _agent: identity === "missing" ? undefined : original,
        onData(listener: (chunk: string) => void) {
          if (ready) listener("output arrived");
        },
        onExit() {},
        kill(...args: unknown[]) {
          assert.deepEqual(args, [], "the public Windows close sends no signal");
          publicCalls++;
          this._agent?.kill();
        },
      };
      run.attach(child as unknown as pty.IPty, () => {});
      if (identity !== "intact") child._agent = replacement;
      const diagnostics: string[] = [];
      run.closeOwnedSession({ diagnostic: (message) => { diagnostics.push(message); } });
      const label = `${ready ? "ready" : "pre-output"}, ${identity} capture`;
      assert.equal(replacementCalls, 0, label);
      assert.equal(publicCalls, ready && identity === "intact" ? 1 : 0, label);
      assert.equal(capturedCalls, identity === "intact" ? 1 : 0, label);
      if (identity === "intact") assert.deepEqual(diagnostics, [], label);
      else assert.match(diagnostics.join("\n"), /could not be revalidated.*nothing was called/, label);
    }
  }
});
