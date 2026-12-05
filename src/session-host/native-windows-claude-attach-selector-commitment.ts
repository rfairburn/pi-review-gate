/**
 * #912: the private, one-use client-attempt commitment that binds the unique
 * verified Windows attach selector to the exact saved private route and slot.
 *
 * ## What this module is, and is not
 *
 * The Windows held-context inventory observation (the daemon inventory module's
 * native producer) is deliberately authority-free: its
 * public answer carries no selector and authorizes nothing. In ONE mode only —
 * the native entry point, `held-workspace` working-directory mode, with a row
 * that printed a live process — that observation additionally retains the
 * unique verified eight-hex short selector in this module's private state,
 * keyed by the exact observation object's identity (never by a copy, a fixture,
 * an image-parent run, a no-process row, or an unknown answer). There is no
 * selector getter: the only way the raw selector leaves this module is the
 * single committed grant of one owned client attempt.
 *
 * This module turns that retained selector into a **one-use client-attempt
 * commitment**: a binding that says "this exact verified selector may be used
 * for exactly one owned client attempt, against this exact saved private route
 * and roster slot, under these exact identities, while it is still fresh." It
 * is a foundation, not an activation:
 *
 * - It spawns nothing, contacts no process, opens no terminal, renders no
 *   `attach` command, and infers no attach, Resume-fallback, status, or daemon
 *   process identity. The committed grant is a fact set for one attempt; the
 *   terminal helper that would turn it into a launch is a separate, separately
 *   reviewed surface.
 * - It reads the saved route through an INJECTED reader seam only (the approved
 *   Windows route storage's read result). Nothing here implements a route
 *   reader, and no production default is wired, so this module activates
 *   nothing on its own.
 * - Every refusal is a closed reason code. No refusal, reason, or error ever
 *   carries a selector, a route, a configuration value, a bootstrap token, a
 *   path, or any other secret; the route's bootstraps are secret-bearing and
 *   are only ever compared, never reported. The committed grant deliberately
 *   carries the one verified selector plus the non-secret image and
 *   configuration identity facts the attempt is bound to, the pinned
 *   held-context spec (identities and the reviewed allowlisted leg
 *   environment, never a credential), and the freshness instant, and nothing
 *   else.
 *
 * ## The bound tuple
 *
 * A commitment binds, and a client attempt is granted only while ALL of these
 * still hold:
 *
 * - the retained unique verified short selector (private, from the exact native
 *   held-workspace observation);
 * - the exact saved private route, both re-read at commit and required to equal
 *   a private canonical fingerprint of the route validated at mint (so a
 *   republish with the same target tuple — a new generation, a new revision, a
 *   new bootstrap, or a new timestamp — never matches), in addition to the
 *   approved route storage's own exact-tuple rule
 *   (`isNativeClaudeAttachRouteForTarget`);
 * - the provider conversation UUID, the canonical workspace, and the persisted
 *   roster slot, all equal to the route's exact tuple and to the observation's
 *   own session and workspace;
 * - the launch reference and the single host bootstrap generation the route's
 *   bootstraps name;
 * - the admitted build, image, and configuration identities the selector was
 *   verified against;
 * - freshness: the observation is at most the reviewed bound old, sampled on
 *   the same monotonic timebase as the native observation (`performance.now`)
 *   only after the commit route read and every comparison, immediately before
 *   the grant is published.
 *
 * ## The pinned held context
 *
 * The retention also carries the EXACT inventory-leg held-context spec the
 * native observation ran with (the same frozen identities, workspace chain and
 * anchor, configuration chain and file, and leg environment the reviewed runner
 * held and rechecked), validated and deep-copied once at registration. The
 * committed grant releases that pinned spec, together with the observation's
 * absolute freshness instant, to the one attempt, so its launch boundary
 * re-proves exactly what was observed: nothing is re-observed, re-stated, or
 * re-bound to newer context after the observation.
 *
 * ## At most one owned attempt
 *
 * One verified observation can produce exactly ONE commitment: minting marks
 * the exact observation, so a second mint from it is refused even while the
 * first handle is still fresh and unused. The handle is then consumed by its
 * first commit call regardless of outcome. Together these mean a single
 * verified selector can never yield a second owned client attempt.
 *
 * ## Fail closed
 *
 * Minting refuses — and committing refuses again — on a fixture or copied
 * observation, an unknown or non-held-workspace observation, a no-process row,
 * a missing retained selector, a second mint from the same observation, a
 * mismatched, changed, or unavailable route, a wrong launch reference or
 * bootstrap generation, a stale observation, an unknown handle, and any second
 * (duplicate) commit. Nothing here is ever "stopped", "absent", or a Resume
 * fallback.
 */
import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";

import { canonicalStableJson } from "../canonical-json";
import { CLAUDE_SESSION_UUID, CLAUDE_SHORT_JOB_ID } from "./native-claude-agents-inventory-rows";
import {
  WINDOWS_CLAUDE_HELD_CONTEXT_INVENTORY_ARGS,
  type WindowsClaudeHeldContextRunSpec,
} from "./native-windows-claude-held-context-contract";
import {
  isNativeClaudeAttachLaunchId,
  isNativeClaudeAttachRouteForTarget,
  type NativeClaudeAttachRoute,
  type NativeClaudeAttachRouteReadResult,
} from "./native-claude-attach-routing-store";

