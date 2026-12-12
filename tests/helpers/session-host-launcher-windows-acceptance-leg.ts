import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import test from "node:test";

import {
  LAUNCHER_BODY_DEADLINE_MS,
  LAUNCHER_LEG_DEADLINE_MS,
  LAUNCHER_REQUIRE_ENV,
  LAUNCHER_STARTUP_TIMEOUT_MS,
  LauncherPtyDriver,
  LegDeadline,
  WindowsOwnedExitObserver,
  assertCreatedDirectoryIdentity,
  assertCredentialFreeNativeRecords,
  assertLauncherRestoration,
  assertLauncherStageEvidence,
  assertLauncherSummary,
  assertNativeRestoration,
  assertNoUnownedNativeSessions,
  assertSourceFixtureUnchanged,
  createLauncherLegLayout,
  identityOfRealDirectory,
  isSessionShutdownFor,
  probeWindowsPowerShell,
  randomDigits,
  resolveLauncherRuntime,
  sameFileIdentity,
  type LauncherLegName,
  type WindowsOwnedSession,
} from "./session-host-native-windows-launcher";
import { frameHeader, frameHeaderMatches } from "./session-host-native-roster-witness";
import { assertWindowsPtyExitRecord } from "./session-host-native-windows-harness";

// The real Windows source-launcher leg case, shared by the two thin per-leg
// test files (session-host-launcher-windows-acceptance-cmd.test.ts and
// session-host-launcher-windows-acceptance-direct-ps.test.ts). Each of those
// files registers exactly one fixed leg, so each cold leg runs in its own Node
// test-file process with its own clocks, subprocesses, and PTYs. The case
// title, options, body, assertions, deadline, skip, and teardown below are the
// original per-leg registration moved verbatim; nothing here adds a fallback.
// The portable source-launcher contracts stay registered once, in
// session-host-launcher-windows-acceptance.test.ts.
//
// Overlapping legs rely on what each leg already owns: a fresh per-leg layout
// and agent root (stage, build cache, npm cache, home, temp), while the shared
// source fixture is only read and copied into each leg's own stage.

const optIn = process.env[LAUNCHER_REQUIRE_ENV] === "1";

