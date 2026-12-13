package io.github.rfairburn.pireviewgate.core.client.ui

import io.github.rfairburn.pireviewgate.core.hosts.HostId
import io.github.rfairburn.pireviewgate.core.protocol.roster.CloneFailureReason
import io.github.rfairburn.pireviewgate.core.protocol.roster.CloneWorkspaceRequest
import io.github.rfairburn.pireviewgate.core.protocol.roster.CloneWorkspaceText

/** Which dialog a dismiss intent refers to. Fixed kinds only. */
public enum class ClientDialogKind {
    ADD_HOST,
    EDIT_HOST_ADDRESS,
    REMOVE_HOST,
    FIRST_CONTACT_CONSENT,
    CREATE_SESSION,
    RENAME_SESSION,
    NATIVE_RENAME_SESSION,
    CLOSE_SESSION,
    SAVED_DELETE,
    /** The dismiss-only result of a settled clone that started no session (#857). */
    CLONE_ROUTE_RESULT,
}

/**
 * First-contact server key consent.
 *
 * Everything identity-bearing here is the full, unshortened value the operator has
 * to compare: [serverFingerprint] and [endpointDisplayText] are shown in full and
 * the native dialog must not ellipsize them. [latchedLabel] is the label the
 * consent was latched for — the exact text that was on screen when the handshake
 * asked — so a later rename cannot change what the operator is being asked to
 * approve.
 *
 * [deadlineAtMonotonicMillis] is a controller-issued absolute deadline on the same
 * monotonic clock the controller uses. The dialog shows the remaining time and stops
 * offering Approve once it has passed; only the controller retires the consent.
 */
public data class FirstContactConsentDialog(
    public val hostId: HostId,
    public val latchedLabel: String,
    public val endpointDisplayText: String,
    public val serverFingerprint: String,
    public val deadlineAtMonotonicMillis: Long? = null,
    public val proof: UiActionProof,
)

/** Add-host form. The three fields are operator drafts, owned by the UI. */
public data class AddHostDialog(
    public val labelDraft: String = "",
    public val hostDraft: String = "",
    public val portDraft: String = "",
    public val proof: UiActionProof,
)

/** The old endpoint and label never follow catalog changes while this form is open. */
public data class EditHostAddressDialog(
    public val target: EditHostAddressTarget,
    public val label: String,
    public val addressDraft: String = target.expectedOldEndpoint.host,
    public val proof: UiActionProof,
)

/**
 * Forget one saved host association.
 *
 * [endpointDisplayText] and [label] are frozen from the row that was drawn, so the
 * confirmation names the association being forgotten. The operation is local only:
 * it never stops, signals, or otherwise touches a remote process, and the native
 * confirmation says so in fixed text.
 */
public data class RemoveHostDialog(
    public val hostId: HostId,
    public val label: String,
    public val endpointDisplayText: String,
    public val proof: UiActionProof,
)

/**
 * The create form's explicit destination mode (#857). Exactly one is chosen; a fresh
 * form uses [EXISTING]. [CREATE_DIRECTORY] is the existing recursive-mkdir choice and
 * [CLONE] asks the owner to clone a Git repository into the exact destination.
 */
public enum class CreateWorkspaceMode {
    EXISTING,
    CREATE_DIRECTORY,
    CLONE,
}

/**
 * The fixed, path-free result notice for one clone submit on the still-open form
 * (#857). Display information only: it grants, arms, retries, and selects nothing.
 */
public sealed interface CloneCreateNotice {
    /**
     * The owner reported the clone did not finish; nothing was launched. Partial
     * files may remain in the destination or in a private `.pi-clone-*` staging
     * folder in its parent, so the operator is told to check both before retrying.
     */
    public data class Failed(public val reason: CloneFailureReason) : CloneCreateNotice

    /**
     * The clone request was sent but no session was confirmed started (refused,
     * unconfirmed, or unknown, including a lost reply or the local wait running out).
     * The owner may have kept a finished checkout in the destination or partial
     * files in a `.pi-clone-*` staging folder in its parent, so the operator is told
     * to check both before retrying; nothing is retried here.
     */
    public data object NotStarted : CloneCreateNotice
}

/**
 * Create one session on one explicitly chosen owner.
 *
 * [owners] is every configured host, connected or not: the operator chooses an owner
 * by name, and a chosen disconnected owner stays chosen with its real connection
 * state shown rather than being replaced by another host. [workspaceDraft] is the
 * operator's own text, sent verbatim; this client performs no local filesystem
 * completion, validation, or path resolution of it.
 *
 * [createWorkspace] is the request-specific "Create missing workspace directory"
 * choice. A fresh form starts unchecked and nothing about it is persisted. When
 * checked it is honoured only by the destination owner; this client never creates a
 * directory itself, and a checked form addressed to an owner that does not support
 * the flag keeps the choice visible and refuses to submit rather than dropping it.
 */
