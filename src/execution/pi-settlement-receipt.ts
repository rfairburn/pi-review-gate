import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { lstat, readFile, rename, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { atomicWrite } from "./durable-write";
import { isWindowsLineageRefusalReason } from "./windows-process-lineage";

export const PI_SETTLEMENT_SECRET_ENV = "PI_REVIEW_GATE_SETTLEMENT_SECRET";
export const PI_SETTLEMENT_PATH_ENV = "PI_REVIEW_GATE_SETTLEMENT_PATH";
export const PI_SETTLEMENT_SESSION_ENV = "PI_REVIEW_GATE_SETTLEMENT_SESSION";
export const PI_SETTLEMENT_CHILD_ENV = "PI_REVIEW_GATE_SETTLEMENT_CHILD";

// Incompatible with the old zero-browser-ownership attestation. Never accept
// v1 receipts or legacy environment bootstrap as evidence of this contract.
const RECEIPT_VERSION = 2;
const MAX_RECEIPT_BYTES = 2_048;
const TOKEN = /^[A-Za-z0-9_-]{16,200}$/;

/**
 * Optional typed outcome of the parent-only Windows lineage proof. Plain
 * boolean callers keep working unchanged; a typed outcome may carry one fixed
 * sanitized stage code, which is appended to the existing refusal wording.
 * Only `verified === true` (strict) accepts — a truthy object, string, or
 * number never does, and a malformed/unknown stage reports `unknown`.
 */
export type PiSettlementLineageOutcome = { verified: boolean; reason?: unknown };

export interface PiSettlementBootstrap {
  path: string;
  sessionId: string;
  childId: string;
  secret: string;
  pid?: number;
  /** Parent-only proof used once for cmd.exe-rooted Windows Pi launches. */
  verifySpawnedPid?: (
    pid: number,
  ) => boolean | PiSettlementLineageOutcome | Promise<boolean | PiSettlementLineageOutcome>;
}

interface PiSettlementReceipt {
  version: number;
  sessionId: string;
  childId: string;
  settlement: number;
  pid: number;
  mac: string;
}

/** Parent-side creation of a fresh acknowledgement identity for one child. */
export function createPiSettlementBootstrap(artifactDir: string, sessionId: string): PiSettlementBootstrap {
  const childId = randomBytes(24).toString("base64url");
  return {
    path: join(resolve(artifactDir), "executor-acks", `${childId}.json`),
    sessionId,
    childId,
    secret: randomBytes(32).toString("base64url"),
  };
}

export function piSettlementEnvironment(bootstrap: PiSettlementBootstrap): NodeJS.ProcessEnv {
  return {
    [PI_SETTLEMENT_SECRET_ENV]: bootstrap.secret,
    [PI_SETTLEMENT_PATH_ENV]: bootstrap.path,
    [PI_SETTLEMENT_SESSION_ENV]: bootstrap.sessionId,
    [PI_SETTLEMENT_CHILD_ENV]: bootstrap.childId,
  };
}

/**
 * Child-side one-shot bootstrap capture. Environment entries are removed
 * before validation so model tools and their subprocesses cannot inherit the
 * signing material even when bootstrap data is malformed.
 */
export function capturePiSettlementBootstrap(env: NodeJS.ProcessEnv = process.env): PiSettlementBootstrap | undefined {
  const secret = env[PI_SETTLEMENT_SECRET_ENV];
  const path = env[PI_SETTLEMENT_PATH_ENV];
  const sessionId = env[PI_SETTLEMENT_SESSION_ENV];
  const childId = env[PI_SETTLEMENT_CHILD_ENV];
  delete env[PI_SETTLEMENT_SECRET_ENV];
  delete env[PI_SETTLEMENT_PATH_ENV];
  delete env[PI_SETTLEMENT_SESSION_ENV];
  delete env[PI_SETTLEMENT_CHILD_ENV];
  // Old parent/new child is unsupported, and must not leak a legacy secret
  // into model-spawned tools while failing to acknowledge that parent.
  for (const suffix of ["SECRET", "PATH", "SESSION", "CHILD"]) delete env[`PI_REVIEW_GATE_QUIESCENCE_${suffix}`];
  if ([secret, path, sessionId, childId].every((value) => value === undefined)) return undefined;
  if (
    !secret || !path || !sessionId || !childId
    || !TOKEN.test(secret) || !TOKEN.test(childId)
    || sessionId.length > 200
  ) {
    throw new Error("Pi executor settlement bootstrap is malformed.");
  }
  const expectedSuffix = join("executor-acks", `${childId}.json`);
  if (!resolve(path).endsWith(expectedSuffix)) throw new Error("Pi executor settlement receipt path is invalid.");
  return { path: resolve(path), sessionId, childId, secret, pid: process.pid };
}

/** Authenticate agent_settled only. The browser is explicitly still live. */
export async function publishPiSettlementReceipt(
  bootstrap: PiSettlementBootstrap,
  settlement: number,
): Promise<void> {
  assertSettlement(settlement);
  const pid = bootstrap.pid ?? process.pid;
  const unsigned = { version: RECEIPT_VERSION, sessionId: bootstrap.sessionId, childId: bootstrap.childId, settlement, pid };
  const receipt: PiSettlementReceipt = { ...unsigned, mac: receiptMac(bootstrap.secret, unsigned) };
  const body = `${JSON.stringify(receipt)}\n`;
  if (Buffer.byteLength(body) > MAX_RECEIPT_BYTES) throw new Error("Pi executor settlement receipt exceeds its bound.");
  await atomicWrite(bootstrap.path, body);
}

/**
 * Verify one exact child/session/settlement acknowledgement and consume it.
 * Missing receipts are retried only inside the caller-provided finite window;
 * malformed or mismatched records fail immediately and closed.
 *
 * #971: the slot is claimed by an atomic same-directory rename BEFORE it is
 * read. Reading the shared name and unlinking it afterwards could destroy a
 * newer atomic publication that landed between the read and the unlink (and
 * the parent-only Windows lineage proof widens that window with its own
 * awaits), which strands the parent waiting for a receipt that already
 * existed. Only the uniquely named claimed file is ever read, verified, and
 * removed, so a later publication survives untouched. Receipt format, routes,
 * PID/lineage checks, and one-shot anti-replay rules are unchanged.
 */
export async function awaitPiSettlementReceipt(
  bootstrap: PiSettlementBootstrap,
  afterSettlement: number,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<number> {
  if (!Number.isSafeInteger(afterSettlement) || afterSettlement < 0) {
    throw new Error("Pi executor prior settlement generation is invalid.");
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) throw new Error("Pi settlement acknowledgement timeout is invalid.");
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error("Pi executor acknowledgement was cancelled.");
    // This invocation owns the claimed name only once the rename moved the
    // slot into it; the shared slot itself is never unlinked here.
    const claimed = `${bootstrap.path}.claim.${randomUUID()}`;
    let claimedOwned = false;
    try {
      await rename(bootstrap.path, claimed);
      claimedOwned = true;
      const stat = await lstat(claimed);
      if (!stat.isFile() || stat.size < 2 || stat.size > MAX_RECEIPT_BYTES) {
        throw new Error("Pi executor settlement acknowledgement is malformed.");
      }
      const raw = await readFile(claimed);
      if (raw.byteLength > MAX_RECEIPT_BYTES) throw new Error("Pi executor settlement acknowledgement is oversized.");
      const receipt = parseReceipt(raw.toString("utf8"));
      await verifyReceipt(receipt, bootstrap, afterSettlement);
      await unlink(claimed).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
      claimedOwned = false;
      return receipt.settlement;
    } catch (error) {
      // Remove only this invocation's claimed copy. The slot is already empty
      // (the claim moved its content out) or carries a newer publication that
      // must survive, so it is never unlinked on either path.
      if (claimedOwned) await unlink(claimed).catch(() => undefined);
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error("Pi executor settlement acknowledgement was not received before its bounded deadline.");
    await delay(Math.min(20, remaining), signal);
  }
}

export async function removePiSettlementReceipt(bootstrap: PiSettlementBootstrap): Promise<void> {
  await unlink(bootstrap.path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
}

function parseReceipt(raw: string): PiSettlementReceipt {
  let value: unknown;
  try { value = JSON.parse(raw); } catch { throw new Error("Pi executor settlement acknowledgement is malformed."); }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Pi executor settlement acknowledgement is malformed.");
  const receipt = value as Record<string, unknown>;
  if (
    Object.keys(receipt).length !== 6
    || receipt.version !== RECEIPT_VERSION
    || typeof receipt.sessionId !== "string"
    || typeof receipt.childId !== "string"
    || !Number.isSafeInteger(receipt.settlement)
    || !Number.isSafeInteger(receipt.pid)
    || (receipt.pid as number) <= 0
    || typeof receipt.mac !== "string"
  ) throw new Error("Pi executor settlement acknowledgement is malformed.");
  return receipt as unknown as PiSettlementReceipt;
}

async function verifyReceipt(
  receipt: PiSettlementReceipt,
  bootstrap: PiSettlementBootstrap,
  afterSettlement: number,
): Promise<void> {
  if (
    receipt.sessionId !== bootstrap.sessionId
    || receipt.childId !== bootstrap.childId
    || receipt.settlement <= afterSettlement
  ) throw new Error("Pi executor settlement acknowledgement does not match this child/session/settlement.");
  if (bootstrap.pid !== undefined && receipt.pid !== bootstrap.pid) {
    throw new Error("Pi executor settlement acknowledgement does not match this child/session/settlement.");
  }
  const unsigned = {
    version: receipt.version,
    sessionId: receipt.sessionId,
    childId: receipt.childId,
    settlement: receipt.settlement,
    pid: receipt.pid,
  };
  const expected = Buffer.from(receiptMac(bootstrap.secret, unsigned), "base64url");
  if (!/^[A-Za-z0-9_-]{43}$/.test(receipt.mac)) {
    throw new Error("Pi executor settlement acknowledgement signature is malformed.");
  }
  const actual = Buffer.from(receipt.mac, "base64url");
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    throw new Error("Pi executor settlement acknowledgement signature is invalid.");
  }
  if (bootstrap.pid !== undefined) {
    return;
  }
  if (!bootstrap.verifySpawnedPid) {
    throw new Error("Pi executor settlement acknowledgement does not match this child/session/settlement.");
  }
  let verified = false;
  let stage: string | undefined;
  try {
    const outcome = await bootstrap.verifySpawnedPid(receipt.pid);
    verified = lineageVerificationAccepted(outcome);
    stage = verified ? undefined : lineageRefusalStage(outcome);
  } catch {
    // Lineage is a fail-closed identity check. Keep host/query details out of
    // the receipt diagnostics and never bind a PID when verification errors:
    // only the fixed stage below is reported, never the thrown value.
    verified = false;
    stage = LINEAGE_VERIFIER_ERROR_STAGE;
  }
  if (!verified) {
    throw new Error("Pi executor settlement acknowledgement PID is not a verified live descendant of its owned shell."
      + (stage === undefined ? "" : ` [lineage stage: ${stage}]`));
  }
  // Concurrent first-receipt waiters must not race two otherwise valid PIDs
  // into the bootstrap's initial identity binding.
  if (bootstrap.pid !== undefined && bootstrap.pid !== receipt.pid) {
    throw new Error("Pi executor settlement acknowledgement does not match this child/session/settlement.");
  }
  bootstrap.pid = receipt.pid;
}

/** Fixed stage reported when the lineage verifier itself throws. */
const LINEAGE_VERIFIER_ERROR_STAGE = "verifier-error";
/** Fixed stage reported for a missing, unknown, or malformed stage value. */
const LINEAGE_UNKNOWN_STAGE = "unknown";

/** Acceptance requires `true` or a typed outcome with strict `verified === true`. */
function lineageVerificationAccepted(outcome: unknown): boolean {
  if (typeof outcome === "boolean") return outcome;
  if (outcome === null || typeof outcome !== "object" || Array.isArray(outcome)) return false;
  return (outcome as { verified?: unknown }).verified === true;
}

/**
 * Sanitized refusal stage. Legacy boolean callers report no stage (their
 * existing wording is unchanged); any other value yields only a fixed literal
 * from the lineage stage list, `verifier-error`, or `unknown`.
 */
function lineageRefusalStage(outcome: unknown): string | undefined {
  if (typeof outcome === "boolean") return undefined;
  if (outcome === null || typeof outcome !== "object" || Array.isArray(outcome)) return LINEAGE_UNKNOWN_STAGE;
  const reason = (outcome as { reason?: unknown }).reason;
  if (typeof reason === "string" && (reason === LINEAGE_VERIFIER_ERROR_STAGE || isWindowsLineageRefusalReason(reason))) {
    return reason;
  }
  return LINEAGE_UNKNOWN_STAGE;
}

function receiptMac(
  masterSecret: string,
  receipt: Omit<PiSettlementReceipt, "mac">,
): string {
  // A generation-specific key makes each acknowledgement one-shot even
  // though one Pi RPC process can settle several resumed turns.
  const oneShot = createHmac("sha256", masterSecret)
    .update(`pi-review-gate-live-browser-settlement-key:v2:${receipt.settlement}`)
    .digest();
  return createHmac("sha256", oneShot)
    .update(JSON.stringify([receipt.version, receipt.sessionId, receipt.childId, receipt.settlement, receipt.pid]))
    .digest("base64url");
}

function assertSettlement(settlement: number): void {
  if (!Number.isSafeInteger(settlement) || settlement < 1) throw new Error("Pi executor settlement generation is invalid.");
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    let onAbort: (() => void) | undefined;
    const timer = setTimeout(() => {
      if (signal && onAbort) signal.removeEventListener("abort", onAbort);
      resolvePromise();
    }, ms);
    timer.unref?.();
    if (!signal) return;
    onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason instanceof Error ? signal.reason : new Error("Pi executor acknowledgement was cancelled."));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}