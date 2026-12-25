/*
 * Test cases derived from Little Coder's bg-shell extension.
 * Copyright 2026 Itay Inbar. Licensed under Apache-2.0.
 * Modified for pi-review-gate; see NOTICE and LICENSES/Apache-2.0.txt.
 */
import { afterEach, describe, it } from "node:test";
import { expect } from "./helpers/expect";
import { execFileSync, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtemp, open, rmdir, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import registerBackgroundShell, { __test as backgroundShellTest, reapAll } from "../src/background-shell";
import {
  LineBuffer,
  PendingLineBuffer,
  compileMatchers,
  normalizeRules,
  MAX_ERROR_DISPLAY_CHARS,
  MAX_LOG_RESULT_CHARS,
  MAX_WAKE_PAYLOAD_CHARS,
  TRUNCATION_MARKER,
} from "../src/background-shell/jobs";
import { spawnBackgroundJob, type SpawnedBackgroundJob } from "../src/background-shell/shell";
import { readOwnershipRecord } from "../src/background-shell/ownership";
import { BackgroundProcessReadiness } from "../src/background-process-readiness";
import { toolCallFingerprint } from "../src/tool-call-fingerprint";

// Drives the real extension against real processes. The pure-logic tests in
// jobs.test.ts cover the wake rules; everything that can only break against an
// actual OS — stream framing, exit plumbing, and killing a process TREE rather
// than just the shell we spawned — is covered here.

interface Sent {
  content: string;
  customType?: string;
  display?: boolean;
  delivery: any;
}

function wire(options: {
  submittedFingerprintFor?: (toolCallId: string, toolName: string) => string | undefined;
  onNativeToolError?: (toolCallId: string, toolName: string) => void;
} = {}) {
  const sent: Sent[] = [];
  const tools: Record<string, any> = {};
  const handlers: Record<string, any> = {};
  const pi: any = {
    registerTool: (t: any) => { tools[t.name] = t; },
    on: (n: string, h: any) => { handlers[n] = h; },
    sendMessage: (msg: any, delivery: any) => { sent.push({ content: msg.content, delivery }); },
  };
  const controller = registerBackgroundShell(pi, options.submittedFingerprintFor, options.onNativeToolError);
  const ctx = { hasUI: false, ui: {} };
  const call = (name: string, params: any, toolCallId = "id") =>
    tools[name].execute(toolCallId, params, undefined, undefined, ctx);
  return { sent, tools, handlers, call, controller, pi, startInert: (params: any) => startInert(pi, params) };
}

const textOf = (r: any) => r.content[0].text as string;

/** Fire the observed-injection event exactly as Pi emits it when an injected
 *  custom wake message enters the transcript (role "custom", customType
 *  "pi-review-bg-shell", details.id = job id, details.kind = event kind).
 *  A run that drains its steering wake before ending always produces this
 *  event; an aborted run can produce it while tearing down, without consuming
 *  it. */
const injectionEvent = (jobId: string, kind = "exit") => ({
  message: { role: "custom", customType: "pi-review-bg-shell", content: "x", display: true, details: { id: jobId, kind } },
});

/** A completed assistant response — the only transcript evidence that a
 *  provider request consumed an injected exit wake. `aborted` and `error`
 *  prove the opposite and must never acknowledge one. */
const assistantResponseEvent = (stopReason = "stop") => ({
  message: { role: "assistant", content: [], stopReason },
});

/** Poll until `fn()` is true or the deadline passes. `fn` may be async — the
 *  tools all return promises, and treating one as a value silently reads
 *  `undefined.content`. */
async function until(fn: () => boolean | Promise<boolean>, ms = 8000): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    try {
      if (await fn()) return true;
    } catch {
      /* not ready yet */
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  try {
    return await fn();
  } catch {
    return false;
  }
}

/** A PowerShell single-quoted literal: every character PowerShell accepts as a
 *  single quote (the ASCII apostrophe and its typographic forms) is doubled, so
 *  a path containing an apostrophe stays one literal. */
function powerShellLiteral(value: string): string {
  return `'${value.replace(/['\u2018\u2019\u201A\u201B]/g, "$&$&")}'`;
}

/** Windows process-tree fixture shared by the ShellStop and reapAll cases:
 *  the PowerShell shell launches a real host-Node grandchild carrying a
 *  300000ms timer through Start-Process -NoNewWindow -PassThru, reports its
 *  actual PID, and waits on it, so stopping only the shell would leave the
 *  timer running exactly like the POSIX `sleep 300 &` grandchild. */
function windowsTreeCommand(): string {
  const node = powerShellLiteral(process.execPath);
  return "$child = Start-Process -FilePath " + node +
    " -ArgumentList '-e','setTimeout(()=>{},300000)' -NoNewWindow -PassThru; " +
    'Write-Output "GRANDCHILD=$($child.Id)"; Wait-Process -Id $child.Id';
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

interface InertJob {
  proc: any;
  timer?: ReturnType<typeof setTimeout>;
}

// Registry, stream-framing, and wake-delivery cases use inert
// ChildProcess-shaped jobs so they do not pay for a PowerShell cold start per
// case. Real spawn, pipe, Job Object, and process-tree behavior remains in the
// real-process cases.
const inertJobs = new Set<InertJob>();
let inertSequence = 0;

/**
 * Register a controllable ChildProcess-shaped job with the real controller.
 * This is for registry, stream-framing, and wake-delivery assertions that do
 * not need an OS process; the real-process cases below retain the actual
 * spawn, pipe, Job Object, and process-tree coverage.
 */
function startInert(pi: any, params: any) {
  const id = `job${7000 + inertSequence++}`;
  const label = String(params.label ?? "inert");
  const command = String(params.command ?? "");
  const proc: any = Object.assign(new EventEmitter(), {
    stdin: Object.assign(new EventEmitter(), { write: () => true, end: () => {}, writable: true, destroyed: false }),
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    exitCode: null,
    signalCode: null,
  });
  const entry: InertJob = { proc };
  inertJobs.add(entry);
  const rules = normalizeRules(params.wake_on);
  const job = {
    id,
    startCallFingerprint: params.startCallFingerprint,
    label,
    command,
    proc,
    buffer: new LineBuffer(),
    pending: new PendingLineBuffer(),
    matchers: compileMatchers(rules.match),
    rules,
    wake: { matchCount: 0, lastWakeAt: 0, stallNotified: false },
    startedAt: Date.now(),
    lastOutputAt: null,
    exited: false,
  } as any;
  backgroundShellTest.registerJobForTests(pi, job);
  let finished = false;
  const finish = (code = 0) => {
    if (finished) return;
    finished = true;
    inertJobs.delete(entry);
    proc.emit("close", code);
  };
  return {
    id,
    proc,
    finish,
    result: {
      isError: false,
      content: [{ type: "text", text: `Started "${label}" as ${id}; currently running.` }],
      details: { id, label, command },
    },
  };
}

afterEach(() => {
  for (const entry of [...inertJobs]) {
    if (entry.timer) clearTimeout(entry.timer);
    entry.proc.emit("close", 0);
  }
  inertJobs.clear();
  reapAll();
});

// Real processes, except where a case is only about the job list or wake-ups and
// starts an inert job.
describe("bg-shell against real processes", () => {
  const T = 20_000;
  it("starts a job, buffers its output, and wakes on clean exit", async () => {
    const { sent, call, tools } = wire();
    const readiness = new BackgroundProcessReadiness();
    const result = await call("ShellStart", {
      command: "echo first; echo second; sleep 0.2; exit 0",
      label: "quick",
    });
    const started = textOf(result);
    expect(started).toContain("Started \"quick\"");
    expect(started).toContain("currently running");
    expect(started).toContain("Future wake triggers (not current events): exit.");
    // The description promises the model it does not need to poll; the start
    // message must say so too, while allowing purposeful and periodic reads and
    // tying the foreground caution to blocking waits rather than to checking.
    expect(started).toContain("there is no need to poll");
    expect(started).toContain("A purposeful status read is fine, including a periodic one");
    expect(started).toContain("keep blocking sleeps and waiting loops out of the foreground");
    expect(tools.ShellStart.description).toContain("there is no need to poll for it");
    expect(tools.ShellStart.description).toContain("A status read is fine whenever it informs a decision, including a periodic one");
    expect(tools.ShellStart.description).toContain("keep blocking sleeps and waiting loops out of the foreground so interaction and other work stay available");
    expect(tools.ShellStart.description).not.toContain("do NOT poll");
    expect(/never poll|don't poll|must not poll|stop checking/i.test(tools.ShellStart.description as string)).toBe(false);
    readiness.observeToolResult("ShellStart", result);
    expect(readiness.snapshot().running.length).toBe(1);

    expect(await until(() => sent.length > 0)).toBe(true);
    const wake = sent[0];
    expect(wake.content).toContain("exited 0");
    expect(wake.content).toContain("second");
    // A clean exit is delivered at the next supported boundary; steering never
    // interrupts the tool call that is already running.
    expect(wake.delivery).toEqual({ deliverAs: "steer", triggerTurn: true });
    expect(await until(() => readiness.snapshot().running.length === 0, T)).toBe(true);
  });

  it("tracks exact ShellStart call liveness until the job settles", async () => {
    const submitted = {
      command: process.platform === "win32" ? "Start-Sleep -Seconds 2" : "sleep 2",
      label: null,
    };
    const submittedFingerprint = toolCallFingerprint("ShellStart", submitted)!;
    const validated = { command: submitted.command };
    const different = toolCallFingerprint("ShellStart", { ...submitted, label: "other" })!;
    const observedErrors: Array<[string, string]> = [];
    const { call, controller } = wire({
      submittedFingerprintFor: (toolCallId, toolName) =>
        toolCallId === "native-shell" && toolName === "ShellStart" ? submittedFingerprint : undefined,
      onNativeToolError: (toolCallId, toolName) => observedErrors.push([toolCallId, toolName]),
    });
    const started = await call("ShellStart", validated, "native-shell");
    expect(started.isError).toBe(false);
    const id = textOf(started).match(/as (job\d+)/)![1]!;
    expect(controller.startLiveness(submittedFingerprint)).toEqual({ state: "active", identity: id });
    expect(controller.startLiveness(toolCallFingerprint("ShellStart", validated)!)).toEqual({ state: "inactive" });
    expect(controller.startLiveness(different)).toEqual({ state: "inactive" });

    await call("ShellStop", { id });
    expect(await until(() => controller.snapshot().running.length === 0)).toBe(true);
    expect(controller.startLiveness(submittedFingerprint)).toEqual({ state: "inactive" });

    // Without a host that maps call ids, the call's own parameters identify it.
    const unmapped = wire();
    const params = { command: submitted.command, label: "duplicate-preflight" };
    const own = textOf(await unmapped.call("ShellStart", params)).match(/as (job\d+)/)![1]!;
    expect(unmapped.controller.startLiveness(toolCallFingerprint("ShellStart", params)!)).toEqual({ state: "active", identity: own });
    await unmapped.call("ShellStop", { id: own });
    expect(await until(() => unmapped.controller.snapshot().running.length === 0)).toBe(true);

    const missing = wire({
      submittedFingerprintFor: () => undefined,
      onNativeToolError: (toolCallId, toolName) => observedErrors.push([toolCallId, toolName]),
    });
    const rejected = await missing.call("ShellStart", validated, "missing-identity");
    expect(rejected.isError).toBe(true);
    expect(textOf(rejected)).toContain("submitted ShellStart identity could not be verified");
    expect(missing.controller.snapshot().running).toEqual([]);
    expect(observedErrors).toEqual([["missing-identity", "ShellStart"]]);
  });

  it("reports explicit returned errors from non-start Shell tools without flagging successful results", async () => {
    const observedErrors: Array<[string, string]> = [];
    const { call } = wire({
      onNativeToolError: (toolCallId, toolName) => observedErrors.push([toolCallId, toolName]),
    });
    const failures = [
      ["shell-log-missing", "ShellLog", { id: "missing-log" }],
      ["shell-send-missing", "ShellSend", { id: "missing-send", text: "hello" }],
      ["shell-stop-missing", "ShellStop", { id: "missing-stop" }],
    ] as const;
    for (const [toolCallId, toolName, params] of failures) {
      const result = await call(toolName, params, toolCallId);
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain("Error:");
    }
    expect(observedErrors).toEqual(failures.map(([toolCallId, toolName]) => [toolCallId, toolName]));

    const listed = await call("ShellList", {}, "shell-list-success");
    expect(listed.isError).toBe(false);
    expect(textOf(listed)).toBe("No background jobs.");
    expect(observedErrors).toEqual(failures.map(([toolCallId, toolName]) => [toolCallId, toolName]));
  });

  it("publishes authoritative typed lifecycle revisions", async () => {
    const { call, controller } = wire();
    const events: Array<{
      type: string;
      revision: number;
      running: string[];
      exitWakeScheduled: boolean;
    }> = [];
    const unsubscribe = controller.subscribe((event) => {
      events.push({
        type: event.type,
        revision: event.revision,
        running: event.running.map((job) => job.id),
        exitWakeScheduled: event.exitWakeScheduled,
      });
    });
    try {
      const started = await call("ShellStart", {
        command: "sleep 0.25",
        label: "lifecycle",
      });
      const id = textOf(started).match(/as (job\d+)/)![1];
      expect(controller.snapshot().running.map((job) => job.id)).toEqual([id]);
      expect(await until(() => controller.snapshot().running.length === 0)).toBe(true);

      expect(events.map((event) => event.type)).toEqual(["started", "settled"]);
      expect(events[0].running).toEqual([id]);
      expect(events[0].exitWakeScheduled).toBe(false);
      expect(events[1].running).toEqual([]);
      expect(events[1].exitWakeScheduled).toBe(true);
      expect(events[1].revision).toBe(events[0].revision + 1);
    } finally {
      unsubscribe();
    }
  });

  it("reports an idle transition without an exit wake when exit notification is disabled", async () => {
    const { controller, sent, startInert } = wire();
    const events: Array<{ type: string; running: number; exitWakeScheduled: boolean }> = [];
    const unsubscribe = controller.subscribe((event) => {
      events.push({
        type: event.type,
        running: event.running.length,
        exitWakeScheduled: event.exitWakeScheduled,
      });
    });
    try {
      const job = startInert({
        command: "sleep 0.2",
        label: "silent-lifecycle",
        wake_on: { exit: false },
      });
      job.finish(0);
      expect(await until(() => controller.snapshot().running.length === 0)).toBe(true);
      expect(sent).toEqual([]);
      expect(events.at(-1)).toEqual({ type: "settled", running: 0, exitWakeScheduled: false });
    } finally {
      unsubscribe();
    }
  });

  it("gives a crash the urgent lane", async () => {
    const { sent, call } = wire();
    await call("ShellStart", {
      command: process.platform === "win32"
        ? "[Console]::Error.WriteLine('boom'); exit 3"
        : "echo boom >&2; exit 3",
      label: "crash",
    });
    expect(await until(() => sent.length > 0)).toBe(true);
    expect(sent[0].content).toContain("exited 3");
    expect(sent[0].delivery).toEqual({ deliverAs: "steer", triggerTurn: true });
  });

  it("wakes on a matched pattern while the job is still running", async () => {
    const { sent, call, handlers, startInert } = wire();
    const job = startInert({
      command: "trainer",
      label: "trainer",
      wake_on: { exit: false, match: ["Traceback"] },
    });
    const id = job.id;
    job.proc.stdout.emit("data", Buffer.from("tick\ntock\n"));
    // Routine output is observed before the matching line, with stdin as an
    // explicit gate rather than a timing sleep: it costs zero turns.
    expect(await until(async () => textOf(await call("ShellLog", { id })).includes("tock"))).toBe(true);
    expect(sent).toEqual([]);
    job.proc.stdin.write = (_text: string, callback?: (error?: Error | null) => void) => {
      job.proc.stdout.emit("data", Buffer.from("Traceback (most recent call last)\n"));
      callback?.(null);
      return true;
    };
    expect((await call("ShellSend", { id, text: "go" })).isError).toBe(false);
    expect(await until(() => sent.length > 0)).toBe(true);
    expect(sent[0].content).toContain("matched");
    expect(sent[0].content).toContain("still running");
    expect(sent[0].delivery.deliverAs).toBe("steer"); // Traceback is error-ish
    // Routine status wakes are not tracked or re-sent at later boundaries.
    handlers.agent_settled?.();
    handlers.agent_start?.();
    handlers.agent_settled?.();
    expect(sent.length).toBe(1);
    job.finish(0);
  });

  it("reads back a slice of the log on demand", async () => {
    const { call } = wire();
    const id = textOf(await call("ShellStart", {
      command: process.platform === "win32"
        ? "1..5 | ForEach-Object { [Console]::WriteLine('line' + $_) }; exit 0"
        : "for i in 1 2 3 4 5; do echo line$i; done; exit 0",
      label: "counter",
    })).match(/as (job\d+)/)![1];

    expect(await until(async () =>
      /\nline1\r?\nline2\r?\nline3\r?\nline4\r?\nline5\r?\n/.test(textOf(await call("ShellLog", { id }))),
    )).toBe(true);

    const log = textOf(await call("ShellLog", { id, lines: 3 }));
    expect(log).toContain("line5");
    expect(log).not.toContain("line1"); // tail of 3 only
  });

  it("writes to a running job's stdin", async () => {
    const { call } = wire();
    const id = textOf(await call("ShellStart", {
      command: process.platform === "win32"
        ? "[Console]::WriteLine('shell-send-reader-ready'); $x = [Console]::In.ReadLine(); " +
          "[Console]::WriteLine('got:' + $x); exit 0"
        : "echo shell-send-reader-ready; read x; echo got:$x; exit 0",
      label: "reader",
    })).match(/as (job\d+)/)![1];

    expect(await until(async () =>
      /\nshell-send-reader-ready\r?\n/.test(textOf(await call("ShellLog", { id }))),
    )).toBe(true);
    await call("ShellSend", { id, text: "hello" });
    expect(await until(async () =>
      /\ngot:hello\r?\n/.test(textOf(await call("ShellLog", { id }))),
    )).toBe(true);
  });

  // Finding 3: a child that exits mid-write must not take the host down. The
  // payload far exceeds the 64KB pipe buffer, so most of it is still queued in
  // Node when the child exits and closes the read end — the resulting EPIPE
  // arrives asynchronously on the stdin stream, where a plain try/catch around
  // write() can never see it. Without a listener the test process would die
  // with an uncaught exception; reaching the assertions below at all proves the
  // host survived.
  it("ShellSend returns a controlled error when the child exits mid-write", async () => {
    const { sent, call } = wire();
    // POSIX: still alive when the 4MB write is issued (which happens
    // synchronously after spawn, before any event-loop turn observes the
    // exit); exits well before WRITE_FLUSH_TIMEOUT_MS, so the EPIPE path is
    // deterministic.
    //
    // Windows: a PowerShell cold start can outlast the write budget, so the
    // child never reads stdin, prints a standalone ready line, and exits only
    // once this test creates its release file — after the real write has been
    // initiated. The release file lives in a directory owned by this
    // invocation. The child's own finite deadline is a distinct failure exit,
    // never the success path.
    const windows = process.platform === "win32";
    const releaseDir = windows ? await mkdtemp(join(tmpdir(), "pi-review-gate-shellsend-mid-write-")) : undefined;
    const releaseFile = releaseDir ? join(releaseDir, "release") : undefined;
    let pendingSend: Promise<any> | undefined;
    let releaseCreated = false;
    let bodyCompleted = false;
    try {
      const id = textOf(await call("ShellStart", {
        command: releaseFile
          ? "[Console]::WriteLine('shell-send-mid-write-ready'); " +
            "$deadline = [DateTime]::UtcNow.AddSeconds(30); " +
            `while (-not (Test-Path -LiteralPath ${powerShellLiteral(releaseFile)})) { ` +
            "if ([DateTime]::UtcNow -ge $deadline) { " +
            "[Console]::WriteLine('shell-send-mid-write-release-timeout'); exit 97 }; " +
            "Start-Sleep -Milliseconds 10 }; exit 0"
          : "sleep 0.2",
        label: "exit-mid-write",
      })).match(/as (job\d+)/)![1];

      if (windows) {
        expect(await until(async () =>
          /\nshell-send-mid-write-ready\r?\n/.test(textOf(await call("ShellLog", { id }))),
        T)).toBe(true);
      }

      // Sent while the child is still alive. execute() reaches stdin.write()
      // synchronously, before its first await, so the real write is already
      // in flight when the Windows release file appears.
      const send: Promise<any> = call("ShellSend", { id, text: "x".repeat(4 * 1024 * 1024) });
      pendingSend = send;
      // Observed at once, so a rejection during the release I/O below is never
      // unhandled; the original promise is still awaited and fails the test.
      void send.catch(() => undefined);
      if (releaseFile) {
        // Exclusive creation: the marker is this invocation's only once the
        // open succeeds.
        const release = await open(releaseFile, "wx");
        releaseCreated = true;
        await release.close();
      }
      const result = await send;
      expect(result.isError).toBe(true);
      const text = textOf(result);
      expect(text).toContain("stdin");
      expect(text).toContain("ShellLog"); // actionable: where to look next
      // The actual asynchronous write failure — not the closed-stdin precheck
      // and not an unconfirmed flush.
      if (windows) expect(result.details.event).toBe("stdin-write-failed");

      // The failure is recorded as exactly ONE bounded buffer note, even though
      // both the write callback and the stream 'error' event fire.
      expect(await until(() => sent.length > 0)).toBe(true); // exit wake = child gone
      const log = textOf(await call("ShellLog", { id }));
      expect(log).toContain("[stdin error]");
      expect(log.split("[stdin error]").length - 1).toBe(1);
      if (windows) {
        // Released by this test, not by the child's fallback deadline.
        expect(sent[0].content).toContain("exited 0");
        expect(/\nshell-send-mid-write-release-timeout\r?\n/.test(log)).toBe(false);
      }

      // A follow-up send hits the recorded stdin failure (EPIPE), which wins
      // over the exit flag — the precheck's "no longer writable (EPIPE)" error is
      // the precise answer, and recordStdinFailure is idempotent, so the log
      // still shows exactly one note.
      const retry = await call("ShellSend", { id, text: "again" });
      expect(retry.isError).toBe(true);
      expect(textOf(retry)).toContain("no longer writable");
      const logAfterRetry = textOf(await call("ShellLog", { id }));
      expect(logAfterRetry.split("[stdin error]").length - 1).toBe(1);

      // The host is demonstrably still alive and answering.
      expect(pidAlive(process.pid)).toBe(true);
      bodyCompleted = true;
    } finally {
      // Never leave the send unobserved; it settles within the product's own
      // flush window.
      if (pendingSend) await pendingSend.catch(() => undefined);
      if (releaseDir && releaseFile) {
        // Only the marker and directory this invocation created; rmdir is
        // nonrecursive, so it refuses unexpected contents. A cleanup failure
        // never masks the original test failure.
        try {
          if (releaseCreated) await unlink(releaseFile);
          await rmdir(releaseDir);
        } catch (error) {
          if (bodyCompleted) throw error;
        }
      }
    }
  });

  // The other half of the timeout contract: when the write callback has not
  // fired within WRITE_FLUSH_TIMEOUT_MS (child alive but not reading, payload
  // stuck in Node's queue behind the full pipe), ShellSend must NOT claim the
  // bytes were written — and the later EPIPE from the eventual exit must land
  // as exactly one bounded note via the stdin 'error' listener, with the host
  // intact.
  it("ShellSend reports delivery unconfirmed when the child outlives the flush timeout", async () => {
    const { sent, call } = wire();
    const id = textOf(await call("ShellStart", {
      command: "sleep 2", // outlives WRITE_FLUSH_TIMEOUT_MS, never reads stdin
      label: "flush-timeout",
    })).match(/as (job\d+)/)![1];

    const result = await call("ShellSend", { id, text: "x".repeat(4 * 1024 * 1024) });
    expect(result.isError).toBe(false); // not a failure — but not a success claim either
    const text = textOf(result);
    expect(text).toContain("NOT confirmed");
    expect(text).not.toContain("Wrote ");

    // The child eventually exits; the queued write fails with EPIPE and the
    // listener records it. Exactly one note, no uncaught exception.
    expect(await until(() => sent.length > 0, 8000)).toBe(true);
    const log = textOf(await call("ShellLog", { id }));
    expect(log).toContain("[stdin error]");
    expect(log.split("[stdin error]").length - 1).toBe(1);
    expect(pidAlive(process.pid)).toBe(true);
  });

  // The one that matters most. `python train.py` runs as a GRANDCHILD under the
  // bash we spawn — killing only the shell would orphan the process actually
  // holding the GPU. Spawning detached and signalling the group is what makes
  // this pass.
  it("ShellStop kills the whole process tree, not just the shell", async () => {
    const { call } = wire();
    const id = textOf(await call("ShellStart", {
      command: process.platform === "win32"
        ? windowsTreeCommand()
        : "sleep 300 & echo GRANDCHILD=$!; wait",
      label: "tree",
    })).match(/as (job\d+)/)![1];

    expect(await until(async () => textOf(await call("ShellLog", { id })).includes("GRANDCHILD="))).toBe(true);
    const grandchild = Number(
      textOf(await call("ShellLog", { id })).match(/GRANDCHILD=(\d+)/)![1],
    );
    expect(pidAlive(grandchild)).toBe(true);

    await call("ShellStop", { id });
    expect(await until(() => !pidAlive(grandchild), 8000)).toBe(true);
  });

  it("ShellStop lists every matching job ID when a label is ambiguous", async () => {
    const { call, controller, startInert } = wire();
    const firstJob = startInert({ command: "inert", label: "duplicate-stop" });
    const secondJob = startInert({ command: "inert", label: "duplicate-stop" });
    const first = firstJob.id;
    const second = secondJob.id;
    expect(await until(() => controller.snapshot().running.length === 2)).toBe(true);

    const ambiguous = await call("ShellStop", { id: "duplicate-stop" });
    expect(ambiguous.isError).toBe(true);
    expect(textOf(ambiguous)).toContain("is ambiguous");
    expect(textOf(ambiguous)).toContain(first);
    expect(textOf(ambiguous)).toContain(second);
    expect(textOf(ambiguous)).toContain(`{"id":"${first}"}`);

    const retry = await call("ShellStop", { id: first });
    expect(retry.isError).toBe(false);
    expect(textOf(retry)).toContain(`Stopping ${first}`);
    firstJob.finish(0);
    const secondStop = await call("ShellStop", { id: second });
    expect(secondStop.isError).toBe(false);
    secondJob.finish(0);
    // A distinct label resolves even while earlier exited records remain in
    // the registry; this covers unique-label lookup without assuming that a
    // stop request has already removed the other duplicate record.
    const thirdJob = startInert({ command: "inert", label: "unique-stop" });
    const third = thirdJob.id;
    const unique = await call("ShellStop", { id: "unique-stop" });
    expect(unique.isError).toBe(false);
    expect(textOf(unique)).toContain(`Stopping ${third}`);
    thirdJob.finish(0);
  });

  it("reapAll leaves nothing running", async () => {
    const { call } = wire();
    const id = textOf(await call("ShellStart", {
      command: process.platform === "win32"
        ? windowsTreeCommand()
        : "sleep 300 & echo GRANDCHILD=$!; wait",
      label: "leak",
    })).match(/as (job\d+)/)![1];
    expect(await until(async () => textOf(await call("ShellLog", { id })).includes("GRANDCHILD="))).toBe(true);
    const grandchild = Number(
      textOf(await call("ShellLog", { id })).match(/GRANDCHILD=(\d+)/)![1],
    );

    reapAll();
    expect(await until(() => !pidAlive(grandchild), 8000)).toBe(true);
  });

  it("refuses to start more than the job cap", async () => {
    const { call, controller } = wire();
    const fixtures: EventEmitter[] = [];
    try {
      // The cap is registry logic, not an OS process behavior. Register eight
      // real job records with inert streams so this case does not pay for eight
      // PowerShell cold starts; the real process cases above still cover the
      // production spawn and tree cleanup paths.
      for (let i = 0; i < 8; i++) {
        const proc = Object.assign(new EventEmitter(), {
          stdin: new EventEmitter(),
          stdout: new EventEmitter(),
          stderr: new EventEmitter(),
        });
        fixtures.push(proc);
        const job = {
          id: `cap-fixture-${i}`,
          label: `j${i}`,
          command: "fixture",
          proc,
          buffer: new LineBuffer(),
          pending: new PendingLineBuffer(),
          matchers: compileMatchers([]),
          rules: { exit: false, match: [] },
          wake: { matchCount: 0, lastWakeAt: 0, stallNotified: false },
          startedAt: Date.now(),
          lastOutputAt: null,
          exited: false,
        } as any;
        backgroundShellTest.registerJobForTests({ sendMessage: () => {} } as never, job);
      }
      const over = await call("ShellStart", { command: "sleep 2", label: "over" });
      expect(over.isError).toBe(true);
      expect(textOf(over)).toContain("max 8");
    } finally {
      // Close the inert records through the real stream handler. They have no
      // pid or ownership, so this cannot signal an unrelated process.
      for (const proc of fixtures) proc.emit("close", 0);
      expect(await until(() => controller.snapshot().running.length === 0)).toBe(true);
    }
  });

  it("reports unknown job ids rather than throwing", async () => {
    const { call } = wire();
    for (const tool of ["ShellLog", "ShellSend", "ShellStop"]) {
      const r = await call(tool, { id: "nope", text: "x" });
      expect(r.isError, tool).toBe(true);
      expect(textOf(r)).toContain("no such job");
    }
  });
});

describe("the parent watchdog", () => {
  /** Windows branch of the parent-watchdog case: the same guarantee through
   *  the real production Windows spawn point — spawnBackgroundJob's job-object
   *  watchdog with creation-time parent identity — instead of the POSIX
   *  process-group watchdog, because /bin/bash does not exist there and
   *  Windows has no process groups. Nothing is simulated: the parent is a
   *  real process hard-killed through its disposable ChildProcess (Node
   *  turns SIGKILL into TerminateProcess) only after the job proves a live
   *  descendant it OWNS — the watchdog's own production record — the tree
   *  dies only because the watchdog's real parent-death path terminates the
   *  job object inside the POSIX case's own single 15s window, and the
   *  teardown is evidence-safe: exactly the two record files this job's
   *  token names are removed only once this invocation's watchdog is
   *  positively proven gone, an uncertain teardown preserves them as
   *  evidence and reports failure, and nothing is ever swept by pid. */
  async function runWindowsParentDisappearance(): Promise<void> {
    // A stand-in "pi-review-gate" that does nothing but stay alive — the same
    // disposable host-Node parent the native host-death fixtures use.
    const parent = spawn(process.execPath, ["-e", "setTimeout(()=>{},120_000)"], { stdio: "ignore" });
    const parentPid = parent.pid;
    if (!parentPid) throw new Error("test parent did not start");
    let job: SpawnedBackgroundJob | undefined;
    let watchdogPid = 0;
    // True once the in-body work fails: the teardown then reports preserved
    // evidence alongside the primary failure instead of replacing its
    // diagnostic with a finally-thrown error.
    let bodyFailed = false;
    try {
      // The same real tree the ShellStop/reapAll cases use (a host-Node
      // grandchild with a 300000ms timer behind Wait-Process), polled at 1s
      // exactly like the POSIX case so the watchdog's parent-death path lands
      // inside the original deadline.
      const spawned = spawnBackgroundJob(windowsTreeCommand(), parentPid, 1);
      job = spawned;
      const { proc, ownership } = spawned;
      if (!ownership) throw new Error("spawnBackgroundJob returned no ownership identity on win32");
      let out = "";
      proc.stdout!.on("data", (d) => { out += d.toString(); });
      proc.stderr!.on("data", () => { /* drained; wrapper diagnostics decide nothing here */ });
      expect(await until(() => /GRANDCHILD=\d+/.test(out))).toBe(true);
      const grandchild = Number(out.match(/GRANDCHILD=(\d+)/)![1]);
      expect(pidAlive(grandchild)).toBe(true);

      // "Owned", read through the production record parser: a live `running`
      // claim naming the watchdog that alone holds the job object. This is
      // what makes the descendant below killable after the root is gone.
      // Poll, never read once: the ordinary-route watchdog refreshes the
      // record every second with a non-atomic Set-Content, so a single read
      // can land mid-rewrite and misread a healthy owner as absent.
      let record = readOwnershipRecord(ownership.markerPath);
      expect(await until(() => {
        record = readOwnershipRecord(ownership.markerPath);
        return record?.state === "running";
      }), "watchdog record once the command is running").toBe(true);
      if (record === undefined) throw new Error("the watchdog never recorded ownership");
      watchdogPid = record.pid;
      expect(pidAlive(watchdogPid)).toBe(true);

      // Hard-kill the parent through the disposable ChildProcess we hold —
      // on Windows that is TerminateProcess: no handler runs, nothing gets
      // a chance to clean up — and prove the kill landed before the shutdown
      // window starts, so the tree death below can only be the watchdog's.
      expect(parent.kill("SIGKILL"), "parent kill signal delivered").toBe(true);
      expect(await until(() => parent.exitCode !== null || parent.signalCode !== null), "test parent exited after the kill").toBe(true);

      // The watchdog finds the parent gone (pid AND creation-time identity)
      // on its next 1s poll and TerminateJobObjects the whole tree on its
      // own — all three deaths inside ONE shared 15s window, the POSIX
      // assertion's own, not each with its own fresh 15s allowance.
      await until(() => !pidAlive(grandchild)
        && (proc.exitCode !== null || proc.signalCode !== null)
        && !pidAlive(watchdogPid), 15_000);
      // The three genuine assertions, each naming its subject if the window
      // ran out: the grandchild; the root shell — a job member too, so its
      // exit proves the job object shut the tree down rather than Wait-
      // Process merely noticing a manually-killed child; and the watchdog,
      // which must release itself right after terminating the job, or a
      // survivor holding the only job handle breaks the contract.
      expect(!pidAlive(grandchild), "grandchild died with the job object").toBe(true);
      expect(proc.exitCode !== null || proc.signalCode !== null, "root shell exited with the job object").toBe(true);
      expect(!pidAlive(watchdogPid), "watchdog released itself after terminating the job").toBe(true);
    } catch (err) {
      bodyFailed = true;
      throw err;
    } finally {
      try { parent.kill("SIGKILL"); } catch { /* already gone */ }
      // Bounded wait, on the failure paths too: a case that aborted before
      // the in-body hard kill has only now made the parent go away, and the
      // watchdog notices that on its next 1s poll and releases itself right
      // after terminating the job. Give it the same bounded window before
      // the teardown decides — the watchdog is still never killed by pid.
      // When the case failed before the in-body record read, recover a
      // positive watchdog PID from this job's own record by bounded polling
      // — a single read can land mid-rewrite of the non-atomic Set-Content
      // and misread a healthy watchdog's record as absent — so even that
      // path gets the death wait.
      if (watchdogPid === 0 && job?.ownership) {
        const { markerPath } = job.ownership;
        await until(() => {
          const pending = readOwnershipRecord(markerPath);
          if (pending === undefined || pending.pid <= 0) return false;
          watchdogPid = pending.pid;
          return true;
        });
      }
      // Deletion of this invocation's two token-named files needs positive
      // proof no watchdog can rewrite or reclaim them: a positive PID this
      // case recovered from the job's own record, then OBSERVED dead. An
      // absent or mid-rewrite (unparseable) record is ABSENT evidence, and
      // the wrapper's `0 failed` record names no watchdog while an ordinary-
      // route watchdog may still be alive and rewrite `running` — so both
      // are uncertain, preserve the evidence the product reads, and report
      // failure; a still-live named PID likewise keeps its files. No pid
      // sweep follows.
      const watchdogClear = watchdogPid > 0
        && await until(() => !pidAlive(watchdogPid), 15_000);
      if (job) {
        try { job.proc.kill("SIGKILL"); } catch { /* already gone */ }
        const ownership = job.ownership;
        if (ownership) {
          if (!watchdogClear) {
            const problem = `cleanup: preserved ${ownership.markerPath} and ${ownership.stopPath} — ` + (watchdogPid > 0
              ? `watchdog ${watchdogPid} was still alive after the bounded wait`
              : "no positive watchdog PID was established — the record was absent/unparseable, or `0 failed`, which names no watchdog and is preserved as uncertain evidence");
            // With an in-body failure that error stays primary; without one,
            // this unprovable teardown is itself the failure to report.
            if (bodyFailed) console.error(`test cleanup: ${problem}`);
            else throw new Error(problem);
          } else {
            for (const file of [ownership.markerPath, ownership.stopPath]) {
              try { await unlink(file); } catch (err) {
                // Already-gone is the expected end state; any other error is
                // a real cleanup failure and must not be hidden.
                if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
              }
            }
          }
        }
      }
    }
  }

  // The backstop for SIGKILL, which no signal handler can catch. A job must die
  // when pi-review-gate dies by ANY means, or a training run keeps 8GB of VRAM.
  // Simulated with a throwaway parent so the test can SIGKILL it safely.
  it("kills the job when its parent disappears without warning", async () => {
    if (process.platform === "win32") {
      // Same guarantee, genuine Windows mechanism: the job-object watchdog
      // spawnBackgroundJob wires, not a /bin/bash process group.
      await runWindowsParentDisappearance();
      return;
    }
    const { wrapWithParentWatchdog } = await import("../src/background-shell/jobs");

    // A stand-in "pi-review-gate" that does nothing but stay alive.
    const parent = execFileSync("bash", ["-c", "sleep 120 >/dev/null 2>&1 & echo $!"])
      .toString().trim();
    const parentPid = Number(parent);

    const script = wrapWithParentWatchdog("sleep 120 & echo CHILD=$!; wait", parentPid, 1);
    const { spawn } = await import("node:child_process");
    const proc = spawn(script, { shell: "/bin/bash", detached: true, stdio: ["ignore", "pipe", "pipe"] });

    let out = "";
    proc.stdout.on("data", (d) => { out += d.toString(); });
    expect(await until(() => /CHILD=\d+/.test(out))).toBe(true);
    const child = Number(out.match(/CHILD=(\d+)/)![1]);
    expect(pidAlive(child)).toBe(true);

    // Hard-kill the parent: no handler runs, nothing gets a chance to clean up.
    process.kill(parentPid, "SIGKILL");

    // The watchdog polls at 1s here, so this resolves quickly.
    expect(await until(() => !pidAlive(child), 15_000)).toBe(true);

    try { process.kill(-proc.pid!, "SIGKILL"); } catch { /* already gone */ }
  });
});

describe("wake coalescing", () => {
  // A crash prints its traceback and dies milliseconds later. Waking once for
  // the matched line and again for the exit costs two turns to learn one thing,
  // which is the exact waste this feature exists to remove.
  it("sends one message when a matched line is immediately followed by exit", async () => {
    const { sent, call } = wire();
    const id = textOf(await call("ShellStart", {
      command: "echo 'Traceback (most recent call last)'; exit 1",
      label: "crasher",
      wake_on: { match: ["Traceback"] },
    })).match(/as (job\d+)/)![1];
    if (process.platform === "win32") {
      // The 3000ms notification window measures from the real matched line,
      // not process spawn: read the line out of the live log first so
      // PowerShell startup consumes none of it, then observe the full window.
      expect(await until(async () =>
        textOf(await call("ShellLog", { id })).includes("Traceback (most recent call last)"),
      )).toBe(true);
    }
    await new Promise((r) => setTimeout(r, 3000));
    expect(sent.length).toBe(1);
    expect(sent[0].content).toContain("exited 1"); // the exit wake, not the match
    expect(sent[0].content).toContain("Traceback"); // still carries the excerpt
  });

  // But a match on a job that keeps running must still arrive.
  it("still delivers a match wake when the job stays alive", async () => {
    const { sent, call } = wire();
    const id = textOf(await call("ShellStart", {
      command: "echo 'Traceback here'; sleep 5",
      label: "survivor",
      wake_on: { match: ["Traceback"] },
    })).match(/as (job\d+)/)![1];
    if (process.platform === "win32") {
      // As above: the window starts at the real output, so the full 3s from
      // the match — longer than the 1.5s exit-coalesce hold — stays intact
      // for the still-running wake.
      expect(await until(async () =>
        textOf(await call("ShellLog", { id })).includes("Traceback here"),
      )).toBe(true);
    }
    await new Promise((r) => setTimeout(r, 3000));
    expect(sent.length).toBe(1);
    expect(sent[0].content).toContain("matched");
    expect(sent[0].content).toContain("still running");
  });

  // #452: a routine match wake is not held for the busy run's benefit. It
  // steers immediately at the next supported boundary, and a later failed exit
  // steers too; settlement adds nothing and no wake is lost or duplicated.
  it("delivers routine matches immediately while the agent is busy; a later failed exit still steers", async () => {
    const { sent, call, handlers, startInert } = wire();
    handlers.agent_start?.(); // the agent stays busy for the whole window
    const job = startInert({
      command: "busy-matches",
      label: "busy-matches",
      wake_on: { match: ["checkpoint"] },
    });
    const busyMatchesId = job.id;
    const log = async () => textOf(await call("ShellLog", { id: busyMatchesId }));
    const checkpoints = ["checkpoint two", "checkpoint three"];
    let releases = 0;
    job.proc.stdout.emit("data", Buffer.from("checkpoint one\n"));
    job.proc.stdin.write = (_text: string, callback?: (error?: Error | null) => void) => {
      const next = checkpoints[releases++];
      if (next) job.proc.stdout.emit("data", Buffer.from(`${next}\n`));
      else queueMicrotask(() => job.finish(7));
      callback?.(null);
      return true;
    };
    const release = async () => {
      expect((await call("ShellSend", { id: busyMatchesId, text: "go" })).isError).toBe(false);
    };
    // Gate each later checkpoint on actual input rather than sleeping. The
    // first routine match is delivered while the job is still alive; later
    // matches are throttled, and the gated failed exit remains a separate steer.
    expect(await until(async () => (await log()).includes("checkpoint one"))).toBe(true);
    expect(await until(() => sent.length === 1 && sent[0].content.includes("checkpoint one"))).toBe(true);
    expect(sent[0].content).toContain("matched");
    expect(sent[0].delivery).toEqual({ deliverAs: "steer", triggerTurn: true });
    await release();
    expect(await until(async () => (await log()).includes("checkpoint two"))).toBe(true);
    await release();
    expect(await until(async () => (await log()).includes("checkpoint three"))).toBe(true);
    await release();
    expect(await until(() => sent.length === 2 && sent[1].content.includes("exited 7"), 8000)).toBe(true);
    expect(sent[1].content).toContain("exited 7");
    expect(sent[1].delivery).toEqual({ deliverAs: "steer", triggerTurn: true });
    // The run drains its queued exit wake before settling (natural end): its
    // injection is observed and a completed assistant response consumes it, so
    // settlement re-sends nothing.
    handlers.message_start?.(injectionEvent(busyMatchesId));
    handlers.message_end?.(assistantResponseEvent("toolUse"));
    handlers.agent_settled?.();
    expect(sent.length).toBe(2);
  });

  it("sends a clean exit before settlement so Pi can drain its continuation first", async () => {
    const { sent, handlers, startInert } = wire();
    handlers.agent_start?.();
    const job = startInert({ command: "complete", label: "clean-exit-before-settlement" });
    job.finish(0);

    expect(await until(() => sent.length === 1)).toBe(true);
    expect(sent[0].content).toContain("exited 0");
    expect(sent[0].delivery).toEqual({ deliverAs: "steer", triggerTurn: true });

    // The exit was submitted while Pi was still processing the active run. It
    // steers into that run at its next supported boundary (never held until
    // agent_settled, where triggerTurn would start a competing turn alongside
    // the gate's automatic review). The run drains it and completes a response
    // that consumes it, so settlement adds nothing.
    const cleanExitId = job.id;
    handlers.message_start?.(injectionEvent(cleanExitId));
    handlers.message_end?.(assistantResponseEvent("stop"));
    handlers.agent_settled?.();
    expect(sent.length).toBe(1);
  });

  it("delivers the first routine match immediately while the agent is busy (no settlement hold)", async () => {
    const { sent, call, handlers, controller } = wire();
    handlers.agent_start?.();
    const started = await call("ShellStart", {
      command: process.platform === "win32"
        ? "foreach ($i in 1..4) { Write-Output \"checkpoint $i\"; Start-Sleep -Milliseconds 700 }"
        : "for i in 1 2 3 4; do echo \"checkpoint $i\"; sleep 0.7; done",
      label: "live-match",
      wake_on: { exit: false, match: ["checkpoint"] },
    });
    const id = textOf(started).match(/as (job\d+)/)![1];
    // The first match reaches Pi while the agent is still busy; it is not
    // accumulated for a settlement-time flush.
    expect(await until(() => sent.length === 1, 8000)).toBe(true);
    expect(sent[0].content).toContain("matched");
    expect(sent[0].content).toContain("checkpoint 1");
    expect(sent[0].content).toContain("still running");
    expect(sent[0].delivery).toEqual({ deliverAs: "steer", triggerTurn: true });
    // Later matches are throttled and the job keeps running: nothing stale or
    // duplicated may follow, including at settlement.
    expect(await until(async () => textOf(await call("ShellLog", { id })).includes("checkpoint 4"), 8000)).toBe(true);
    expect(sent.length).toBe(1);
    handlers.agent_settled?.();
    expect(await until(() => controller.snapshot().running.length === 0, 8000)).toBe(true);
    expect(sent.length).toBe(1);
    await call("ShellStop", { id });
  });

  it("steers errorish matches immediately while the agent is busy", async () => {
    const { sent, handlers, startInert } = wire();
    handlers.agent_start?.();
    const job = startInert({
      command: "busy-errorish",
      label: "busy-errorish",
      wake_on: { exit: false, match: ["checkpoint", "Traceback"] },
    });
    job.proc.stdout.emit("data", Buffer.from("Traceback (most recent call last)\ncheckpoint\n"));
    expect(await until(() => sent.length > 0)).toBe(true);
    expect(sent[0].content).toContain("Traceback");
    expect(sent[0].delivery).toEqual({ deliverAs: "steer", triggerTurn: true });
    // The throttled routine match adds nothing, and settlement is not a second
    // delivery boundary.
    handlers.agent_settled?.();
    expect(sent.length).toBe(1);
    job.finish(0);
  });
});

// #281: ShellStart promises "You will be notified automatically; there is no
// need to poll".
// These tests model an exit wake queued into an active run that settles without
// draining its steering queue (including the aborted-run path). They do not
// establish that this was the cause of the original report. pi.sendMessage
// returns void on the real extension API, so the receipt is tracked from
// transcript events: message_start with customType "pi-review-bg-shell",
// details.id = job id, and details.kind = event kind proves the completion was
// INJECTED (kind === "exit" only — an earlier urgent match from the same job
// never acknowledges it), and a later normal assistant response
// (stop/toolUse/length) proves the owning session's model CONSUMED it. An
// aborted/error response never acknowledges an injected completion (#452:
// steering can inject while tearing an aborted run down). One bounded hidden
// recovery turn serves a queued or unconfirmed-injected completion and is
// cleared before its control send; routine status wakes remain best-effort.
describe("exit-wake delivery failure (#281)", () => {
  /** Like wire(), but the host's sendMessage behaviour is caller-supplied.
   *  Models the real extension API: void return, no delivery promise. */
  function wireHost(sendMessage: (msg: any, delivery: any) => unknown) {
    const sent: Sent[] = [];
    const tools: Record<string, any> = {};
    const handlers: Record<string, any> = {};
    const pi: any = {
      registerTool: (t: any) => { tools[t.name] = t; },
      on: (n: string, h: any) => { handlers[n] = h; },
      sendMessage: (msg: any, delivery: any) => {
        const result = sendMessage(msg, delivery);
        sent.push({ content: msg.content, customType: msg.customType, display: msg.display, delivery });
        return result;
      },
    };
    const controller = registerBackgroundShell(pi);
    const ctx = { hasUI: false, ui: {} };
    let syntheticSequence = 0;
    const startSynthetic = (params: any) => {
      const id = `job${9000 + syntheticSequence++}`;
      const label = String(params.label ?? "synthetic");
      const command = String(params.command ?? "");
      const proc: any = Object.assign(new EventEmitter(), {
        stdin: Object.assign(new EventEmitter(), { write: () => true, end: () => {} }),
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
      });
      const entry: InertJob = { proc };
      inertJobs.add(entry);
      const rules = normalizeRules(params.wake_on);
      const job = {
        id,
        label,
        command,
        proc,
        buffer: new LineBuffer(),
        pending: new PendingLineBuffer(),
        matchers: compileMatchers(rules.match),
        rules,
        wake: { matchCount: 0, lastWakeAt: 0, stallNotified: false },
        startedAt: Date.now(),
        lastOutputAt: null,
        exited: false,
      } as any;
      backgroundShellTest.registerJobForTests(pi, job);
      const finish = (code: number) => {
        if (entry.timer) {
          clearTimeout(entry.timer);
          entry.timer = undefined;
        }
        inertJobs.delete(entry);
        proc.emit("close", code);
      };
      if (command.includes("fatal")) {
        // Let the urgent match be delivered before the separate exit wake;
        // the production coalescing window is 1.5 seconds.
        proc.stdout.emit("data", Buffer.from("fatal\n"));
        entry.timer = setTimeout(() => finish(0), 1700);
      } else {
        const exit = /exit\s+(\d+)/.exec(command);
        queueMicrotask(() => finish(exit ? Number(exit[1]) : 0));
      }
      return {
        isError: false,
        content: [{ type: "text", text: `Started "${label}" as ${id}; currently running.` }],
        details: { id, label, command },
      };
    };
    const call = async (name: string, params: any, toolCallId = "id") => {
      if (name === "ShellStart") return startSynthetic(params);
      return tools[name].execute(toolCallId, params, undefined, undefined, ctx);
    };
    return { sent, handlers, call, controller };
  }

  it("does not retry a canceled recovery turn for the same unobserved exit", async () => {
    const { sent, handlers, call } = wireHost(() => undefined);
    handlers.agent_start?.(); // a run is active; the exit wake will be queued
    await call("ShellStart", { command: "echo done; exit 0", label: "aborted-loss" });
    expect(await until(() => sent.length === 1)).toBe(true);
    expect(sent[0].content).toContain("exited 0");
    // The run settles WITHOUT draining its follow-up queue (aborted): no
    // message_start for the wake. Pi retains the queued completion, so
    // settlement must resume its drainage — with a distinct hidden control
    // message, never a second copy of the completion payload.
    handlers.agent_settled?.();
    expect(sent.length).toBe(2);
    expect(sent[1].customType).toBe("pi-review-bg-shell-resume");
    expect(sent[1].display).toBe(false);
    expect(String(sent[1].content)).toContain("Resume pending background-shell notifications.");
    expect(sent[1].content).not.toBe(sent[0].content); // no second completion copy
    expect(sent[1].delivery).toEqual({ deliverAs: "followUp", triggerTurn: true });
    // Model the one recovery turn being canceled before message_start
    // acknowledges the retained exit: its settlement must not self-restart.
    // The marker was consumed before the bounded control send.
    handlers.agent_start?.();
    handlers.agent_settled?.();
    expect(sent.length).toBe(2);
    expect(sent.filter((message) => message.customType === "pi-review-bg-shell-resume").length).toBe(1);
  });

  it("uses one bounded recovery trigger for every outstanding job at a settlement", async () => {
    const { sent, handlers, call } = wireHost(() => undefined);
    handlers.agent_start?.();
    await call("ShellStart", { command: "echo a; exit 0", label: "resume-one" });
    await call("ShellStart", { command: "echo b; exit 1", label: "resume-two" });
    expect(await until(() => sent.length === 2)).toBe(true);
    // Both completions are queued and unobserved when the run settles;
    // one recovery trigger services all of them — never one per job.
    handlers.agent_settled?.();
    expect(sent.length).toBe(3);
    expect(sent[2].customType).toBe("pi-review-bg-shell-resume");
  });

  it("does not acknowledge a queued exit when an earlier urgent match is injected", async () => {
    const { sent, handlers, call } = wireHost(() => undefined);
    handlers.agent_start?.();
    const started = await call("ShellStart", {
      command: "echo fatal; sleep 0.2; exit 0",
      label: "match-before-exit",
      wake_on: { exit: true, match: ["fatal"] },
    });
    const id = textOf(started).match(/as (job\d+)/)![1]!;
    expect(await until(() => sent.length === 2, 8000)).toBe(true);
    expect(sent[0].delivery).toEqual({ deliverAs: "steer", triggerTurn: true });
    expect(sent[1].delivery).toEqual({ deliverAs: "steer", triggerTurn: true });
    handlers.message_start?.(injectionEvent(id, "match"));
    // Abort before the exit follow-up is injected.
    handlers.agent_settled?.();
    expect(sent.length).toBe(3);
    expect(sent[2].customType).toBe("pi-review-bg-shell-resume");
  });

  it("does not re-send an exit wake whose injected completion a completed response consumed", async () => {
    const { sent, handlers, call } = wireHost(() => undefined);
    handlers.agent_start?.();
    const started = await call("ShellStart", { command: "echo done; exit 0", label: "observed-drain" });
    const id = textOf(started).match(/as (job\d+)/)![1]!;
    expect(await until(() => sent.length === 1)).toBe(true);
    // The run drains its steering wake before ending: Pi injects the custom
    // message and then completes a response that consumes it.
    handlers.message_start?.(injectionEvent(id));
    handlers.message_end?.(assistantResponseEvent("toolUse"));
    handlers.agent_settled?.();
    expect(sent.length).toBe(1); // no duplicate wake, no recovery turn
  });

  it("recovers an injected exit wake that no completed response consumed", async () => {
    const { sent, handlers, call } = wireHost(() => undefined);
    handlers.agent_start?.();
    const started = await call("ShellStart", { command: "echo done; exit 0", label: "injected-unconsumed" });
    const id = textOf(started).match(/as (job\d+)/)![1]!;
    expect(await until(() => sent.length === 1)).toBe(true);
    // Pi can drain a queued steering wake while tearing an aborted run down and
    // end that run with an aborted assistant message and no further request. The
    // injected-but-unconsumed completion must still start the bounded recovery
    // turn — never a second copy of the completion payload.
    handlers.message_start?.(injectionEvent(id));
    handlers.message_end?.(assistantResponseEvent("aborted"));
    handlers.agent_settled?.();
    expect(sent.length).toBe(2);
    expect(sent[1].customType).toBe("pi-review-bg-shell-resume");
    expect(sent[1].content).not.toBe(sent[0].content); // recovery turn, not a re-send
    expect(sent.filter((message) => message.customType === "pi-review-bg-shell").length).toBe(1);
  });

  it("reports an exit wake as pending until a response consumes it, including through its recovery turn (#1214)", async () => {
    let refuse = false;
    const { sent, handlers, call, controller } = wireHost((message) => {
      if (refuse && message.customType === "pi-review-bg-shell-resume") throw new Error("refused");
    });
    const labels = () => controller.pendingExitWakes().map((job) => job.label);
    handlers.agent_start?.();
    const started = await call("ShellStart", { command: "echo done; exit 0", label: "pending-one" });
    const id = textOf(started).match(/as (job\d+)/)![1]!;
    expect(await until(() => sent.length === 1)).toBe(true);
    expect(labels()).toEqual(["pending-one"]);
    handlers.agent_settled?.(); // aborted run: a recovery turn is requested
    expect(labels()).toEqual(["pending-one"]);
    handlers.message_start?.(injectionEvent(id));
    handlers.message_end?.(assistantResponseEvent("stop"));
    expect(labels()).toEqual([]);

    // A recovery turn that never starts cannot hold review past the next settlement.
    await call("ShellStart", { command: "echo done; exit 0", label: "pending-two" });
    expect(await until(() => labels().length === 1)).toBe(true);
    handlers.agent_settled?.();
    expect(labels()).toEqual(["pending-two"]);
    handlers.agent_settled?.();
    expect(labels()).toEqual([]);

    // A refused recovery request promises no turn, and a session change drops all.
    await call("ShellStart", { command: "echo done; exit 0", label: "pending-three" });
    expect(await until(() => labels().length === 1)).toBe(true);
    refuse = true;
    handlers.agent_settled?.();
    expect(labels()).toEqual([]);
    refuse = false;
    await call("ShellStart", { command: "echo done; exit 0", label: "pending-four" });
    expect(await until(() => labels().length === 1)).toBe(true);
    handlers.agent_settled?.();
    reapAll();
    expect(labels()).toEqual([]);
  });

  it("resumes an unobserved exit wake sent while idle at the next settlement", async () => {
    const { sent, handlers, call } = wireHost(() => undefined);
    // No agent_start: the session is idle; the wake takes the triggerTurn path
    // and starts a run. If that run ends without the injection being observed
    // (a host-internal failure), settlement still triggers one bounded
    // recovery — again a distinct control message, not a second completion.
    await call("ShellStart", { command: "echo done; exit 0", label: "idle-loss" });
    expect(await until(() => sent.length === 1)).toBe(true);
    handlers.agent_start?.();
    handlers.agent_settled?.();
    expect(sent.length).toBe(2);
    expect(sent[1].customType).toBe("pi-review-bg-shell-resume");
    expect(sent[1].content).not.toBe(sent[0].content);
  });

  it("reports a synchronously refused exit delivery as unscheduled and never re-sends it", async () => {
    let attempts = 0;
    const { sent, handlers, call, controller } = wireHost(() => {
      attempts += 1;
      throw new Error("no such delivery mode");
    });
    const settled: Array<{ exitWakeScheduled: boolean }> = [];
    controller.subscribe((event) => {
      if (event.type === "settled") settled.push({ exitWakeScheduled: event.exitWakeScheduled });
    });
    await call("ShellStart", { command: "echo done; exit 0", label: "sync-throw" });
    expect(await until(() => settled.length === 1)).toBe(true);
    // Synchronous rejection means nothing was sent, so nothing is outstanding:
    // settlement reports none scheduled (the review-resume fallback may still
    // apply) and re-sends nothing.
    expect(settled[0]!.exitWakeScheduled).toBe(false);
    handlers.agent_settled?.();
    expect(attempts).toBe(1);
    expect(sent.length).toBe(0); // the throw happened before anything was accepted
  });

  it("acknowledges a synchronously observed exit injection once its response completes", async () => {
    const { sent, handlers, call, controller } = wireHost((msg) => {
      // The host injects the custom message and dispatches its matching
      // message_start from inside the void sendMessage call, before it
      // returns. Observation only advances an existing receipt, so the receipt
      // must already be set when this fires.
      handlers.message_start?.(injectionEvent(String(msg.details.id)));
    });
    const settled: Array<{ exitWakeScheduled: boolean }> = [];
    controller.subscribe((event) => {
      if (event.type === "settled") settled.push({ exitWakeScheduled: event.exitWakeScheduled });
    });
    handlers.agent_start?.(); // a run is active; the wake would otherwise queue
    await call("ShellStart", { command: "echo done; exit 0", label: "sync-observe" });
    expect(await until(() => settled.length === 1)).toBe(true);
    // The synchronous observation proved injection: the send reports accepted.
    // A completed response then proves consumption, so settlement recovers
    // nothing — and no second copy is ever sent.
    expect(settled[0]!.exitWakeScheduled).toBe(true);
    handlers.message_end?.(assistantResponseEvent("stop"));
    handlers.agent_settled?.();
    expect(sent.length).toBe(1); // no recovery trigger, no second copy
    expect(sent[0].customType).toBe("pi-review-bg-shell");
    expect(sent[0].content).toContain("exited 0");
  });

  it("reports an exit wake observed before a synchronous send failure as accepted", async () => {
    let attempts = 0;
    const { sent, handlers, call, controller } = wireHost((msg) => {
      // The host accepts and observes the injection, then its wrapper fails:
      // delivery happened even though sendMessage throws.
      attempts += 1;
      handlers.message_start?.(injectionEvent(String(msg.details.id)));
      throw new Error("wrapper failed after the host accepted the message");
    });
    const settled: Array<{ exitWakeScheduled: boolean }> = [];
    controller.subscribe((event) => {
      if (event.type === "settled") settled.push({ exitWakeScheduled: event.exitWakeScheduled });
    });
    handlers.agent_start?.();
    await call("ShellStart", { command: "echo done; exit 0", label: "observe-then-throw" });
    expect(await until(() => settled.length === 1)).toBe(true);
    // Observed injection is not misreported as non-delivery: the lifecycle
    // event reports the wake scheduled, so the review gate stays off its own
    // completion follow-up. Once a completed response consumes it, nothing is
    // left outstanding to recover.
    expect(settled[0]!.exitWakeScheduled).toBe(true);
    handlers.message_end?.(assistantResponseEvent("stop"));
    handlers.agent_settled?.();
    expect(attempts).toBe(1); // no redundant recovery re-send for a consumed wake
    expect(sent.length).toBe(0); // the wrapper threw, so nothing is recorded and nothing was re-sent
  });
});

describe("ShellStop races", () => {
  it("ShellStop on an already-exited job is an idempotent no-op", async () => {
    const { sent, call, startInert } = wire();
    const job = startInert({ command: "exit 0", label: "stop-after-exit" });
    const id = job.id;
    job.finish(0);
    expect(await until(() => sent.length > 0)).toBe(true); // natural exit observed
    // Node destroys an exited child's stdin. The answer is still "already
    // exited", not a stdin failure or a log note.
    job.proc.exitCode = 0;
    Object.assign(job.proc.stdin, { destroyed: true, writable: false });
    const sentResult = await call("ShellSend", { id, text: "hello" });
    expect(sentResult.isError).toBe(true);
    expect(textOf(sentResult)).toContain("has already exited");
    expect(textOf(await call("ShellLog", { id }))).not.toContain("[stdin error]");
    const first = await call("ShellStop", { id });
    expect(first.isError).toBe(false);
    expect(textOf(first)).toContain("had already exited");
    const second = await call("ShellStop", { id });
    expect(second.isError).toBe(false);
    expect(textOf(second)).toContain("had already exited");
  });
});

// Finding 4: every background-shell output surface is bounded, and model
// wake patterns never touch V8's backtracking RegExp engine. The unit tests
// in jobs.test.ts pin the pure logic; these run the real extension against
// real process output to prove the host stays responsive and the payloads the
// model actually sees stay small.
describe("finding 4: bounded output and linear-time matching", () => {
  const T = 20_000;

  // A progress bar or base64 dump that emits megabytes without a newline used
  // to accumulate in job.pending without bound, and the exit wake would have
  // embedded it whole. Now: one bounded, marked line — and the log/wake
  // payloads are capped with the truncation visible.
  it("bounds a no-newline multi-MB firehose in log and wake payloads", async () => {
    const { sent, call } = wire();
    const id = textOf(await call("ShellStart", {
      // 8 MB with no newline, then a final newline and a normal line.
      // Windows writes the 8,000,000 unbroken 'a' bytes straight to the
      // console output stream — raw ASCII, no PowerShell line conversion —
      // then an LF-delimited tail line, a flush, and a clean exit.
      command: process.platform === "win32"
        ? "$out = [Console]::OpenStandardOutput(); " +
          "$chunk = [Text.Encoding]::ASCII.GetBytes(('a' * 80000)); " +
          "for ($i = 0; $i -lt 100; $i++) { $out.Write($chunk, 0, $chunk.Length) }; " +
          '$tail = [Text.Encoding]::ASCII.GetBytes("`ntail-line`n"); ' +
          "$out.Write($tail, 0, $tail.Length); $out.Flush(); exit 0"
        : "head -c 8000000 /dev/zero | tr '\\0' a; echo; echo tail-line; exit 0",
      label: "firehose",
    })).match(/as (job\d+)/)![1];

    // The exit wake is the payload the model would receive.
    expect(await until(() => sent.length > 0, T)).toBe(true);
    const wake = sent[0];
    expect(wake.content).toContain("exited 0");
    expect(wake.content).toContain(TRUNCATION_MARKER);
    expect(wake.content.length).toBeLessThanOrEqual(MAX_WAKE_PAYLOAD_CHARS);

    const log = textOf(await call("ShellLog", { id }));
    expect(log).toContain(TRUNCATION_MARKER);
    expect(log).toContain("tail-line");
    expect(log.length).toBeLessThanOrEqual(MAX_LOG_RESULT_CHARS);

    // Paging semantics survive the bounding: offsets still resolve.
    const paged = textOf(await call("ShellLog", { id, offset: 0, lines: 400 }));
    expect(paged).toContain("lines 0–");
    expect(pidAlive(process.pid)).toBe(true);
  });

  // The ReDoS half: `(a+)+$` against a line of a's ending in '!' would grind
  // V8's backtracking engine for hours and freeze the whole pi host on one
  // line of output. The 4 000 failing a's (yes emits "a\n" lines, so
  // `head -c 8000 | tr -d '\n'` yields 4 000) sit INSIDE the
  // MAX_MATCH_LINE_CHARS candidate cap, so the failure the pattern chokes on
  // is actually evaluated — under a backtracking engine this test would miss
  // the deadline by orders of magnitude; RE2 evaluates the failure in
  // microseconds. (The uncapped unit-level 200k-char test in jobs.test.ts
  // complements this.)
  it("survives a catastrophic wake pattern with a responsive host", async () => {
    const { sent, call } = wire();
    const t0 = Date.now();
    await call("ShellStart", {
      command:
        "yes a | head -c 8000 | tr -d '\\n'; printf '!\\n'; echo 'all done'; sleep 0.2; exit 0",
      label: "redos",
      wake_on: { match: ["(a+)+$"] },
    });
    expect(await until(() => sent.length > 0, 8000)).toBe(true);
    expect(sent[0].content).toContain("exited 0");
    expect(sent[0].content).toContain("all done");
    // The whole flow — spawn, catastrophic-pattern line, exit wake — must
    // complete in seconds, not hang.
    expect(Date.now() - t0).toBeLessThan(15_000);
    expect(pidAlive(process.pid)).toBe(true);
  });

  // Displayed error text is bounded too: model-supplied job ids and labels
  // embedded in tool errors are truncated with the visible marker instead of
  // being echoed wholesale into model context.
  it("bounds displayed error text for oversized ids and targets", async () => {
    const { call } = wire();
    const huge = "z".repeat(1_000_000);
    const cases: Array<[string, Record<string, unknown>]> = [
      ["ShellLog", { id: huge }],
      ["ShellSend", { id: huge, text: "x" }],
      ["ShellStop", { id: huge }],
    ];
    for (const [tool, params] of cases) {
      const r = await call(tool, params);
      expect(r.isError, tool).toBe(true);
      const text = textOf(r);
      expect(text.length, tool).toBeLessThanOrEqual(MAX_ERROR_DISPLAY_CHARS);
      expect(text, tool).toContain(TRUNCATION_MARKER);
    }
    expect(pidAlive(process.pid)).toBe(true);
  });
});
