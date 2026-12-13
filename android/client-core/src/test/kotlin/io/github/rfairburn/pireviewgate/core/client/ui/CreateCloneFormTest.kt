package io.github.rfairburn.pireviewgate.core.client.ui

import io.github.rfairburn.pireviewgate.core.client.roster.NativeCatalogScope
import io.github.rfairburn.pireviewgate.core.client.runtime.ClientRuntimeConfig
import io.github.rfairburn.pireviewgate.core.hosts.ConfiguredHost
import io.github.rfairburn.pireviewgate.core.hosts.Endpoint
import io.github.rfairburn.pireviewgate.core.hosts.HostId
import io.github.rfairburn.pireviewgate.core.hosts.HostLabel
import io.github.rfairburn.pireviewgate.core.protocol.native.NativeCliBackend
import io.github.rfairburn.pireviewgate.core.protocol.native.NativeCliTarget
import io.github.rfairburn.pireviewgate.core.protocol.roster.CloneFailureReason
import io.github.rfairburn.pireviewgate.core.protocol.roster.CloneWorkspaceRequest
import io.github.rfairburn.pireviewgate.core.protocol.roster.RosterWire
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * The New Session form's explicit clone mode (#857): the capability projection
 * from a direct or relayed owner into the owner choice, the one destination mode,
 * the verbatim clone request, and every state in which the form blocks submit
 * rather than degrading the choice. Synthetic fixtures only.
 */
class CreateCloneFormTest {

    private val hostId = HostId.parse("owner-a")
    private val run = "run-1"

    private fun host(capabilities: List<String>, connection: HostConnectionState = HostConnectionState.CONNECTED) =
        HostUiState(
            host = ConfiguredHost(hostId, HostLabel.parse("Owner A"), Endpoint("owner-a.invalid", 8443)),
            connection = connection,
            roster = RosterSnapshot(RosterFreshness.CURRENT, run, 3, emptyList()),
            capabilities = HostCapabilities.fromAcknowledged(capabilities, 0),
        )

    private val cloneCaps = listOf(
        RosterWire.CREATE_CAPABILITY, RosterWire.CREATE_WORKSPACE_CAPABILITY, RosterWire.CLONE_WORKSPACE_CAPABILITY,
    )
    private val mkdirCaps = listOf(RosterWire.CREATE_CAPABILITY, RosterWire.CREATE_WORKSPACE_CAPABILITY)

    private fun form(owner: OwnerChoice, configure: CreateSessionDialog.() -> CreateSessionDialog = { this }) =
        CreateSessionDialog(
            owners = listOf(owner),
            selectedHostId = hostId,
            workspaceDraft = "/srv/owner/new",
            proof = MutableUiActionProof(UiActionTargetToken(UiProofScreen.SESSION_CREATE, hostId, run, generation = 1)),
        ).configure()

    @Test
    fun `this build offers clone on every roster lane, direct or relayed, with its dependencies`() {
        assertTrue(RosterWire.CLONE_WORKSPACE_CAPABILITY in ClientRuntimeConfig.DEFAULT_ROSTER_CAPABILITIES)
        assertTrue(RosterWire.dependenciesHold(ClientRuntimeConfig.DEFAULT_ROSTER_CAPABILITIES))
    }

    @Test
    fun `clone eligibility projects from a direct or relayed owner that acknowledged clone`() {
        val direct = host(cloneCaps)
        val relayed = direct.copy(relay = HostRelayUi("Relay B", "SHA256:relay-origin"))
        for (state in listOf(direct, relayed)) {
            assertEquals(CapabilityStatus.SUPPORTED, state.capabilities.statusOf(RosterWire.CLONE_WORKSPACE_CAPABILITY))
            assertTrue(state.canCloneWorkspace)
            assertTrue(OwnerChoice.of(state).cloneWorkspaceEligible)
        }
    }