public data class CreateSessionDialog(
    public val owners: List<OwnerChoice>,
    public val selectedHostId: HostId? = null,
    public val workspaceDraft: String = "",
    public val proof: UiActionProof,
    /**
     * The exact provider this form chose. [CreateProviderChoice.Pi] is the fresh-form
     * default; `null` means a previously chosen native provider is no longer
     * advertised and the operator must choose again. It is never converted back to
     * Pi on the operator's behalf.
     */
    public val provider: CreateProviderChoice? = CreateProviderChoice.Pi,
    /** Ask the chosen owner to create the missing workspace directory. Fresh forms: false. */
    public val createWorkspace: Boolean = false,
    /**
     * True only while this still-open form is the exact form whose create the owner
     * answered with the negotiated specific missing-destination fact (#919). The
     * controller applies it only for the matching submit and clears it on every form
     * edit and on any other settled answer for that submit, so a late result can
     * never label a replacement form. Display information only: it grants nothing,
     * arms nothing, retries nothing, and selects or navigates nothing.
     */
    public val missingWorkspaceNotice: Boolean = false,
    /**
     * Ask the chosen owner to clone a Git repository into the exact workspace (#857).
     * Fresh forms: false. Mutually exclusive with [createWorkspace]; the controller
     * switches between them only on an explicit mode choice.
     */
    public val cloneWorkspace: Boolean = false,
    /** The operator's clone URL text, sent verbatim in clone mode; never trimmed. */
    public val cloneUrlDraft: String = "",
    /** The operator's optional branch-or-tag text; empty means the Git default. Never trimmed. */
    public val cloneBranchDraft: String = "",
    /**
     * The fixed result notice for this exact still-open form's clone submit, under
     * the same exact-form and rebind rules as [missingWorkspaceNotice].
     */
    public val cloneNotice: CloneCreateNotice? = null,
) {
    /** The explicitly chosen owner, or `null` when nothing is chosen yet. */
    public val selectedOwner: OwnerChoice?
        get() = selectedHostId?.let { id -> owners.firstOrNull { it.hostId == id } }

    /** The form's one explicit destination mode. */
    public val workspaceMode: CreateWorkspaceMode
        get() = when {
            cloneWorkspace -> CreateWorkspaceMode.CLONE
            createWorkspace -> CreateWorkspaceMode.CREATE_DIRECTORY
            else -> CreateWorkspaceMode.EXISTING
        }

    /**
     * The exact clone request this form would submit, or `null` outside clone mode.
     * The drafts are carried verbatim; only an empty branch means "Git default".
     */
    public val cloneRequest: CloneWorkspaceRequest?
        get() = if (cloneWorkspace) CloneWorkspaceRequest(cloneUrlDraft, cloneBranchDraft.ifEmpty { null }) else null

    /**
     * True when the three-way destination choice is drawn: the selected owner
     * supports clone, or the form already holds a clone choice that must stay
     * visible and changeable after switching to an owner that does not.
     */
    public val showsCloneWorkspace: Boolean
        get() = cloneWorkspace || selectedOwner?.cloneWorkspaceEligible == true

    /**
     * True when the clone choice cannot be honoured by the selected owner. Submit is
     * refused until the operator picks another mode or a supporting owner; the
     * choice is never dropped, downgraded, or sent to that owner.
     */
    public val cloneWorkspaceBlocked: Boolean
        get() = cloneWorkspace && selectedOwner?.cloneWorkspaceEligible != true

    /** True in clone mode while the URL draft is outside the clone URL rule. */
    public val cloneUrlInvalid: Boolean
        get() = cloneWorkspace && !CloneWorkspaceText.isUrl(cloneUrlDraft)

    /** True in clone mode while a non-empty branch draft is outside the branch rule. */
    public val cloneBranchInvalid: Boolean
        get() = cloneWorkspace && cloneBranchDraft.isNotEmpty() && !CloneWorkspaceText.isBranch(cloneBranchDraft)

    /**
     * True when the destination mode itself refuses submit: an unsupported held
     * choice, an invalid clone value, or (never produced by the controller) both
     * create choices at once.
     */
    public val workspaceModeBlocksSubmit: Boolean
        get() = createWorkspaceBlocked || cloneWorkspaceBlocked || cloneUrlInvalid || cloneBranchInvalid ||
            createWorkspace && cloneWorkspace

    /**
     * Whether the selected owner is still the same live destination this form's
     * submitted proof names, so a result notice may survive an owner
     * reconciliation with no explicit edit.
     */
    private fun noticeBindingRetained(
        previousOwner: OwnerChoice?,
        selected: OwnerChoice?,
        reconciledProvider: CreateProviderChoice?,
    ): Boolean = selected != null &&
        selected.connection == HostConnectionState.CONNECTED &&
        selected.hostRunId != null &&
        selected.hostRunId == proof.target.hostRunId &&
        selected.endpointDisplayText == previousOwner?.endpointDisplayText &&
        reconciledProvider == provider &&
        CreateProviderSelection.admits(selected, reconciledProvider)

    /**
     * This form's clone result notice after an owner reconciliation with no explicit
     * edit (#857): kept by exactly the rule of [missingWorkspaceNoticeRetainedByRebind],
     * otherwise cleared. A form without a notice never gains one here.
     */
    public fun cloneNoticeRetainedByRebind(
        previousOwner: OwnerChoice?,
        selected: OwnerChoice?,
        reconciledProvider: CreateProviderChoice?,
    ): CloneCreateNotice? = cloneNotice?.takeIf { noticeBindingRetained(previousOwner, selected, reconciledProvider) }

    /**
     * Whether this form's missing-destination notice survives an owner
     * reconciliation with no explicit edit (#919).
     *
     * The notice describes the destination that actually answered, so it is
     * retained only while the reconciled owner is still that same live
     * destination: the selected owner is still connected, its CURRENT owner run
     * is still the run this form's submitted proof names, its endpoint is
     * unchanged, and the reconciled provider equals the form's provider and is
     * still admissible. A replaced owner run, a lost connection, an endpoint
     * change, or a withdrawn native choice clears the notice without another
     * submit; a form without a notice never gains one here.
     */
    public fun missingWorkspaceNoticeRetainedByRebind(
        previousOwner: OwnerChoice?,
        selected: OwnerChoice?,
        reconciledProvider: CreateProviderChoice?,
    ): Boolean = missingWorkspaceNotice && noticeBindingRetained(previousOwner, selected, reconciledProvider)

    /** Providers this owner may be addressed with right now, in Host -> Provider order. */
    public val providerOptions: List<CreateProviderChoice>
        get() = CreateProviderSelection.options(selectedOwner)

    /**
     * The provider the form draws as chosen: [provider], except that a Pi default the
     * selected owner cannot create is drawn as no choice (see [CreateProviderSelection.shown]).
     */
    public val shownProvider: CreateProviderChoice?
        get() = CreateProviderSelection.shown(selectedOwner, provider)

    /**
     * True when the create-workspace checkbox is drawn: the selected owner supports
     * the flag, or the form already holds a checked choice that must stay visible and
     * clearable (for example after switching to an owner that does not support it).
     */
    public val showsCreateWorkspace: Boolean
        get() = createWorkspace || selectedOwner?.createWorkspaceEligible == true

    /**
     * True when the checked choice cannot be honoured by the selected owner. Submit is
     * refused until the operator unchecks it or chooses a supporting owner; the choice
     * is never cleared on the operator's behalf and never sent to that owner.
     */
    public val createWorkspaceBlocked: Boolean
        get() = createWorkspace && selectedOwner?.createWorkspaceEligible != true
}

