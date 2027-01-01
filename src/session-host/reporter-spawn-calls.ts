/**
 * The reporter's outgoing SessionSpawn requests: which inputs this host
 * admits, the staged prompt of each, and what every ending truthfully claims.
 *
 * Before the write an ending is a definite `failed`. Once the host may have
 * seen the frame it is `unknown`: the host may be reading the prompt or may
 * have created the child, so the staged file stays in the process-wide custody
 * the reporter passes in. Requests are never replayed.
 */

import { randomUUID } from "node:crypto";
import { stageSessionHostPayload, type StagedSessionHostPayload } from "./payload";
import {
  SESSION_SPAWN_CLONE_WORKSPACE_MODE,
  SESSION_SPAWN_CREATE_WORKSPACE_MODE,
  SESSION_SPAWN_ROUTING_MODE,
  encodeFrame,
  parseSpawnRequest,
  requiresRoutedSessionSpawn,
  sessionSpawnOutcomeKind,
  type SessionHostBootstrap,
  type SessionHostSpawnAck,
  type SessionSpawnInput,
  type SessionSpawnOutcome,
} from "./protocol";
import {
  ReporterCallLedger,
  reporterResolver,
  sameReporterLink,
  type ReporterCall,
  type ReporterLink,
  type ReporterOutbound,
} from "./reporter-calls";
import { parseWorkspaceCreation } from "./workspace-creation";

const MAX_CONCURRENT_SPAWN_REQUESTS = 2;
const DEFAULT_SESSION_SPAWN_TIMEOUT_MS = 65_000;
/**
 * Caller wait for one explicit clone request (issue #857): above the broker's
 * 375000ms clone deadline, so the broker's own bounded answer arrives first.
 */
const DEFAULT_SESSION_SPAWN_CLONE_TIMEOUT_MS = 390_000;

/** Staged prompts that outlive this reporter incarnation until their fate is definite. */
export interface SpawnPayloadCustody {
  retain(requestId: string, discard: () => void): void;
  release(requestId: string): void;
}

export interface ReporterSpawnTimeouts {
  readonly spawnTimeoutMs?: number;
  readonly cloneSpawnTimeoutMs?: number;
}

interface SpawnOperation {
  readonly resolve: (outcome: SessionSpawnOutcome) => void;
  /** Identity-checked ownership of the staged prompt until the host consumes it. */
  readonly discard: () => void;
  /** True only for an explicit clone request: the one request a `cloneFailure` reason may answer. */
  readonly clone: boolean;
}

export class ReporterSpawnCalls {
  /** What this host advertised. The published capability and admission both use exactly this. */
  readonly routing: boolean;
  readonly createsWorkspace: boolean;
  readonly clonesWorkspace: boolean;
  readonly #bootstrap: SessionHostBootstrap;
  readonly #outbound: ReporterOutbound;
  readonly #custody: SpawnPayloadCustody;
  readonly #timeouts: ReporterSpawnTimeouts;
  readonly #calls = new ReporterCallLedger<SpawnOperation>(MAX_CONCURRENT_SPAWN_REQUESTS);

  constructor(
    bootstrap: SessionHostBootstrap,
    outbound: ReporterOutbound,
    custody: SpawnPayloadCustody,
    timeouts: ReporterSpawnTimeouts,
  ) {
    this.#bootstrap = bootstrap;
    this.#outbound = outbound;
    this.#custody = custody;
    this.#timeouts = timeouts;
    this.routing = bootstrap.spawnRouting === SESSION_SPAWN_ROUTING_MODE;
    this.createsWorkspace = this.routing && bootstrap.spawnCreateWorkspace === SESSION_SPAWN_CREATE_WORKSPACE_MODE;
    this.clonesWorkspace = this.createsWorkspace
      && bootstrap.spawnCloneWorkspace === SESSION_SPAWN_CLONE_WORKSPACE_MODE;
  }