    @Test
    fun `clone is never eligible on an older, unknown, disconnected, or dependency-less owner`() {
        assertFalse(OwnerChoice.of(host(mkdirCaps)).cloneWorkspaceEligible)
        assertTrue(OwnerChoice.of(host(mkdirCaps)).createWorkspaceEligible, "mkdir stays available on the older owner")
        val noMkdir = host(listOf(RosterWire.CREATE_CAPABILITY, RosterWire.CLONE_WORKSPACE_CAPABILITY))
        assertEquals(CapabilityStatus.UNSUPPORTED, noMkdir.capabilities.cloneWorkspace)
        assertFalse(OwnerChoice.of(noMkdir).cloneWorkspaceEligible)
        assertFalse(OwnerChoice.of(host(cloneCaps, HostConnectionState.RETRYING)).cloneWorkspaceEligible)
        assertEquals(CapabilityStatus.UNKNOWN, HostCapabilities.UNKNOWN.cloneWorkspace)
        assertFalse(OwnerChoice.of(host(cloneCaps).copy(capabilities = HostCapabilities.UNKNOWN)).cloneWorkspaceEligible)
    }

    @Test
    fun `a fresh form uses the existing workspace and draws the three-way choice only for a clone owner`() {
        val fresh = form(OwnerChoice.of(host(cloneCaps)))
        assertEquals(CreateWorkspaceMode.EXISTING, fresh.workspaceMode)
        assertNull(fresh.cloneRequest)
        assertTrue(fresh.showsCloneWorkspace)
        assertFalse(fresh.workspaceModeBlocksSubmit)
        assertFalse(form(OwnerChoice.of(host(mkdirCaps))).showsCloneWorkspace)
        assertEquals(CreateWorkspaceMode.CREATE_DIRECTORY, fresh.copy(createWorkspace = true).workspaceMode)
    }

    @Test
    fun `the clone request carries both drafts verbatim and an empty branch means the Git default`() {
        val owner = OwnerChoice.of(host(cloneCaps))
        val withBranch = form(owner) {
            copy(cloneWorkspace = true, cloneUrlDraft = "git@git.example.test:team/repo.git", cloneBranchDraft = "v2")
        }
        assertEquals(CreateWorkspaceMode.CLONE, withBranch.workspaceMode)
        assertEquals(CloneWorkspaceRequest("git@git.example.test:team/repo.git", "v2"), withBranch.cloneRequest)
        assertFalse(withBranch.workspaceModeBlocksSubmit)
        val defaultBranch = withBranch.copy(cloneBranchDraft = "")
        assertEquals(CloneWorkspaceRequest("git@git.example.test:team/repo.git", null), defaultBranch.cloneRequest)
        assertFalse(defaultBranch.workspaceModeBlocksSubmit)
        // Drafts held outside clone mode are never sent.
        assertNull(withBranch.copy(cloneWorkspace = false).cloneRequest)
    }

    @Test
    fun `invalid, untrimmed, or unsupported clone choices block submit instead of degrading`() {
        val owner = OwnerChoice.of(host(cloneCaps))
        val base = form(owner) { copy(cloneWorkspace = true, cloneUrlDraft = "https://git.example.test/repo.git") }
        assertFalse(base.workspaceModeBlocksSubmit)
        for (blocked in listOf(
            base.copy(cloneUrlDraft = ""),
            base.copy(cloneUrlDraft = " https://git.example.test/repo.git"),
            base.copy(cloneUrlDraft = "https://user:secret@git.example.test/repo.git"),
            base.copy(cloneUrlDraft = "/srv/local/repo"),
            base.copy(cloneBranchDraft = " "),
            base.copy(cloneBranchDraft = "main "),
            base.copy(cloneBranchDraft = "--detach"),
            base.copy(createWorkspace = true),
        )) {
            assertTrue(blocked.workspaceModeBlocksSubmit, "blocked: url/branch drafts must not pass")
            assertEquals(blocked.cloneUrlDraft, blocked.cloneRequest?.url, "never trimmed")
        }
        // An older owner keeps the held clone choice visible and blocked, never dropped.
        val older = base.copy(owners = listOf(OwnerChoice.of(host(mkdirCaps))))
        assertTrue(older.showsCloneWorkspace)
        assertTrue(older.cloneWorkspaceBlocked)
        assertTrue(older.workspaceModeBlocksSubmit)
        assertEquals(CreateWorkspaceMode.CLONE, older.workspaceMode)
    }

