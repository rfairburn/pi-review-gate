import { closeSync } from "node:fs";

function throwFailures(path: string, failures: unknown[]): void {
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) {
    throw new AggregateError(failures, `fixture operation and finalization failed: ${path}`, { cause: failures[0] });
  }
}

/** A path receipt proves ownership, but it cannot prove that a handle closed. */
export class FixtureHandles {
  private closeFailure?: string;

  reportUnconfirmedSettlement(reason: string): void {
    this.closeFailure ??= reason;
  }

  assertClosed(): void {
    if (this.closeFailure) throw new Error(this.closeFailure);
  }

  async useHandle(path: string, handle: { close(): Promise<void> }, body: () => Promise<void>): Promise<void> {
    const failures: unknown[] = [];
    try { await body(); } catch (error) { failures.push(error); }
    try { await handle.close(); } catch (error) {
      this.reportUnconfirmedSettlement(`fixture close unconfirmed: ${path}: ${String(error)}`);
      failures.push(error);
    }
    throwFailures(path, failures);
  }
}

/** Restore through the same descriptor before closing, even on a failed body. */
export function withFixtureDescriptor(
  path: string,
  fd: number,
  owner: { reportUnconfirmedSettlement(reason: string): void } | undefined,
  body: () => void,
  restore?: () => void,
): void {
  const failures: unknown[] = [];
  try { body(); } catch (error) { failures.push(error); }
  try { restore?.(); } catch (error) { failures.push(error); }
  try { closeSync(fd); } catch (error) {
    owner?.reportUnconfirmedSettlement(`fixture close unconfirmed: ${path}: ${String(error)}`);
    failures.push(error);
  }
  throwFailures(path, failures);
}