/** Rename one row, fenced to the native conversation tuple frozen in [target]. */
public data class RenameSessionDialog(
    public val target: RenameTarget,
    public val nameDraft: String = "",
    public val proof: UiActionProof,
)

/**
 * Caption one native CLI row.
 *
 * This is the native HOST ROW NAME form, not the Pi conversation rename: the
 * target carries no conversation tuple, the backend is the one the owner reported,
 * and the replacement caption is never sent to the provider or typed into its
 * child. It is gated by the SEPARATE native-name capability.
 */
public data class NativeRenameSessionDialog(
    public val target: NativeRenameTarget,
    public val nameDraft: String = "",
    public val proof: UiActionProof,
)

/**
 * Close one row.
 *
 * The dialog is armed by a deliberate Close request on the exact drawn row. It never
 * claims that a close already accepted by the owner can be cancelled from here, and
 * it never retries an unknown outcome.
 *
 * [connectionGeneration] is the connection attempt that opened this form. Both the
 * first and second stage must still be on that exact attempt before submitting; a
 * disconnect or reconnect permanently retires the form's authority rather than
 * letting old consent ride a new channel.
 *
 * [confirmationRequestId] is set only after the owner actually answered
 * `confirmation-required` for this exact form's request. It marks the explicit second
 * in-app confirmation stage: the UI must show a distinct confirmation control, and
 * only another deliberate tap may submit `confirmed = true`. It is never optimistically
 * armed by the client.
 */
