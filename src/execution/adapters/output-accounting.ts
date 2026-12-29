import type { ProcessRunResult } from "../../adapters/process";
import type { BoundedTextAccumulator } from "../../jsonl";

type CapturedText = Pick<BoundedTextAccumulator, "value" | "bytes" | "truncated">;
type OutputAccounting = Pick<ProcessRunResult,
  | "stdout"
  | "stderr"
  | "stdoutTruncated"
  | "stderrTruncated"
  | "stdoutBytes"
  | "stderrBytes"
  | "streamEvents"
  | "toolCalls"
  | "toolResultBytes"
  | "compactions"
>;

/** Build the shared captured-output accounting fields without lifecycle state. */
export function capturedOutputAccounting(stdout: CapturedText, stderr: CapturedText): OutputAccounting {
  const retainedStdout = stdout.value;
  return {
    stdout: retainedStdout,
    stderr: stderr.value,
    stdoutTruncated: stdout.truncated,
    stderrTruncated: stderr.truncated,
    stdoutBytes: stdout.bytes,
    stderrBytes: stderr.bytes,
    streamEvents: retainedStdout.split("\n").filter(Boolean).length,
    toolCalls: 0,
    toolResultBytes: 0,
    compactions: 0,
  };
}