/** A JSON-safe decimal view of the exact image a selector was verified against. */
export interface WindowsClaudeAttachSelectorImageEvidence {
  readonly file: string;
  readonly dev: string;
  readonly ino: string;
  readonly size: string;
  readonly mtimeNs: string;
  readonly ctimeNs: string;
  readonly birthtimeNs: string;
}

/**
 * The exact facts one native held-workspace observation retains privately. The
 * producer registers this through {@linkcode retainWindowsClaudeAttachSelector}
 * and never exposes it again; a copy or reconstruction of the observation
 * retains nothing.
 */
export interface WindowsClaudeAttachSelectorRetention {
  /** The unique verified eight-hex short id of the live row. */
  readonly selector: string;
  readonly sessionId: string;
  readonly workspace: string;
  /** The admitted Windows build the selector was verified under. */
  readonly providerVersion: string;
  /** The exact image the selector was verified against. */
  readonly image: WindowsClaudeAttachSelectorImageEvidence;
  /** The selected configuration's observed identity stamp (never its contents). */
  readonly configStamp: string;
  /**
   * The exact inventory-leg held-context spec the observation ran with
   * (`held-workspace` mode only). Pinned: the attempt re-proves these exact
   * identities and this exact environment, never a newer observation.
   */
  readonly heldContext: WindowsClaudeHeldContextRunSpec;
  /** Monotonic instant the observation was retained (the freshness anchor). */
  readonly issuedAtMs: number;
  /** The reviewed freshness bound in force for this observation. */
  readonly maxAgeMs: number;
}

/**
 * The private retention registry. Not exported: the raw selector (and the rest
 * of the record) is reachable only inside this module, and only by the exact
 * observation object's identity.
 */
const RETAINED_SELECTORS = new WeakMap<object, WindowsClaudeAttachSelectorRetention>();

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isImageEvidence(value: unknown): value is WindowsClaudeAttachSelectorImageEvidence {
  if (!isRecord(value)) return false;
  return typeof value.file === "string" && value.file.length > 0
    && typeof value.dev === "string" && typeof value.ino === "string"
    && typeof value.size === "string" && typeof value.mtimeNs === "string"
    && typeof value.ctimeNs === "string" && typeof value.birthtimeNs === "string";
}

/**
 * The reviewed native selection age. A private retention record can never
 * widen it, so simulated or malformed registration cannot make stale native
 * evidence look fresh.
 */
const REVIEWED_MAX_AGE_MS = 5_000;

/** The largest freshness bound any retained observation can carry (the reviewed native selection age). */
export const WINDOWS_CLAUDE_ATTACH_SELECTOR_MAX_AGE_MS = REVIEWED_MAX_AGE_MS;

type HeldDirectoryIdentity = WindowsClaudeHeldContextRunSpec["workspaceAnchor"]["identity"];

const isBigint = (value: unknown): value is bigint => typeof value === "bigint";

/** A frozen copy of one held directory identity, or `undefined`. */
function copyDirectoryIdentity(value: unknown): HeldDirectoryIdentity | undefined {
  if (!isRecord(value)) return undefined;
  const { dev, ino, birthtimeNs } = value;
  if (!isBigint(dev) || !isBigint(ino) || !isBigint(birthtimeNs)) return undefined;
  return Object.freeze({ dev, ino, birthtimeNs });
}

/** A frozen copy of one non-empty held directory chain, or `undefined` (a sparse array never passes). */
function copyDirectoryChain(value: unknown): readonly HeldDirectoryIdentity[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const out: HeldDirectoryIdentity[] = [];
  for (let index = 0; index < value.length; index += 1) {
    if (!Object.prototype.hasOwnProperty.call(value, index)) return undefined;
    const entry = copyDirectoryIdentity(value[index]);
    if (entry === undefined) return undefined;
    out.push(entry);
  }
  return Object.freeze(out);
}

/** A frozen copy of one held file's identity and stamps, or `undefined`. */
function copyFileStamps(value: unknown): WindowsClaudeHeldContextRunSpec["image"] | undefined {
  if (!isRecord(value)) return undefined;
  const { dev, ino, size, mtimeNs, ctimeNs, birthtimeNs } = value;
  if (!isBigint(dev) || !isBigint(ino) || !isBigint(size) || !isBigint(mtimeNs) || !isBigint(ctimeNs) || !isBigint(birthtimeNs)) {
    return undefined;
  }
  return Object.freeze({ dev, ino, size, mtimeNs, ctimeNs, birthtimeNs });
}

/**
 * A deep frozen copy of the exact inventory-leg held-workspace spec, or
 * `undefined` when it is not one, or does not name exactly the retention's own
 * workspace and verified image. The launch boundary's binder re-validates every
 * field; this copy only guarantees that nothing a caller holds can move it later.
 */
