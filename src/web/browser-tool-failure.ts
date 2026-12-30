import {
  type BrowserFailureCategory,
  BrowserCapabilityDeniedError,
  BrowserCaptureInvalidatedError,
  BrowserFailureError,
  BrowserRecoveryError,
  BrowserSessionClosedError,
  BrowserWaitCancellationError,
  BrowserWaitFailureError,
} from "./browser-errors.js";

/** Fixed, bounded per-category guidance; no dynamic or raw error text. */
const BROWSER_FAILURE_HINTS: Record<BrowserFailureCategory, string> = {
  invalid_url: "The URL was not accepted for validation.",
  dns_resolution_failed: "The destination hostname did not resolve through the validated resolver.",
  non_public_address_denied: "The destination resolves to a non-public address; this SSRF denial is a permanent boundary, not transient.",
  policy_refused: "The egress broker refused the destination under its fixed policy.",
  budget_exhausted: "A bounded session or egress budget was exhausted for this destination.",
  browser_network_failure: "Chromium reported a network failure during navigation.",
  browser_process_failure: "The owned Chromium process failed or disconnected.",
  timeout: "The operation exceeded its bounded deadline.",
  internal_error: "An internal manager error occurred.",
};

const PRE_NAVIGATION_FAILURE_PHASES = new Set([
  "url_validation",
  "broker_startup",
  "chromium_startup",
  "context_creation",
]);

/** Pi agent-core marks fulfilled execute results successful, ignoring a nested
 * isError. Throw only fixed, bounded text: raw Playwright/page errors can carry
 * form values, URLs, DOM snippets and arbitrary page exceptions. No cause/data
 * or images are attached. BrowserExtract/WebFetch intentionally stay unchanged.
 *
 * Structured manager-owned metadata is classified first: recovery state and
 * failure phase/category drive fixed text, so cancellation, stale-handle,
 * duplicate-open, unconfirmed-teardown, and network-failure guidance never
 * depends on parsing arbitrary exception text. Handle reveals are bounded
 * authenticated recovery data, never arbitrary passthrough.
 */