    @Test
    fun `a clone notice survives only an unchanged live binding`() {
        val owner = OwnerChoice.of(host(cloneCaps))
        val noticed = form(owner) { copy(cloneWorkspace = true, cloneNotice = CloneCreateNotice.Failed(CloneFailureReason.GIT)) }
        assertEquals(
            CloneCreateNotice.Failed(CloneFailureReason.GIT),
            noticed.cloneNoticeRetainedByRebind(owner, owner, CreateProviderChoice.Pi),
        )
        assertNull(noticed.cloneNoticeRetainedByRebind(owner, owner.copy(hostRunId = "run-2"), CreateProviderChoice.Pi))
        assertNull(
            noticed.cloneNoticeRetainedByRebind(owner, owner.copy(connection = HostConnectionState.RETRYING), CreateProviderChoice.Pi),
        )
        assertNull(noticed.cloneNoticeRetainedByRebind(owner, null, CreateProviderChoice.Pi))
        assertNull(form(owner).cloneNoticeRetainedByRebind(owner, owner, CreateProviderChoice.Pi))
    }

    @Test
    fun `a route-lost clone result is a modal top layer dismissed on its own`() {
        val open = form(OwnerChoice.of(host(cloneCaps)))
        val dialogs = ClientDialogs(createSession = open, cloneRouteResult = CloneCreateNotice.NotStarted)
        assertTrue(dialogs.hasModal)
        assertEquals(listOf(ClientDialogKind.CREATE_SESSION, ClientDialogKind.CLONE_ROUTE_RESULT), dialogs.openKinds)
        assertTrue(dialogs.isCovered(ClientDialogKind.CREATE_SESSION))
        assertFalse(dialogs.isCovered(ClientDialogKind.CLONE_ROUTE_RESULT))
        val dismissed = dialogs.dismissing(ClientDialogKind.CLONE_ROUTE_RESULT)
        assertNull(dismissed.cloneRouteResult)
        assertEquals(open, dismissed.createSession)
        assertTrue(ClientDialogs(cloneRouteResult = CloneCreateNotice.Failed(CloneFailureReason.TIMEOUT)).hasModal)
    }

    @Test
    fun `a native catalog change clears only the in-form copy of a clone result`() {
        val target = NativeCliTarget("claude", NativeCliBackend.CLAUDE, "Claude default")
        val before = OwnerChoice(hostId, "Owner A", "owner-a.invalid:8443", HostConnectionState.CONNECTED,
            createEligible = true, hostRunId = run, nativeTargets = listOf(target),
            nativeCatalogScope = NativeCatalogScope(run, 1L, 1L), nativeCreateEligible = true,
            createWorkspaceEligible = true, cloneWorkspaceEligible = true)
        val native = CreateProviderSelection.choiceOf(target, NativeCatalogScope(run, 1L, 1L))
        val failed = CloneCreateNotice.Failed(CloneFailureReason.GIT)
        val noticed = form(before) {
            copy(provider = native, cloneWorkspace = true, cloneUrlDraft = "https://git.example.test/team/repo.git",
                cloneNotice = failed)
        }
        // The same owner run and catalog keep the notice on the form.
        val same = CreateProviderSelection.reconcile(before, before, native)
        assertEquals(failed, noticed.cloneNoticeRetainedByRebind(before, before, same))
        // A changed native catalog clears the provider choice and so the in-form copy.
        // The controller already showed the settled result as the dismiss-only result,
        // so the outcome and its advice stay visible until the operator dismisses it.
        val changed = before.copy(nativeCatalogScope = NativeCatalogScope(run, 1L, 2L))
        val reconciled = CreateProviderSelection.reconcile(before, changed, native)
        assertNull(reconciled)
        assertNull(noticed.cloneNoticeRetainedByRebind(before, changed, reconciled))
        // A replaced run or a lost connection clears it the same way.
        assertNull(noticed.cloneNoticeRetainedByRebind(before, before.copy(hostRunId = "run-2"), null))
        assertNull(noticed.cloneNoticeRetainedByRebind(before, null, null))
        // A form without a notice never gains one.
        assertNull(form(before).cloneNoticeRetainedByRebind(before, before, same))
    }
}
