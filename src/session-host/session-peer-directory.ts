import { createHash, randomUUID } from "node:crypto";
import { stripVTControlCharacters } from "node:util";
import { truncateToWidth } from "pi-session-host-tui";
import { SIDEBAR_WIDTH } from "./compositor";
import type { NativeInstanceView } from "./instances";
import { isNativeCategoryUnsupported, observedForegroundAtRest } from "./native-status";
import {
  SESSION_PEER_MAX_PEERS, SESSION_PEER_TIMEOUT_MS, isSessionPeerAddress,
  isSessionPeerEnvelope, isSessionPeerListing, isSessionPeerSend, normalizeSessionPeerActivity,
  type SessionPeer, type SessionPeerAddress, type SessionPeerClient, type SessionPeerEnvelope,
  type SessionPeerListing, type SessionPeerRequest, type SessionPeerResponse,
  type SessionPeerResult, type SessionPeerSend, type SessionPeerTarget,
} from "./session-peer";

/** Captures one uninterrupted opt-in. The coordinator aborts it on revocation. */
export interface SessionPeerNetwork {
  readonly hostId: string;
  readonly hostName: string;
  readonly signal: AbortSignal;
  hosts(): readonly string[];
  destination(selector: string): string | undefined;
  message(hostId: string, request: SessionPeerRequest, signal: AbortSignal): Promise<SessionPeerResponse>;
}

type Row = Pick<NativeInstanceView, "id" | "label" | "workspace" | "backend" | "lifecycle" | "hasLiveProcess" | "busy">
  & Partial<Pick<NativeInstanceView, "activeTasks" | "activeShells" | "statusSupport" | "pendingInput" | "inputSurface">>;

function listingActivity(row: Row): Pick<SessionPeer, "activity" | "activeTasks" | "activeShells"> {
  const count = (kind: "tasks" | "shells", value: number | null | undefined) =>
    !isNativeCategoryUnsupported(row.statusSupport, kind) && typeof value === "number" && Number.isSafeInteger(value) && value >= 0
      ? value : null;
  const activeTasks = count("tasks", row.activeTasks);
  const activeShells = count("shells", row.activeShells);
  const work = (activeTasks ?? 0) > 0 || (activeShells ?? 0) > 0;
  const rest = observedForegroundAtRest(row);
  // Like the sidebar, only a confirmed resting foreground makes work background-only.
  let activity: SessionPeer["activity"] = "unknown";
  if (!isNativeCategoryUnsupported(row.statusSupport, "agent")) {
    if (row.busy === true || (work && !rest)) activity = "busy";
    else if (work) activity = "background";
    else if (rest && activeTasks === 0 && activeShells === 0) activity = "idle";
  }
  return { activity, activeTasks, activeShells };
}
interface DirectoryOptions {
  network(): SessionPeerNetwork | undefined;
  rows(): readonly Row[];
  target(rowId: string): SessionPeerTarget | undefined;
  runId(): string | undefined;
}

interface Entry {
  readonly rowId: string;
  readonly peer: SessionPeer;
  readonly target: SessionPeerTarget;
}

function display(value: string, max = 256): string {
  let result = value.slice(0, max).replace(/[\x00-\x1f\x7f-\x9f\p{Cs}]/gu, " ");
  while (Buffer.byteLength(result) > max) result = result.slice(0, -1);
  return result.replace(/\p{Cs}$/u, "");
}

function deadline(network: SessionPeerNetwork, signal?: AbortSignal): AbortSignal {
  return AbortSignal.any([network.signal, AbortSignal.timeout(SESSION_PEER_TIMEOUT_MS), ...(signal ? [signal] : [])]);
}

/** An aborted handoff may already have reached the provider. Never replay it. */
function bounded<T>(work: () => Promise<T>, signal: AbortSignal, fallback: T): Promise<T> {
  if (signal.aborted) return Promise.resolve(fallback);
  return new Promise(resolve => {
    const finish = (result: T) => {
      signal.removeEventListener("abort", abort);
      resolve(result);
    };
    const abort = () => finish(fallback);
    signal.addEventListener("abort", abort, { once: true });
    try { work().then(finish, abort); } catch { abort(); }
  });
}

