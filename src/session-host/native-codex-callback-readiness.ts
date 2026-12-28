/**
 * #796: the synchronous proofs one owned Codex callback root must pass, read
 * from its lease's own callback facts reader.
 *
 * The owning manager alone decides which reader, conversation, and run these
 * apply to. It keeps the sender, its lifetime, every ownership fence, and the
 * delivery. Nothing here caches a read, holds state, or grants authority: each
 * call reads the reader again, as a method of that reader, and a throwing read
 * proves nothing.
 *
 * A failing proof is named by its fixed #822 diagnostic code.
 */
import { NATIVE_CALLBACK_USER_INTERRUPTED } from "./native-callback-delivery-state";
import type { NativeCodexCallbackRootFacts } from "./native-codex-callback-composition";
import type { NativeCodexTuiRootCallbackFactsReader } from "./native-codex-tui-root-facts";
import { readCodexBackendHandshakeVersion } from "./native-codex-version-probe";

/** One fresh read of the callback root facts; a throw is `null`, exactly like no facts. */
export function readCodexCallbackFacts(reader: NativeCodexTuiRootCallbackFactsReader): NativeCodexCallbackRootFacts | null {
  try {
    return reader.callbackFacts();
  } catch {
    return null;
  }
}

/**
 * #911: whether the exact relay generation behind `facts` positively proves no
 * server operator-input request (approval, elicitation, or tool user input) is
 * open or unprovable on the bound root. A reader without the read, a throw, a
 * proof for another root or generation, `pending`, and `unknown` are all false:
 * absence never grants authority, and no observer status is consulted.
 */
function codexServerInputClear(
  reader: NativeCodexTuiRootCallbackFactsReader,
  facts: { readonly threadId: string; readonly runId: string },
): boolean {
  try {
    if (typeof reader.callbackServerInput !== "function") return false;
    const proof: unknown = reader.callbackServerInput();
    if (proof === null || typeof proof !== "object") return false;
    const { threadId, runId, serverInput } = proof as { threadId?: unknown; runId?: unknown; serverInput?: unknown };
    return serverInput === "none" && threadId === facts.threadId && runId === facts.runId;
  } catch {
    return false;
  }
}

/**
 * The root proofs a sender's live gate and the manager's loss label share, in
 * their fixed order: readable facts, the bound conversation, then no open
 * operator input. Answers the one facts read they were proved on, so the
 * caller's later gates judge that same read, or the first failing code.
 *
 * #911: an operator approval, elicitation, or tool input the provider is still
 * waiting on for this exact root (or whose closure this relay generation cannot
 * prove) admits no callback socket, dispatch, or write. Only the TUI's own
 * matched reply on the same relay generation re-arms (a reconnect never closes
 * earlier input); this blocks without touching activity, display, or stop
 * knowledge, and is re-proved at every write edge.
 */
export function proveCodexCallbackRoot(
  reader: NativeCodexTuiRootCallbackFactsReader,
  conversationId: string,
): { readonly facts: NativeCodexCallbackRootFacts; readonly loss?: undefined } | { readonly loss: string } {
  const facts = readCodexCallbackFacts(reader);
  if (facts === null) return { loss: "facts-unavailable" };
  if (facts.threadId !== conversationId) return { loss: "facts-thread-mismatch" };
  if (!codexServerInputClear(reader, facts)) return { loss: "server-input-pending" };
  return { facts };
}

/** #1060: whether the user's own interrupt is the proved reason `facts` say stopped. Diagnostics only. */
function codexUserInterruptProved(
  reader: NativeCodexTuiRootCallbackFactsReader,
  facts: { readonly threadId: string; readonly runId: string },
): boolean {
  try {
    const proof = reader.callbackUserInterrupt?.();
    return proof?.threadId === facts.threadId && proof.runId === facts.runId;
  } catch {
    return false;
  }
}

/**
 * #1060: the code of the stop `facts` report, or `undefined` for a proved
 * absence of one. Only the user's own interrupt request proves an intentional
 * stop. Any other stop, or an unknown one, blocks just the same.
 */
export function codexCallbackStopLoss(
  reader: NativeCodexTuiRootCallbackFactsReader,
  facts: NativeCodexCallbackRootFacts,
): string | undefined {
  if (facts.userStop === "none") return undefined;
  if (facts.userStop !== "stopped") return "stop-unknown";
  return codexUserInterruptProved(reader, facts) ? NATIVE_CALLBACK_USER_INTERRUPTED : "turn-interrupted";
}

/**
 * #682 (candidate seam): the supported version the owned backend reported to the
 * genuine TUI's own `initialize`, for exactly this conversation and (when given)
 * one exact relay generation, while that generation is still the callback facts'
 * current one; otherwise `undefined`. The caller admits the run to the seam.
 */
export function proveCodexCallbackHandshake(
  reader: NativeCodexTuiRootCallbackFactsReader,
  conversationId: string,
  expectedRunId?: string,
): { readonly version: string; readonly runId: string } | undefined {
  if (typeof reader.callbackBackendVersion !== "function") return undefined;
  let proof: unknown;
  let facts: unknown;
  try {
    proof = reader.callbackBackendVersion();
    facts = reader.callbackFacts();
  } catch {
    return undefined;
  }
  const proved = readCodexBackendHandshakeVersion(proof, {
    threadId: conversationId,
    ...(expectedRunId === undefined ? {} : { runId: expectedRunId }),
  });
  // The proof's generation must still be the facts' current generation.
  if (proved === undefined || facts === null || typeof facts !== "object"
    || (facts as { runId?: unknown }).runId !== proved.runId
    || (facts as { threadId?: unknown }).threadId !== conversationId) {
    return undefined;
  }
  return proved;
}
