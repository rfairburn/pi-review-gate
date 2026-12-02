/**
 * Fixture-owned ownership bookkeeping and teardown for ONE synthetic native CLI
 * child on a real pinned `@lydell/node-pty` handle.
 *
 * This is the narrow witness-support module for
 * `tests/android-native-acceptance-child-resize.test.ts`. It owns nothing but the one
 * handle, the files, and the settlement of exactly what a single run created.
 *
 * Why the Windows leg is shaped the way it is, and what each step proves:
 *
 * 1. Signals do not exist here. The pinned `WindowsTerminal.kill()` throws
 *    `Signals not supported on windows.` for ANY signal argument, so a signal in a
 *    teardown escapes the hook before any teardown runs and leaves the owned child,
 *    its ConPTY host, and this process's conout reader live.
 * 2. The run first asks the child to leave through the fixture's own out-of-band
 *    control file, which that child already watches: `exit` makes it journal
 *    `control-exit` and exit by itself. No signal anywhere.
 * 3. Only if that bounded wait for the child's own exit event runs out does this run
 *    close the session — and it waits even when the control write itself failed,
 *    because closing a connection that is still pending cancels the addon's own
 *    startup-failure path, which is the only thing that can report an exit before the
 *    output pipe connects. The close is then routed by what the child actually did:
 *    - once any byte arrived, the pinned terminal is ready and the public no-signal
 *      `kill()` runs immediately;
 *    - before the first byte that public call is queued until a first data event a
 *      stalled child will never send, so the exact owned session is closed through
 *      the agent, native PTY token, and kill method captured at spawn, revalidated by
 *      identity before anything is called.
 *    Both routes require the bundled ConPTY backend, whose close releases the session
 *    by its native PTY token. The default Windows backend is never used for a close:
 *    it forks a helper to enumerate the console's PIDs and, if that helper times out,
 *    signals the PID it saved at spawn — a number Windows may already have reassigned
 *    to a process this fixture never owned.
 * 4. The owned conout reader is released by the existing
 *    `src/session-host/windows-conpty-reader.ts` adapter, which captures the exact
 *    handle/agent/connection/Worker/dispose chain at spawn, triggers the addon's own
 *    drain-and-dispose only from that same handle's exit event, revalidates the whole
 *    chain before calling, and treats the captured Worker's own `exit` event as the
 *    only positive settlement evidence. This module never terminates that Worker
 *    itself and never touches a handle it cannot identify.
 * 5. Both settlements are then asserted: the child's own public exit event, and the
 *    adapter's observed Worker exit. Anything else fails the run.
 *
 * POSIX keeps the documented signal contract: the child's own `SIGTERM` handler
 * journals `signal` and exits, one bounded `SIGKILL` escalation follows, and a child
 * that needed that escalation is still reported as a failure.
 */

import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { TestContext } from "node:test";

import type * as pty from "@lydell/node-pty";

import { DEFAULT_SHUTDOWN_KILL_MS } from "../../src/session-host/instances";
import {
  captureOwnedConptyReader,
  type OwnedConptyReaderRecord,
} from "../../src/session-host/windows-conpty-reader";

/** Every wait below is finite: a hung child is reported, never waited on forever. */
export const SETTLEMENT_BOUND_MS = 15_000;

/** The child's real public exit event, as the PTY itself reports it. */
export interface OwnedExit {
  readonly exitCode: number;
  readonly signal?: number;
}

/** The pinned bundled-ConPTY agent slots this fixture may address, and only by identity. */
interface OwnedBundledAgent {
  readonly _useConptyDll?: unknown;
  readonly _pty?: unknown;
  kill(): void;
}

/**
 * The exact close this run captured at spawn: the agent object, the native PTY token
 * it was created with, and that agent's own kill method. Only the captured method,
 * called on the captured receiver, is ever invoked — and only after `bundledCloseIntact`
 * has re-read the live handle and found all three unchanged.
 */
interface OwnedBundledClose {
  readonly agent: OwnedBundledAgent;
  readonly ptyToken: number;
  readonly kill: () => void;
}