/** Register the one real Windows source-launcher case for exactly `leg`. */
export function registerWindowsSourceLauncherLeg(leg: LauncherLegName): void {
  // Real Windows host proof, registered normally with the retained opt-in skip
  // condition: without the opt-in env the leg reports the skip as not being
  // Windows host proof, and once opted in every missing platform, pinned-runtime,
  // source-fixture, or Python prerequisite is a hard failure, never a skip.
  test(`real Windows source launcher (${leg}) stages, builds, runs a native Pi child, and restores`, {
    timeout: LAUNCHER_LEG_DEADLINE_MS,
    skip: optIn ? false : `${LAUNCHER_REQUIRE_ENV}=1 is required; this is not Windows host proof`,
  }, async (t) => {
    // Once opted in, all missing platform/runtime prerequisites are hard failures.
    assert.equal(process.env[LAUNCHER_REQUIRE_ENV], "1");
    const runtime = resolveLauncherRuntime();
    assert.equal(runtime.version, "1.10.0", "the launcher lane pins exact Pi 1.10.0");
    assertSourceFixtureUnchanged(runtime);

    const layout = createLauncherLegLayout(leg);
    const rootIdentity = identityOfRealDirectory(layout.root);
    const exitObserverIdentity = identityOfRealDirectory(layout.exitObserverRoot);
    probeWindowsPowerShell({ powershell: runtime.powershell }, layout.home, layout.temporary);

    const nonce = randomBytes(24).toString("hex");
    const testSignal = (t as unknown as { signal?: AbortSignal }).signal;
    const deadline = new LegDeadline(LAUNCHER_BODY_DEADLINE_MS, testSignal);
    // Register disposal before start() so a throwing spawn cannot leave the
    // referenced deadline timer holding the test file open.
    t.after(() => deadline.dispose());
    const driver = LauncherPtyDriver.start({ runtime, layout, nonce, deadline });
    const observers: WindowsOwnedExitObserver[] = [];
    let completed = false;

    t.after(async () => {
      // One elapsed cleanup window covers every failure step below: the graceful
      // attempt, the exact force-to-onExit observation, and the owned ConPTY
      // reader settlement. Each is capped by its reserved slice AND by what this
      // window still allows, so the whole sequence stays inside the ORIGINAL
      // cleanup budget, and no step — including the reader settlement — can wait
      // indefinitely.
      driver.beginFailureCleanup();
      try {
        if (!completed) {
          // Bounded cleanup only: one short-lived graceful attempt, then the
          // exact-handle force, then one finite input-free observation of the exact
          // owned outer PTY's real public onExit. Never an unbounded graceful wait,
          // never input after the budget, and never a reader close over an
          // unconfirmed transport.
          await driver.tryGracefulQuitAfterFailure();
          if (!driver.exitEvent) driver.forceKillOuterAfterFailure();
          const outerExitObserved = await driver.observeOuterExitAfterForce();
          for (const observer of observers) {
            observer.dispose();
            // Bound failure cleanup: release the exact owned test helper child
            // rather than waiting for its independent observer timeout.
            try { observer.child.kill(); } catch { /* already exited */ }
          }
          if (!outerExitObserved) {
            // The actual outer exit is never assumed: the owned ConPTY reader is
            // left untouched and the retained witness tree reports the uncertainty.
            process.stderr.write("unconfirmed Windows source-launcher outer exit: reader left open, evidence retained\n");
          }
          process.stderr.write(`preserved failed Windows source-launcher witness tree: ${layout.root}\n`);
        } else {
          for (const observer of observers) observer.dispose();
        }
      } finally {
        // Subscriptions always settle, even on a cancelled or failed leg. The owned
        // ConPTY reader closes only behind a positively observed outer exit, and
        // only within what the same cleanup window still allows.
        const readerSettlement = await driver.settleSubscriptions();
        deadline.dispose();
        if (readerSettlement !== "closed") {
          // Cleanup uncertainty is reported; it never rewrites the leg's own result.
          process.stderr.write(`uncertain Windows source-launcher ConPTY reader settlement (${readerSettlement}): evidence retained, result unchanged\n`);
        }
      }
    });

    // The real launcher first performs its own bounded source-stage install and
    // build, so the first real Main frame legitimately takes minutes.
    await driver.waitFrame((frame) => frame.includes("Welcome") && frame.includes("New session") && frame.includes("Quit host"),
      "actual source launcher renders its welcome frame inside the owned outer Windows ConPTY",
      -1, LAUNCHER_STARTUP_TIMEOUT_MS);
    assert.ok(typeof driver.pty.pid === "number" && Number.isSafeInteger(driver.pty.pid) && driver.pty.pid > 1,
      "the exact owned outer ConPTY exposes its positive public PID after real output, not synchronously at spawn");
    assert.equal(driver.outerUseConptyDll, true,
      "the outer launcher transport requests bundled ConPTY through the public spawn option, without independently attesting backend activation");
    assert.equal(existsSync(join(layout.nativeAgentDir, ".pi-review-gate", "build")), true,
      "the real launcher created its owned source build stage under the per-leg agent root");
    assert.deepEqual(driver.records(), [], "no native lifecycle record exists before Workspace-only New");

    const entryRecords = await driver.waitForPty((entries) => entries.some((entry) => entry.type === "launcher_entry"),
      "the preload positively identified the actual source launcher entry");
    const entry = entryRecords.find((record) => record.type === "launcher_entry");
    assert.equal(entry?.entry, realpathSync(join(runtime.sourceRoot, "scripts", "pi-review-sessions.cjs")),
      "the preload was active only in the exact source launcher entry, never in npm/tsc/version-probe Node");

    const suffix = randomDigits(8);
    const labelA = `A-${suffix}`;
    const labelB = `B-${suffix}`;
    const draftA = `launcherDraftA${suffix}`;
    const draftB = `launcherDraftB${suffix}`;

    const sessionA = await driver.createNativeSession(layout.workspaceA, labelA);
    assert.equal(frameHeaderMatches(driver.currentText(), labelA), true,
      "the completed New activated A as the Main input owner, and the active-owner rename moved the header to A's new caption");
    // The first activation has no draft yet, so the shared witness requires the
    // complete fresh owner frame with the width-correct bordered EMPTY editor.
    await driver.activate(labelA, "");
    await driver.writeDraft(labelA, draftA);

    const sessionB = await driver.createNativeSession(layout.workspaceB, labelB);
    assert.notEqual(frameHeader(driver.currentText()), labelA,
      "the second completed New transfers Main input ownership from A to B instead of leaving A's stale active header");
    assert.equal(frameHeaderMatches(driver.currentText(), labelB), true,
      "B's own freshly observed canonical caption is the active outer header after the ownership transition");
    await driver.activate(labelB, "");
    await driver.writeDraft(labelB, draftB);
    assert.ok(driver.currentText().includes(draftB));
    assert.equal(driver.currentText().includes(draftA), false, "B does not inherit A's independent native input draft");
    // Each switch back is admitted only by that child's own complete fresh owner
    // frame carrying exactly its bordered draft, so a header that moved before the
    // native pane repainted can never satisfy it.
    await driver.activate(labelA, draftA);
    assert.ok(driver.currentText().includes(draftA), "A retains its own native input draft after switching back");
    assert.equal(driver.currentText().includes(draftB), false);
    await driver.activate(labelB, draftB);
    assert.ok(driver.currentText().includes(draftB), "B's independent draft survives returning from A");
    assert.equal(driver.currentText().includes(draftA), false);

    const nativeRecords = driver.records();
    const sessions: readonly WindowsOwnedSession[] = [sessionA, sessionB];
    assertNoUnownedNativeSessions(nativeRecords, sessions);
    assertCredentialFreeNativeRecords(nativeRecords);
    assert.notEqual(sessionA.record.pid, sessionB.record.pid, "A/B are different actual native process ids");
    assert.notEqual(sessionA.record.sessionId, sessionB.record.sessionId, "A/B are distinct public Pi conversation identities");
    assert.notEqual(sessionA.record.sessionFile, sessionB.record.sessionFile, "A/B have distinct public native planned conversation paths");
    assert.equal(sessionA.record.cwd && samePathForTest(sessionA.record.cwd, realpathSync(layout.workspaceA)), true);
    assert.equal(sessionB.record.cwd && samePathForTest(sessionB.record.cwd, realpathSync(layout.workspaceB)), true);
    assert.equal(sessionA.record.contextCwd && samePathForTest(sessionA.record.contextCwd, realpathSync(layout.workspaceA)), true);
    assert.equal(sessionB.record.contextCwd && samePathForTest(sessionB.record.contextCwd, realpathSync(layout.workspaceB)), true);
    assert.equal(sessionA.record.agentDir && samePathForTest(sessionA.record.agentDir, layout.nativeAgentDir), true);
    assert.equal(sessionB.record.agentDir && samePathForTest(sessionB.record.agentDir, layout.nativeAgentDir), true,
      "both public native children use the same ordinary per-leg shared native agent root");
    for (const session of sessions) {
      assert.equal(session.record.tty, true, `${session.label} is a real Pi TTY process`);
      assert.equal(session.record.columns, 84, `${session.label} receives the actual 84-column pane geometry`);
      assert.equal(session.record.rows, 49, `${session.label} receives the actual 49-row pane geometry`);
      assert.ok(session.record.sessionFile && isAbsoluteNativePath(session.record.sessionFile),
        `${session.label} reports its public absolute planned native session path`);
      const sessionRel = relative(layout.nativeAgentDir, session.record.sessionFile!);
      assert.ok(sessionRel !== ".." && !sessionRel.startsWith(`..${sep}`) && !isAbsoluteNativePath(sessionRel),
        `${session.label} planned conversation path remains inside the per-leg shared native root`);
    }
    const providerEvents = await driver.waitForProvider((records) => records.some((record) => record.event === "provider_registered"),
      "existing offline public faux-provider fixture registration");
    assert.ok(providerEvents.some((record) => record.event === "provider_registered"),
      "the existing public native provider fixture loaded without private SDK construction");
    assert.equal(providerEvents.some((record) => record.event === "model_request"), false,
      "the acceptance case made no external/model request");
    assertCredentialFreeNativeRecords(driver.records());

    // The preload's bounded native-child markers prove the production bootstrap
    // restore ran, consumed its sidecar, and kept the exact caller env/values.
    const nativePreloads = driver.ptyRecords().filter((record) => record.type === "native_preload");
    assert.equal(nativePreloads.length, 2, "exactly the two owned native children loaded the restored preload");
    for (const session of sessions) {
      assertNativeRestoration(driver.ptyRecords(), session.record.pid!);
      assert.ok(nativePreloads.some((record) => record.pid === session.record.pid),
        "each native-child preload marker is cross-bound to an actual native session PID");
    }
    await driver.assertBeforeQuitModes();

    // Prebind both exact child PIDs while their actual Main-owned public PTYs
    // are still live. Each retained PowerShell script Process handle is held
    // from READY through the exited result; no post-exit PID lookup is allowed.
    const childPtyRecords = driver.ptyRecords();
    const readyWitnesses = new Map<number, string>();
    for (const session of sessions) {
      const starts = childPtyRecords.filter((record) => record.type === "pty_spawn"
        && record.pid === session.record.pid && record.cwd && samePathForTest(record.cwd, session.workspace));
      assert.equal(starts.length, 1, `${session.label} session_start PID/cwd is cross-bound to its actual public node-pty spawn`);
      assert.equal(starts[0]!.conptyDll, true,
        `${session.label} original inner public spawn journal records the bundled-ConPTY option request before any behavior comparison`);
      assert.equal(childPtyRecords.some((record) => record.type === "pty_exit" && record.pid === session.record.pid), false,
        `${session.label} has no exit before intentional confirmed Quit`);
      // No observer is created after the leg is cancelled.
      driver.deadline.assertOpen("exit observer creation");
      const observer = new WindowsOwnedExitObserver({
        runtime: { powershell: runtime.powershell },
        root: layout.exitObserverRoot,
        rootIdentity: exitObserverIdentity,
        home: layout.home,
        temporary: layout.temporary,
        nativePid: session.record.pid!,
      });
      observers.push(observer);
      const ready = await driver.deadline.guard("exit observer READY", observer.waitUntilReady());
      assert.equal(ready.state, "READY", `${session.label} retained exact process observer published READY before Quit`);
      assert.equal(ready.requestNonce, observer.nonce);
      assert.equal(ready.observerPid, observer.child.pid, "READY is bound to the same public powershell.exe process handle");
      assert.equal(ready.nativePid, session.record.pid, "READY is bound to the exact public native PTY PID");
      assert.ok(BigInt(ready.nativeCreationTimeUtcTicks) > 0n,
        "READY carries the exact nonempty .NET process creation ticks as a decimal string");
      readyWitnesses.set(session.record.pid!, ready.nativeCreationTimeUtcTicks);
      assertCreatedDirectoryIdentity(layout.exitObserverRoot);
      assert.ok(sameFileIdentity(identityOfRealDirectory(layout.exitObserverRoot), exitObserverIdentity),
        "caller-owned observer root BigInt identity remains unchanged at READY");
    }

    await driver.confirmQuit();
    const shutdownRecords = await driver.waitForNative((records) => sessions.every((session) =>
      records.some((record) => isSessionShutdownFor(record, session))),
    "both public Pi session_shutdown events report the actual quit reason");
    for (const session of sessions) {
      assert.ok(shutdownRecords.some((record) => isSessionShutdownFor(record, session)),
        `${session.label} public session_shutdown identifies its exact native session and quit reason`);
    }
    const exitWitnesses = await Promise.all(observers.map((observer) => driver.deadline.guard("exit observer result", observer.waitForExitedResult())));
    await Promise.all(observers.map((observer) => driver.deadline.guard("exit observer close", observer.waitForObserverProcessClose())));
    for (const observer of observers) observer.assertExitedSuccessfully();
    for (const witness of exitWitnesses) {
      assert.equal(witness.nativeCreationTimeUtcTicks, readyWitnesses.get(witness.nativePid),
        "same retained Process handle reports identical exact creation ticks in READY and exited result");
      assert.equal(witness.state, "exited");
      assert.equal(witness.exitCode, 0);
    }
    const exits = await driver.waitForPty((records) => sessions.every((session) => records.some((record) =>
      record.type === "pty_exit" && record.pid === session.record.pid)),
    "both actual manager-owned native IPty handles report public onExit");
    for (const session of sessions) {
      // #764: node-pty's Windows `exit` event can fire from the conout socket
      // close before its native exit callback sets the code, so the event may
      // carry no exit code at all. Maintainer-approved contract: the exact-pid
      // onExit record and its absence of a signal stay required, a reported code
      // must still be zero, and an omitted code is a diagnostic — the exit code
      // itself is proven zero by the OS-level observer witness asserted above.
      assertWindowsPtyExitRecord({
        exit: exits.find((record) => record.type === "pty_exit" && record.pid === session.record.pid),
        label: session.label,
        diagnostic: (message) => {
          t.diagnostic(message);
        },
      });
    }
    const outerExit = await driver.waitForNormalExit();
    assert.equal(outerExit.exitCode, 0, "real source launcher outer PTY exited zero");
    assert.ok(!outerExit.signal, "real source launcher outer PTY exited without a signal");
    assert.equal(driver.forcedCleanup, false, "successful Quit required no force cleanup");
    assert.equal(driver.ptyRecords().some((record) => record.type === "pty_force_attempt"), false,
      "the launcher made no forced native public PTY kill attempt");
    assert.equal(lstatSync(driver.forceJournal).size, 0, "the parent made no forced outer PTY kill attempt");
    assert.equal(driver.ptyRecords().filter((record) => record.type === "pty_exit").length, 2,
      "only the two positively owned native PTY handles exited during graceful shutdown");
    assert.equal(driver.records().filter((record) => record.type === "session_shutdown").length, 2,
      "only the two owned native sessions emitted shutdown during the acceptance case");
    assert.equal((await driver.providerRecords()).some((record) => record.event === "model_request"), false,
      "offline fixture remained idle; no model/external AI request was issued");

    // The actual launcher process (which is the compiled Main's own process)
    // returned zero with no force and no unresolved/unexited owned handle.
    const summary = await driver.waitForLauncherSummary();
    assertLauncherSummary(summary);
    assertLauncherRestoration(driver.ptyRecords());

    // The real launcher built and installed into its own retained stage only;
    // the fresh complete source fixture stays a source fixture.
    const stageEvidence = assertLauncherStageEvidence(runtime, layout);
    assertSourceFixtureUnchanged(runtime);
    const moduleRecord = driver.ptyRecords().find((record) => record.type === "pty_module");
    assert.equal(moduleRecord?.parent, realpathSync(join(stageEvidence.stage, "dist", "src", "session-host", "instances.js")),
      "the observed public spawn anchor is the staged production instances.js");
    const observedModule = typeof moduleRecord?.modulePath === "string" ? moduleRecord.modulePath : undefined;
    assert.ok(observedModule !== undefined
      && observedModule.toLocaleLowerCase("en-US").startsWith(stageEvidence.ptyModulePath.toLocaleLowerCase("en-US")),
    "the staged production module resolved the exact installed public @lydell/node-pty under the retained stage");
    assert.ok(sameFileIdentity(identityOfRealDirectory(layout.root), rootIdentity),
      "the successful leg retains the exact caller-owned witness tree identity");
    completed = true;
  });
}

function samePathForTest(left: string, right: string): boolean {
  return left.toLocaleLowerCase("en-US") === right.toLocaleLowerCase("en-US");
}

function isAbsoluteNativePath(path: string): boolean {
  return process.platform === "win32" ? /^[A-Za-z]:[\\/]|^\\\\/.test(path) : isAbsolute(path);
}
