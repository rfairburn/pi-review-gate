/**
 * #912 prerequisite: the closed contract of the Windows exact-image Claude
 * runner that HOLDS the inventory context (executable, workspace, and selected
 * configuration) from before the child is created until after its owned job
 * settled.
 *
 * ## What this module is
 *
 * Types, one binding literal, and the receipt decoder for
 * ./native-windows-claude-held-context-runner, kept apart from that runner so
 * a later consumer can validate a runner's answer without importing the
 * PowerShell implementation (the same split as the version probe and its
 * runner). Nothing in the launcher, main, instances, or host composition
 * imports it. Its one consumer is the daemon inventory module's explicit
 * held-context observation entry points
 * (`observeWindowsNativeClaudeHeldContextInventory` and its fixture twin),
 * which return an authority-free observation only: it activates nothing and
 * changes no positive resolver, preview, or attach outcome.
 *
 * ## Distinct from the version-only runner, never a fallback to it
 *
 * The reviewed version-only runner declares
 * `binding: "exact-image-no-fallback"` and accepts only `--version` with the
 * probe's allowlist. This contract declares a different binding,
 * {@linkcode WINDOWS_CLAUDE_HELD_CONTEXT_BINDING}, with a different `run`
 * signature, so neither runner can stand in for the other:
 * {@linkcode windowsClaudeHeldContextRun} refuses the version-only runner, and
 * the version probe's own binding check refuses this one. There is no default
 * runner and no generic command runner.
 *
 * ## What a positive receipt states, and what it does not
 *
 * `exactChild: "exited"` carries `heldContext` only when the runner reported,
 * for every object it was given, that it opened the exact path itself without
 * following a reparse point and without delete sharing, that the selected
 * `.claude.json` was held with read-only sharing (so no writer, rename, or
 * replacement could open it while held), that every held directory stayed
 * non-empty for the whole lease (each contains a held, undeletable entry: the
 * next component, the executable, `.claude.json`, or the workspace anchor), so
 * NTFS refuses to convert any of them into a junction or symbolic link in place,
 * that every handle's volume and file
 * identity (and, for the executable and the configuration file, size and
 * stamps) equaled the expected values and every path read back from its handle
 * equaled the requested canonical spelling, and that it rechecked all of that
 * immediately before creating the child, before resuming it, and again after
 * the owned job was witnessed empty and both pipes drained, while every handle
 * was still open.
 *
 * It also states, in both working-directory modes, that before the child was
 * resumed the runner read the suspended child's own process parameters and
 * found its current directory exactly the spec's `cwd` (plus the trailing
 * separator Windows records), its environment block byte-identical to the
 * rendered one, and its command line exactly the leg's fixed command line.
 *
 * ## Working-directory mode (closed, required, never defaulted)
 *
 * Every spec names exactly one {@linkcode WindowsClaudeHeldContextCwdMode}:
 *
 * - `"image-parent"`: the isolated mode. `cwd` is the executable's own held
 *   parent directory and the environment carries no `PWD`.
 * - `"held-workspace"`: `cwd` is exactly (ordinal) the spec's canonical held
 *   `workspace`, the last directory of its held workspace chain, and the
 *   environment is the same reviewed leg environment plus exactly one entry,
 *   {@linkcode WINDOWS_CLAUDE_HELD_CONTEXT_PWD_NAME} = `workspace`. No caller
 *   `PWD` is ever read or honored: the value is the validated workspace.
 *
 * A spec without a mode, with any other mode, or whose `cwd` or environment
 * does not match its mode is refused before anything runs. A receipt names the
 * mode the runner actually rendered (`heldContext.cwdMode`); a consumer must
 * compare it with the mode it asked for, so a held-workspace request can never
 * be satisfied by an image-parent run, or the reverse.
 *
 * It does NOT state that Claude read that configuration object or honored that
 * working directory, that the daemon's actual workspace is the held one, that
 * the build is compatible, or that any attach selector matches: a runner
 * observes its own handles and the suspended child's parameters, not the
 * child's later file accesses. Those facts belong to a later, separately
 * reviewed consumer; this receipt transfers no authority to the current
 * resolver or to attach.
 */
