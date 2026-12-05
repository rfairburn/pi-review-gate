/**
 * TEST-ONLY adapter: ONE fresh jointly held pass over three genuine staged
 * Windows launch-artifact leases (directed fixture support; nothing in `src`
 * imports it and it adds no product API, wiring, or default).
 *
 * Composition. The caller names one exact state root, one benign synthetic
 * image path, and three ORIGINAL lease references in fixed roles — observer
 * (`--settings`), review (`--plugin-dir`), and MCP (the single attached
 * `--mcp-config=`). Each reference is its own lease object, the exact proof it
 * issued, its lane, state-root spelling, and argv tokens. Inputs are copied
 * from own data properties once (no accessor, proxy, inherited, or extra key)
 * before any field is used. Each lease is projected with the existing
 * `projectWindowsLaunchArtifactHeldLayout` (an `authority: "none"` read copy);
 * no authority is taken from a layout and no client-supplied script or text
 * is parsed. The state root and the image are pinned from independently
 * opened handles through `bindWindowsPathIdentity`; a missing, zero,
 * oversized (more than 32-bit volume or 64-bit index), foreign, cross-volume,
 * or duplicated identity refuses — nothing is synthesized. Each layout must be
 * exactly its role's staged shape (the lease-relative `.` sentinel, the fixed
 * children, the projection's own argv), and the composed fixture spec's
 * canonical plan (`planWindowsJointLaunchFence`) must match every staged
 * entry, parent, child set, and pin one to one.
 *
 * Measured pass. Exactly ONE real `proveWindowsJointLaunchFence` call (the
 * existing read-only helper, trusted System32 interpreter resolved by the
 * module itself, unchanged rights and checks) through a call-through spawn
 * that only counts. Its single synchronous owner vote first runs the optional
 * closed fixture action — implemented here and run synchronously; no caller
 * callback is ever accepted — then re-projects every ORIGINAL lease
 * reference, requires the identical layout, and checks every recorded lease
 * deadline against one fresh monotonic timestamp taken after all three
 * projections; then it compares every held object's role, path, and pin —
 * ancestors included, against privately kept handle-bound pins the helper
 * itself does not take — and every lane file's exact size, complete SHA-256,
 * and link count to the expected staged layout: never a Node reread of path
 * contents, and never `verifyWindowsLaunchArtifactProof`. After a closed
 * `rechecked-and-released` result the held objects are compared again and the
 * original references are re-projected once more (same deadline rule). Any refusal, mismatch,
 * throw, or uncertainty refuses; nothing is retried and no earlier verdict is
 * reused.
 *
 * Result. A frozen `authority: "none"` record of closed codes, counts, and
 * timings only: no path, identity, digest, content, handle, or object dump.
 * It grants nothing: it is not a spawn permit, not lease or release authority,
 * and it does not claim that any later process reads these objects, nor that
 * this pass replaces the fenced store edges or a managed backend.
 */
import { spawn as nodeSpawn } from "node:child_process";
import { closeSync, constants as fsConstants, fstatSync, lstatSync, openSync, type BigIntStats } from "node:fs";
import { win32 } from "node:path";
import { isDeepStrictEqual, types as utilTypes } from "node:util";

import { resolveWindowsClaudePowerShell } from "../src/session-host/native-windows-claude-host-composition";
import {
  WINDOWS_JOINT_LAUNCH_FENCE_MAX_DEADLINE_MS,
  planWindowsJointLaunchFence,
  proveWindowsJointLaunchFence,
  type WindowsJointLaunchFenceHeldObject,
  type WindowsJointLaunchFenceHelperSettlement,
  type WindowsJointLaunchFenceHelperStage,
  type WindowsJointLaunchFencePlanEntry,
  type WindowsJointLaunchFenceRefusal,
  type WindowsJointLaunchFenceSpawn,
  type WindowsJointLaunchFenceSpec,
} from "../src/session-host/native-windows-joint-launch-fence";
import {
  WINDOWS_LAUNCH_ARTIFACT_LEASE_PREFIX,
  bindWindowsPathIdentity,
  projectWindowsLaunchArtifactHeldLayout,
  releaseWindowsLaunchArtifactProofLease,
  type WindowsLaunchArtifactHeldLayout,
  type WindowsLaunchArtifactHeldLayoutEntry,
  type WindowsLaunchArtifactLane,
  type WindowsLaunchArtifactLease,
  type WindowsLaunchArtifactProof,
  type WindowsObjectIdentity,
} from "../src/session-host/native-windows-launch-artifact-lease";

/* --------------------------------------------------------------- vocabulary */

export type JointLeaseRole = "observer" | "review" | "mcp";
export const JOINT_LEASE_ROLES: readonly JointLeaseRole[] = Object.freeze(["observer", "review", "mcp"] as const);

