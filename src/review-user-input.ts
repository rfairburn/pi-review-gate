/** One automatic assessment. Adapters report confirmed, owned user input,
 * whether queued or sent immediately. Never cancel the provider or delivery. */
export class AutomaticReviewInput {
  private closed = false;
  private pending = false;

  constructor(private readonly interrupt: () => void) {}

  get interrupted(): boolean { return this.pending; }

  userMessage(): void {
    if (this.closed || this.pending) return;
    this.pending = true;
    this.interrupt();
  }

  /** Close synchronously at verdict recording, before feedback awaits. */
  close(): void { this.closed = true; }
}
