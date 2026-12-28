import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { activate } from "../src/index";
import { ExecutionToolManager } from "../src/execution/tool";
import { SessionStateStore } from "../src/session-state";
import {
  createSessionRuntime,
  indexTestConfig,
  testActivation,
  trigger,
} from "./entrypoint-harness";

test("#1415 session_shutdown persists and detaches after execution shutdown fails", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-review-1415-session-shutdown-"));
  const configPath = join(dir, "review-gate.json");
  const sessionFile = join(dir, "session.jsonl");
  const sessionId = "1415-session-shutdown";
  const failure = new Error("injected #1415 session shutdown save failure");
  const originalShutdown = ExecutionToolManager.prototype.shutdown;
  const originalDetach = ExecutionToolManager.prototype.detach;
  const originalSave = SessionStateStore.prototype.save;
  const originalDrain = SessionStateStore.prototype.drain;
  let session: ReturnType<typeof createSessionRuntime> | undefined;
  let persists = 0;
  let drains = 0;
  let detaches = 0;
  try {
    await writeFile(configPath, JSON.stringify({
      ...indexTestConfig,
      review: { activeReviewers: [] },
    }), "utf8");
    await writeFile(sessionFile, "", "utf8");
    process.env.PI_REVIEW_GATE_CONFIG = configPath;
    delete process.env.PI_REVIEW_GATE_DISABLED;
    const runtime = createSessionRuntime(sessionId, sessionFile, dir);
    session = runtime;
    await activate(runtime.pi, testActivation(sessionId));
    await trigger(runtime.hooks, "session_start", { type: "session_start", reason: "startup" }, runtime.ctx);

    // The controller suites prove that a rejected save rejects controller
    // shutdown. This lifecycle seam injects that rejection at the manager
    // boundary and checks the remaining session_shutdown cleanup contract.
    ExecutionToolManager.prototype.shutdown = async function (): Promise<void> {
      throw failure;
    };
    ExecutionToolManager.prototype.detach = async function (this: ExecutionToolManager): Promise<void> {
      detaches += 1;
      await originalDetach.call(this);
    };
    SessionStateStore.prototype.save = async function (
      this: SessionStateStore,
      ...args: Parameters<SessionStateStore["save"]>
    ): Promise<boolean> {
      persists += 1;
      return originalSave.apply(this, args);
    };
    SessionStateStore.prototype.drain = async function (this: SessionStateStore): Promise<void> {
      drains += 1;
      await originalDrain.call(this);
    };

    await assert.rejects(
      () => trigger(runtime.hooks, "session_shutdown", { type: "session_shutdown", reason: "quit" }, runtime.ctx),
      /injected #1415 session shutdown save failure/,
    );
    assert.ok(persists > 0, "session persistence must still be attempted");
    assert.ok(drains > 0, "the session persistence tail must still drain");
    assert.ok(detaches > 0, "execution tools must still detach before the failure is reported");
  } finally {
    ExecutionToolManager.prototype.shutdown = originalShutdown;
    ExecutionToolManager.prototype.detach = originalDetach;
    SessionStateStore.prototype.save = originalSave;
    SessionStateStore.prototype.drain = originalDrain;
    if (session) {
      await trigger(session.hooks, "session_shutdown", { type: "session_shutdown", reason: "quit" }, session.ctx)
        .catch(() => undefined);
    }
    await rm(dir, { recursive: true, force: true });
  }
});