/** The fixed lane of each role. */
export const JOINT_LEASE_ROLE_LANES: Readonly<Record<JointLeaseRole, WindowsLaunchArtifactLane>> = Object.freeze({
  observer: "native-hook-observer",
  review: "native-review-hook",
  mcp: "native-mcp-config",
});

/** The existing helper's maximum end-to-end budget; never widened. */
export const JOINT_LEASE_FENCE_DEADLINE_MS = WINDOWS_JOINT_LAUNCH_FENCE_MAX_DEADLINE_MS;
/** Every lease must outlive the whole pass by at least this much, or nothing starts. */
export const JOINT_LEASE_TTL_MARGIN_MS = 5_000;

export type JointLeaseFenceRefusal =
  /** The input or event set was not exact own data. */
  | "invalid-input"
  /** Not a Windows host. */
  | "unsupported-platform"
  /** A lease reference did not project (changed, foreign, expired, released, failed, mismatched). */
  | "lease-refused"
  /** The state root or image could not be pinned from a held handle. */
  | "identity-unbound"
  /** A layout was not its role's exact staged shape, or did not match the canonical plan. */
  | "layout-mismatch"
  /** A lease could expire before the pass's deadline. */
  | "ttl-insufficient"
  /** The fixture event, a re-projection, or a lease check invalidated the hold before the vote. */
  | "invalidated-at-hold"
  /** A held object differed from the expected staged layout at the vote. */
  | "ring-mismatch"
  /** The existing helper refused on its own (see `fenceRefusal` / `helperStage`). */
  | "fence-refused"
  /** The final held objects differed, or the helper was not observed closed. */
  | "result-mismatch"
  /** A lease reference no longer projected identically after the release. */
  | "revoked-after-release";

export interface JointLeaseFenceMeasurement {
  readonly authority: "none";
  readonly outcome: "held-rechecked-released" | "refused";
  readonly refusal?: JointLeaseFenceRefusal;
  readonly fenceRefusal?: WindowsJointLaunchFenceRefusal;
  readonly helperStage?: WindowsJointLaunchFenceHelperStage;
  readonly helper: WindowsJointLaunchFenceHelperSettlement;
  readonly counts: {
    readonly leases: number;
    /** Objects in the canonical plan (ancestors, image, state root, lane objects). */
    readonly heldObjects: number;
    readonly laneObjects: number;
    readonly laneFiles: number;
    /** Real helper spawns observed through the call-through probe. */
    readonly helperSpawns: number;
    /** Of those, spawns of exactly the System32 interpreter the unchanged resolver names. */
    readonly trustedInterpreterSpawns: number;
    readonly votes: number;
  };
  /** Milliseconds, rounded to 0.1. */
  readonly timings: {
    /** Snapshot, projections, handle pins, composition (before the measured pass). */
    readonly composeMs: number;
    /** The measured pass: TTL gate, the one helper, the vote, the result, and the final re-projection. */
    readonly passMs: number;
    readonly heldAfterMs?: number;
    readonly settledAfterMs?: number;
  };
}

/** One original lease reference: exactly what verification would be given. */
export interface JointLeaseRef {
  readonly lease: WindowsLaunchArtifactLease;
  readonly proof: unknown;
  readonly lane: WindowsLaunchArtifactLane;
  readonly stateRoot: string;
  readonly operand: readonly string[];
}

export interface JointLeaseFenceInput {
  readonly stateRoot: string;
  readonly image: string;
  readonly observer: JointLeaseRef;
  readonly review: JointLeaseRef;
  readonly mcp: JointLeaseRef;
}

/**
 * Closed fixture actions, implemented by this adapter and run synchronously
 * inside the hold before the vote's checks (a caller callback could queue
 * work that runs after the vote's checks but before the grant is sent):
 * - `probe-writes`: every held lane file and the image must refuse a write
 *   open; one that opens withholds the vote;
 * - `revoke-review`: release exactly the original review lease through its
 *   original proof (`releaseWindowsLaunchArtifactProofLease`), never through a
 *   member of the lease instance; a failed revocation withholds the vote.
 */
export type JointLeaseFenceAction = "probe-writes" | "revoke-review";

export interface JointLeaseFenceEvents {
  readonly onHeld?: JointLeaseFenceAction;
}

/* ------------------------------------------------------------- own data copy */

function ownData(value: unknown, keys: readonly string[], optional: readonly string[] = []): Record<string, unknown> | null {
  try {
    if (typeof value !== "object" || value === null || Array.isArray(value) || utilTypes.isProxy(value)) return null;
    const proto: unknown = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return null;
    const out: Record<string, unknown> = Object.create(null);
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key !== "string" || (!keys.includes(key) && !optional.includes(key))) return null;
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (descriptor === undefined || !descriptor.enumerable || !Object.hasOwn(descriptor, "value")) return null;
      out[key] = descriptor.value;
    }
    return keys.every((key) => Object.hasOwn(out, key)) ? out : null;
  } catch {
    return null;
  }
}

