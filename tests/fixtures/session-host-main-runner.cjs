'use strict';

/**
 * Public-Main PTY entry fixture. The parent supplies private, test-owned paths
 * through its allowlisted environment and observes only the owned outer PTY.
 *
 * Test-only exit observation: when PRG_SESSION_HOST_NATIVE_MAIN_PTY_EXIT_LOG
 * is set, this runner wraps the real pinned @lydell/node-pty public spawn API
 * on the exact module instance production lazily loads (instances.js uses
 * createRequire(__filename).require('@lydell/node-pty')). The wrapper is a
 * strict forwarder: it calls the original spawn with the identical receiver
 * and arguments, returns the same actual IPty handle (no substitute), and attaches
 * a public onExit listener that appends the actual exitCode/signal plus
 * the owned PID/cwd to the private journal. It records metadata only (never
 * argv/env/tokens/transcripts). An optional structural-control journal observes
 * unmodified Escape delivered through the real public write() method, forwarding
 * identical arguments/receiver/return values without synthesizing input or
 * adding a terminal listener/writer. It performs no kills and preserves errors. This is authorized test
 * instrumentation of the public API, not a production stub or factory
 * override: production code paths are untouched.
 *
 * Launch and raw-input witness: when PRG_SESSION_HOST_NATIVE_MAIN_PTY_LAUNCH_LOG
 * is set, each real spawn journals bounded metadata only — the owned pid/cwd,
 * whether the child received its one-shot host bootstrap (a bootstrap carrying a
 * refused shape is simply not present), and the value of Pi's own supported static
 * clipboard-capture variable.
 * Each host write to that handle additionally journals its byte length, the
 * SHA-256 of the exact bytes handed to the real write(), and whether those bytes
 * contain a framing marker. A caller may name ONE expected payload digest through
 * PRG_SESSION_HOST_NATIVE_MAIN_PTY_WITNESS; a record whose digest matches is
 * flagged. No payload, transcript, argv, or token content is ever recorded.
 */
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { createRequire } = require('node:module');
const { spawnSync } = require('node:child_process');