function snapshotHeldContext(
  value: unknown,
  workspace: string,
  image: WindowsClaudeAttachSelectorImageEvidence,
): WindowsClaudeHeldContextRunSpec | undefined {
  if (!isRecord(value)) return undefined;
  const { leg, file, args, cwdMode, cwd, env, verified, ancestorIdentities, workspaceIdentities, workspaceAnchor, config } = value;
  if (leg !== "inventory" || cwdMode !== "held-workspace") return undefined;
  if (typeof file !== "string" || file !== image.file) return undefined;
  if (value.workspace !== workspace || cwd !== workspace) return undefined;
  const inventoryArgs = WINDOWS_CLAUDE_HELD_CONTEXT_INVENTORY_ARGS;
  if (!Array.isArray(args) || args.length !== inventoryArgs.length
    || inventoryArgs.some((arg, index) => !Object.prototype.hasOwnProperty.call(args, index) || args[index] !== arg)) {
    return undefined;
  }
  if (!isRecord(env)) return undefined;
  const envCopy: Record<string, string> = {};
  for (const [name, entry] of Object.entries(env)) {
    if (typeof entry !== "string") return undefined;
    envCopy[name] = entry;
  }
  if (!isRecord(verified)) return undefined;
  const { dev, ino, size, mtimeNs, ctimeNs } = verified;
  if (!isBigint(dev) || !isBigint(ino) || !isBigint(size) || !isBigint(mtimeNs) || !isBigint(ctimeNs)) return undefined;
  const heldImage = copyFileStamps(value.image);
  if (heldImage === undefined) return undefined;
  // The pinned image is exactly the image the selector was verified against.
  if (String(heldImage.dev) !== image.dev || String(heldImage.ino) !== image.ino || String(heldImage.size) !== image.size
    || String(heldImage.mtimeNs) !== image.mtimeNs || String(heldImage.ctimeNs) !== image.ctimeNs
    || String(heldImage.birthtimeNs) !== image.birthtimeNs) {
    return undefined;
  }
  const ancestors = copyDirectoryChain(ancestorIdentities);
  const workspaceChain = copyDirectoryChain(workspaceIdentities);
  if (ancestors === undefined || workspaceChain === undefined) return undefined;
  if (!isRecord(workspaceAnchor) || typeof workspaceAnchor.name !== "string") return undefined;
  const anchorIdentity = copyDirectoryIdentity(workspaceAnchor.identity);
  if (anchorIdentity === undefined) return undefined;
  if (!isRecord(config)) return undefined;
  const { basis, dir, file: configFile, dirIdentities, fileIdentity } = config;
  if ((basis !== "config-dir" && basis !== "user-profile") || typeof dir !== "string" || typeof configFile !== "string") {
    return undefined;
  }
  const configChain = copyDirectoryChain(dirIdentities);
  const configStamps = copyFileStamps(fileIdentity);
  if (configChain === undefined || configStamps === undefined) return undefined;
  return Object.freeze({
    leg: "inventory",
    file,
    args: inventoryArgs,
    cwdMode: "held-workspace",
    cwd: workspace,
    env: Object.freeze(envCopy),
    verified: Object.freeze({ dev, ino, size, mtimeNs, ctimeNs }),
    image: heldImage,
    ancestorIdentities: ancestors,
    workspace,
    workspaceIdentities: workspaceChain,
    workspaceAnchor: Object.freeze({ name: workspaceAnchor.name, identity: anchorIdentity }),
    config: Object.freeze({ basis, dir, file: configFile, dirIdentities: configChain, fileIdentity: configStamps }),
  });
}

/** Copy and freeze one retention record, or `undefined` when it is not exact. */
function snapshotRetention(value: unknown): WindowsClaudeAttachSelectorRetention | undefined {
  try {
    if (!isRecord(value)) return undefined;
    const { selector, sessionId, workspace, providerVersion, image, configStamp, heldContext, issuedAtMs, maxAgeMs } = value;
    if (typeof selector !== "string" || !CLAUDE_SHORT_JOB_ID.test(selector)) return undefined;
    if (typeof sessionId !== "string" || !CLAUDE_SESSION_UUID.test(sessionId)) return undefined;
    if (typeof workspace !== "string" || workspace.length === 0) return undefined;
    if (typeof providerVersion !== "string" || providerVersion.length === 0) return undefined;
    if (!isImageEvidence(image)) return undefined;
    if (typeof configStamp !== "string" || configStamp.length === 0) return undefined;
    if (typeof issuedAtMs !== "number" || !Number.isFinite(issuedAtMs)) return undefined;
    if (typeof maxAgeMs !== "number" || !Number.isSafeInteger(maxAgeMs)
      || maxAgeMs <= 0 || maxAgeMs > REVIEWED_MAX_AGE_MS) return undefined;
    const imageCopy: WindowsClaudeAttachSelectorImageEvidence = Object.freeze({
      file: image.file,
      dev: image.dev,
      ino: image.ino,
      size: image.size,
      mtimeNs: image.mtimeNs,
      ctimeNs: image.ctimeNs,
      birthtimeNs: image.birthtimeNs,
    });
    const held = snapshotHeldContext(heldContext, workspace, imageCopy);
    if (held === undefined) return undefined;
    return Object.freeze({
      selector,
      sessionId,
      workspace,
      providerVersion,
      image: imageCopy,
      configStamp,
      heldContext: held,
      issuedAtMs,
      maxAgeMs,
    });
  } catch {
    return undefined;
  }
}