function ownTokens(value: unknown): readonly string[] | null {
  try {
    if (!Array.isArray(value) || utilTypes.isProxy(value) || Object.getPrototypeOf(value) !== Array.prototype) return null;
    const length = Object.getOwnPropertyDescriptor(value, "length")?.value as unknown;
    if (typeof length !== "number" || length < 1 || length > 2 || Reflect.ownKeys(value).length !== length + 1) return null;
    const out: string[] = [];
    for (let index = 0; index < length; index += 1) {
      const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
      if (descriptor === undefined || !Object.hasOwn(descriptor, "value") || typeof descriptor.value !== "string") return null;
      out.push(descriptor.value);
    }
    return Object.freeze(out);
  } catch {
    return null;
  }
}

interface Snapshot {
  readonly stateRoot: string;
  readonly image: string;
  readonly refs: Readonly<Record<JointLeaseRole, JointLeaseRef>>;
}

function snapshotInput(input: unknown): Snapshot | null {
  const top = ownData(input, ["stateRoot", "image", ...JOINT_LEASE_ROLES]);
  if (top === null || typeof top.stateRoot !== "string" || typeof top.image !== "string") return null;
  const stateRoot = top.stateRoot;
  const refs = Object.create(null) as Record<JointLeaseRole, JointLeaseRef>;
  for (const role of JOINT_LEASE_ROLES) {
    const ref = ownData(top[role], ["lease", "proof", "lane", "stateRoot", "operand"]);
    if (ref === null || typeof ref.lease !== "object" || ref.lease === null || typeof ref.proof !== "object" || ref.proof === null) return null;
    // Fixed roles: the lane and root are the role's, never chosen by the reference.
    if (ref.lane !== JOINT_LEASE_ROLE_LANES[role] || ref.stateRoot !== stateRoot) return null;
    const operand = ownTokens(ref.operand);
    if (operand === null) return null;
    refs[role] = Object.freeze({ lease: ref.lease as WindowsLaunchArtifactLease, proof: ref.proof, lane: JOINT_LEASE_ROLE_LANES[role], stateRoot, operand });
  }
  // Three distinct original leases and proofs.
  const leases = new Set(JOINT_LEASE_ROLES.map((role) => refs[role].lease));
  const proofs = new Set(JOINT_LEASE_ROLES.map((role) => refs[role].proof));
  if (leases.size !== 3 || proofs.size !== 3) return null;
  return Object.freeze({ stateRoot, image: top.image, refs: Object.freeze(refs) });
}

function project(ref: JointLeaseRef): WindowsLaunchArtifactHeldLayout | null {
  const result = projectWindowsLaunchArtifactHeldLayout(ref.proof, {
    lease: ref.lease,
    lane: ref.lane,
    stateRoot: ref.stateRoot,
    operand: [...ref.operand],
  });
  return result.ok ? result.layout : null;
}

/* ---------------------------------------------------------- identity pinning */

const U32_MAX = 0xffff_ffffn;
const U64_MAX = 0xffff_ffff_ffff_ffffn;
const DECIMAL = /^[1-9][0-9]{0,19}$/u;
const SHA256_HEX = /^[0-9a-f]{64}$/u;

/** A complete pinned identity as canonical decimals (and exact size for a file). */
export interface JointLeasePin {
  readonly dev: string;
  readonly ino: string;
  readonly size?: string;
}

/**
 * Pure: bind one pathname stat to one held-handle stat through the reviewed
 * rule, then admit only what the helper can pin: a non-zero volume within 32
 * bits and a non-zero index within 64 bits. Nothing is filled in.
 */
export function pinFromHeld(
  named: { readonly dev: bigint; readonly ino: bigint },
  held: { readonly dev: bigint; readonly ino: bigint; readonly size?: bigint },
  corroborate: () => { readonly dev: bigint; readonly ino: bigint } | undefined,
): JointLeasePin | null {
  if (held.dev <= 0n || held.dev > U32_MAX || held.ino <= 0n || held.ino > U64_MAX) return null;
  if (!bindWindowsPathIdentity({ dev: named.dev, ino: named.ino }, { dev: held.dev, ino: held.ino }, corroborate)) return null;
  const pin: { dev: string; ino: string; size?: string } = { dev: held.dev.toString(10), ino: held.ino.toString(10) };
  if (held.size !== undefined) {
    if (held.size <= 0n || held.size > U64_MAX) return null;
    pin.size = held.size.toString(10);
  }
  return Object.freeze(pin);
}