import { WINDOWS_CLAUDE_AGENTS_INVENTORY_ARGS } from "./native-windows-claude-agents-inventory-args";
import { WINDOWS_CLAUDE_VERSION_ARGS } from "./native-windows-claude-version-probe";
import type {
  WindowsDirectVersionRunBounds,
  WindowsDirectVersionRunKind,
  WindowsExecutableIdentity,
  WindowsExpectedDirectory,
  WindowsExpectedImage,
} from "./native-windows-claude-version-probe";

/** The held-context runner's binding declaration (never the version-only one). */
export const WINDOWS_CLAUDE_HELD_CONTEXT_BINDING = "exact-image-held-context-no-fallback" as const;

/** The two fixed legs. Each leg's argv is a frozen constant; a spec never chooses argv. */
export type WindowsClaudeHeldContextLeg = "version" | "inventory";

/** `agents --json --all`: the daemon inventory resolver's own frozen argv (from the shared inert module), not a copy. */
export const WINDOWS_CLAUDE_HELD_CONTEXT_INVENTORY_ARGS: readonly string[] = WINDOWS_CLAUDE_AGENTS_INVENTORY_ARGS;

/** Exact argv per leg. */
export const WINDOWS_CLAUDE_HELD_CONTEXT_ARGS: Readonly<Record<WindowsClaudeHeldContextLeg, readonly string[]>> = Object.freeze({
  version: WINDOWS_CLAUDE_VERSION_ARGS,
  inventory: WINDOWS_CLAUDE_HELD_CONTEXT_INVENTORY_ARGS,
});

/**
 * The closed working-directory modes. `image-parent` runs from the
 * executable's held parent with no `PWD`; `held-workspace` runs from the exact
 * held workspace with `PWD` set to that same path.
 */
export type WindowsClaudeHeldContextCwdMode = "image-parent" | "held-workspace";

/** The one environment name a held-workspace spec adds; its value is always the held workspace. */
export const WINDOWS_CLAUDE_HELD_CONTEXT_PWD_NAME = "PWD";

/** What a positive receipt states about the suspended child's own process parameters. */
export const WINDOWS_CLAUDE_HELD_CONTEXT_CHILD_PARAMETERS = "suspended-cwd-environment-command-line-exact" as const;

/** Whether `value` is exactly one admitted mode (never coerced). */
export function isWindowsClaudeHeldContextCwdMode(value: unknown): value is WindowsClaudeHeldContextCwdMode {
  return value === "image-parent" || value === "held-workspace";
}

/**
 * The exact target environment of a held-workspace leg: the reviewed leg
 * environment plus exactly `PWD` = the held workspace. Throws when the leg
 * environment already names `PWD` in any casing (the reviewed allowlist never
 * carries it), so a stale value can never survive beside the exact one.
 */
export function windowsClaudeHeldWorkspaceLegEnvironment(
  legEnvironment: Readonly<Record<string, string>>,
  workspace: string,
): Readonly<Record<string, string>> {
  if (Object.keys(legEnvironment).some((name) => name.toUpperCase() === WINDOWS_CLAUDE_HELD_CONTEXT_PWD_NAME)) {
    throw new Error("leg environment already names PWD");
  }
  return Object.freeze({ ...legEnvironment, [WINDOWS_CLAUDE_HELD_CONTEXT_PWD_NAME]: workspace });
}

/** The only configuration basename a spec may select. */
export const WINDOWS_CLAUDE_HELD_CONTEXT_CONFIG_BASENAME = ".claude.json";

/** The checkpoints a positive receipt proves, in order. */
export const WINDOWS_CLAUDE_HELD_CONTEXT_CHECKPOINTS: readonly ["before-create", "before-resume", "after-settlement"] =
  Object.freeze(["before-create", "before-resume", "after-settlement"] as const);

/** Identity and stamps the runner must find on the held configuration file. */
export interface WindowsExpectedConfigFile {
  readonly dev: bigint;
  readonly ino: bigint;
  /** Must be positive: an empty file is not an initialized configuration. */
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
  readonly birthtimeNs: bigint;
}

