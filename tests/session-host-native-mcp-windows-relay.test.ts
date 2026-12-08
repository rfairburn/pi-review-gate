/**
 * Portable checks of the owned relay child wrapper used by the #682 real
 * Windows native MCP broker-to-relay bootstrap acceptance. The four real
 * Windows cases run one per file (#935):
 *
 *   session-host-native-mcp-windows-relay-claude-bootstrap-windows-native.test.ts
 *   session-host-native-mcp-windows-relay-codex-held-ready-windows-native.test.ts
 *   session-host-native-mcp-windows-relay-codex-capacity-windows-native.test.ts
 *   session-host-native-mcp-windows-relay-codex-fail-closed-windows-native.test.ts
 *
 * over ./session-host-native-mcp-windows-relay-native-support, which owns the
 * wrapper. These two cases run on every host and remain in the same Windows
 * acceptance step after the four native files.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import test from "node:test";

import { RelayChild, WITHHELD, bounded, parseScreenedJson, waitFor } from "./session-host-native-mcp-windows-relay-native-support";

// ---------------------------------------------------------------------------
// Portable checks of the owned child wrapper above. They run on every host
// (on Windows the forced path is the real taskkill /T) and prove nothing about
// the relay, the broker, or Windows ACLs.

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

test("portable: the relay child wrapper withholds secret-bearing output and reports only allowlisted closed codes", { timeout: 60_000 }, async () => {
  const secret = randomBytes(32).toString("hex");
  // The secret reaches the stand-in through stdin, never argv or env, and is
  // written back split across two writes.
  const echo = new RelayChild(process.execPath, ["-e", `
    let input = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => { input += chunk; });
    process.stdin.on("end", () => {
      const value = input.trim();
      process.stdout.write('{"jsonrpc":"2.0","id":0,"result":"' + value.slice(0, 7));
      setTimeout(() => { process.stdout.write(value.slice(7) + '"}\\n'); process.stderr.write("x " + value + "\\n"); }, 50);
    });
  `], { PATH: process.env.PATH ?? "" }, [secret]);
  try {
    echo.child.stdin!.end(`${secret}\n`);
    await bounded(echo.exited, 30_000, "echo stand-in exit");
    for (const read of [() => echo.frames(), () => echo.closedCode(), () => echo.stdoutLength]) {
      assert.throws(read, (error: unknown) => error instanceof Error && error.message === WITHHELD && !error.message.includes(secret));
    }
  } finally {
    await echo.stop();
  }

  // The same secret hidden behind JSON Unicode escapes: invisible in the raw
  // stream, caught once decoded, and never returned or printed.
  const escaped = new RelayChild(process.execPath, ["-e", `
    let input = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => { input += chunk; });
    process.stdin.on("end", () => {
      const hidden = [...input.trim()].map((c) => "\\\\u" + c.charCodeAt(0).toString(16).padStart(4, "0")).join("");
      process.stdout.write('{"jsonrpc":"2.0","id":0,"result":{"text":"' + hidden + '"}}\\n');
    });
  `], { PATH: process.env.PATH ?? "" }, [secret]);
  try {
    escaped.child.stdin!.end(`${secret}\n`);
    await bounded(escaped.exited, 30_000, "escaped stand-in exit");
    assert.ok(escaped.stdoutLength > 0, "the raw stream itself did not contain the secret");
    assert.throws(() => escaped.frames(), (error: unknown) => error instanceof Error && error.message === WITHHELD && !error.message.includes(secret));
    assert.throws(() => parseScreenedJson(`{"t":"\\u${secret.charCodeAt(0).toString(16).padStart(4, "0")}${secret.slice(1)}"}`, [secret], "a definition"),
      (error: unknown) => error instanceof Error && error.message === WITHHELD);
  } finally {
    await escaped.stop();
  }

  const coded = new RelayChild(process.execPath, ["-e", `
    process.stderr.write(process.argv[1] === "known" ? "pi-review-gate native MCP relay: bootstrap_invalid\\n" : "free text\\n");
    process.stdout.write("not json\\n");
  `, "known"], { PATH: process.env.PATH ?? "" }, [secret]);
  const unknown = new RelayChild(process.execPath, ["-e", `process.stderr.write("pi-review-gate native MCP relay: made_up\\n");`],
    { PATH: process.env.PATH ?? "" }, [secret]);
  try {
    await bounded(Promise.all([coded.exited, unknown.exited]), 30_000, "coded stand-in exits");
    assert.equal(coded.closedCode(), "bootstrap_invalid");
    assert.throws(() => coded.frames(), /non-JSON line \(content withheld\)/u);
    assert.equal(unknown.closedCode(), "<unrecognized stderr withheld>");
  } finally {
    await coded.stop();
    await unknown.stop();
  }
});

test("portable: relay child teardown settles a graceful exit, and terminates a child blocked in a synchronous helper as a tree", { timeout: 120_000 }, async () => {
  // Graceful: input end lets the child exit on its own; no tree termination.
  const graceful = new RelayChild(process.execPath, ["-e", `process.stdin.resume(); process.stdin.on("end", () => process.exit(0));`],
    { PATH: process.env.PATH ?? "" }, []);
  await graceful.stop(10_000);
  assert.deepEqual(await graceful.exited, { code: 0, signal: null });

  // Forced: the stand-in blocks in spawnSync on a long-lived grandchild, the
  // same shape as a relay blocked on the production ACL helper. Its stdin end
  // is never observed, so only the owned tree teardown can settle both.
  const scratch = fs.mkdtempSync(path.join(tmpdir(), "prg-relay-tree-"));
  const pidFile = path.join(scratch, "grandchild.pid");
  let grandchild: number | undefined;
  const blocked = new RelayChild(process.execPath, ["-e", `
    const { spawnSync } = require("node:child_process");
    spawnSync(process.execPath, ["-e", "require('node:fs').writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000);", process.argv[1]],
      { stdio: "ignore", timeout: 110000, windowsHide: true });
  `, pidFile], { PATH: process.env.PATH ?? "", SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR }, []);
  const recordedPid = (): number | undefined => {
    const text = fs.existsSync(pidFile) ? fs.readFileSync(pidFile, "utf8") : "";
    const pid = Number(text);
    return text.length > 0 && Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
  };
  try {
    await waitFor(() => recordedPid() !== undefined, "the blocked grandchild to start", 30_000);
    grandchild = recordedPid()!;
    assert.equal(processAlive(grandchild), true);
  } finally {
    // The one bounded tree stop, on success and on startup failure alike. Only
    // after the stop is confirmed AND every recorded grandchild is observed
    // gone is anything removed; otherwise the fixture stays and is reported.
    try {
      await blocked.stop(grandchild === undefined ? 0 : 200);
      // A grandchild that recorded itself after the startup wait still counts.
      grandchild ??= recordedPid();
      if (grandchild !== undefined) {
        await waitFor(() => !processAlive(grandchild!), "the blocked helper stand-in to be terminated with its tree", 15_000);
      }
    } catch (cause) {
      throw new Error(`relay tree settlement unconfirmed; fixture left in place: ${scratch}`, { cause });
    }
    fs.rmSync(pidFile, { force: true });
    fs.rmdirSync(scratch);
  }
  assert.equal(blocked.settled, true, "the blocked relay stand-in settled");
});
