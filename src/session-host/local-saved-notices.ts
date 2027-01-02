/**
 * Fixed wording for the saved-conversation refusals and deletion outcomes of
 * this host. Pure text: it reads no catalog, file, or session, and decides
 * nothing. Startup restore and row resume share the admission wording.
 */
import type { SavedSessionDeletionResult } from "./saved-deletion";
import type { SavedSessionRefusalReason } from "./saved-sessions";

export const SAVED_ALREADY_OPEN_NOTICE = "That saved conversation is already open in this host";

/** Truthful, bounded picker notices for each admission refusal reason. */
export function savedRefusalNotice(reason: SavedSessionRefusalReason): string {
  switch (reason) {
    case "stale-catalog":
      return "The saved list is stale; reopen Saved conversations";
    case "unknown-row":
      return "That saved conversation is no longer available; reopen the list";
    case "missing-file":
    case "not-a-regular-file":
    case "symlink-file":
    case "outside-sessions-root":
      return "That saved conversation file is unavailable; reopen the list";
    case "replaced-file":
    case "malformed-header":
      return "That saved conversation changed since it was listed; reopen the list";
    case "workspace-unavailable":
      return "The saved conversation's workspace is no longer available";
    case "known-owned-duplicate":
      return SAVED_ALREADY_OPEN_NOTICE;
  }
}

/** `reason` is a validator's refusal code; an unrecognized one reads as unsafe. */
export function savedDeletionRefusalNotice(reason: string): string {
  if (reason === "known-owned-duplicate" || reason === "unknown-live-binding") {
    return "Close the Pi session using this conversation before deleting its saved file";
  }
  if (reason === "stale-catalog" || reason === "unknown-row") {
    return "The saved list changed; reopen Saved conversations before deleting";
  }
  if (reason === "replaced-file" || reason === "malformed-header") {
    return "The saved file changed since it was listed; no file was deleted";
  }
  return "The saved file is unavailable or unsafe; no file was deleted";
}

/** What one confirmed deletion actually did. */
export function savedDeletionNotice(result: SavedSessionDeletionResult): string {
  if (result.ok) {
    return result.method === "trash" ? "Saved conversation moved to trash" : "Saved conversation permanently deleted";
  }
  if (result.refusal !== undefined) {
    const notice = savedDeletionRefusalNotice(result.refusal);
    return result.error === undefined ? notice : `${notice} (${result.error})`;
  }
  return result.error === undefined
    ? "The saved conversation was not deleted"
    : `The saved conversation was not deleted: ${result.error}`;
}