function installPtyExitObservation(mainEntry, logPath, controlLogPath, launchLogPath, witnessDigest) {
  // Resolve @lydell/node-pty exactly as production will: the compiled
  // instances.js loads it lazily through createRequire(__filename). Requiring
  // that same resolved file gives this runner the identical module instance,
  // so wrapping its public spawn API observes the real handles production
  // actually spawns (module-cache identity, not an unrelated copy).
  const productionRequire = createRequire(path.join(path.dirname(mainEntry), 'instances.js'));
  const ptyModulePath = productionRequire.resolve('@lydell/node-pty');
  const nodePty = require(ptyModulePath);
  if (typeof nodePty.spawn !== 'function') {
    throw new Error('the pinned @lydell/node-pty module has no public spawn API to observe');
  }
  const originalSpawn = nodePty.spawn;
  nodePty.spawn = function observedSpawn(file, args, options) {
    // Strict forwarding: identical receiver and arguments; the real IPty
    // handle identity is preserved and spawn errors propagate untouched.
    const handle = originalSpawn.call(nodePty, file, args, options);
    if (launchLogPath) {
      try {
        const { HOST_BOOTSTRAP_ENV, parseBootstrap } = productionRequire('./protocol.js');
        const raw = options && options.env ? options.env[HOST_BOOTSTRAP_ENV] : undefined;
        const bootstrap = typeof raw === 'string' ? parseBootstrap(JSON.parse(raw)) : undefined;
        fs.appendFileSync(launchLogPath, `${JSON.stringify({
          type: 'pty_launch',
          pid: typeof handle.pid === 'number' ? handle.pid : undefined,
          cwd: options && typeof options.cwd === 'string' ? options.cwd : undefined,
          bootstrapPresent: bootstrap !== undefined && bootstrap !== null,
          clipboardCaptureFlag: options && options.env && typeof options.env.PI_CLIPBOARD_OSC52 === 'string'
            ? options.env.PI_CLIPBOARD_OSC52 : null,
        })}\n`, 'utf8');
      } catch { /* observation never changes the real spawn outcome */ }
      if (typeof handle.write === 'function') {
        const originalWrite = handle.write;
        let writesObserved = 0;
        handle.write = function witnessedWrite(...writeArgs) {
          const result = originalWrite.apply(this, writeArgs);
          try {
            if (writesObserved < 512) {
              writesObserved += 1;
              const payload = typeof writeArgs[0] === 'string'
                ? Buffer.from(writeArgs[0], 'utf8')
                : Buffer.isBuffer(writeArgs[0]) ? writeArgs[0] : Buffer.alloc(0);
              const text = payload.toString('latin1');
              const digest = createHash('sha256').update(payload).digest('hex');
              fs.appendFileSync(launchLogPath, `${JSON.stringify({
                type: 'pty_write',
                pid: typeof handle.pid === 'number' ? handle.pid : undefined,
                bytes: payload.length,
                sha256: digest,
                framed: text.includes('prg-ni-v2;') || text.includes('prg-ni-v1;'),
                witness: witnessDigest !== undefined && digest === witnessDigest,
              })}\n`, 'utf8');
            }
          } catch { /* observation never changes the real write outcome */ }
          return result;
        };
      }
    }
    if (controlLogPath && typeof handle.write === 'function') {
      const originalWrite = handle.write;
      let observeInput;
      try {
        const { HOST_BOOTSTRAP_ENV, parseBootstrap } = productionRequire('./protocol.js');
        const bootstrap = parseBootstrap(JSON.parse(options.env[HOST_BOOTSTRAP_ENV]));
        if (bootstrap) {
          observeInput = (data) => typeof data === 'string'
            && (data === '\x1b' || /^\x1b\[27(?:;1(?::1)?)?u$/.test(data))
            ? [{ encoding: data === '\x1b' ? 'legacy' : 'csi-u' }] : [];
        }
      } catch { /* missing or unusable owned bootstrap never downgrades to raw observation */ }
      handle.write = function observedWrite(...writeArgs) {
        let result;
        try { result = originalWrite.apply(this, writeArgs); }
        catch (error) { observeInput = undefined; throw error; }
        try {
          for (const control of observeInput ? observeInput(writeArgs[0]) : []) {
            fs.appendFileSync(controlLogPath, `${JSON.stringify({
              type: 'pty_control', key: 'escape', pid: handle.pid,
              cwd: options && typeof options.cwd === 'string' ? options.cwd : undefined,
              ...control,
            })}\n`, 'utf8');
          }
        } catch { observeInput = undefined; /* observation never changes the real write outcome */ }
        return result;
      };
    }
    try {
      handle.onExit((event) => {
        try {
          fs.appendFileSync(logPath, `${JSON.stringify({
            type: 'pty_exit',
            pid: typeof handle.pid === 'number' ? handle.pid : undefined,
            cwd: options && typeof options.cwd === 'string' ? options.cwd : undefined,
            exitCode: event && typeof event.exitCode === 'number' ? event.exitCode : undefined,
            signal: event && event.signal !== undefined ? event.signal : null,
          })}\n`, 'utf8');
        } catch {
          // Observation must never alter the real child lifecycle.
        }
      });
    } catch {
      try {
        fs.appendFileSync(logPath, `${JSON.stringify({ type: 'pty_exit_observation_failed' })}\n`, 'utf8');
      } catch { /* metadata only */ }
    }
    return handle;
  };
}

function readControllingTtyState() {
  const result = spawnSync('stty', ['-g'], {
    stdio: [0, 'pipe', 'ignore'],
    encoding: 'utf8',
    windowsHide: true,
  });
  if (result.error || result.status !== 0 || typeof result.stdout !== 'string') {
    throw new Error('the owned PTY controlling-terminal state could not be observed');
  }
  return result.stdout.trim();
}

async function main() {
  const options = JSON.parse(fs.readFileSync(process.env.PRG_SESSION_HOST_NATIVE_MAIN_OPTIONS, 'utf8'));
  const exitLog = process.env.PRG_SESSION_HOST_NATIVE_MAIN_PTY_EXIT_LOG;
  const launchLog = process.env.PRG_SESSION_HOST_NATIVE_MAIN_PTY_LAUNCH_LOG;
  const witnessDigest = typeof process.env.PRG_SESSION_HOST_NATIVE_MAIN_PTY_WITNESS === 'string'
    && /^[0-9a-f]{64}$/.test(process.env.PRG_SESSION_HOST_NATIVE_MAIN_PTY_WITNESS)
    ? process.env.PRG_SESSION_HOST_NATIVE_MAIN_PTY_WITNESS : undefined;
  // ONE wrapper, installed once, carrying every enabled journal: double-wrapping the
  // real spawn would make the observed write order meaningless.
  if (exitLog || launchLog) {
    installPtyExitObservation(process.env.PRG_SESSION_HOST_NATIVE_MAIN_ENTRY,
      exitLog ?? launchLog,
      process.env.PRG_SESSION_HOST_NATIVE_MAIN_PTY_CONTROL_LOG, launchLog, witnessDigest);
  }
  const { runSessionHost } = require(process.env.PRG_SESSION_HOST_NATIVE_MAIN_ENTRY);
  const before = readControllingTtyState();
  const rawBefore = process.stdin.isRaw;
  const baseline = process.env.PRG_SESSION_HOST_NATIVE_MAIN_BASELINE;
  process.stdout.write(`\x1b[2J\x1b[H${baseline}`);

  let status = 1;
  let threw = false;
  try {
    // Only the public production entry point is ever used here.
    status = await runSessionHost(options);
  } catch {
    threw = true;
  }

  let after;
  try {
    after = readControllingTtyState();
  } catch {
    after = null;
    threw = true;
  }
  fs.writeFileSync(process.env.PRG_SESSION_HOST_NATIVE_MAIN_RESULT, JSON.stringify({
    status,
    threw,
    before,
    after,
    rawBefore,
    rawAfter: process.stdin.isRaw,
    stdinIsTTY: process.stdin.isTTY === true,
    stdoutIsTTY: process.stdout.isTTY === true,
  }) + '\n', { mode: 0o600 });
  process.exitCode = status;
}

void main().catch(() => {
  try {
    fs.writeFileSync(process.env.PRG_SESSION_HOST_NATIVE_MAIN_RESULT, JSON.stringify({
      status: 1,
      threw: true,
      before: null,
      after: null,
    }) + '\n', { mode: 0o600 });
  } catch {
    // The parent will report the missing result from its owned PTY exit.
  }
  process.exitCode = 1;
});
