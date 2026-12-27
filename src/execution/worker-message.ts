/**
 * Shared, adapter-neutral contract for a worker's optional plain-text message
 * channel (#1312). The caller binds the channel to the worker's own parent;
 * this module does not provide delivery, targeting, retries, or lifecycle state.
 */
import { isRecord } from "../record-guard";

export interface WorkerMessageChannel {
  /** Submit one non-blocking, best-effort message to the bound parent. */
  send(message: string): void;
  /** Report an unavailable channel with a factual reason, without failing the worker. */
  unavailable(reason: string): void;
}

export const WORKER_MESSAGE_TOOL_NAME = "SubtasksSend";
const WORKER_MESSAGE_MAX_BYTES = 8 * 1024;

export const WORKER_MESSAGE_DESCRIPTION =
  "Submit one plain-text message (up to 8 KiB of UTF-8) to your own parent without blocking or interrupting this worker. Each call makes one best-effort submission; the parent decides whether to relay it. Delivery and reading by the parent are not guaranteed. Only the message field is accepted; no recipient or category is supported.";

export const WORKER_MESSAGE_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["message"],
  properties: {
    message: {
      type: "string",
      minLength: 1,
      pattern: "\\S",
      description: "Nonblank plain text for this worker's own parent, at most 8 KiB of UTF-8.",
    },
  },
} as const satisfies Record<string, unknown>;

export const WORKER_MESSAGE_SUBMITTED =
  "Message submitted to the parent channel without blocking or interrupting this worker; delivery and reading by the parent are not guaranteed.";

/** Validate the complete model-facing input without rewriting the supplied text. */
export function parseWorkerMessage(input: unknown): string {
  if (!isRecord(input)) {
    throw new Error("SubtasksSend input is invalid: expected an object with only a nonblank message string.");
  }
  const keys = Object.keys(input);
  if (keys.length !== 1 || keys[0] !== "message") {
    throw new Error("SubtasksSend input is invalid: only the message field is accepted.");
  }
  const message = input.message;
  if (typeof message !== "string") {
    throw new Error("SubtasksSend input is invalid: message must be a string.");
  }
  if (message.trim() === "") {
    throw new Error("SubtasksSend input is invalid: message must not be blank.");
  }
  if (Buffer.byteLength(message, "utf8") > WORKER_MESSAGE_MAX_BYTES) {
    throw new Error(`SubtasksSend input is invalid: message must be at most ${WORKER_MESSAGE_MAX_BYTES} UTF-8 bytes. Shorten it and send again.`);
  }
  return message;
}