/**
 * Read the pinned bundled-ConPTY identity chain once, at spawn. Anything that is not
 * exactly that shape — including the default Windows backend, whose close enumerates
 * and signals PIDs — yields no owned close rather than a guess.
 */
function readBundledClose(handle: pty.IPty): OwnedBundledClose | undefined {
  try {
    const agent = (handle as unknown as { readonly _agent?: unknown })._agent;
    if (typeof agent !== "object" || agent === null) return undefined;
    const candidate = agent as OwnedBundledAgent;
    if (candidate._useConptyDll !== true) return undefined;
    if (typeof candidate.kill !== "function") return undefined;
    const ptyToken = candidate._pty;
    if (typeof ptyToken !== "number" || !Number.isSafeInteger(ptyToken) || ptyToken <= 0) return undefined;
    return { agent: candidate, ptyToken, kill: candidate.kill };
  } catch {
    return undefined; // throwing getters and other foreign shapes fail closed
  }
}

/** Re-read every captured slot through the live handle and compare it by identity. */
function bundledCloseIntact(handle: pty.IPty, captured: OwnedBundledClose): boolean {
  try {
    const agent = (handle as unknown as { readonly _agent?: unknown })._agent;
    if (agent !== captured.agent) return false;
    if (captured.agent._useConptyDll !== true) return false;
    if (captured.agent._pty !== captured.ptyToken) return false;
    if (captured.agent.kill !== captured.kill) return false;
    return true;
  } catch {
    return false;
  }
}

/**
 * Everything one run owns, created before the first thing that can fail so the
 * teardown can always see the exact state the run reached.
 */
export class OwnedPtyRun {
  readonly root: string;
  readonly journalPath: string;
  readonly controlPath: string;
  /** The owned PTY handle, recorded the instant `attach` receives it from `spawn`. */
  child?: pty.IPty;
  /** Set only by the child's own exit event, never by elapsed time. */
  exit?: OwnedExit;
  /** True once any byte arrived from the child, i.e. the pinned terminal is ready. */
  sawOutput = false;
  /** Set only after every assertion in the body passed. */
  assertionsPassed = false;
  readonly exitObserved: Promise<void>;
  private readonly resolveExit: () => void;
  /** Written exactly once, by `attach`, and never rebound to a later slot value. */
  private bundledClose: OwnedBundledClose | undefined;
  /** Written exactly once, by `attach`: the adapter's record for this exact handle. */
  private readerRecord: OwnedConptyReaderRecord | undefined;

  constructor(prefix: string) {
    this.root = mkdtempSync(join(tmpdir(), prefix));
    this.journalPath = join(this.root, "claude.journal.jsonl");
    this.controlPath = join(this.root, "claude.control");
    let resolve!: () => void;
    this.exitObserved = new Promise<void>((continueWith) => {
      resolve = continueWith;
    });
    this.resolveExit = resolve;
  }

  /**
   * Record the exact owned handle, capture the owned reader and the exact bundled
   * close, and only then wire this run's own data and exit listeners — so the
   * adapter's release is always subscribed ahead of any callback that could report
   * the exit, and no exit can be missed.
   */
  attach(child: pty.IPty, onData: (chunk: string) => void): void {
    this.child = child;
    if (process.platform === "win32") {
      this.bundledClose = readBundledClose(child);
      // The existing adapter owns this release end to end: capture of the exact
      // chain, disposal through the addon's own drain path on that handle's own
      // exit, and the captured Worker's own exit as the only settlement evidence.
      this.readerRecord = captureOwnedConptyReader(child, { confirmationWindowMs: DEFAULT_SHUTDOWN_KILL_MS });
    }
    // The pinned terminal sets its ready state in the same 'data' cycle this
    // listener joins, so a true `sawOutput` always means a non-queued public kill.
    child.onData((chunk) => {
      this.sawOutput = true;
      onData(chunk);
    });
    child.onExit((event) => {
      this.exit = event;
      this.resolveExit();
    });
  }