/** The selected configuration: its directory chain and the existing `.claude.json` in it. */
export interface WindowsClaudeHeldConfigSpec {
  /** Which environment name the target reads the selection from. */
  readonly basis: "config-dir" | "user-profile";
  /** Exact canonical drive-absolute directory (never a bare root). */
  readonly dir: string;
  /** Exactly `dir + "\\.claude.json"`. */
  readonly file: string;
  /** Every directory from the drive root down to `dir` inclusive, root first. */
  readonly dirIdentities: readonly WindowsExpectedDirectory[];
  readonly fileIdentity: WindowsExpectedConfigFile;
}

/** One exact held-context run. */
export interface WindowsClaudeHeldContextRunSpec {
  readonly leg: WindowsClaudeHeldContextLeg;
  readonly file: string;
  /** Must equal the leg's frozen argv. */
  readonly args: readonly string[];
  /** Required closed working-directory mode; there is no default. */
  readonly cwdMode: WindowsClaudeHeldContextCwdMode;
  /**
   * `image-parent`: exactly `file`'s own parent directory.
   * `held-workspace`: exactly (ordinal) `workspace`.
   */
  readonly cwd: string;
  /**
   * Must equal, entry for entry, the reviewed inventory leg environment: the
   * version probe allowlist, plus for the inventory leg exactly the one name
   * the selected configuration depends on, plus in `held-workspace` mode
   * exactly `PWD` = `workspace` (in `image-parent` mode there is no `PWD`).
   */
  readonly env: Readonly<Record<string, string>>;
  /** The caller's original verification-time fingerprint of `file`. */
  readonly verified: WindowsExecutableIdentity;
  /** The fingerprint the held executable handle must show; equal to `verified` plus creation time. */
  readonly image: WindowsExpectedImage;
  /**
   * Every ancestor of `file`, drive root first; the last one is the
   * executable's parent (the `cwd` in `image-parent` mode only; in
   * `held-workspace` mode `cwd` is the last `workspaceIdentities` directory).
   */
  readonly ancestorIdentities: readonly WindowsExpectedDirectory[];
  /** Exact canonical drive-absolute workspace directory (never a bare root). */
  readonly workspace: string;
  /** Every directory from the drive root down to `workspace` inclusive, root first. */
  readonly workspaceIdentities: readonly WindowsExpectedDirectory[];
  /**
   * One existing entry directly inside `workspace` (file or directory, never a
   * reparse point), held without delete sharing so the workspace stays
   * non-empty for the whole lease. NTFS refuses to turn a non-empty directory
   * into a junction or symbolic link (`ERROR_DIR_NOT_EMPTY`), and share modes
   * alone cannot stop that conversion (a write-attributes handle is not subject
   * to sharing). An empty workspace has no anchor, so it cannot be leased.
   */
  readonly workspaceAnchor: WindowsClaudeHeldWorkspaceAnchor;
  readonly config: WindowsClaudeHeldConfigSpec;
}

/** The workspace anchor: a single path component and the identity its held handle must show. */
export interface WindowsClaudeHeldWorkspaceAnchor {
  readonly name: string;
  /** Volume serial, file id, and creation time (directory or file). */
  readonly identity: WindowsExpectedDirectory;
}

/** Absolute bounds for one held-context run (the shared exact-image bounds shape). */
export type WindowsClaudeHeldContextRunBounds = WindowsDirectVersionRunBounds;