  spawn(input: SessionSpawnInput, signal?: AbortSignal): Promise<SessionSpawnOutcome> {
    if (signal?.aborted || !this.#outbound.ready()) {
      return Promise.resolve("failed"); // Definitely not sent: no child was requested.
    }
    if (this.#calls.full()) return Promise.resolve("failed");
    const payloadDir = this.#bootstrap.payloadDir;
    if (typeof payloadDir !== "string" || payloadDir.length === 0) {
      // No host-owned payload namespace: withhold long-prompt delivery rather
      // than falling back to an inline (bounded) prompt frame.
      return Promise.resolve("failed");
    }

    let fields: SessionSpawnInput;
    try {
      const { workspace, title, prompt, host, kind, createWorkspace } = input;
      fields = { workspace, title, prompt, host, kind, createWorkspace: parseWorkspaceCreation(createWorkspace) };
    } catch {
      return Promise.resolve("failed");
    }
    if (typeof fields.prompt !== "string" || fields.prompt.length === 0 || fields.prompt.includes("\0")) {
      return Promise.resolve("failed");
    }
    const creation = fields.createWorkspace;
    const clone = typeof creation === "object";
    const routed = requiresRoutedSessionSpawn(fields);
    if ((routed && !this.routing) || (creation && !this.createsWorkspace) || (clone && !this.clonesWorkspace)) {
      return Promise.resolve("failed");
    }
    let staged: StagedSessionHostPayload;
    try {
      // JSON preserves the exact JavaScript text (including lone surrogates)
      // that a raw UTF-8 encoding would replace.
      staged = stageSessionHostPayload(payloadDir, JSON.stringify(fields.prompt));
    } catch {
      return Promise.resolve("failed"); // Nothing reached the wire.
    }
    const requestId = randomUUID();
    const requestCandidate: unknown = {
      version: 1,
      type: routed ? "spawn_routed_request" : "spawn_request",
      instanceId: this.#bootstrap.instanceId,
      generation: this.#bootstrap.generation,
      token: this.#bootstrap.token,
      requestId,
      workspace: fields.workspace,
      title: fields.title,
      payload: staged.descriptor,
      ...(fields.host === undefined ? {} : { host: fields.host }),
      ...(fields.kind === undefined ? {} : { kind: fields.kind }),
      ...(creation === undefined ? {} : { createWorkspace: creation }),
    };
    const validated = parseSpawnRequest(requestCandidate);
    if (!validated) {
      staged.discard(); // Definitely not sent.
      return Promise.resolve("failed");
    }
    let frame: string;
    try {
      frame = encodeFrame(validated);
    } catch {
      staged.discard(); // Transport bounds reject before sending.
      return Promise.resolve("failed");
    }
    const link = this.#outbound.link();
    if (!link) {
      staged.discard(); // The caller's own input closed the connection while it was read.
      return Promise.resolve("failed");
    }

    return new Promise<SessionSpawnOutcome>((resolve) => {
      this.#custody.retain(requestId, staged.discard);
      const call = this.#calls.open(requestId, link, { resolve: reporterResolver(resolve), discard: staged.discard, clone }, {
        timeoutMs: clone
          ? this.#timeouts.cloneSpawnTimeoutMs ?? DEFAULT_SESSION_SPAWN_CLONE_TIMEOUT_MS
          : this.#timeouts.spawnTimeoutMs ?? DEFAULT_SESSION_SPAWN_TIMEOUT_MS,
        ...(signal ? { signal } : {}),
        expired: (expired) => this.#settle(expired, "unknown"),
        aborted: (aborted) => this.#settle(aborted, "unknown"),
      });
      if (signal?.aborted || !this.#outbound.live(link)) {
        this.#settle(call, "failed"); // Still before the write: the broker cannot have seen it.
        return;
      }
      // Once the write is accepted, cancellation/disconnect is unknown: the
      // host may already be reading or have created the child. The broker owns
      // successful payload consumption; an unread staged file stays until that
      // host-owned namespace is released. A synchronous write refusal accepted
      // nothing, so its still-owned file is discarded while the launch outcome
      // stays conservatively unknown.
      if (!this.#outbound.write(frame)) {
        this.#discardPayload(call);
        this.#settle(call, "unknown");
      }
    });
  }

  /** Applies one host acknowledgement. False is a protocol violation: the caller closes the connection. */
  accept(link: ReporterLink, ack: SessionHostSpawnAck): boolean {
    if (ack.instanceId !== this.#bootstrap.instanceId || ack.generation !== this.#bootstrap.generation) return false;
    const call = this.#calls.answeredBy(ack.requestId);
    if (call === "settled") return true; // Late result after timeout/cancellation.
    if (call === "unknown" || !sameReporterLink(call.link, link)) return false;
    // A confirmed launch may carry the started child's public address; a
    // definite failure of a clone request (only) may carry its fixed reason. A
    // reason on any other request is dropped, never the failure itself.
    this.#settle(call, ack.address !== undefined
      ? Object.freeze({ outcome: "started" as const, address: Object.freeze({ ...ack.address }) })
      : ack.cloneFailure !== undefined && call.operation.clone
        ? Object.freeze({ outcome: "failed" as const, cloneFailure: ack.cloneFailure })
        : ack.outcome);
    return true;
  }

  /** A sent request whose connection is gone may still have launched: unknown, with its prompt retained. */
  disconnected(socket: object, generation?: number): void {
    for (const call of this.#calls.writtenOn(socket, generation)) this.#settle(call, "unknown");
  }

  #settle(call: ReporterCall<SpawnOperation>, outcome: SessionSpawnOutcome): void {
    // A definite answer settles payload transfer (a started host already
    // consumed the file). An unknown send keeps its inode-checked ownership
    // through reconnect/reload until terminal shutdown or process exit.
    if (!this.#calls.close(call, () => {
      if (sessionSpawnOutcomeKind(outcome) !== "unknown") this.#discardPayload(call);
    })) return;
    call.operation.resolve(outcome);
  }

  #discardPayload(call: ReporterCall<SpawnOperation>): void {
    call.operation.discard();
    this.#custody.release(call.requestId);
  }
}
