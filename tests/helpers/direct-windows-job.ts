import type { ChildProcess } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { spawnBackgroundJob } from "../../src/background-shell/shell";
import {
  readOwnershipRecord,
  type OwnershipRecord,
} from "../../src/background-shell/ownership";
import { expect } from "./expect";
import { rmWithRetry } from "./temp-file-cleanup";

export interface DirectWindowsExitCase {
  name: string;
  command: string;
  code: number;
  during?: (context: {
    proc: ChildProcess;
    markerPath: string;
    stopPath: string;
    route?: "msix";
    stdout: () => string;
    stderr: () => string;
    closed: () => boolean;
    record: () => OwnershipRecord | undefined;
  }) => void | Promise<void>;
  verify?: (result: { stdout: string; stderr: string }) => void | Promise<void>;
}

export interface DirectWindowsSelection {
  executable: string;
  route: "ordinary" | "msix";
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(fn: () => boolean | Promise<boolean>, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    try {
      if (await fn()) return true;
    } catch {
      // The record and process state are allowed to be temporarily absent.
    }
    await sleep(100);
  }
  try {
    return await fn();
  } catch {
    return false;
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Run real jobs through the production spawn point without registering them in
 * the extension's process-wide job map. Each case owns an independent
 * marker/stop pair; bounded batches keep memory use predictable. The caller
 * retains one ShellStart case for wake-payload assertions.
 */
async function runOne(testCase: DirectWindowsExitCase, selection: DirectWindowsSelection): Promise<void> {
  const { proc, ownership } = spawnBackgroundJob(testCase.command, process.pid, 1, selection);
  if (!ownership) throw new Error(`${testCase.name}: Windows ownership was not created`);
  const markerPath = ownership.markerPath;
  const stopPath = ownership.stopPath;
  const route = selection.route === "msix" ? "msix" as const : undefined;
  let closed = false;
  let stdout = "";
  let stderr = "";
  proc.stdout?.on("data", (chunk) => {
    if (stdout.length < 65_536) stdout += String(chunk);
  });
  proc.stderr?.on("data", (chunk) => {
    if (stderr.length < 16_384) stderr += String(chunk);
  });
  proc.on("error", (error) => {
    if (stderr.length < 16_384) stderr += String(error);
  });
  proc.on("close", () => { closed = true; });

  const record = (): OwnershipRecord | undefined => readOwnershipRecord(markerPath, route);
  const terminal = (): OwnershipRecord | undefined => {
    const current = record();
    return current && current.state !== "running" ? current : undefined;
  };
  const diagnostic = () =>
    `${testCase.name}: exit=${proc.exitCode} signal=${proc.signalCode} closed=${closed} ` +
    `record=${safeRecord(markerPath)} stdout=${JSON.stringify(stdout.slice(-1000))} ` +
    `stderr=${JSON.stringify(stderr.slice(-2000))}`;

  const finish = async (): Promise<void> => {
    let final = terminal();
    if (!final || !closed) {
      // A failed assertion must not strand the real job or its evidence.
      try { writeFileSync(stopPath, "stop\n"); } catch { /* best effort */ }
      const settled = await until(() => terminal() !== undefined && closed, 30_000);
      if (!settled) {
        final = terminal();
        // Never kill only the launcher here. A running or unreadable ownership
        // record is not proof that the job is empty; only the stop-file
        // watchdog can terminate the tree. Preserve evidence on failure.
        if (final) await until(() => closed, 5_000);
        final = terminal();
        if (!final || !closed) throw new Error(`could not settle direct job; ${diagnostic()}`);
      }
    }
    final = terminal();
    if (!final) throw new Error(`missing terminal ownership record; ${diagnostic()}`);
    if (final.pid > 0) {
      expect(await until(() => !pidAlive(final!.pid), 10_000), `watchdog exited; ${diagnostic()}`).toBe(true);
    }
    await rmWithRetry(markerPath);
    await rmWithRetry(stopPath);
  };

  let bodyError: unknown;
  try {
    await testCase.during?.({
      proc,
      markerPath,
      stopPath,
      route,
      stdout: () => stdout,
      stderr: () => stderr,
      closed: () => closed,
      record,
    });
    expect(await until(() => closed, 60_000), `job closed; ${diagnostic()}`).toBe(true);
    expect(proc.exitCode, `exit status; ${diagnostic()}`).toBe(testCase.code);
    expect(await until(() => terminal() !== undefined, 60_000), `terminal record; ${diagnostic()}`).toBe(true);
    const final = terminal()!;
    expect(final.state, `natural completion acknowledgement; ${diagnostic()}`).toBe("released");
    if (final.pid > 0) {
      expect(await until(() => !pidAlive(final.pid), 10_000), `watchdog exited; ${diagnostic()}`).toBe(true);
    }
    await testCase.verify?.({ stdout, stderr });
  } catch (error) {
    bodyError = error;
  }

  try {
    await finish();
  } catch (cleanupError) {
    if (bodyError) throw new AggregateError([bodyError, cleanupError], `${testCase.name}: body and cleanup failed`);
    throw cleanupError;
  }
  if (bodyError) throw bodyError;
}

function safeRecord(markerPath: string): string {
  try {
    return readFileSync(markerPath, "utf8").trim();
  } catch (error) {
    return `<${(error as NodeJS.ErrnoException).code ?? "unknown"}>`;
  }
}

export async function runDirectWindowsExitCases(
  cases: readonly DirectWindowsExitCase[],
  selection: DirectWindowsSelection,
  concurrency: number,
): Promise<void> {
  const failures: unknown[] = [];
  const width = Math.max(1, Math.floor(concurrency));
  for (let offset = 0; offset < cases.length; offset += width) {
    const batch = cases.slice(offset, offset + width);
    const results = await Promise.allSettled(batch.map((testCase) => runOne(testCase, selection)));
    for (const result of results) {
      if (result.status === "rejected") failures.push(result.reason);
    }
    // Do not start another batch while a failed batch still needs diagnosis.
    if (failures.length > 0) break;
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, "direct Windows exit cases failed");
}