/** What a positive receipt proves about the held context (see the module header for what it does not). */
export interface WindowsClaudeHeldContextEvidence {
  readonly binding: "held-before-create-through-settlement";
  readonly checkpoints: typeof WINDOWS_CLAUDE_HELD_CONTEXT_CHECKPOINTS;
  readonly image: "exact-path-held-read-share-fingerprint-rechecked";
  readonly ancestors: "non-reparse-held-no-delete-share-rechecked";
  readonly workspace: "exact-canonical-path-held-non-empty-anchor-held-rechecked";
  readonly config: "exact-canonical-file-held-read-share-only-stamps-rechecked";
  /** The working-directory mode the runner rendered and bound; a consumer compares it with the mode it asked for. */
  readonly cwdMode: WindowsClaudeHeldContextCwdMode;
  /** Before resume, the suspended child's current directory, environment block, and command line were exact. */
  readonly childParameters: typeof WINDOWS_CLAUDE_HELD_CONTEXT_CHILD_PARAMETERS;
  /** How many objects the runner held and rechecked (equals the spec's object count). */
  readonly heldObjects: number;
  /** No attach, resolver, compatibility, or "Claude read this" authority comes from this receipt. */
  readonly authority: "none";
}

/**
 * A held-context runner's receipt. `exited` requires the exact child's exit
 * receipt from its owned handle, the before-resume suspended-image proof,
 * every owned handle closed, the kernel empty-job witness, and the held
 * context unchanged at every checkpoint. `context-lost` means the child
 * settled exactly as for `exited`, but the after-settlement recheck failed:
 * there is no evidence. `terminated-before-resume` means the suspended child
 * failed the before-resume proof (image or held context) and never ran.
 * `not-created`, `unsettled`, and `spawn-uncertain` mean what they mean in the
 * version-only contract: nothing started; or the child's fate is unknown.
 */
export type WindowsClaudeHeldContextRunReceipt =
  | { readonly exactChild: "not-created" }
  | {
      readonly exactChild: "exited";
      readonly launch: "suspended-image-name-matched";
      readonly ownedHandles: "closed";
      readonly descendants: "witnessed-empty";
      readonly kind: WindowsDirectVersionRunKind;
      readonly stdout: string;
      readonly outputBytes: number;
      readonly captureCompletedAt: number;
      readonly heldContext: WindowsClaudeHeldContextEvidence;
    }
  | { readonly exactChild: "context-lost"; readonly ownedHandles: "closed"; readonly descendants: "witnessed-empty" }
  | { readonly exactChild: "terminated-before-resume"; readonly ownedHandles: "closed"; readonly descendants: "witnessed-empty" }
  | { readonly exactChild: "unsettled" }
  | { readonly exactChild: "spawn-uncertain" };

/** The restrictive held-context runner seam. Never a general command runner. */
export interface WindowsClaudeHeldContextRunner {
  readonly binding: typeof WINDOWS_CLAUDE_HELD_CONTEXT_BINDING;
  readonly run: (
    spec: WindowsClaudeHeldContextRunSpec,
    bounds: WindowsClaudeHeldContextRunBounds,
    now: () => number,
    signal?: AbortSignal,
  ) => Promise<WindowsClaudeHeldContextRunReceipt>;
}

const RUN_KINDS: ReadonlySet<string> = new Set<WindowsDirectVersionRunKind>([
  "completed", "timeout", "oversized", "abnormal-exit", "output-failed",
]);

/**
 * Every held object of a well-formed spec: ancestors + executable + workspace
 * chain + workspace anchor + config chain + config file.
 */
export function windowsClaudeHeldContextObjectCount(ancestors: number, workspaceChain: number, configChain: number): number {
  return ancestors + 1 + workspaceChain + 1 + configChain + 1;
}

/** Exactly the expected checkpoint tuple, compared on own indices only (a sparse array or overridden method never passes). */
function exactCheckpoints(value: unknown): boolean {
  if (!Array.isArray(value) || value.length !== WINDOWS_CLAUDE_HELD_CONTEXT_CHECKPOINTS.length) return false;
  for (let index = 0; index < WINDOWS_CLAUDE_HELD_CONTEXT_CHECKPOINTS.length; index += 1) {
    if (!Object.prototype.hasOwnProperty.call(value, index)) return false;
    const entry: unknown = value[index];
    if (entry !== WINDOWS_CLAUDE_HELD_CONTEXT_CHECKPOINTS[index]) return false;
  }
  return true;
}