function heldStats(path: string): BigIntStats | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(path, fsConstants.O_RDONLY);
    return fstatSync(fd, { bigint: true });
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // A failed close of this read-only witness handle changes no verdict.
      }
    }
  }
}

/** Pin one existing directory or file from an independently opened handle (read-only), or `null`. */
export function pinPath(path: string, kind: "directory" | "file"): JointLeasePin | null {
  try {
    const named = lstatSync(path, { bigint: true });
    if (named.isSymbolicLink() || (kind === "directory" ? !named.isDirectory() : !named.isFile())) return null;
    const held = heldStats(path);
    if (held === undefined || (kind === "directory" ? !held.isDirectory() : !held.isFile())) return null;
    const witness = (): WindowsObjectIdentity | undefined => {
      const again = heldStats(path);
      return again === undefined ? undefined : { dev: again.dev, ino: again.ino };
    };
    // A directory pin carries no size (its stat size is not an exact pin).
    return pinFromHeld(named, kind === "file" ? { dev: held.dev, ino: held.ino, size: held.size } : { dev: held.dev, ino: held.ino }, witness);
  } catch {
    return null;
  }
}

/* --------------------------------------------------------------- composition */

type FileEntry = Extract<WindowsLaunchArtifactHeldLayoutEntry, { kind: "file" }>;

/** The fixed relative layout (creation order) and argv shape of each role. */
function roleShape(role: JointLeaseRole, name: string): { relatives: readonly string[]; kinds: readonly ("directory" | "file")[]; lanePath: number; argv: (path: string) => readonly string[] } {
  if (role === "review") {
    return {
      relatives: [".", name, `${name}\\.claude-plugin`, `${name}\\hooks`, `${name}\\.claude-plugin\\plugin.json`, `${name}\\hooks\\hooks.json`],
      kinds: ["directory", "directory", "directory", "directory", "file", "file"],
      lanePath: 1,
      argv: (path) => ["--plugin-dir", path],
    };
  }
  return {
    relatives: [".", name],
    kinds: ["directory", "file"],
    lanePath: 1,
    argv: role === "observer" ? (path) => ["--settings", path] : (path) => [`--mcp-config=${path}`],
  };
}

const LEASE_NAME = new RegExp(`^${WINDOWS_LAUNCH_ARTIFACT_LEASE_PREFIX}[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`, "u");

/** Exact staged shape of one role's layout; the lane path, or `null`. */
function stagedLanePath(role: JointLeaseRole, layout: WindowsLaunchArtifactHeldLayout, stateRoot: string, root: JointLeasePin): string | null {
  if (layout.authority !== "none" || layout.lane !== JOINT_LEASE_ROLE_LANES[role] || layout.stateRoot !== stateRoot) return null;
  if (typeof layout.leaseName !== "string" || !LEASE_NAME.test(layout.leaseName)) return null;
  if (layout.root.dev !== root.dev || layout.root.ino !== root.ino) return null;
  const leaseDir = `${stateRoot}\\${layout.leaseName}`;
  const first = layout.entries[0];
  if (first === undefined || first.relative !== "." || first.kind !== "directory" || first.path !== leaseDir || first.children.length !== 1) return null;
  const name = first.children[0]!;
  if (name.length === 0 || name.includes("\\") || name === "." || name === "..") return null;
  if (role !== "review" && !name.endsWith(".json")) return null;
  const shape = roleShape(role, name);
  if (layout.entries.length !== shape.relatives.length) return null;
  for (const [index, entry] of layout.entries.entries()) {
    if (entry.relative !== shape.relatives[index] || entry.kind !== shape.kinds[index]) return null;
    if (entry.path !== (entry.relative === "." ? leaseDir : `${leaseDir}\\${entry.relative}`)) return null;
    if (!DECIMAL.test(entry.dev) || !DECIMAL.test(entry.ino) || BigInt(entry.dev) > U32_MAX || BigInt(entry.ino) > U64_MAX) return null;
    // One volume: every staged object is on the state root's volume.
    if (entry.dev !== root.dev) return null;
    if (entry.kind === "file") {
      if (!DECIMAL.test(entry.size) || typeof entry.sha256 !== "string" || !SHA256_HEX.test(entry.sha256)) return null;
    } else {
      // Exactly the entries recorded beneath it, by name.
      const below = layout.entries.filter((child) => child !== entry && win32.dirname(child.path) === entry.path).map((child) => win32.basename(child.path)).sort();
      if (!isDeepStrictEqual([...entry.children], below)) return null;
    }
  }
  const lanePath = layout.entries[shape.lanePath]!.path;
  if (!isDeepStrictEqual([...layout.argv], [...shape.argv(lanePath)])) return null;
  return lanePath;
}