export function interactiveBrowserFailure(name: string, error: unknown): Error {
  // Issue #27 credential capability denials are manager-owned fixed text. They
  // name the disabled permission and the unaffected human path; they never
  // echo a target, value, URL, or page content.
  if (error instanceof BrowserCapabilityDeniedError) {
    return new Error(error.capability === "model_credential_entry"
      ? `${name} failed: not_started: this target is a password or credential field and model credential entry is disabled by web.browserPermissions.modelCredentialEntry; nothing was entered. Human browser input is unaffected, and enabling the permission (or YOLO) routes the action through the normal Browser interaction approval.`
      : error.capability === "model_credential_submission"
        ? `${name} failed: not_started: this action submits a form that contains credentials and model credential submission is disabled by web.browserPermissions.modelCredentialSubmission; nothing was submitted. Human browser input is unaffected, and enabling the permission (or YOLO) routes the action through the normal Browser interaction approval.`
        : error.capability === "model_uploads"
          ? `${name} failed: not_started: model file uploads are disabled by web.browserPermissions.modelUploads; no file was read or sent. Human browser file input is unaffected, and enabling the permission (or YOLO) routes the upload through the normal Browser interaction approval.`
          : error.capability === "model_clipboard"
            ? `${name} failed: not_started: model clipboard read/write is disabled by web.browserPermissions.modelClipboard; nothing was read from or written to the clipboard. Human browser input is unaffected, and enabling the permission (or YOLO) routes the operation through the normal Browser interaction approval.`
            : `${name} failed: not_started: model download saving is disabled by web.browserPermissions.modelDownloadSaving; no file was written. Human browser downloads are unaffected, and enabling the permission (or YOLO) routes the save through the normal Browser interaction approval.`);
  }
  if (error instanceof BrowserCaptureInvalidatedError) {
    return new Error(`${name} failed: phase=capture; category=document_changed. A page or child frame navigated during capture; stale evidence was rejected and the session was closed. Use BrowserOpen to reopen; no rollback is claimed.`);
  }
  if (error instanceof BrowserSessionClosedError && error.closure?.kind === "idle_expiry") {
    return new Error(`${name} failed: browser session expired from tool inactivity; cleanup was confirmed. Use BrowserOpen to reopen; previous state is lost. Do not replay uncertain actions automatically.`);
  }
  if (error instanceof BrowserSessionClosedError) {
    // Issue #632: an authenticated handle for a session this manager already
    // closed is reported from the authoritative closure record instead of the
    // generic "closed, unknown, or owned elsewhere" collapse, with the one
    // recovery step that works in that state. Only the fixed closure kind and,
    // when the manager computed one, its safe fixed cause category are surfaced;
    // the closure's free-text cause stays internal because it can carry Chromium
    // or page text, and no operating-system process death is ever claimed.
    const cause = error.closure?.category ? `; category=${error.closure.category}` : "";
    return new Error(
      `${name} failed: the browser session is closed (${error.closure?.kind ?? "reason_unavailable"}${cause}); `
      + "its tabs, refs, and page state are gone. Use BrowserOpen to start a new browser for this Pi session; no observation tool can recover a closed session.",
    );
  }
  if (error instanceof BrowserWaitFailureError) {
    // Issue #632: BrowserWait observes the page and cannot change it, so its
    // bounded outcomes never carry page-effect or rollback uncertainty. The
    // unsettled kinds are the genuine fail-closed containment outcomes and say
    // so, with the recovery that matches the confirmed closure state.
    if (error.kind === "unsettled_contained" || error.kind === "unsettled_unconfirmed") {
      return new Error(
        `${name} failed: the bounded read-only observation did not settle, so the browser session was contained fail-closed. `
        + (error.kind === "unsettled_unconfirmed"
          ? "Teardown could not be confirmed and browser resources may remain; recover by restarting the Pi session (terminal restart or reload) before further browser use."
          : "Cleanup was confirmed; use BrowserOpen to start a new browser for this Pi session."),
      );
    }
    return new Error(`${name} failed: ${error.kind === "document_changed"
      ? "the observed document changed during the wait, so the condition result was rejected. The call cannot change the page; take a fresh BrowserSnapshot and retry with the same session and tab handles"
      : error.kind === "tab_unavailable"
        ? "the observed tab closed during the bounded observation while the browser session stayed live. The call cannot change the page; that tab handle is gone, so use BrowserTabs operation=list on this session to see which owned tabs remain"
      : error.kind === "session_unavailable"
        ? "the observed page's browser session became unavailable during the bounded observation. The call cannot change the page; use BrowserOpen to start a new browser for this Pi session"
      : error.kind === "session_unavailable_unconfirmed"
        ? "the observed page or its browser session became unavailable during the bounded observation, and session teardown could not be confirmed, so browser resources may remain. The call cannot change the page; recover by restarting the Pi session (terminal restart or reload) before further browser use"
      : error.kind === "condition_error"
        ? "the bounded read-only observation settled with an error instead of a condition result. The call cannot change the page, so no page effect occurred and no rollback applies; the browser session and its tab handles were retained"
        : "deadline exceeded; the bounded observation did not return a result within its deadline. The call cannot change the page, so no page effect occurred and no rollback applies; the browser session and its tab handles were retained"}.`);
  }
  if (error instanceof BrowserFailureError) {
    const effect = PRE_NAVIGATION_FAILURE_PHASES.has(error.phase)
      ? "No page effects occurred."
      : "Effect status is unknown.";
    return new Error(
      `${name} failed: phase=${error.phase}; category=${error.category}. ` +
      `${BROWSER_FAILURE_HINTS[error.category]} ${effect} No rollback is claimed.`,
    );
  }
  if (error instanceof BrowserWaitCancellationError) {
    // Issue #632: external cancellation of the read-only BrowserWait observation.
    // Containment and the structured recovery metadata are the existing
    // cancellation metadata; only the sentence differs, because a wait cannot
    // change the page. An unconfirmed teardown stays stated with restart recovery.
    return new Error(error.recovery.cleanup === "unconfirmed"
      ? `${name} was cancelled during its bounded read-only observation, and session teardown could not be confirmed, so browser resources may remain. The call cannot change the page, so no page effect occurred and no rollback applies; this browser manager is fail-closed: recover by restarting the Pi session (terminal restart or reload) before further browser use.`
      : `${name} was cancelled during its bounded read-only observation. The call cannot change the page, so no page effect occurred and no rollback applies. Session teardown was confirmed; use BrowserOpen to start a new browser for this Pi session.`);
  }
  if (error instanceof BrowserRecoveryError) {
    const recovery = error.recovery;
    if (recovery.kind === "duplicate_open") {
      return new Error(`${name} failed: a live browser is already open for this Pi session; an earlier result may have been lost after a rewind or Escape. Recover it: BrowserTabs operation=list with session=${recovery.existingSession}, then BrowserNavigate or BrowserClose with its handles. No new browser was opened.`);
    }
    if (recovery.kind === "unconfirmed_cleanup") {
      return new Error(`${name} failed and teardown could not be confirmed; browser resources may remain. The browser manager is fail-closed: recover by restarting the Pi session (terminal restart or reload) before further browser use. Effect status is unknown; no rollback is claimed.`);
    }
    if (recovery.kind === "cancelled") {
      if (recovery.phase === "not_started") {
        return new Error(`${name} was cancelled before dispatch; no page effects occurred and cleanup was confirmed.${recovery.recovery === "reopen" ? " The session was torn down; use BrowserOpen to start a new browser session." : ` It is safe to retry ${name}.`}`);
      }
      if (recovery.phase === "dispatched") {
        return new Error(`${name} was cancelled after dispatch; page or network effects may have occurred, effect status is unknown, and no rollback is claimed. Cleanup was confirmed; use BrowserOpen to start a new browser session.`);
      }
      return new Error(`${name} was cancelled; effect status is unknown and no rollback is claimed. Session teardown was confirmed; use BrowserOpen to start a new browser session.`);
    }
    if (recovery.kind === "session_unknown") {
      return new Error(`${name} failed: invalid or stale browser session handle; it was not issued by this manager or another owner holds it, and no owned browser session was changed. Use BrowserOpen to start a browser for this Pi session; BrowserSnapshot cannot recover an unknown session.`);
    }
    if (recovery.kind === "tabs") {
      const ownedTabs = (recovery.ownedTabs ?? []).join(", ");
      const message = `${name} failed: invalid or stale browser tab handle. Recover: BrowserTabs operation=list with session=${recovery.session} lists the current owned tabs${ownedTabs ? ` (${ownedTabs})` : ""}; take a fresh BrowserSnapshot on an owned tab.`;
      return new Error(message.length <= 511 ? message : `${name} failed: invalid or stale browser tab handle. Recover: BrowserTabs operation=list with session=${recovery.session}, then take a fresh BrowserSnapshot on an owned tab.`);
    }
  }
  const message = error instanceof Error ? error.message : "";
  let reason = "operation failed; effect status is unknown; no rollback is claimed";
  if (/closure is unconfirmed|teardown is unconfirmed|teardown could not be confirmed|could not confirm quiescence/i.test(message)) {
    reason = "session closure is unconfirmed; effect status is unknown; no rollback is claimed; recover by restarting the Pi session (terminal restart or reload)";
  } else if (/browser session is closed|invalid or stale browser session(\/tab)? handle/i.test(message)) {
    reason = "browser session is closed, unknown, or owned elsewhere; use BrowserOpen to start a browser for this Pi session; BrowserSnapshot cannot recover it";
  } else if (/effect status is unknown|after dispatch|in.flight/i.test(message)) {
    // Never infer confirmed containment from an arbitrary exception's text.
    reason = "effect status is unknown; no rollback is claimed; check session containment";
  } else if (/not_started|before dispatch/i.test(message)) {
    reason = "not_started: target validation or authorization failed; refresh the snapshot or check approval";
  } else if (/character limit|must be|requires|invalid bounded/i.test(message)) {
    reason = "not_started: unsupported or out-of-bounds arguments";
  } else if (/already in progress/i.test(message)) {
    reason = "not_started: BrowserOpen is already in progress; wait for its result and reuse its session and tab handles";
  } else if (/cancel|abort/i.test(message)) {
    reason = "cancelled; effect status is unknown and no rollback is claimed; if the session was closed, use BrowserOpen to start a new browser";
  } else if (/stale|invalid.*handle|semantic ref/i.test(message)) {
    reason = "invalid or stale capability; take a fresh BrowserSnapshot";
  } else if (/vision|image input|image.*support|support image/i.test(message)) {
    reason = "the selected model does not support image input; use BrowserSnapshot";
  } else if (/timeout|timed out|deadline/i.test(message)) {
    reason = "deadline exceeded; effect status is unknown; no rollback is claimed";
  } else if (/denied|policy|public|DNS|resolve|ENOTFOUND|ERR_NAME/i.test(message)) {
    // String matches alone do not prove an intentional authorization denial;
    // report the condition without claiming a proven policy rejection.
    reason = "the browser network path reported a DNS, resolution, or egress condition; the failing phase was not confirmed by structured diagnostics; no rollback is claimed";
  }
  return new Error(`${name} failed: ${reason}.`);
}