/**
 * The producer's private registration seam (#912). Called only by the native
 * held-workspace observation with a live row. The daemon inventory producer's
 * one-shot proof of this exact observation/retention pair is claimed before
 * anything is written, so a caller-supplied or copied observation cannot
 * install fabricated native evidence and cannot overwrite a genuine record.
 * Registers nothing for a malformed record, and never returns or reports the
 * selector. There is deliberately no corresponding getter: mint and consume are
 * the only readers.
 */
export async function retainWindowsClaudeAttachSelector(
  observation: unknown,
  retention: WindowsClaudeAttachSelectorRetention,
): Promise<void> {
  try {
    if (observation === null || typeof observation !== "object") return;
    // Loaded lazily so this module has no static producer import (and no import
    // cycle). The producer's verifier returns only a boolean.
    const { claimWindowsNativeClaudeAttachSelectorRetention } = await import("./native-windows-claude-daemon-inventory");
    if (!claimWindowsNativeClaudeAttachSelectorRetention(observation, retention)) return;
    const exact = snapshotRetention(retention);
    if (exact === undefined) return;
    RETAINED_SELECTORS.set(observation, exact);
  } catch {
    // Registration is optional and authority-free: any failure retains nothing.
  }
}

/**
 * The absolute freshness instant (`performance.now` timebase: issued instant
 * plus the reviewed bound) of the selector retained for this EXACT
 * observation object, or `undefined` when it retained none. It never reveals
 * the selector or any other retained fact, grants nothing, and marks nothing:
 * a caller uses it only to bound its own work (for example route reads) by the
 * observation's real expiry instead of an upper estimate.
 */
export function windowsNativeClaudeAttachSelectorFreshUntil(observation: unknown): number | undefined {
  try {
    if (observation === null || typeof observation !== "object") return undefined;
    const retained = RETAINED_SELECTORS.get(observation);
    return retained === undefined ? undefined : retained.issuedAtMs + retained.maxAgeMs;
  } catch {
    return undefined;
  }
}

/**
 * The injected route-reader seam. It returns the approved route storage's own
 * read result for one launch reference. Nothing here reads storage itself: the
 * real reader (and its state root, platform, and permission proofs) belongs to
 * the approved Windows route storage, which a later, separately reviewed
 * surface wires in. No production default exists, so this module activates
 * nothing.
 */
export type WindowsClaudeAttachSelectorRouteReader = (
  launchId: string,
) => Promise<NativeClaudeAttachRouteReadResult>;

/**
 * Closed reasons a commitment was refused, at mint or at commit. Every value is
 * a fixed literal; none ever carries a selector, route, configuration value,
 * token, path, or any other secret.
 */
export type WindowsClaudeAttachSelectorCommitmentReason =
  /** A required input was missing, malformed, or out of bounds. */
  | "invalid-input"
  /** The observation is not the native held-workspace admitted observation this binds. */
  | "not-a-native-held-workspace-observation"
  /** This exact observation retained no selector (a copy, a fixture, or an unretained mode). */
  | "no-retained-selector"
  /** The matched row printed no live process. */
  | "no-live-process"
  /** The observation's session/workspace no longer equal the target's. */
  | "observation-mismatch"
  /** The saved route could not be read, or was absent. */
  | "route-unavailable"
  /** The saved route does not match the exact tuple, launch reference, or generation. */
  | "route-mismatch"
  /** The observation is older than the freshness bound. */
  | "stale"
  /** The handle is not one this module minted. */
  | "unknown-commitment"
  /** This exact observation already produced its one commitment. */
  | "already-minted"
  /** The handle was already used: at most one owned client attempt exists. */
  | "already-consumed"
  /** At commit the saved route no longer reads back to the exact route bound at mint. */
  | "route-changed";

/** The exact tuple a client attempt presents for its own launch. */
export interface WindowsClaudeAttachSelectorCommitmentTarget {
  /** The strict 32-character lowercase-hex launch reference. */
  readonly launchId: string;
  /** The exact canonical workspace directory. */
  readonly workspace: string;
  /** The persisted roster slot key. */
  readonly slotId: string;
  /** The exact current provider-issued conversation UUID. */
  readonly providerConversationId: string;
}

/**
 * Input for minting one commitment. The caller owns every field; the target is
 * read exactly once into a detached snapshot before validation and I/O, and the
 * observation is used only as a private retention key.
 */
export interface WindowsClaudeAttachSelectorCommitmentInput {
  /** The held-context observation whose private retained selector is bound. */
  readonly observation: unknown;
  /** The exact tuple this launch's client attempt presents. */
  readonly target: WindowsClaudeAttachSelectorCommitmentTarget;
  /** The injected reader for the saved private route. */
  readonly readRoute: WindowsClaudeAttachSelectorRouteReader;
}

