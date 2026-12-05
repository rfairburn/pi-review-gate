/**
 * #912: the platform-independent row contract of `claude agents --json --all`.
 *
 * Both inventory resolvers — the POSIX one (./native-claude-daemon-attach) and
 * the Windows exact-image one (./native-windows-claude-daemon-inventory) — read
 * the same provider stdout, so what one row is allowed to look like is ONE
 * contract rather than two that can drift apart. This module holds exactly
 * that, and nothing else: the closed vocabularies the provider prints, the two
 * identity shapes it prints, and the whole-output row parser that decides
 * whether a stdout can be read at all.
 *
 * It answers nothing about a session: no selection, no workspace, no working
 * directory, no process, no platform, no path, no liveness. Those belong to the
 * platform resolver, which owns its own path grammar and its own rules for what
 * a `pid`/`status` pair means on that platform.
 *
 * What is shared, and why:
 *
 * - `kind` is one of the two documented kinds; anything else is unreadable.
 * - a `sessionId` that is PRESENT must be a session UUID, and its case is kept
 *   rather than normalized, so a case variant of a target stays a distinct
 *   ambiguity instead of silently merging two rows;
 * - a row with no `sessionId` stays a row with no `sessionId`: only the caller
 *   decides what an unattributed row costs it (it could be the requested
 *   session, so it can never be ignored);
 * - every `background` row, and any row that supplies an `id` at all, must
 *   supply a well-formed eight-hex short id, because selector uniqueness is
 *   only authoritative over the complete set of ids;
 * - any other shape is `undefined` for the WHOLE output. A partial parse is
 *   never evidence: the unreadable row could be a duplicate selector, a second
 *   row for the requested session, or the requested session itself.
 *
 * Pure; no I/O; never throws — a throwing getter or proxy trap on the parsed
 * value is a refusal (`undefined`), not an exception.
 */

/** The provider's short job id: exactly eight lowercase hex digits (`claude attach`'s selector). */
export const CLAUDE_SHORT_JOB_ID = /^[a-f0-9]{8}$/u;

/** A session UUID as the provider prints it: lowercase 8-4-4-4-12 hex. */
export const CLAUDE_SESSION_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

export type NativeClaudeProviderStatus = "idle" | "busy" | "waiting";
export const PROVIDER_STATUSES: ReadonlySet<string> = new Set<NativeClaudeProviderStatus>(["idle", "busy", "waiting"]);

export type NativeClaudeProviderState = "working" | "blocked" | "done" | "failed" | "stopped";
export const PROVIDER_STATES: ReadonlySet<string> = new Set<NativeClaudeProviderState>([
  "working", "blocked", "done", "failed", "stopped",
]);

export type NativeClaudeProviderWaitingFor =
  | "permission prompt"
  | "input needed"
  | "sandbox request"
  | "worker request"
  | "dialog open";
export const PROVIDER_WAITING_FOR: ReadonlySet<string> = new Set<NativeClaudeProviderWaitingFor>([
  "permission prompt", "input needed", "sandbox request", "worker request", "dialog open",
]);

/** The two documented row kinds. */
export const PROVIDER_KINDS: ReadonlySet<string> = new Set(["interactive", "background"]);

/** One validated row: the fields the resolvers match on, plus the untouched row. */
export interface NativeClaudeAgentsInventoryRow {
  readonly kind: string;
  readonly sessionId: string | undefined;
  readonly id: string | undefined;
  readonly raw: Record<string, unknown>;
}

/** A JSON object with no prototype surprise; anything else is unreadable. */
export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** `undefined` for an absent key as well as for an explicit `undefined` value. */
export function own(row: Record<string, unknown>, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(row, key) ? row[key] : undefined;
}

/** Whether the key is present at all, whatever its value. */
export function hasOwn(row: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(row, key);
}

/**
 * Parse one whole `claude agents --json --all` stdout into rows, validating for
 * EVERY row what uniqueness and selection rely on (see the module header).
 * `undefined` means "this stdout cannot be read at all", which is never the
 * same answer as "no row matches".
 */
export function parseClaudeAgentsInventoryRows(
  stdout: string,
): readonly NativeClaudeAgentsInventoryRow[] | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed)) return undefined;
  const rows: NativeClaudeAgentsInventoryRow[] = [];
  try {
    for (const entry of parsed) {
      if (!isPlainRecord(entry)) return undefined;
      const kind = own(entry, "kind");
      if (typeof kind !== "string" || !PROVIDER_KINDS.has(kind)) return undefined;
      const sessionId = own(entry, "sessionId");
      // Every present identity must be a session UUID; case is kept for matching,
      // so a case variant of the target stays a distinct ambiguity.
      if (hasOwn(entry, "sessionId")
        && (typeof sessionId !== "string" || !CLAUDE_SESSION_UUID.test(sessionId.toLowerCase()))) return undefined;
      const id = own(entry, "id");
      if ((kind === "background" || hasOwn(entry, "id"))
        && (typeof id !== "string" || !CLAUDE_SHORT_JOB_ID.test(id))) return undefined;
      rows.push({
        kind,
        sessionId: typeof sessionId === "string" ? sessionId : undefined,
        id: typeof id === "string" ? id : undefined,
        raw: entry,
      });
    }
  } catch {
    // A throwing getter or proxy trap in the parsed structure is unreadable output.
    return undefined;
  }
  return rows;
}