  /** One bounded wait for the child's OWN exit event; false means it never arrived. */
  awaitExit(boundMs = SETTLEMENT_BOUND_MS): Promise<boolean> {
    if (this.exit) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), boundMs);
      void this.exitObserved.then(() => {
        clearTimeout(timer);
        resolve(this.exit !== undefined);
      });
    });
  }

  /**
   * Settle exactly what this run owned, and prove each settlement instead of waiting
   * on it. The owned directory is deleted only when every assertion passed; anything
   * else keeps the journal and control file in place and reports where they are.
   */
  async settle(t: TestContext): Promise<void> {
    const child = this.child;
    try {
      if (child && process.platform === "win32") {
        if (!this.exit) {
          try {
            appendFileSync(this.controlPath, "exit\n");
          } catch (error) {
            t.diagnostic(`the fixture's own exit request could not be written: ${error instanceof Error ? error.message : String(error)}`);
          }
          // Keep the addon's startup timeout armed even if the control write failed:
          // closing a pending connection cancels its exit notification, and the
          // pinned agent only reports that failure through its own connection path.
          if (!(await this.awaitExit())) {
            t.diagnostic("the owned PTY child did not confirm exit before escalation, so this run closes the exact owned session");
            this.closeOwnedSession(t);
          }
        }
        assert.ok(await this.awaitExit(), "the owned PTY child must confirm exit");
        await this.confirmOwnedReaderSettlement();
      } else if (child) {
        if (!this.exit) child.kill("SIGTERM");
        if (!(await this.awaitExit())) {
          child.kill("SIGKILL");
          assert.ok(await this.awaitExit(), "the owned PTY child must confirm exit");
          throw new Error("the owned PTY child did not settle on SIGTERM");
        }
      }
      if (this.assertionsPassed) rmSync(this.root, { recursive: true, force: true });
    } finally {
      if (existsSync(this.root)) t.diagnostic(`child resize evidence retained at ${this.root}`);
    }
  }

  /**
   * The one close this run performs on the exact owned handle, routed by what the
   * child actually did. Both routes address the owned session by its native PTY
   * token; neither lists nor signals any PID. Exposed because the bundled ConPTY
   * backend emits its own startup sequences, so a real run is always 'ready' by
   * teardown time: the containment probe calls this directly to exercise the
   * pre-output route instead of waiting for a window that closes in milliseconds.
   */
  closeOwnedSession(t: Pick<TestContext, "diagnostic">): void {
    const child = this.child;
    if (!child) return;
    // Readiness changes how the close runs, not which session this run owns.
    const captured = this.bundledClose;
    if (captured === undefined || !bundledCloseIntact(child, captured)) {
      // The handle no longer is what this run captured, so nothing is called on it.
      // The exit and settlement assertions below still report the unowned residue.
      t.diagnostic("the owned bundled-ConPTY close could not be revalidated against the live handle, so nothing was called");
      return;
    }
    if (this.sawOutput) {
      // The terminal is ready, so this public no-signal close runs immediately.
      child.kill();
      return;
    }
    // Before the first byte the public close queues, so close the captured session directly.
    captured.kill.call(captured.agent);
  }

  /**
   * Await the adapter's positive evidence: the addon's own disposal ran on the chain
   * captured at spawn, and the captured Worker reported its own exit inside the one
   * deadline that handle's exit anchored. An unconfirmed release fails the run.
   */
  private async confirmOwnedReaderSettlement(): Promise<void> {
    const settlement = this.readerRecord?.settlement;
    assert.ok(settlement !== undefined, "the owned bundled-ConPTY handle has no captured reader record to settle");
    const confirmed = await settlement.confirmSettlement();
    assert.ok(
      confirmed,
      `the owned conout reader did not confirm its own exit (state=${settlement.state}, `
      + `exit observed=${settlement.exitObserved}, disposal requested=${settlement.disposalRequested}, `
      + `refusal=${settlement.refusal ?? "none"})`,
    );
  }
}
