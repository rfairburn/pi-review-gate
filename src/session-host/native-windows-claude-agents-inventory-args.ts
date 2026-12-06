/**
 * #912: the one frozen `agents --json --all` argv of the ordinary Windows
 * daemon inventory read. It holds one literal and imports nothing;
 * ./native-windows-claude-daemon-inventory re-exports this very frozen array,
 * never a copy.
 */

/** The exact argv of the Windows inventory read. */
export const WINDOWS_CLAUDE_AGENTS_INVENTORY_ARGS: readonly string[] = Object.freeze(["agents", "--json", "--all"]);