/** One expected held object, private to the ring. */
interface Expected {
  readonly path: string;
  readonly role: WindowsJointLaunchFencePlanEntry["role"];
  readonly dev?: string;
  readonly ino?: string;
  readonly size?: string;
  readonly sha256?: string;
}

/** A composed ring: counts only on its face; spec and expectations stay private. */
export interface JointLeaseRing {
  readonly authority: "none";
  readonly heldObjects: number;
  readonly laneObjects: number;
  readonly laneFiles: number;
  /** Pure comparison of one held object list (role, path, pin, size, digest, link count) to the expected staged layout. */
  matches(objects: readonly WindowsJointLaunchFenceHeldObject[]): boolean;
}

const ringSpecs = new WeakMap<JointLeaseRing, WindowsJointLaunchFenceSpec>();

export type JointLeaseRingResult =
  | { readonly ok: true; readonly ring: JointLeaseRing }
  | { readonly ok: false; readonly reason: "layout-mismatch" | "ttl-insufficient" | "identity-unbound" };

/**
 * Pure: compose the fixture spec for exactly these three staged layouts, the
 * pinned state root, and the pinned image; refuse unless the canonical plan
 * matches every staged entry one to one and every lease outlives `passEndAt`
 * by the fixed margin.
 */
export function composeJointLeaseRing(
  layouts: Readonly<Record<JointLeaseRole, WindowsLaunchArtifactHeldLayout>>,
  stateRoot: { readonly path: string } & JointLeasePin,
  image: { readonly path: string } & JointLeasePin,
  /** A complete handle-bound pin for each canonical-plan ancestor (drive root down), or `null`. */
  pinAncestor: (path: string) => JointLeasePin | null,
  passEndAt: number,
): JointLeaseRingResult {
  try {
    if (image.size === undefined || !DECIMAL.test(image.dev) || !DECIMAL.test(image.ino) || !DECIMAL.test(stateRoot.dev) || !DECIMAL.test(stateRoot.ino)) {
      return { ok: false, reason: "identity-unbound" };
    }
    if (image.dev !== stateRoot.dev) return { ok: false, reason: "identity-unbound" };
    const lanePaths = Object.create(null) as Record<JointLeaseRole, string>;
    const staged = new Map<string, WindowsLaunchArtifactHeldLayoutEntry>();
    const identities = new Set<string>([`${image.dev}:${image.ino}`, `${stateRoot.dev}:${stateRoot.ino}`]);
    if (identities.size !== 2) return { ok: false, reason: "layout-mismatch" };
    for (const role of JOINT_LEASE_ROLES) {
      const layout = layouts[role];
      const lanePath = stagedLanePath(role, layout, stateRoot.path, stateRoot);
      if (lanePath === null) return { ok: false, reason: "layout-mismatch" };
      lanePaths[role] = lanePath;
      for (const entry of layout.entries) {
        const identity = `${entry.dev}:${entry.ino}`;
        if (staged.has(entry.path) || identities.has(identity)) return { ok: false, reason: "layout-mismatch" };
        staged.set(entry.path, entry);
        identities.add(identity);
      }
    }
    if (!leasesOutlive(layouts, passEndAt)) return { ok: false, reason: "ttl-insufficient" };
    const spec: WindowsJointLaunchFenceSpec = Object.freeze({
      image: Object.freeze({ path: image.path, dev: image.dev, ino: image.ino, size: image.size }),
      stateRoot: Object.freeze({ path: stateRoot.path, dev: stateRoot.dev, ino: stateRoot.ino }),
      lanes: Object.freeze({
        observer: Object.freeze({ kind: "settings" as const, path: lanePaths.observer }),
        review: Object.freeze({ kind: "plugin" as const, path: lanePaths.review }),
        mcp: Object.freeze({ kind: "mcp-config" as const, path: lanePaths.mcp }),
      }),
      objects: Object.freeze([...staged.values()].map((entry) => Object.freeze({ path: entry.path, dev: entry.dev, ino: entry.ino }))),
    });
    const plan = planWindowsJointLaunchFence(spec);
    if (plan === null) return { ok: false, reason: "layout-mismatch" };
    // The canonical plan, entry by entry, against the staged layout.
    const expected: Expected[] = [];
    let laneObjects = 0;
    let laneFiles = 0;
    for (const entry of plan.entries) {
      if (entry.role === "ancestor") {
        if (entry.pin !== undefined || entry.children !== undefined) return { ok: false, reason: "layout-mismatch" };
        // The helper does not pin ancestors; the ring does, privately, from held handles.
        const pin = pinAncestor(entry.path);
        if (pin === null || pin.size !== undefined || !DECIMAL.test(pin.dev) || !DECIMAL.test(pin.ino) || pin.dev !== stateRoot.dev) {
          return { ok: false, reason: "identity-unbound" };
        }
        const identity = `${pin.dev}:${pin.ino}`;
        if (identities.has(identity)) return { ok: false, reason: "layout-mismatch" };
        identities.add(identity);
        expected.push({ path: entry.path, role: entry.role, dev: pin.dev, ino: pin.ino });
        continue;
      }
      if (entry.role === "image") {
        if (entry.path !== image.path || entry.pin?.dev !== image.dev || entry.pin.ino !== image.ino || entry.pin.size !== image.size) return { ok: false, reason: "layout-mismatch" };
        expected.push({ path: entry.path, role: entry.role, dev: image.dev, ino: image.ino, size: image.size });
        continue;
      }
      if (entry.role === "state-root") {
        if (entry.path !== stateRoot.path || entry.pin?.dev !== stateRoot.dev || entry.pin.ino !== stateRoot.ino) return { ok: false, reason: "layout-mismatch" };
        expected.push({ path: entry.path, role: entry.role, dev: stateRoot.dev, ino: stateRoot.ino });
        continue;
      }
      const own = staged.get(entry.path);
      const parent = plan.entries[entry.parent];
      if (own === undefined || parent === undefined || parent.path !== win32.dirname(own.path)) return { ok: false, reason: "layout-mismatch" };
      if (entry.pin?.dev !== own.dev || entry.pin.ino !== own.ino) return { ok: false, reason: "layout-mismatch" };
      laneObjects += 1;
      if (own.kind === "directory") {
        if (entry.role !== "lane-dir" || !isDeepStrictEqual([...(entry.children ?? [])], [...own.children])) return { ok: false, reason: "layout-mismatch" };
        expected.push({ path: entry.path, role: entry.role, dev: own.dev, ino: own.ino });
      } else {
        if (entry.role !== "lane-file" || entry.children !== undefined) return { ok: false, reason: "layout-mismatch" };
        laneFiles += 1;
        const file = own as FileEntry;
        expected.push({ path: entry.path, role: entry.role, dev: file.dev, ino: file.ino, size: file.size, sha256: file.sha256 });
      }
    }
    if (laneObjects !== staged.size) return { ok: false, reason: "layout-mismatch" };
    const frozenExpected = Object.freeze(expected.map((item) => Object.freeze(item)));
    const ring: JointLeaseRing = Object.freeze({
      authority: "none" as const,
      heldObjects: frozenExpected.length,
      laneObjects,
      laneFiles,
      matches: (objects: readonly WindowsJointLaunchFenceHeldObject[]) => heldMatches(frozenExpected, objects),
    });
    ringSpecs.set(ring, spec);
    return { ok: true, ring };
  } catch {
    return { ok: false, reason: "layout-mismatch" };
  }
}

