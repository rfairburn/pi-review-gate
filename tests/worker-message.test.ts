import assert from "node:assert/strict";
import test from "node:test";
import type { ExecutorRequest } from "../src/execution/types";
import {
  WORKER_MESSAGE_DESCRIPTION,
  WORKER_MESSAGE_SCHEMA,
  WORKER_MESSAGE_SUBMITTED,
  WORKER_MESSAGE_TOOL_NAME,
  parseWorkerMessage,
  type WorkerMessageChannel,
} from "../src/execution/worker-message";

test("worker message contract is parent-scoped, nonblocking, and has no routing fields", () => {
  assert.equal(WORKER_MESSAGE_TOOL_NAME, "SubtasksSend");
  assert.equal(WORKER_MESSAGE_SCHEMA.type, "object");
  assert.equal(WORKER_MESSAGE_SCHEMA.additionalProperties, false);
  assert.deepEqual(WORKER_MESSAGE_SCHEMA.required, ["message"]);
  assert.deepEqual(Object.keys(WORKER_MESSAGE_SCHEMA.properties), ["message"]);
  assert.equal(WORKER_MESSAGE_SCHEMA.properties.message.type, "string");
  assert.equal(WORKER_MESSAGE_SCHEMA.properties.message.minLength, 1);
  assert.equal("maxLength" in WORKER_MESSAGE_SCHEMA.properties.message, false);
  assert.match(WORKER_MESSAGE_DESCRIPTION, /own parent/);
  assert.match(WORKER_MESSAGE_DESCRIPTION, /non-blocking|without blocking/);
  assert.match(WORKER_MESSAGE_SUBMITTED, /submitted/);
  assert.match(WORKER_MESSAGE_SUBMITTED, /not guaranteed/);

  const channel: WorkerMessageChannel = {
    send(_message: string): void {},
    unavailable(_reason: string): void {},
  };
  const request: Pick<ExecutorRequest, "workerMessages"> = { workerMessages: channel };
  assert.equal(request.workerMessages, channel);
});

test("parseWorkerMessage preserves text at 8 KiB and rejects one additional UTF-8 byte", () => {
  const message = `  ${"é".repeat(4094)}\n `;
  assert.equal(Buffer.byteLength(message), 8192);
  assert.equal(parseWorkerMessage({ message }), message);
  assert.throws(() => parseWorkerMessage({ message: message + "x" }), /8192 UTF-8 bytes\. Shorten it/);
});

test("parseWorkerMessage rejects target, category, recipient, and other extra fields", () => {
  const inputs: unknown[] = [
    { message: "hello", target: "task-1" },
    { message: "hello", category: "logging" },
    { message: "hello", recipient: "parent" },
    { message: "hello", extra: true },
    { message: "hello", target: undefined },
  ];
  for (const input of inputs) {
    assert.throws(() => parseWorkerMessage(input), /only the message field is accepted/);
  }
});

test("parseWorkerMessage rejects invalid shapes and blank or non-string messages", () => {
  const inputs: unknown[] = [
    undefined,
    null,
    true,
    7,
    "hello",
    [],
    {},
    { message: "" },
    { message: " \t\n" },
    { message: 42 },
    { message: null },
  ];
  for (const input of inputs) {
    assert.throws(() => parseWorkerMessage(input), /SubtasksSend input is invalid/);
  }
});