/** An opaque one-use commitment handle. Its shape carries no authority; only the private registry does. */
export interface WindowsClaudeAttachSelectorCommitmentToken {
  readonly brand: "windows-claude-attach-selector-commitment";
}

/** The outcome of minting. A minted handle is the only way to reach the commitment. */
export type WindowsClaudeAttachSelectorCommitmentResult =
  | { readonly status: "minted"; readonly token: WindowsClaudeAttachSelectorCommitmentToken }
  | { readonly status: "refused"; readonly reason: WindowsClaudeAttachSelectorCommitmentReason };

/**
 * The fact set one committed client attempt is granted. `authority` is the
 * closed literal `client-attempt-only`: this is NOT an attach invocation, NOT a
 * Resume fallback, NOT a status, and NOT a daemon process identity. It carries
 * no PID, no provider status/state, no route snapshot, and no route secret.
 */
export interface WindowsClaudeAttachClientAttemptGrant {
  readonly authority: "client-attempt-only";
  /** The unique verified short selector, released to this one attempt only. */
  readonly selector: string;
  readonly sessionId: string;
  readonly workspace: string;
  readonly slotId: string;
  readonly launchId: string;
  /** The single host bootstrap generation the route's bootstraps name. */
  readonly bootstrapGeneration: string;
  /** The admitted Windows build the selector was verified under. */
  readonly providerVersion: string;
  /** The exact image the selector was verified against. */
  readonly image: WindowsClaudeAttachSelectorImageEvidence;
  /** The selected configuration's observed identity stamp (never its contents). */
  readonly configStamp: string;
  /**
   * The exact pinned inventory-leg held-context spec the selector was verified
   * under (deep frozen). The one attempt's launch boundary must re-prove THESE
   * identities and this environment; it is never refreshed or re-bound.
   */
  readonly heldContext: WindowsClaudeHeldContextRunSpec;
  /**
   * The observation's absolute freshness instant on the `performance.now`
   * timebase (issued instant plus the reviewed bound). Nothing derived from
   * this grant may still be pending after it: the attempt's own startup
   * deadline (through resume) must not extend past it.
   */
  readonly freshUntilMs: number;
}

/** Input for one commit (the single owned client attempt). */
export interface WindowsClaudeAttachSelectorCommitmentConsumeInput {
  readonly token: WindowsClaudeAttachSelectorCommitmentToken;
}

/** The outcome of committing. `committed` grants exactly one owned client attempt. */
export type WindowsClaudeAttachClientAttemptResult =
  | { readonly status: "committed"; readonly grant: WindowsClaudeAttachClientAttemptGrant }
  | { readonly status: "refused"; readonly reason: WindowsClaudeAttachSelectorCommitmentReason };

/** The facts a commitment binds, detached from the retained record at mint time. */
interface CommitmentFacts {
  readonly selector: string;
  readonly sessionId: string;
  readonly workspace: string;
  readonly providerVersion: string;
  readonly image: WindowsClaudeAttachSelectorImageEvidence;
  readonly configStamp: string;
  readonly heldContext: WindowsClaudeHeldContextRunSpec;
  readonly issuedAtMs: number;
}

/** The private, mutable record behind one minted handle. */
interface CommitmentRecord {
  readonly facts: CommitmentFacts;
  readonly target: WindowsClaudeAttachSelectorCommitmentTarget;
  readonly readRoute: WindowsClaudeAttachSelectorRouteReader;
  /** The private canonical fingerprint of the route validated at mint. */
  readonly routeFingerprint: string;
  readonly maxAgeMs: number;
  consumed: boolean;
}

/** The one-use registry. A handle is only meaningful as a key of this WeakMap. */
const COMMITMENTS = new WeakMap<object, CommitmentRecord>();
/**
 * The exact observations that already produced their one commitment. Marking is
 * the single-attempt latch: a verified selector can yield at most one owned
 * client attempt, no matter how many handles a caller tries to mint.
 */
const MINTED_OBSERVATIONS = new WeakSet<object>();

/** Control characters a slot key or any bound value must not carry. */
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f\u0080-\u009f\u2028\u2029]/u;
/** Largest slot key this module admits before the route storage's own rule is consulted. */
const MAX_SLOT_ID_CHARS = 256;

function refused(reason: WindowsClaudeAttachSelectorCommitmentReason): WindowsClaudeAttachSelectorCommitmentResult {
  return Object.freeze({ status: "refused", reason });
}

function commitRefused(reason: WindowsClaudeAttachSelectorCommitmentReason): WindowsClaudeAttachClientAttemptResult {
  return Object.freeze({ status: "refused", reason });
}

/** The admission result: admitted, or the closed refusal it earns. */
type HeldObservationAdmission =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: WindowsClaudeAttachSelectorCommitmentReason };

/**
 * Read one observation's mode fields exactly once. Only the exact native
 * held-workspace admitted observation with a live process row qualifies.
 */