/** Pure: every lease's own deadline lies beyond `passEndAt` plus the fixed margin. */
export function leasesOutlive(layouts: Readonly<Record<JointLeaseRole, WindowsLaunchArtifactHeldLayout>>, passEndAt: number): boolean {
  return JOINT_LEASE_ROLES.every((role) => {
    const expiresAt: unknown = layouts[role].expiresAt;
    return typeof expiresAt === "number" && Number.isFinite(expiresAt) && expiresAt > passEndAt + JOINT_LEASE_TTL_MARGIN_MS;
  });
}

/**
 * Pure: re-project every original reference (`projectRole`) and require the
 * identical layout; only after ALL three match, read ONE fresh monotonic
 * timestamp and require every recorded lease deadline to lie beyond it, so a
 * lease that expired while a later projection ran is still refused. Any
 * throw or non-finite clock refuses.
 */
export function reprojectedIdentically(
  layouts: Readonly<Record<JointLeaseRole, WindowsLaunchArtifactHeldLayout>>,
  projectRole: (role: JointLeaseRole) => WindowsLaunchArtifactHeldLayout | null,
  now: () => number,
): boolean {
  try {
    for (const role of JOINT_LEASE_ROLES) {
      const again = projectRole(role);
      if (again === null || !isDeepStrictEqual(again, layouts[role])) return false;
    }
    const at = now();
    if (typeof at !== "number" || !Number.isFinite(at)) return false;
    return JOINT_LEASE_ROLES.every((role) => {
      const expiresAt: unknown = layouts[role].expiresAt;
      return typeof expiresAt === "number" && at < expiresAt;
    });
  } catch {
    return false;
  }
}

export type JointLeaseVote =
  | { readonly grant: true }
  | { readonly grant: false; readonly cause: "invalidated-at-hold" | "ring-mismatch" };