function decodeEvidence(value: unknown): WindowsClaudeHeldContextEvidence | null {
  if (value === null || typeof value !== "object") return null;
  const evidence = value as Record<string, unknown>;
  const { binding, checkpoints, image, ancestors, workspace, config, cwdMode, childParameters, heldObjects, authority } = evidence;
  if (!isWindowsClaudeHeldContextCwdMode(cwdMode) || childParameters !== WINDOWS_CLAUDE_HELD_CONTEXT_CHILD_PARAMETERS) return null;
  if (binding !== "held-before-create-through-settlement"
    || image !== "exact-path-held-read-share-fingerprint-rechecked"
    || ancestors !== "non-reparse-held-no-delete-share-rechecked"
    || workspace !== "exact-canonical-path-held-non-empty-anchor-held-rechecked"
    || config !== "exact-canonical-file-held-read-share-only-stamps-rechecked"
    || authority !== "none") {
    return null;
  }
  if (!exactCheckpoints(checkpoints)) return null;
  // Smallest well-formed spec: drive root + parent, executable, root + workspace, anchor, root + config dir, file.
  if (typeof heldObjects !== "number" || !Number.isSafeInteger(heldObjects) || heldObjects < 8) return null;
  return Object.freeze({
    binding,
    checkpoints: WINDOWS_CLAUDE_HELD_CONTEXT_CHECKPOINTS,
    image,
    ancestors,
    workspace,
    config,
    cwdMode,
    childParameters,
    heldObjects,
    authority,
  });
}

/**
 * The receipt as a frozen, field-by-field copy, or `null` when its shape is
 * anything else or reading it throws. Each field is read once. A consumer must
 * also compare `heldContext.heldObjects` with its own spec's object count and
 * `heldContext.cwdMode` with its own spec's mode.
 */
export function decodeWindowsClaudeHeldContextRunReceipt(receipt: unknown): WindowsClaudeHeldContextRunReceipt | null {
  try {
    if (receipt === null || typeof receipt !== "object") return null;
    const value = receipt as Record<string, unknown>;
    const exactChild = value.exactChild;
    if (exactChild === "not-created" || exactChild === "unsettled" || exactChild === "spawn-uncertain") {
      return Object.freeze({ exactChild });
    }
    if (exactChild === "terminated-before-resume" || exactChild === "context-lost") {
      const ownedHandles = value.ownedHandles;
      const descendants = value.descendants;
      if (ownedHandles !== "closed" || descendants !== "witnessed-empty") return null;
      return Object.freeze({ exactChild, ownedHandles, descendants });
    }
    if (exactChild !== "exited") return null;
    const { launch, ownedHandles, descendants, kind, stdout, outputBytes, captureCompletedAt, heldContext } = value;
    if (launch !== "suspended-image-name-matched" || ownedHandles !== "closed" || descendants !== "witnessed-empty") return null;
    if (typeof kind !== "string" || !RUN_KINDS.has(kind)) return null;
    if (typeof stdout !== "string") return null;
    if (typeof outputBytes !== "number" || !Number.isSafeInteger(outputBytes) || outputBytes < 0) return null;
    if (typeof captureCompletedAt !== "number" || !Number.isFinite(captureCompletedAt)) return null;
    const evidence = decodeEvidence(heldContext);
    if (evidence === null) return null;
    return Object.freeze({
      exactChild: "exited",
      launch,
      ownedHandles,
      descendants,
      kind: kind as WindowsDirectVersionRunKind,
      stdout,
      outputBytes,
      captureCompletedAt,
      heldContext: evidence,
    });
  } catch {
    return null;
  }
}

/**
 * The runner's `run` when it declares exactly the held-context binding;
 * `null` otherwise (including the version-only runner). Read once.
 */
export function windowsClaudeHeldContextRun(runner: unknown): WindowsClaudeHeldContextRunner["run"] | null {
  try {
    if (runner === null || typeof runner !== "object") return null;
    const { binding, run } = runner as WindowsClaudeHeldContextRunner;
    if (binding !== WINDOWS_CLAUDE_HELD_CONTEXT_BINDING || typeof run !== "function") return null;
    return run.bind(runner);
  } catch {
    return null;
  }
}
