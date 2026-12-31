import {
  REMOTE_SAVED_DELETE_OFF_NOTICE,
  REMOTE_SAVED_UNCERTAIN_NOTICE,
  REMOTE_SAVED_UNSUPPORTED_NOTICE,
} from "./sidebar";
import type {
  OwnerSavedDeleteFacts,
  OwnerSavedResumeFacts,
  OwnerSavedWindowFacts,
  PeerSavedNotSentReason,
  PeerSavedResult,
} from "./network/peer-saved";

/**
 * Fixed, bounded notices for the selected-host Saved picker's requests. Each
 * says only what this side knows: a request that was never sent, an owner fact,
 * or an outcome this side cannot observe. Nothing claims a local change, a
 * retry, a cancellation, or a path, and no raw error text is ever shown.
 */
export const REMOTE_SAVED_CONTROLLER_MISSING_MESSAGE =
  "This host cannot browse another host's Saved history; nothing was requested";
export const REMOTE_SAVED_BUSY_MESSAGE =
  "Another Saved request to that host is still in progress; nothing was sent";
export const REMOTE_SAVED_CONFIRMATION_CHANGED_MESSAGE =
  "The delete confirmation changed or is not displayed; nothing was deleted";
const REMOTE_SAVED_NOT_SENT_MESSAGE =
  "That host is not ready or no longer addressable; nothing was sent";
const REMOTE_SAVED_STALE_MESSAGE =
  "The remote Saved list changed; edit the query or choose the host again";
const REMOTE_SAVED_UNAVAILABLE_MESSAGE =
  "The remote host's Saved history is unavailable right now";
const REMOTE_SAVED_READ_REFUSED_MESSAGE =
  "The remote host did not return that part of its Saved list";
const REMOTE_SAVED_READ_UNKNOWN_MESSAGE =
  "The remote Saved list reply could not be confirmed; nothing was changed";
const REMOTE_SAVED_RESUME_REFUSED_MESSAGE =
  "The remote host did not start that saved conversation";
const REMOTE_SAVED_RESUME_DUPLICATE_MESSAGE =
  "That saved conversation is already open on its host";
const REMOTE_SAVED_RESUME_UNCONFIRMED_MESSAGE =
  "The remote host could not confirm that the conversation started; nothing was selected";
export const REMOTE_SAVED_RESUME_COMPLETED_MESSAGE = "Remote conversation resumed";
const REMOTE_SAVED_DELETE_ACTIVE_MESSAGE =
  "Close the Pi session using this conversation on its host before deleting its saved file";
const REMOTE_SAVED_DELETE_REFUSED_MESSAGE =
  "The remote host did not delete that saved file";
const REMOTE_SAVED_DELETE_UNCONFIRMED_MESSAGE =
  "UNCERTAIN: the remote host could not confirm the deletion; it was not re-sent";
const REMOTE_SAVED_DELETE_RECONFIRM_MESSAGE =
  "The remote host needs a fresh confirmation; nothing was deleted";

/** Normalize one controller promise into exactly one fixed result; never throws. */
export function settleRemoteSavedPromise<T>(
  invoke: () => Promise<PeerSavedResult<T>>,
  onResult: (result: PeerSavedResult<T>) => void,
): void {
  let pending: Promise<PeerSavedResult<T>>;
  try {
    pending = invoke();
  } catch {
    // The delegate was invoked and its outcome is unknowable.
    pending = Promise.resolve<PeerSavedResult<T>>({ kind: "unknown" });
  }
  const normalize = (value: unknown): PeerSavedResult<T> => {
    if (typeof value !== "object" || value === null) return { kind: "unknown" };
    const kind = (value as { kind?: unknown }).kind;
    return kind === "owner-result" || kind === "not-sent" || kind === "unknown"
      ? value as PeerSavedResult<T>
      : { kind: "unknown" };
  };
  void Promise.resolve(pending).then(
    (value) => normalize(value),
    () => ({ kind: "unknown" }) as PeerSavedResult<T>,
  ).then((result) => {
    try {
      onResult(result);
    } catch {
      // A settlement failure never becomes an unhandled rejection.
    }
  });
}

/** Fixed notice for one positively-not-sent request. */
function remoteSavedNotSentNotice(reason: PeerSavedNotSentReason): string {
  if (reason === "capability-unsupported") return REMOTE_SAVED_UNSUPPORTED_NOTICE;
  if (reason === "busy" || reason === "limit") return REMOTE_SAVED_BUSY_MESSAGE;
  return REMOTE_SAVED_NOT_SENT_MESSAGE;
}

export function remoteSavedReadNotice(
  result: PeerSavedResult<OwnerSavedWindowFacts>,
  facts: OwnerSavedWindowFacts | undefined,
): string {
  if (result.kind === "not-sent") return remoteSavedNotSentNotice(result.reason);
  if (facts === undefined) return REMOTE_SAVED_READ_UNKNOWN_MESSAGE;
  if (facts.kind === "unavailable") return REMOTE_SAVED_UNAVAILABLE_MESSAGE;
  if (facts.kind === "refused") return facts.reason === "stale" ? REMOTE_SAVED_STALE_MESSAGE : REMOTE_SAVED_READ_REFUSED_MESSAGE;
  return REMOTE_SAVED_READ_UNKNOWN_MESSAGE;
}

export function remoteSavedResumeNotice(
  result: PeerSavedResult<OwnerSavedResumeFacts>,
  facts: OwnerSavedResumeFacts | undefined,
): string {
  if (result.kind === "not-sent") return remoteSavedNotSentNotice(result.reason);
  if (facts === undefined) return REMOTE_SAVED_UNCERTAIN_NOTICE;
  switch (facts.kind) {
    case "refused":
      return facts.reason === "duplicate" ? REMOTE_SAVED_RESUME_DUPLICATE_MESSAGE
        : facts.reason === "stale" ? REMOTE_SAVED_STALE_MESSAGE
          : REMOTE_SAVED_RESUME_REFUSED_MESSAGE;
    case "unconfirmed":
      return REMOTE_SAVED_RESUME_UNCONFIRMED_MESSAGE;
    default:
      return REMOTE_SAVED_UNCERTAIN_NOTICE;
  }
}

export function remoteSavedDeleteNotice(
  result: PeerSavedResult<OwnerSavedDeleteFacts>,
  facts: OwnerSavedDeleteFacts | undefined,
): string {
  if (result.kind === "not-sent") return remoteSavedNotSentNotice(result.reason);
  if (facts === undefined) return REMOTE_SAVED_UNCERTAIN_NOTICE;
  switch (facts.kind) {
    case "refused":
      return facts.reason === "policy" ? REMOTE_SAVED_DELETE_OFF_NOTICE
        : facts.reason === "active" || facts.reason === "duplicate" ? REMOTE_SAVED_DELETE_ACTIVE_MESSAGE
          : facts.reason === "stale" ? REMOTE_SAVED_STALE_MESSAGE
            : REMOTE_SAVED_DELETE_REFUSED_MESSAGE;
    case "confirmation-required":
      return REMOTE_SAVED_DELETE_RECONFIRM_MESSAGE;
    case "unconfirmed":
      return REMOTE_SAVED_DELETE_UNCONFIRMED_MESSAGE;
    default:
      return REMOTE_SAVED_UNCERTAIN_NOTICE;
  }
}