/**
 * Pure: the single owner vote. The optional fixture event must complete
 * synchronously: a throw, or ANY returned value (a promise, thenable, or
 * other value), withholds the vote before the lease checks run, so a
 * deferred invalidation returned as a value is never outrun by a grant. A void
 * return alone does not establish synchrony (queued work can still run before
 * the grant is sent), so the measurement passes only its own closed actions.
 * A returned native promise gets a no-op rejection handler. Then
 * every lease must still project identically (`stillStaged`) and the held
 * objects must match (`matches`).
 */
export function jointLeaseVote(onHeld: (() => unknown) | undefined, stillStaged: () => boolean, matches: () => boolean): JointLeaseVote {
  if (onHeld !== undefined) {
    let returned: unknown;
    try {
      returned = onHeld();
    } catch {
      return { grant: false, cause: "invalidated-at-hold" };
    }
    if (returned !== undefined) {
      if (utilTypes.isPromise(returned)) Promise.prototype.then.call(returned, undefined, () => undefined);
      return { grant: false, cause: "invalidated-at-hold" };
    }
  }
  try {
    if (!stillStaged()) return { grant: false, cause: "invalidated-at-hold" };
    if (!matches()) return { grant: false, cause: "ring-mismatch" };
  } catch {
    return { grant: false, cause: "invalidated-at-hold" };
  }
  return { grant: true };
}

function heldMatches(expected: readonly Expected[], objects: readonly WindowsJointLaunchFenceHeldObject[]): boolean {
  try {
    if (!Array.isArray(objects) || objects.length !== expected.length) return false;
    const fileIds = new Set<string>();
    for (const [index, want] of expected.entries()) {
      const held = objects[index]!;
      if (held.path !== want.path || held.role !== want.role) return false;
      // Every held object, ancestors included, carries exactly its pre-pass identity.
      if (want.dev === undefined || want.ino === undefined || held.dev !== want.dev || held.ino !== want.ino) return false;
      if (typeof held.fileId !== "string" || held.fileId.length === 0 || fileIds.has(held.fileId)) return false;
      fileIds.add(held.fileId);
      if (want.role === "image" && held.size !== want.size) return false;
      if (want.role === "lane-file" && (held.size !== want.size || held.sha256 !== want.sha256 || held.links !== 1)) return false;
      if (want.role === "lane-dir" && held.sha256 !== "") return false;
    }
    return true;
  } catch {
    return false;
  }
}

/* --------------------------------------------------------------- measurement */

const round = (ms: number): number => Math.round(ms * 10) / 10;

/**
 * Compose and run ONE jointly held pass over the three original leases (see
 * the module notes). Never throws; starts at most one helper.
 */
