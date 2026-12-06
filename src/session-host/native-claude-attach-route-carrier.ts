/**
 * #912 Windows bridge foundation: the closed carrier of ONE hosted Claude
 * launch's private durable attach-route reference (carrier slice only — no host
 * activation, no launcher wiring, no storage, inventory, custody, or callback
 * work lives here, and nothing in this module claims that a route was read, a
 * job is managed, or a child was armed).
 *
 * Why the reference needs a second channel. The durable attach route
 * (./native-claude-attach-routing-store) is the one indirection that lets a
 * hosted Claude conversation outlive its host: the launch inherits the EXACT
 * path of this launch's private seed, and every credential it needs comes from
 * the CURRENT host's route read through that seed. On macOS and Linux that
 * pointer rides the per-launch child-environment marker
 * (`CLAUDE_ATTACH_ROUTE_ENV`, ./native-hook-relay and ./native-review-hook-relay).
 * A hosted Windows probe of the shipped provider (Claude Code 2.1.336: one plain
 * Left, then the native selected-Enter) showed that channel cannot be relied on
 * there. The original exact transcript carried one `continued-in` provider UUID;
 * the inherited per-launch `--settings` hook script ran twice — once for an
 * unrelated `SessionStart(startup)` and once for the real `SessionStart(fork)` —
 * with the exact working directory and the provider's own inbox variables
 * present, yet NEITHER the fork nor the helper carried any of the original
 * launch's status or review bootstrap environment, nor an arbitrary test canary.
 * The provider reproduces the cwd and its own variables and drops the host's
 * per-launch environment, so on Windows the route pointer must travel inside the
 * one thing the provider copies faithfully into the child it forks: the argv of
 * the command THIS host generated for it.
 *
 * What a carrier is, exactly: the optional, closed, Windows-only pair
 * `--claude-attach-route <exact seed path>` appended to the argv of a generated
 * hosted-Claude command, so the provider hands that pair to the child verbatim
 * and the child performs the store's one seed-bound read
 * (`readNativeClaudeAttachRoute`) on the exact path it was given. The pointer is
 * a path and nothing else: the seed, the per-launch secret, every bootstrap
 * token, the broker endpoint, and the host generation stay in the private store,
 * so no credential ever enters provider command text, provider argv, a generated
 * configuration file, or a child environment.
 *
 * Contract:
 * - The option is absent unless a caller supplies it. With no option every
 *   generated command, on every platform, stays byte for byte what it was before
 *   this module existed.
 * - The carrier is Windows-only. A supplied locator on any other platform is a
 *   refusal, never a silently ignored option: POSIX already has the working
 *   environment marker, and an ignored opt-in would leave a launch configured as
 *   though its route were carried.
 * - The locator is validated before it is used, by the store's OWN rule and under
 *   the launch's own path flavor: a drive-rooted, canonical, control-free,
 *   bounded `<state root>\native-claude-attach-route\<32 lowercase hex>.seed.json`
 *   whose every byte equals what the store itself derives from its base name
 *   (`nativeClaudeAttachSeedPath`), which is exactly the spelling
 *   `readNativeClaudeAttachRoute` accepts and nothing else. Shape only: the
 *   ownership, permission, regular-file, and content proofs belong to that
 *   canonical reader, which re-runs them in the child.
 * - Anything the pointer could be confused with is refused, never repaired. A
 *   non-canonical spelling (forward slashes, `.` or `..` segments, a doubled
 *   separator), a drive-less or UNC or `\\?\` device spelling, a component Win32
 *   would trim (a trailing dot or space), the route sibling `<launchId>.json`
 *   instead of the seed, or a well-named seed outside the store's own directory
 *   is `ambiguous-locator`; an unusable or malformed value is `invalid-locator`.
 *   A refusal is final: this carrier has NO inline fallback of any kind, because
 *   the only thing an inline fallback could carry is a previous host generation's
 *   credential, which is precisely the stale-generation traffic the broker
 *   refuses. A caller that is refused declines the lane it was preparing; it
 *   never emits the unmarked command it would have emitted without the option.
 */

import { Buffer } from "node:buffer";
import { win32 as windowsPath } from "node:path";

import {
  NATIVE_CLAUDE_ATTACH_ROUTE_DIRNAME,
  isNativeClaudeAttachLaunchId,
} from "./native-claude-attach-routing-store";