public data class CloseSessionDialog(
    public val target: SessionActionTarget,
    public val proof: UiActionProof,
    public val connectionGeneration: Long? = null,
    public val confirmationRequestId: String? = null,
)

/** Delete one Saved entry, after the owner's prepare asked for confirmation. */
public data class SavedDeleteDialog(
    public val target: SavedEntryTarget,
    public val proof: UiActionProof,
)

/** The dialogs a screen can currently be showing, at most one of each kind. */
public data class ClientDialogs(
    public val addHost: AddHostDialog? = null,
    public val editHostAddress: EditHostAddressDialog? = null,
    public val removeHost: RemoveHostDialog? = null,
    public val firstContactConsent: FirstContactConsentDialog? = null,
    public val createSession: CreateSessionDialog? = null,
    public val renameSession: RenameSessionDialog? = null,
    public val nativeRenameSession: NativeRenameSessionDialog? = null,
    public val closeSession: CloseSessionDialog? = null,
    public val savedDelete: SavedDeleteDialog? = null,
    /**
     * The fixed, dismiss-only result of a sent clone that settled without starting a
     * session (#857), whether or not its route or owner binding survived. Independent
     * of the New Session form's scrolling body and of the diagnostic status line, so
     * it is visible on any screen height with default settings; it carries no URL,
     * path, or raw Git error and offers no retry.
     */
    public val cloneRouteResult: CloneCreateNotice? = null,
) {
    /** True when any modal dialog covers the screen. */
    public val hasModal: Boolean
        get() = addHost != null || editHostAddress != null || removeHost != null || firstContactConsent != null ||
            createSession != null || renameSession != null || nativeRenameSession != null ||
            closeSession != null || savedDelete != null || cloneRouteResult != null

    /**
     * The open dialogs in the order their layers are composed, bottom first.
     *
     * Only a dialog that appears later in this list covers an earlier one. A dialog
     * is itself the modal over the terminal, so it never covers itself: that is what
     * keeps an open dialog able to commit and act while the terminal underneath is
     * suspended.
     */
    public val openKinds: List<ClientDialogKind>
        get() = buildList {
            if (addHost != null) add(ClientDialogKind.ADD_HOST)
            if (editHostAddress != null) add(ClientDialogKind.EDIT_HOST_ADDRESS)
            if (removeHost != null) add(ClientDialogKind.REMOVE_HOST)
            if (firstContactConsent != null) add(ClientDialogKind.FIRST_CONTACT_CONSENT)
            if (createSession != null) add(ClientDialogKind.CREATE_SESSION)
            if (renameSession != null) add(ClientDialogKind.RENAME_SESSION)
            if (nativeRenameSession != null) add(ClientDialogKind.NATIVE_RENAME_SESSION)
            if (closeSession != null) add(ClientDialogKind.CLOSE_SESSION)
            if (savedDelete != null) add(ClientDialogKind.SAVED_DELETE)
            if (cloneRouteResult != null) add(ClientDialogKind.CLONE_ROUTE_RESULT)
        }

    /**
     * True when another open dialog is composed above this one.
     *
     * A dialog is never covered by the terminal underneath it — that is what lets an
     * open dialog commit and act while terminal input is suspended.
     */
    public fun isCovered(kind: ClientDialogKind): Boolean {
        val kinds = openKinds
        val index = kinds.indexOf(kind)
        return index >= 0 && index < kinds.lastIndex
    }

    /** Drop one dialog kind; everything else is untouched. */
    public fun dismissing(kind: ClientDialogKind): ClientDialogs = when (kind) {
        ClientDialogKind.ADD_HOST -> copy(addHost = null)
        ClientDialogKind.EDIT_HOST_ADDRESS -> copy(editHostAddress = null)
        ClientDialogKind.REMOVE_HOST -> copy(removeHost = null)
        ClientDialogKind.FIRST_CONTACT_CONSENT -> copy(firstContactConsent = null)
        ClientDialogKind.CREATE_SESSION -> copy(createSession = null)
        ClientDialogKind.RENAME_SESSION -> copy(renameSession = null)
        ClientDialogKind.NATIVE_RENAME_SESSION -> copy(nativeRenameSession = null)
        ClientDialogKind.CLOSE_SESSION -> copy(closeSession = null)
        ClientDialogKind.SAVED_DELETE -> copy(savedDelete = null)
        ClientDialogKind.CLONE_ROUTE_RESULT -> copy(cloneRouteResult = null)
    }

    public companion object {
        /** No dialog is open. */
        public val NONE: ClientDialogs = ClientDialogs()
    }
}
