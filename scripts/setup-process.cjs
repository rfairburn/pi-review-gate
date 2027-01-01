"use strict";

/*
 * Bounded child supervision for source-preparation setup children.
 *
 * The build engine owns setup policy, npm resolution, staging, and diagnostics.
 * This module owns only how one setup child is run, terminated, and settled. It
 * never imports the engine.
 */

const childProcess = require("node:child_process");

const PROCESS_KILL_GRACE_MS = 500;

/**
 * A natural direct exit is a close with an integer exit status, no signal, and
 * no spawn error. The status may be zero or nonzero: a setup child's own
 * failure is still a natural exit, and must not be confused with a cleanup or
 * spawn failure that only has the generic fallback status.
 */
function naturalDirectExit(closeResult, spawnError) {
  return !spawnError && closeResult?.signal === null && Number.isInteger(closeResult?.code);
}

function boundedProcessCleanupStatus({ closed, pid, platform, timedOut, outputExceeded, naturalExit, groupStillExists }) {
  if (!closed) return false;
  if (pid === undefined) return true;
  if (platform === "win32") {
    // Public Node owns only the direct ChildProcess on Windows. A natural
    // direct close — any integer exit status, success or failure — needs no
    // escalation and makes no descendant claim, so it is never evidence of
    // settlement. After a forced timeout/output termination, a signal, a
    // spawn error, or an unknown close there is no public process-tree proof.
    return timedOut || outputExceeded || !naturalExit ? false : undefined;
  }
  return !groupStillExists();
}

/**
 * Create one supervisor for one build-engine instance. The count of setup
 * children without confirmed settlement lives exactly as long as that engine.
 */