/**
 * The one closed flag a generated hosted-Claude command uses to name this
 * launch's private route seed. It is a fixed literal of this module: no caller
 * chooses a flag name, no flag is configurable, and no second spelling exists.
 */
export const NATIVE_CLAUDE_ATTACH_ROUTE_ARG = "--claude-attach-route";

/**
 * Largest pointer this carrier will place in a generated command. It matches the
 * pointer bound the relays already apply to a route marker
 * (`MAX_CLAUDE_ATTACH_ROUTE_PATH_BYTES` in ./native-hook-relay and
 * ./native-review-hook-relay), so a pointer this carrier emits is never one the
 * child would refuse on size alone.
 */
export const MAX_NATIVE_CLAUDE_ATTACH_ROUTE_LOCATOR_BYTES = 4096;

/**
 * Closed reasons a supplied locator was refused. A refusal always means the
 * caller declines its lane: nothing here degrades to an unmarked command, and no
 * reason ever carries the rejected value, a path, or a credential.
 */
export type NativeClaudeAttachRouteCarrierReason =
  /** A locator was supplied for a platform whose provider child this channel does not serve. */
  | "unsupported-platform"
  /** The value cannot be a pointer at all: wrong type, empty, oversized, control-bearing, or not a file path. */
  | "invalid-locator"
  /** The value names something a pointer could be confused with, so its exact target is not provable. */
  | "ambiguous-locator";

/** The outcome of resolving one optional locator. */
export type NativeClaudeAttachRouteCarrier =
  /** No option: every generated command stays exactly as it was. */
  | { readonly carrier: "absent" }
  /**
   * The exact, validated seed path and the exact argv pair a generated command
   * appends. `seedPath` is the caller's own byte string, unchanged.
   */
  | { readonly carrier: "ready"; readonly seedPath: string; readonly argv: readonly [string, string] }
  /** A supplied locator was refused; the caller declines the lane it was preparing. */
  | { readonly carrier: "refused"; readonly reason: NativeClaudeAttachRouteCarrierReason };

/** Input for one resolution. The caller owns every field; none is mutated. */
export interface NativeClaudeAttachRouteCarrierInput {
  /** The launch's platform, as the preparing lane already resolved it. */
  readonly platform: NodeJS.Platform;
  /**
   * The exact private seed path this launch's route was published under, or
   * nothing when the launch is not marked for a durable route. Anything other
   * than `undefined` counts as marked, so a marked launch can be refused.
   */
  readonly attachRouteSeedPath?: unknown;
}

/** Control characters and the line separators a shell or provider could split on. */
const DISALLOWED_CHARACTERS = /[\u0000-\u001f\u007f\u2028\u2029]/u;
/** A drive-rooted Windows file path: `X:\…` or `X:/…`, and nothing else. */
const DRIVE_ROOTED = /^[A-Za-z]:[\\/]/u;
/**
 * Characters the Windows file system refuses inside one path component. The
 * drive colon sits before the first separator and so never reaches this check,
 * and `/` and `\` are the separators themselves.
 */
const ILLEGAL_COMPONENT_CHARACTER = /[<>:"|?*]/u;
/**
 * Names the Win32 parser resolves to a device instead of the file they spell, in
 * any extension form (`NUL.json` included) and any casing — including the
 * superscript-digit aliases of `COM1`–`COM3` and `LPT1`–`LPT3`, which are the
 * same devices. `COM0` and `LPT0` are kept in the set although the parser does
 * not resolve them: no store seed can ever carry a name from this set, so the
 * wider refusal costs nothing and closes a question rather than betting on it. A
 * trailing space is trimmed before the name is compared, because that is what the
 * parser does before it looks the name up.
 */
const RESERVED_DEVICE_NAME = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])$/iu;
/** The store's own seed base name, which supplies the launch reference. */
const SEED_BASENAME = new RegExp("^([0-9a-f]{32})\\.seed\\.json$");
/** A Win32 parser trims a trailing dot or space, so such a name is not the file it spells. */
const TRIMMED_COMPONENT = /[. ]$/u;

const NO_ARGV: readonly string[] = Object.freeze([]);

/**
 * Resolve one optional locator. Absent is ordinary; marked is Windows-only,
 * strictly validated, and refused rather than approximated (see the module
 * contract). This performs no IO and never throws.
 */
