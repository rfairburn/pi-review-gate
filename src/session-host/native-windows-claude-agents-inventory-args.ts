/**
 * #912: the one frozen `agents --json --all` argv shared by the Windows daemon
 * inventory resolver and the held-context runner's closed contract.
 *
 * It lives in its own inert module so the contract can name the resolver's
 * argv and the resolver can consume the contract's receipt decoder without an
 * import cycle. It holds one literal and imports nothing; both modules
 * re-export this very frozen array, never a copy.
 */

/** The exact argv of the Windows inventory read. */
export const WINDOWS_CLAUDE_AGENTS_INVENTORY_ARGS: readonly string[] = Object.freeze(["agents", "--json", "--all"]);
