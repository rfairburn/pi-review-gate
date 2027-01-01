/**
 * The reporter's outgoing read-only SessionHosts inspections.
 *
 * Every ending but one complete validated snapshot is `unavailable` with its
 * reason, which is never a claim that no hosts exist. Nothing here connects,
 * reconnects, launches or retries, and a partial listing is never reported.
 */

import { randomUUID } from "node:crypto";
import {
  SESSION_HOSTS_DISCOVERY_MODE,
  SESSION_SPAWN_ROUTING_MODE,
  SessionHostsResultAssembler,
  encodeFrame,
  parseHostsRequest,
  type SessionHostBootstrap,
  type SessionHostHostsResult,
  type SessionHostsInspection,
  type SessionHostsUnavailableReason,
} from "./protocol";
import {
  ReporterCallLedger,
  reporterResolver,
  sameReporterLink,
  tokenMatches,
  type ReporterCall,
  type ReporterLink,
  type ReporterOutbound,
} from "./reporter-calls";

const MAX_CONCURRENT_HOSTS_REQUESTS = 2;
/** Caller deadline for one read-only discovery answer; above the broker's own deadline. */
const DEFAULT_SESSION_HOSTS_TIMEOUT_MS = 10_000;

interface HostsOperation {
  readonly assembler: SessionHostsResultAssembler;
  readonly resolve: (inspection: SessionHostsInspection) => void;
}

function unavailable(reason: SessionHostsUnavailableReason): SessionHostsInspection {
  return Object.freeze({ outcome: "unavailable", reason });
}

export class ReporterHostsCalls {
  /** True only when this host advertised discovery together with routed spawns. */
  readonly offered: boolean;
  readonly #bootstrap: SessionHostBootstrap;
  readonly #outbound: ReporterOutbound;
  readonly #timeoutMs: () => number | undefined;
  readonly #calls = new ReporterCallLedger<HostsOperation>(MAX_CONCURRENT_HOSTS_REQUESTS);

  constructor(bootstrap: SessionHostBootstrap, outbound: ReporterOutbound, timeoutMs: () => number | undefined = () => undefined) {
    this.#bootstrap = bootstrap;
    this.#outbound = outbound;
    this.#timeoutMs = timeoutMs;
    this.offered = bootstrap.sessionHosts === SESSION_HOSTS_DISCOVERY_MODE
      && bootstrap.spawnRouting === SESSION_SPAWN_ROUTING_MODE;
  }

  inspect(signal?: AbortSignal): Promise<SessionHostsInspection> {
    if (signal?.aborted) return Promise.resolve(unavailable("cancelled"));
    if (!this.offered) return Promise.resolve(unavailable("host-unavailable"));
    if (!this.#outbound.ready()) return Promise.resolve(unavailable("not-connected"));
    if (this.#calls.full()) return Promise.resolve(unavailable("busy"));
    const requestId = randomUUID();
    const request = parseHostsRequest({
      version: 1,
      type: "hosts_request",
      instanceId: this.#bootstrap.instanceId,
      generation: this.#bootstrap.generation,
      token: this.#bootstrap.token,
      requestId,
    });
    if (!request) return Promise.resolve(unavailable("protocol"));
    let frame: string;
    try {
      frame = encodeFrame(request);
    } catch {
      return Promise.resolve(unavailable("protocol"));
    }
    const link = this.#outbound.link();
    if (!link) return Promise.resolve(unavailable("not-connected"));
    return new Promise<SessionHostsInspection>((resolve) => {
      const call = this.#calls.open(requestId, link, { assembler: new SessionHostsResultAssembler(requestId), resolve: reporterResolver(resolve) }, {
        timeoutMs: this.#timeoutMs() ?? DEFAULT_SESSION_HOSTS_TIMEOUT_MS,
        ...(signal ? { signal } : {}),
        expired: (expired) => this.#settle(expired, unavailable("timeout")),
        aborted: (aborted) => this.#settle(aborted, unavailable("cancelled")),
      });
      if (signal?.aborted) this.#settle(call, unavailable("cancelled"));
      else if (!this.#outbound.live(link)) this.#settle(call, unavailable("not-connected"));
      else if (!this.#outbound.write(frame)) this.#settle(call, unavailable("disconnected"));
    });
  }

  /** Applies one discovery page. False is a protocol violation: the caller closes the connection. */
  accept(link: ReporterLink, page: SessionHostHostsResult): boolean {
    if (page.instanceId !== this.#bootstrap.instanceId || page.generation !== this.#bootstrap.generation
      || !tokenMatches(page.token, this.#bootstrap.token)) return false;
    const call = this.#calls.answeredBy(page.requestId);
    if (call === "settled") return true; // Late page after timeout/cancellation.
    if (call === "unknown") return false;
    if (!sameReporterLink(call.link, link)) {
      this.#settle(call, unavailable("protocol"));
      return false;
    }
    const step = call.operation.assembler.accept(page);
    switch (step.status) {
      case "pending":
        return true;
      case "complete":
        this.#settle(call, Object.freeze({ outcome: "complete", snapshot: step.snapshot }));
        return true;
      case "unavailable":
        this.#settle(call, unavailable("host-unavailable"));
        return true;
      case "invalid":
        // Out-of-order, inconsistent, duplicate, or over-bound pages: never partial.
        this.#settle(call, unavailable("protocol"));
        return false;
    }
  }

  disconnected(socket: object, generation?: number): void {
    for (const call of this.#calls.writtenOn(socket, generation)) this.#settle(call, unavailable("disconnected"));
  }

  #settle(call: ReporterCall<HostsOperation>, inspection: SessionHostsInspection): void {
    if (this.#calls.close(call)) call.operation.resolve(inspection);
  }
}