export function resolveNativeClaudeAttachRouteCarrier(
  input: NativeClaudeAttachRouteCarrierInput,
): NativeClaudeAttachRouteCarrier {
  if (input.attachRouteSeedPath === undefined) return { carrier: "absent" };
  if (input.platform !== "win32") return { carrier: "refused", reason: "unsupported-platform" };
  const value = input.attachRouteSeedPath;
  if (typeof value !== "string") return { carrier: "refused", reason: "invalid-locator" };
  const reason = classifyNativeClaudeAttachRouteLocator(value);
  if (reason !== undefined) return { carrier: "refused", reason };
  return { carrier: "ready", seedPath: value, argv: Object.freeze([NATIVE_CLAUDE_ATTACH_ROUTE_ARG, value] as const) };
}

/**
 * The argv tokens one generated command gains from this carrier: the closed pair
 * when a locator was validated, and nothing at all otherwise. A carrier this
 * module refused never reaches this helper — the caller declines its lane.
 */
export function nativeClaudeAttachRouteArgv(carrier: NativeClaudeAttachRouteCarrier): readonly string[] {
  return carrier.carrier === "ready" ? carrier.argv : NO_ARGV;
}

/**
 * Why one pointer string is unusable, or `undefined` when it is exactly this
 * store's own seed path under the launch's own path flavor. Every rule here is a
 * claim about the STRING the provider will hand the child, never about the file
 * system: the canonical reader owns what the path resolves to.
 */
function classifyNativeClaudeAttachRouteLocator(
  value: string,
): NativeClaudeAttachRouteCarrierReason | undefined {
  if (value.length === 0 || Buffer.byteLength(value, "utf8") > MAX_NATIVE_CLAUDE_ATTACH_ROUTE_LOCATOR_BYTES
    || DISALLOWED_CHARACTERS.test(value)) return "invalid-locator";
  // A UNC share and the `\\?\` / `\\.\` device namespaces both name a file the
  // store never creates, and each has its own parsing rules: not a pointer.
  if (value.startsWith("\\\\")) return "ambiguous-locator";
  if (!DRIVE_ROOTED.test(value)) return "invalid-locator";
  // A component the file system cannot name at all — an illegal character or a
  // name the parser resolves to a device — is never a pointer, however
  // canonical its spelling looks.
  const components = value.split(/[\\/]/u);
  if (components.slice(1).some((component) => ILLEGAL_COMPONENT_CHARACTER.test(component))) return "invalid-locator";
  // Checked on every component but the drive, so a device alias hiding in the
  // state root is refused too: the seed base name's own grammar cannot mask it,
  // because the path this check is about still normalizes and re-derives cleanly.
  if (components.slice(1).some((component) =>
    RESERVED_DEVICE_NAME.test((component.split(".")[0] ?? "").replace(/ +$/u, "")))) return "ambiguous-locator";
  // Canonical spelling only. `normalize` folds separators to `\`, collapses `.`
  // and `..`, and collapses doubled separators, so equality is the proof that
  // the provider, this check, and the store's own reader all name one and the
  // same byte string — a forward-slash or unnormalized spelling is a different
  // string that could resolve elsewhere.
  if (windowsPath.normalize(value) !== value) return "ambiguous-locator";
  const base = windowsPath.basename(value);
  const directory = windowsPath.dirname(value);
  // A root has no base to carry the reference, and a component Win32 would trim
  // does not name the file it spells.
  if (directory === value || base.length === 0) return "invalid-locator";
  if (components.some((component) => TRIMMED_COMPONENT.test(component))) return "ambiguous-locator";
  const reference = SEED_BASENAME.exec(base);
  if (reference === null) {
    // The route sibling (`<launchId>.json`), another launch's record, or a
    // renamed seed: plausible locations a caller could mean.
    return base.toLowerCase().endsWith(".json") ? "ambiguous-locator" : "invalid-locator";
  }
  const launchId = reference[1]!;
  if (!isNativeClaudeAttachLaunchId(launchId)) return "invalid-locator";
  // The store's exact rule, under this platform's flavor: the seed sits directly
  // in the store's own directory inside its state root, spelled exactly as the
  // store derives it. A differently-cased directory, an extra nesting level, or
  // a pair copied out of the store resolves nothing there, so it names nothing here.
  const derived = windowsPath.join(
    windowsPath.join(windowsPath.dirname(directory), NATIVE_CLAUDE_ATTACH_ROUTE_DIRNAME),
    `${launchId}.seed.json`,
  );
  return derived === value ? undefined : "ambiguous-locator";
}
