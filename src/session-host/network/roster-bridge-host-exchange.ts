/**
 * The seam between one roster channel binding and an optional exchange that
 * rides its channel. Types only.
 *
 * The binding owns the handshake, the grant, the subscription and its run, the
 * send slot, and the fairness between frame families. An exchange owns its own
 * requests and answers, and reaches the binding through nothing but these two
 * capabilities.
 */

/** Live facts about the channel an exchange rides, asked again every time. */
export interface RosterExchangeAuthority {
  /** Not finished and not fenced. */
  bindingLive(): boolean;
  /** Binding live and granted, re-proved after the injected authorizer callout. */
  bindingAuthorized(): boolean;
  /** This is the exact run of the live subscription; no authorizer callout. */
  runCurrent(hostRunId: string): boolean;
  /** Live run and binding grant, with the run re-proved after the callout. */
  runAuthorized(hostRunId: string): boolean;
  /** The current run, only once its first complete snapshot was published. */
  publishedRun(): string | null;
}

/** The channel's ONE send slot, shared by the roster and every exchange. */
export interface RosterExchangeSlot {
  busy(): boolean;
  /**
   * Take the free slot for one frame. When the write settles the slot is freed
   * first, then `settled` decides whether the channel's work resumes or the
   * channel is closed because the frames behind a lost one have no meaning.
   */
  send(bytes: Buffer, settled: (written: boolean) => "resume" | "abort-channel"): void;
  /** New work is waiting. May serve it before returning. */
  wake(): void;
}