// Leave time to assemble and return the listing through the broker before
// its outer deadline. A slow peer loses only its own contribution.
const COLLECTION_MS = SESSION_PEER_TIMEOUT_MS - 1_000;

const refused: SessionPeerListing = { outcome: "refused", peers: [] };
const unavailable: SessionPeerListing = { outcome: "unavailable", peers: [] };

/** No cached roster or address is an authorization. Resolve both ends on every call. */
export class SessionPeerDirectory {
  readonly #options: DirectoryOptions;
  // Keep only pending launch proofs and short-lived deduplication keys, never text.
  readonly #launches = new Map<string, Promise<SessionPeerAddress | undefined>>();
  readonly #recent = new Map<string, number>();
  readonly #waiting = new Map<string, () => void>();

  constructor(options: DirectoryOptions) {
    this.#options = options;
  }

  #entries(network: SessionPeerNetwork, mode: "sender" | "legacy" | "listing" = "sender"): Entry[] {
    const entries = new Map<string, Entry | null>();
    for (const row of this.#options.rows()) {
      if (!row.hasLiveProcess || row.lifecycle !== "alive") continue;
      const target = this.#options.target(row.id);
      if (!target?.current() || !target.conversationId || target.harness !== (row.backend ?? "pi")) continue;
      // The same verified conversation survives process, route and model changes.
      // Keep private provider ids out of all public addresses and diagnostics.
      const identity = [network.hostId, target.harness, target.conversationId];
      if (target.harness === "claude" && target.transcriptKey) identity.push(target.transcriptKey);
      const sessionId = "s_" + createHash("sha256").update(JSON.stringify(identity)).digest("base64url");
      // Native models are discovery metadata only. Leave sender attribution unchanged.
      const model = mode !== "sender" || target.harness === "pi" ? target.model : undefined;
      const activity: SessionPeer["activity"] = row.busy === null ? "unknown" : row.busy ? "busy" : "idle";
      const peer: SessionPeer = {
        hostId: network.hostId, sessionId, hostName: display(network.hostName),
        // Pi's unsaved title can be the opening prompt. Share only a single
        // standard sidebar line, including in the sender attribution.
        sessionName: target.harness === "pi"
          ? display(target.sessionName || stripVTControlCharacters(truncateToWidth(display(row.label), SIDEBAR_WIDTH, "...")))
          : display(row.label),
        harness: target.harness, workspace: display(row.workspace, 1024),
        model: model ? display(model) : null,
        ...(mode === "listing" ? listingActivity(row) : { activity }),
        available: target.available,
      };
      // Two simultaneous registrations for one conversation are ambiguous.
      entries.set(sessionId, entries.has(sessionId) ? null : { peer, target, rowId: row.id });
    }
    return [...entries.values()].filter((entry): entry is Entry => entry !== null);
  }

  #current(network: SessionPeerNetwork): boolean {
    return !network.signal.aborted && this.#options.network()?.signal === network.signal;
  }

  client(rowId: string, current: () => boolean): SessionPeerClient {
    return {
      peers: async signal => {
        try {
          const network = this.#options.network();
          if (!network || !current()) return refused;
          const limit = deadline(network, signal);
          const collection = AbortSignal.any([limit, AbortSignal.timeout(COLLECTION_MS)]);
          const entries = this.#entries(network);
          const source = entries.find(entry => entry.rowId === rowId);
          if (!source || source.target.discoveryOnly || limit.aborted) return refused;
          const remote = await Promise.all(network.hosts().map(hostId => this.#remotePeers(network, hostId, collection)));
          if (!current() || !source.target.current() || !this.#current(network)) return refused;
          if (limit.aborted) return unavailable;
          const peers = this.#entries(network, "listing").filter(entry => entry.rowId !== rowId).map(entry => entry.peer);
          let partial = false;
          const connected = new Set(network.hosts());
          for (const result of remote) {
            if (result.outcome === "refused") continue;
            if (result.outcome !== "complete") partial = true;
            for (const peer of result.peers) {
              if (connected.has(peer.hostId)) peers.push(normalizeSessionPeerActivity(peer));
              else partial = true;
            }
          }
          // This is the trusted local client path only. The receive() response
          // below deliberately uses #listing without ownHostId for network peers.
          return { ...this.#listing(peers, partial), ownHostId: network.hostId };
        } catch { return unavailable; }
      },
      send: async (input, signal) => {
        if (!isSessionPeerSend(input)) return "refused";
        try { return await this.#send(rowId, current, { ...input }, signal); }
        catch { return "unknown"; }
      },
    };
  }

  #listing(peers: SessionPeer[], partial = false): SessionPeerListing {
    return {
      outcome: partial || peers.length > SESSION_PEER_MAX_PEERS ? "partial" : "complete",
      peers: peers.slice(0, SESSION_PEER_MAX_PEERS),
    };
  }

  async #remotePeers(network: SessionPeerNetwork, hostId: string, signal: AbortSignal): Promise<SessionPeerListing> {
    const reply = await bounded<SessionPeerResponse>(() => network.message(hostId, { type: "list", background: true }, signal),
      signal, { type: "error", result: "unavailable" });
    if (reply.type === "error" && reply.result === "refused") return refused;
    return reply.type === "list" && isSessionPeerListing(reply.listing)
      && reply.listing.peers.every(peer => peer.hostId === hostId) ? reply.listing : unavailable;
  }

  async #send(rowId: string, current: () => boolean, input: SessionPeerSend, signal?: AbortSignal): Promise<SessionPeerResult> {
    const network = this.#options.network();
    if (!network || !current()) return "refused";
    const limit = deadline(network, signal);
    const { hostId, sessionId, message } = input;
    const source = this.#entries(network).find(entry => entry.rowId === rowId);
    if (!source || source.target.discoveryOnly || limit.aborted || source.peer.sessionId === sessionId) return "refused";
    if (hostId !== network.hostId) {
      // A reply or launch receipt can address a live session beyond the
      // discovery page. Confirm that exact destination before sharing text.
      if (!network.hosts().includes(hostId)) return "unavailable";
      const reply = await bounded<SessionPeerResponse>(
        () => network.message(hostId, { type: "availability", sessionId }, limit),
        limit, { type: "error", result: "unavailable" });
      if (reply.type === "error" && reply.result === "refused") return "refused";
      if (reply.type !== "availability" || reply.sessionId !== sessionId || reply.available !== true
        || !network.hosts().includes(hostId)) return "unavailable";
    }
    if (!current() || !source.target.current() || !this.#current(network) || limit.aborted) return "refused";
    const envelope = { from: source.peer, to: { hostId, sessionId }, message, messageId: randomUUID() };
    if (hostId === network.hostId) return this.#deliver(network, envelope, limit);
    const result = await bounded<SessionPeerResponse>(() => network.message(hostId, { type: "send", envelope }, limit),
      limit, { type: "error", result: "unknown" });
    return result.type === "send" || result.type === "error" ? result.result : "unknown";
  }

  async receive(fromHostId: string, request: SessionPeerRequest, signal: AbortSignal): Promise<SessionPeerResponse> {
    const network = this.#options.network();
    const denied = { type: "error", result: "refused" } as const;
    if (!network || network.signal.aborted || signal.aborted || !network.hosts().includes(fromHostId)) return denied;
    const limit = deadline(network, signal);
    switch (request.type) {
      case "list": {
        const entries = this.#entries(network, request.background ? "listing" : "legacy");
        return { type: "list", listing: this.#listing(entries.map(entry => entry.peer)) };
      }
      case "availability": {
        const { sessionId } = request;
        const available = this.#entries(network).some(entry => entry.peer.sessionId === sessionId && entry.peer.available);
        return { type: "availability", sessionId, available };
      }
      case "resolve": {
        if (request.hostRunId !== this.#options.runId()) return denied;
        const pending = this.#launches.get(request.rowId);
        const address = pending && await bounded(() => pending, limit, undefined);
        if (!this.#current(network) || limit.aborted || !network.hosts().includes(fromHostId)) return denied;
        return address && address.hostId === network.hostId
          ? { type: "resolve", address } : { type: "resolve" };
      }
      case "send": {
        const { envelope } = request;
        if (!isSessionPeerEnvelope(envelope) || envelope.from.hostId !== fromHostId) return denied;
        return { type: "send", result: await this.#deliver(network, envelope, limit) };
      }
      default: return denied;
    }
  }

  async #deliver(network: SessionPeerNetwork, envelope: SessionPeerEnvelope, signal: AbortSignal): Promise<SessionPeerResult> {
    if (!isSessionPeerEnvelope(envelope) || envelope.to.hostId !== network.hostId) return "refused";
    const recipient = this.#entries(network).find(entry => entry.peer.sessionId === envelope.to.sessionId);
    if (!recipient?.peer.available || !recipient.target.current()) return "unavailable";
    if (!this.#current(network) || signal.aborted) return "refused";
    const key = envelope.from.hostId + "/" + envelope.messageId;
    const now = performance.now();
    for (const [id, expires] of this.#recent) {
      if (expires > now) break;
      this.#recent.delete(id);
    }
    if (this.#recent.has(key)) return "unknown";
    if (this.#recent.size >= 4096) {
      const oldest = this.#recent.keys().next();
      if (!oldest.done) this.#recent.delete(oldest.value);
    }
    this.#recent.set(key, now + SESSION_PEER_TIMEOUT_MS * 2);
    return bounded<SessionPeerResult>(() => recipient.target.deliver(envelope, signal), signal, "unknown");
  }

  /** Only a confirmed fresh launch can start this short wait for its first identity. */
  launch(rowId: string): Promise<SessionPeerAddress | undefined> {
    const network = this.#options.network();
    if (!network || this.#launches.size >= SESSION_PEER_MAX_PEERS) return Promise.resolve(undefined);
    const existing = this.#launches.get(rowId);
    if (existing) return existing;
    const pending = this.#firstIdentity(network, rowId);
    this.#launches.set(rowId, pending);
    setTimeout(() => this.#launches.delete(rowId), 15_000).unref();
    return pending;
  }

  /** Recheck only a newly launched child on manager lifecycle or status changes. */
  changed(rowId: string): void {
    this.#waiting.get(rowId)?.();
  }

  #firstIdentity(network: SessionPeerNetwork, rowId: string): Promise<SessionPeerAddress | undefined> {
    return new Promise(resolve => {
      const finish = (address?: SessionPeerAddress) => {
        clearTimeout(timer);
        this.#waiting.delete(rowId);
        network.signal.removeEventListener("abort", cancel);
        resolve(address);
      };
      const cancel = () => finish();
      const timer = setTimeout(cancel, 4000).unref();
      const check = () => {
        try {
          if (!this.#current(network)) return cancel();
          const entry = this.#entries(network).find(candidate => candidate.rowId === rowId);
          if (entry) finish({ hostId: network.hostId, sessionId: entry.peer.sessionId });
        } catch { cancel(); }
      };
      this.#waiting.set(rowId, check);
      network.signal.addEventListener("abort", cancel, { once: true });
      check();
    });
  }

  async remoteLaunch(network: SessionPeerNetwork, hostId: string, hostRunId: string, rowId: string): Promise<SessionPeerAddress | undefined> {
    if (!this.#current(network) || !network.hosts().includes(hostId)) return;
    const limit = deadline(network);
    const reply = await bounded<SessionPeerResponse>(() => network.message(hostId, { type: "resolve", hostRunId, rowId }, limit),
      limit, { type: "error", result: "unknown" });
    if (reply.type === "resolve" && isSessionPeerAddress(reply.address) && reply.address.hostId === hostId
      && this.#current(network) && !limit.aborted) return reply.address;
    return;
  }
}