function admitHeldObservation(value: unknown): HeldObservationAdmission {
  if (value === null || typeof value !== "object") return { ok: false, reason: "invalid-input" };
  try {
    const record = value as Record<string, unknown>;
    const observation = record.observation;
    const source = record.source;
    const authority = record.authority;
    const limits = record.limits;
    const row = record.row;
    if (observation !== "held-context-inventory") {
      return { ok: false, reason: "not-a-native-held-workspace-observation" };
    }
    if (source !== "native" || authority !== "none") {
      return { ok: false, reason: "not-a-native-held-workspace-observation" };
    }
    if (!isRecord(limits) || limits.probeCwd !== "held-workspace") {
      return { ok: false, reason: "not-a-native-held-workspace-observation" };
    }
    if (!isRecord(row)) return { ok: false, reason: "invalid-input" };
    if (row.state !== "process-printed") return { ok: false, reason: "no-live-process" };
    return { ok: true };
  } catch {
    return { ok: false, reason: "invalid-input" };
  }
}

/**
 * Read the four target fields exactly once into a detached, frozen snapshot
 * before any validation or I/O. A caller-owned getter later returning another
 * value can therefore never change the read key, the evaluation, or the record.
 */
function snapshotTarget(value: unknown): WindowsClaudeAttachSelectorCommitmentTarget | undefined {
  if (!isRecord(value)) return undefined;
  const launchId = value.launchId;
  const workspace = value.workspace;
  const slotId = value.slotId;
  const providerConversationId = value.providerConversationId;
  if (!isNativeClaudeAttachLaunchId(launchId)) return undefined;
  if (typeof workspace !== "string" || workspace.length === 0) return undefined;
  if (typeof slotId !== "string" || slotId.length === 0 || slotId.length > MAX_SLOT_ID_CHARS
    || CONTROL_CHARACTER.test(slotId)) return undefined;
  if (typeof providerConversationId !== "string" || !CLAUDE_SESSION_UUID.test(providerConversationId)) return undefined;
  return Object.freeze({ launchId, workspace, slotId, providerConversationId });
}

/** The bound facts the route/tuple/generation/freshness evaluation reads (never the pinned held context). */
type BindingFacts = Omit<CommitmentFacts, "heldContext">;

/** The shared route/tuple/generation evaluation (no time). */
export type WindowsClaudeAttachSelectorBindingEvaluation =
  | { readonly ok: true; readonly bootstrapGeneration: string }
  | { readonly ok: false; readonly reason: WindowsClaudeAttachSelectorCommitmentReason };

function evaluateRouteBinding(input: {
  readonly facts: BindingFacts;
  readonly target: WindowsClaudeAttachSelectorCommitmentTarget;
  readonly route: NativeClaudeAttachRoute;
}): WindowsClaudeAttachSelectorBindingEvaluation {
  try {
    const { facts, target, route } = input;
    if (!isRecord(facts) || !isRecord(target) || !isRecord(route)) return { ok: false, reason: "invalid-input" };
    if (typeof facts.selector !== "string" || !CLAUDE_SHORT_JOB_ID.test(facts.selector)) {
      return { ok: false, reason: "invalid-input" };
    }
    if (typeof facts.sessionId !== "string" || facts.sessionId !== target.providerConversationId) {
      return { ok: false, reason: "observation-mismatch" };
    }
    if (typeof facts.workspace !== "string" || facts.workspace !== target.workspace) {
      return { ok: false, reason: "observation-mismatch" };
    }
    if (typeof facts.providerVersion !== "string" || facts.providerVersion.length === 0) {
      return { ok: false, reason: "invalid-input" };
    }
    // The approved route storage's own exact-tuple rule; it also validates the
    // route's shape, so a malformed route never matches.
    if (!isNativeClaudeAttachRouteForTarget(route, {
      workspace: target.workspace,
      slotId: target.slotId,
      providerConversationId: target.providerConversationId,
    })) {
      return { ok: false, reason: "route-mismatch" };
    }
    if (route.launchId !== target.launchId) return { ok: false, reason: "route-mismatch" };
    // The route's bootstraps must name one host generation; the storage already
    // guarantees this, and it is re-checked here so a hand-built route cannot
    // mix generations.
    const statusBootstrap = route.statusBootstrap;
    const mcpBootstrap = route.mcpBootstrap;
    const reviewBootstrap = route.reviewBootstrap;
    if (!isRecord(statusBootstrap) || !isRecord(mcpBootstrap)) return { ok: false, reason: "route-mismatch" };
    const generation = statusBootstrap.generation;
    if (typeof generation !== "string" || generation.length === 0) return { ok: false, reason: "route-mismatch" };
    if (mcpBootstrap.generation !== generation) return { ok: false, reason: "route-mismatch" };
    if (reviewBootstrap !== undefined
      && (!isRecord(reviewBootstrap) || reviewBootstrap.generation !== generation)) {
      return { ok: false, reason: "route-mismatch" };
    }
    return { ok: true, bootstrapGeneration: generation };
  } catch {
    return { ok: false, reason: "invalid-input" };
  }
}