function createSetupProcess() {
  const { spawn } = childProcess;
  let activeBoundedProcessCount = 0;

  /**
   * Run one setup child in an owned process group with a deadline, an output
   * ceiling, and settlement evidence. A child whose termination cannot be
   * confirmed is never reported as a clean success.
   */
  function runBoundedProcess(file, args, options = {}) {
    const { env, cwd, timeoutMs, maxOutputBytes = 0, captureStdout = false, captureStderr = false } = options;
    const testHooks = options.testHooks;
    return new Promise((resolve) => {
      let child;
      let closed = false;
      let closeResult;
      let timedOut = false;
      let outputExceeded = false;
      let terminating = false;
      let spawnError;
      let stdout = Buffer.alloc(0);
      let stderr = Buffer.alloc(0);
      let deadlineTimer;
      let killTimer;
      let finished = false;
      let cleanupDeadlineReached = false;

      const killOwnedProcess = (signal) => {
        if (!child || child.pid === undefined) return;
        try {
          if (process.platform === "win32") child.kill(signal); // direct public ChildProcess only
          else process.kill(-child.pid, signal); // the POSIX child process group owned by this spawn
        } catch (error) {
          if (error.code !== "ESRCH") spawnError ??= error;
        }
      };
      const groupStillExists = () => {
        if (!child || child.pid === undefined || process.platform === "win32") return false;
        if (testHooks && typeof testHooks.groupStillExists === "function") return Boolean(testHooks.groupStillExists(child.pid));
        try {
          process.kill(-child.pid, 0);
          return true;
        } catch (error) {
          return error.code !== "ESRCH";
        }
      };
      const complete = () => {
        if (finished || (!closed && !cleanupDeadlineReached) || (terminating && killTimer !== undefined)) return;
        finished = true;
        clearTimeout(deadlineTimer);
        // A natural direct exit is distinct from success: a setup child's
        // legitimate nonzero status must reach preparation instead of collapsing
        // to the generic unconfirmed-cleanup failure status.
        const naturalExit = naturalDirectExit(closeResult, spawnError);
        const cleanupConfirmed = boundedProcessCleanupStatus({
          closed,
          pid: child.pid,
          platform: process.platform,
          timedOut,
          outputExceeded,
          naturalExit,
          groupStillExists,
        });
        const naturallySettledWindowsChild = process.platform === "win32"
          && closed && !timedOut && !outputExceeded && naturalExit;
        if (cleanupConfirmed === true || naturallySettledWindowsChild) {
          activeBoundedProcessCount -= 1;
        } else {
          spawnError ??= new Error("setup process cleanup was not confirmed");
          child.unref();
          child.stdout?.destroy();
          child.stderr?.destroy();
        }
        resolve({
          status: closeResult?.code ?? null,
          signal: closeResult?.signal ?? null,
          error: spawnError,
          cleanupConfirmed,
          timedOut,
          outputExceeded,
          stdout: stdout.toString("utf8"),
          ...(captureStderr ? { stderr: stderr.toString("utf8") } : {}),
        });
      };
      const terminate = () => {
        if (terminating || finished) return;
        terminating = true;
        killOwnedProcess("SIGTERM");
        killTimer = setTimeout(() => {
          killOwnedProcess("SIGKILL");
          killTimer = setTimeout(() => {
            cleanupDeadlineReached = true;
            killTimer = undefined;
            complete();
          }, PROCESS_KILL_GRACE_MS);
        }, PROCESS_KILL_GRACE_MS);
      };

      try {
        child = spawn(file, args, {
          cwd,
          env,
          detached: process.platform !== "win32",
          windowsHide: true,
          stdio: ["ignore", captureStdout ? "pipe" : "ignore", captureStderr ? "pipe" : "ignore"],
        });
      } catch (error) {
        resolve({
          status: null,
          signal: null,
          error,
          cleanupConfirmed: true,
          timedOut: false,
          outputExceeded: false,
          stdout: "",
          ...(captureStderr ? { stderr: "" } : {}),
        });
        return;
      }

      activeBoundedProcessCount += 1;
      // stdout and stderr are captured separately for provenance, but the two
      // buffers count against the same hard ceiling: a child that floods either
      // stream cannot exceed maxOutputBytes in total, and exceeding it is
      // reported as outputExceeded (a failure) rather than as successful output.
      const captureChunk = (chunk, assign) => {
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        if (stdout.length + stderr.length + bytes.length > maxOutputBytes) {
          outputExceeded = true;
          if (killTimer === undefined) terminate();
          return;
        }
        assign(bytes);
      };
      if (captureStdout) child.stdout.on("data", (chunk) => captureChunk(chunk, (bytes) => { stdout = Buffer.concat([stdout, bytes]); }));
      if (captureStderr) child.stderr.on("data", (chunk) => captureChunk(chunk, (bytes) => { stderr = Buffer.concat([stderr, bytes]); }));
      // A captured-pipe read error is a setup failure, never a silent success or
      // an unhandled EventEmitter error: record the first one and take the
      // existing bounded termination and settlement path. Cleanup is still
      // decided by the shared cleanup status, so nothing here claims that an
      // unproven process tree is gone.
      const onStreamError = (error) => {
        spawnError ??= error instanceof Error ? error : new Error("setup stream read failed");
        if (killTimer === undefined) terminate();
      };
      if (captureStdout) child.stdout.on("error", onStreamError);
      if (captureStderr) child.stderr.on("error", onStreamError);
      if (testHooks && typeof testHooks.onStreams === "function") {
        // Synthetic seam: the controlled observer may emit a stream error once
        // the admitted listeners exist, without touching production behavior.
        testHooks.onStreams({
          stdout: captureStdout ? child.stdout : undefined,
          stderr: captureStderr ? child.stderr : undefined,
        });
      }
      child.once("error", (error) => { spawnError = error; });
      child.once("close", (code, signal) => {
        if (finished) return;
        if (testHooks && testHooks.ignoreClose === true) {
          if (typeof testHooks.onClose === "function") testHooks.onClose(code, signal);
          return;
        }
        closeResult = { code, signal };
        closed = true;
        clearTimeout(deadlineTimer);
        // POSIX can verify only its own group. Windows deliberately performs no
        // process-tree scan; abnormal direct-child settlement stays uncertain.
        if (!timedOut && !outputExceeded && groupStillExists()) terminate();
        else complete();
      });
      deadlineTimer = setTimeout(() => {
        timedOut = true;
        if (killTimer === undefined) terminate();
      }, timeoutMs);
      deadlineTimer.unref?.();
    });
  }

  return {
    runBoundedProcess,
    activeBoundedProcessCount: () => activeBoundedProcessCount,
  };
}

module.exports = {
  boundedProcessCleanupStatus,
  createSetupProcess,
  naturalDirectExit,
};