export async function measureJointLeaseFence(input: unknown, events: unknown = {}): Promise<JointLeaseFenceMeasurement> {
  const startedAt = performance.now();
  let helperSpawns = 0;
  let trustedInterpreterSpawns = 0;
  let votes = 0;
  let counts = { heldObjects: 0, laneObjects: 0, laneFiles: 0 };
  let composeMs = 0;
  let passStartedAt: number | undefined;
  const finish = (
    outcome: JointLeaseFenceMeasurement["outcome"],
    extra: Partial<Pick<JointLeaseFenceMeasurement, "refusal" | "fenceRefusal" | "helperStage">> & { helper?: WindowsJointLaunchFenceHelperSettlement; heldAfterMs?: number; settledAfterMs?: number } = {},
  ): JointLeaseFenceMeasurement => {
    const end = performance.now();
    if (passStartedAt === undefined) composeMs = end - startedAt;
    return Object.freeze({
      authority: "none" as const,
      outcome,
      ...(extra.refusal !== undefined ? { refusal: extra.refusal } : {}),
      ...(extra.fenceRefusal !== undefined ? { fenceRefusal: extra.fenceRefusal } : {}),
      ...(extra.helperStage !== undefined ? { helperStage: extra.helperStage } : {}),
      helper: extra.helper ?? "not-started",
      counts: Object.freeze({ leases: 3, ...counts, helperSpawns, trustedInterpreterSpawns, votes }),
      timings: Object.freeze({
        composeMs: round(composeMs),
        passMs: passStartedAt === undefined ? 0 : round(end - passStartedAt),
        ...(extra.heldAfterMs !== undefined ? { heldAfterMs: round(extra.heldAfterMs) } : {}),
        ...(extra.settledAfterMs !== undefined ? { settledAfterMs: round(extra.settledAfterMs) } : {}),
      }),
    });
  };
  const refuse = (refusal: JointLeaseFenceRefusal) => finish("refused", { refusal });

  const snapshot = snapshotInput(input);
  const eventSet = ownData(events, [], ["onHeld"]);
  // Only the closed actions: no caller function is ever accepted or run.
  if (snapshot === null || eventSet === null
    || (eventSet.onHeld !== undefined && eventSet.onHeld !== "probe-writes" && eventSet.onHeld !== "revoke-review")) {
    return refuse("invalid-input");
  }
  const action = eventSet.onHeld as JointLeaseFenceAction | undefined;
  if (process.platform !== "win32") return refuse("unsupported-platform");

  // Setup composition: original references only, each projected once.
  const layouts = Object.create(null) as Record<JointLeaseRole, WindowsLaunchArtifactHeldLayout>;
  for (const role of JOINT_LEASE_ROLES) {
    const layout = project(snapshot.refs[role]);
    if (layout === null || !isDeepStrictEqual([...layout.argv], [...snapshot.refs[role].operand])) return refuse("lease-refused");
    layouts[role] = layout;
  }
  const rootPin = pinPath(snapshot.stateRoot, "directory");
  const imagePin = pinPath(snapshot.image, "file");
  if (rootPin === null || imagePin === null) return refuse("identity-unbound");
  const trusted = resolveWindowsClaudePowerShell();
  if (trusted === undefined) return refuse("identity-unbound");
  const composed = composeJointLeaseRing(
    layouts,
    { path: snapshot.stateRoot, ...rootPin },
    { path: snapshot.image, ...imagePin },
    (path) => pinPath(path, "directory"),
    performance.now() + JOINT_LEASE_FENCE_DEADLINE_MS,
  );
  if (!composed.ok) return refuse(composed.reason);
  const ring = composed.ring;
  counts = { heldObjects: ring.heldObjects, laneObjects: ring.laneObjects, laneFiles: ring.laneFiles };
  const spec = ringSpecs.get(ring);
  if (spec === undefined) return refuse("layout-mismatch");
  composeMs = performance.now() - startedAt;

  // The measured pass: its own TTL gate first (no lease may expire inside it).
  passStartedAt = performance.now();
  if (!leasesOutlive(layouts, passStartedAt + JOINT_LEASE_FENCE_DEADLINE_MS)) return refuse("ttl-insufficient");
  // The closed actions, fully synchronous: nothing is queued.
  const onHeld = action === undefined ? undefined : (): void => {
    if (action === "revoke-review") {
      // Proof-bound release: no member of the (mutable) lease instance is read,
      // so no caller code can run in place of the revocation.
      const { lease, proof } = snapshot.refs.review;
      if (releaseWindowsLaunchArtifactProofLease(proof as WindowsLaunchArtifactProof, lease) === undefined) {
        throw new Error("the review lease could not be revoked through its original proof");
      }
      return;
    }
    const files = [snapshot.image, ...JOINT_LEASE_ROLES.flatMap((role) =>
      layouts[role].entries.flatMap((entry) => (entry.kind === "file" ? [entry.path] : [])))];
    for (const path of files) {
      let fd: number;
      try {
        fd = openSync(path, "r+");
      } catch {
        continue;
      }
      closeSync(fd);
      throw new Error("held write-open unexpectedly succeeded");
    }
  };
  const reprojected = (): boolean => reprojectedIdentically(layouts, (role) => project(snapshot.refs[role]), () => performance.now());
  let cause: "invalidated-at-hold" | "ring-mismatch" | undefined;
  let granted = false;
  const spawn: WindowsJointLaunchFenceSpawn = (file, args, options) => {
    helperSpawns += 1;
    if (file === trusted) trustedInterpreterSpawns += 1;
    return nodeSpawn(file, [...args], options);
  };
  const result = await proveWindowsJointLaunchFence(spec, {
    deadlineMs: JOINT_LEASE_FENCE_DEADLINE_MS,
    ownerGrant: (view) => {
      votes += 1;
      if (votes !== 1) return false;
      const vote = jointLeaseVote(onHeld, reprojected, () => ring.matches(view.objects));
      if (!vote.grant) {
        cause = vote.cause;
        return false;
      }
      granted = true;
      return true;
    },
  }, { spawn });

  if (result.status === "refused") {
    const refusal: JointLeaseFenceRefusal = result.reason === "declined" && cause !== undefined ? cause : "fence-refused";
    return finish("refused", {
      refusal,
      fenceRefusal: result.reason,
      helper: result.helper,
      ...(result.helperStage !== undefined ? { helperStage: result.helperStage } : {}),
    });
  }
  const timing = { helper: result.helper, heldAfterMs: result.heldAfterMs, settledAfterMs: result.settledAfterMs };
  if (!granted || result.helper !== "closed" || helperSpawns !== 1 || trustedInterpreterSpawns !== 1 || !ring.matches(result.objects)) {
    return finish("refused", { refusal: "result-mismatch", ...timing });
  }
  // After the exact closed receipt: the original references, once more.
  if (!reprojected()) return finish("refused", { refusal: "revoked-after-release", ...timing });
  return finish("held-rechecked-released", timing);
}