/** Freshness is a separate, pure check so the authority paths can sample late. */
function freshnessReason(facts: BindingFacts, now: number, maxAgeMs: number): WindowsClaudeAttachSelectorCommitmentReason | undefined {
  const issuedAtMs = facts.issuedAtMs;
  if (typeof issuedAtMs !== "number" || !Number.isFinite(issuedAtMs)) return "invalid-input";
  if (typeof now !== "number" || !Number.isFinite(now)) return "invalid-input";
  if (typeof maxAgeMs !== "number" || !Number.isSafeInteger(maxAgeMs) || maxAgeMs <= 0) return "invalid-input";
  const age = now - issuedAtMs;
  if (!Number.isFinite(age) || age < 0 || age > maxAgeMs) return "stale";
  return undefined;
}

/**
 * The pure core every commitment passes through, exported for portable tests:
 * the route/tuple/generation binding plus freshness at the caller-supplied
 * `now`. It performs no IO, cannot read the retention registry, and never
 * throws. Authority-bearing mint and commit do not accept a caller time; they
 * sample `performance.now()` themselves.
 */
export function evaluateWindowsClaudeAttachSelectorBinding(input: {
  readonly facts: BindingFacts;
  readonly target: WindowsClaudeAttachSelectorCommitmentTarget;
  readonly route: NativeClaudeAttachRoute;
  readonly now: number;
  readonly maxAgeMs: number;
}): WindowsClaudeAttachSelectorBindingEvaluation {
  try {
    const binding = evaluateRouteBinding(input);
    if (!binding.ok) return binding;
    const stale = freshnessReason(input.facts, input.now, input.maxAgeMs);
    return stale === undefined ? binding : { ok: false, reason: stale };
  } catch {
    return { ok: false, reason: "invalid-input" };
  }
}

/** The private canonical fingerprint of one validated route, or `undefined` when it cannot be canonicalized. */
function routeFingerprint(route: NativeClaudeAttachRoute): string | undefined {
  try {
    return createHash("sha256").update(canonicalStableJson(route)).digest("hex");
  } catch {
    return undefined;
  }
}

/**
 * Mint one one-use client-attempt commitment from a native held-workspace
 * held-context observation, binding its privately retained unique verified
 * selector to the exact saved private route and slot. The target is snapshotted
 * before I/O, the route is fingerprinted at mint, and freshness is sampled after
 * the read. Never rejects and never throws; every failure is a closed refusal.
 */
export async function mintWindowsNativeClaudeAttachSelectorCommitment(
  input: WindowsClaudeAttachSelectorCommitmentInput,
): Promise<WindowsClaudeAttachSelectorCommitmentResult> {
  try {
    if (input === null || typeof input !== "object" || Array.isArray(input)) return refused("invalid-input");
    const request = input as WindowsClaudeAttachSelectorCommitmentInput;
    const observation = request.observation;
    const target = snapshotTarget(request.target);
    const readRoute = request.readRoute;
    if (observation === null || typeof observation !== "object") return refused("invalid-input");
    if (typeof readRoute !== "function") return refused("invalid-input");
    if (target === undefined) return refused("invalid-input");

    const admission = admitHeldObservation(observation);
    if (!admission.ok) return refused(admission.reason);

    // The retained selector is reachable only by this exact observation object.
    const retained = RETAINED_SELECTORS.get(observation);
    if (retained === undefined) return refused("no-retained-selector");
    if (retained.sessionId !== target.providerConversationId || retained.workspace !== target.workspace) {
      return refused("observation-mismatch");
    }
    // This exact observation admits one commitment, ever. The authoritative
    // check is repeated synchronously before the token is published; this first
    // one only avoids reading a route that could never be bound.
    if (MINTED_OBSERVATIONS.has(observation)) return refused("already-minted");

    // Read the saved private route through the injected seam; never a guess.
    let read: NativeClaudeAttachRouteReadResult;
    try {
      read = await readRoute(target.launchId);
    } catch {
      return refused("route-unavailable");
    }
    if (read === null || typeof read !== "object" || read.status !== "loaded") return refused("route-unavailable");

    const facts: CommitmentFacts = Object.freeze({
      selector: retained.selector,
      sessionId: retained.sessionId,
      workspace: retained.workspace,
      providerVersion: retained.providerVersion,
      image: retained.image,
      configStamp: retained.configStamp,
      heldContext: retained.heldContext,
      issuedAtMs: retained.issuedAtMs,
    });
    // Detach one plain snapshot of the loaded route and use it for BOTH the
    // tuple/generation validation and the fingerprint, so an accessor-backed
    // read result can never validate one route and hash another.
    const route = structuredClone(read.route);
    const binding = evaluateRouteBinding({ facts, target, route });
    if (!binding.ok) return refused(binding.reason);
    const fingerprint = routeFingerprint(route);
    if (fingerprint === undefined) return refused("invalid-input");
    // Freshness is sampled on the same monotonic timebase as the observation,
    // after the route read and comparison, with no await before publication.
    const stale = freshnessReason(facts, performance.now(), retained.maxAgeMs);
    if (stale !== undefined) return refused(stale);
    // No await exists between this check and the mark, so two concurrent mints
    // from this exact observation cannot both publish a handle.
    if (MINTED_OBSERVATIONS.has(observation)) return refused("already-minted");
    MINTED_OBSERVATIONS.add(observation);

    const token = Object.freeze({
      brand: "windows-claude-attach-selector-commitment",
    }) as WindowsClaudeAttachSelectorCommitmentToken;
    // The record itself stays mutable only in `consumed` (the one-use flag); its
    // bound facts, target, reader, fingerprint, and age are frozen. The only
    // reference to it is this WeakMap, keyed by the opaque token the caller holds.
    const record: CommitmentRecord = {
      facts,
      target,
      readRoute,
      routeFingerprint: fingerprint,
      maxAgeMs: retained.maxAgeMs,
      consumed: false,
    };
    COMMITMENTS.set(token, record);
    return Object.freeze({ status: "minted", token });
  } catch {
    // A throwing getter, proxy trap, or malformed value is a refusal, never an exception.
    return refused("invalid-input");
  }
}

