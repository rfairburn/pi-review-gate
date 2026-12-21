import { createHash } from "node:crypto";
import type { ManagedNativeEvent } from "../execution/wake-delivery";
import type { NativeMcpLaneRunScope } from "./instances";
import { formatManagedPrompt, isManagedPrompt } from "./native-managed-prompt";
import type { NativeReviewRequest } from "./native-review-hook-protocol";

// Lives only for a managed run with an automatic review lane. Receipt state
// belongs to the exact owner, never to a reusable row or conversation name.
const receipts = new WeakMap<NativeMcpLaneRunScope, ManagedReviewContinuations>();

interface Receipt {
  taskId: string;
  digest: string;
  admitted: boolean;
  turn?: string;
}

function digest(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

/** Count terminal notifications separately from active tasks. A completed task
 * can already be absent from the census while its parent still owes a turn.
 * These receipts never cause a send, retry a callback or affect the sidebar. */
export class ManagedReviewContinuations {
  private readonly outstanding = new Set<Receipt>();
  private generation = 0;

  static attach(run: NativeMcpLaneRunScope): void {
    receipts.set(run, new ManagedReviewContinuations());
  }

  static forRun(run: NativeMcpLaneRunScope): ManagedReviewContinuations | undefined {
    return receipts.get(run);
  }

  get pending(): number { return this.outstanding.size; }
  get tasks(): readonly string[] { return [...new Set([...this.outstanding].map(receipt => receipt.taskId))]; }
  get revision(): number { return this.generation; }

  expect(event: ManagedNativeEvent) {
    if (event.customType !== "pi-review-subtask-event" || (event.kind !== "completion" && event.kind !== "failure")) return;
    const receipt: Receipt = { taskId: event.taskId, digest: digest(formatManagedPrompt(event.content)), admitted: false };
    this.outstanding.add(receipt);
    this.generation++;
    let uncertain = false;
    return {
      uncertain: () => { uncertain = true; },
      // Codex's queue can identify the exact turn even without a prompt hook.
      placed: (turn: string) => { receipt.admitted = true; receipt.turn = turn; },
      // The transport supplies its own failure notice. Don't manufacture a
      // pending model turn on a route that could not arrange one.
      failed: () => { if (!uncertain && !receipt.admitted) this.outstanding.delete(receipt); },
    };
  }

  // A provider may steer without a prompt hook. A subsequent successful
  // inspection of this result gives the model another route to process it.
  // Snapshot before dispatch: an earlier inspection cannot collect a later wake.
  inspecting(taskId: unknown): () => void {
    const matching = [...this.outstanding].filter(receipt => receipt.taskId === taskId);
    return () => {
      for (const receipt of matching) {
        receipt.admitted = true;
        receipt.turn = this.currentTurn;
      }
    };
  }

  private currentTurn?: string;

  observe(request: NativeReviewRequest): void {
    const turn = request.backend === "claude" ? request.promptId : request.turnId;
    if (request.event === "UserPromptSubmit") {
      this.currentTurn = turn;
      if (!this.outstanding.size || !request.prompt || !isManagedPrompt(request.prompt)) return;
      const key = digest(request.prompt);
      for (const receipt of this.outstanding) {
        if (receipt.admitted || receipt.digest !== key) continue;
        receipt.admitted = true;
        receipt.turn = turn;
        break;
      }
      return;
    }
    if (this.currentTurn === turn) this.currentTurn = undefined;
    for (const receipt of this.outstanding) {
      if (receipt.admitted && (receipt.turn === undefined || receipt.turn === turn)) this.outstanding.delete(receipt);
    }
  }
}