/**
 * Commit the one owned client attempt behind a minted handle. The handle is
 * consumed by this first call regardless of outcome, so a second (duplicate)
 * use is always refused. The saved route is re-read and must equal both the
 * exact tuple and the private fingerprint bound at mint; freshness is sampled
 * only after that read and every comparison, immediately before the grant is
 * published. Never rejects and never throws.
 */
export async function consumeWindowsNativeClaudeAttachSelectorCommitment(
  input: WindowsClaudeAttachSelectorCommitmentConsumeInput,
): Promise<WindowsClaudeAttachClientAttemptResult> {
  try {
    if (input === null || typeof input !== "object" || Array.isArray(input)) return commitRefused("invalid-input");
    const request = input as WindowsClaudeAttachSelectorCommitmentConsumeInput;
    const token = request.token;
    // A handle that is not an object at all is malformed input; an object this
    // module never minted is an unknown commitment. Both fail closed.
    if (token === null || typeof token !== "object" || Array.isArray(token)) return commitRefused("invalid-input");
    const record = COMMITMENTS.get(token);
    if (record === undefined) return commitRefused("unknown-commitment");
    if (record.consumed) return commitRefused("already-consumed");
    // The first commit call is the one and only owned client attempt; it is
    // consumed regardless of the outcome below, so no replay or retry exists.
    record.consumed = true;

    // Compare the saved route again at commit. The reader is called without a
    // receiver: it must never see (or modify) this private record.
    const { readRoute } = record;
    let read: NativeClaudeAttachRouteReadResult;
    try {
      read = await readRoute(record.target.launchId);
    } catch {
      return commitRefused("route-changed");
    }
    if (read === null || typeof read !== "object" || read.status !== "loaded") return commitRefused("route-changed");

    // One detached route snapshot serves both validation and fingerprinting.
    const route = structuredClone(read.route);
    const binding = evaluateRouteBinding({ facts: record.facts, target: record.target, route });
    if (!binding.ok) return commitRefused("route-changed");
    // A republish with the same target tuple, a new generation, a new revision,
    // or any other route change never matches the route bound at mint.
    const fingerprint = routeFingerprint(route);
    if (fingerprint === undefined || fingerprint !== record.routeFingerprint) return commitRefused("route-changed");
    // Freshness is sampled last, after the read and every comparison, with no
    // await before the grant is published.
    const stale = freshnessReason(record.facts, performance.now(), record.maxAgeMs);
    if (stale !== undefined) return commitRefused(stale);

    const grant: WindowsClaudeAttachClientAttemptGrant = Object.freeze({
      authority: "client-attempt-only",
      selector: record.facts.selector,
      sessionId: record.facts.sessionId,
      workspace: record.facts.workspace,
      slotId: record.target.slotId,
      launchId: record.target.launchId,
      bootstrapGeneration: binding.bootstrapGeneration,
      providerVersion: record.facts.providerVersion,
      image: record.facts.image,
      configStamp: record.facts.configStamp,
      heldContext: record.facts.heldContext,
      freshUntilMs: record.facts.issuedAtMs + record.maxAgeMs,
    });
    // Only this exact frozen object is an issued grant; a copy is never one.
    ISSUED_GRANTS.add(grant);
    return Object.freeze({ status: "committed", grant });
  } catch {
    // A throwing getter, proxy trap, or malformed value is a refusal, never an exception.
    return commitRefused("invalid-input");
  }
}

/**
 * Grants this module issued that nobody has claimed yet, keyed by the exact
 * frozen grant object (never a copy or reconstruction).
 */
const ISSUED_GRANTS = new WeakSet<object>();

/**
 * Claim one issued grant for its single launch attempt. Returns `true` exactly
 * once, and only for the exact object a commit returned. A copy, a hand-built
 * look-alike, or a second claim returns `false`, so a grant can never start a
 * second attempt (no replay). The grant itself is neither changed nor exposed.
 * Never throws.
 */
export function claimWindowsClaudeAttachClientAttemptGrant(grant: unknown): boolean {
  try {
    if (grant === null || typeof grant !== "object") return false;
    if (!ISSUED_GRANTS.has(grant)) return false;
    ISSUED_GRANTS.delete(grant);
    return true;
  } catch {
    return false;
  }
}
