package io.github.rfairburn.pireviewgate.core.client.ui

import io.github.rfairburn.pireviewgate.core.client.roster.NativeCatalogScope
import io.github.rfairburn.pireviewgate.core.hosts.HostId
import io.github.rfairburn.pireviewgate.core.protocol.native.NativeCliBackend
import io.github.rfairburn.pireviewgate.core.protocol.native.NativeCliTarget
import kotlin.test.Test
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/**
 * Whether the Create form's missing-destination notice survives an owner
 * reconciliation with no explicit edit (#919). The notice describes the
 * destination that answered: an unchanged live binding keeps it through an
 * ordinary roster refresh, while a replaced owner run, a lost connection, an
 * endpoint change, or a withdrawn native provider clears it without another
 * submit. Synthetic fixtures only.
 */
class CreateMissingWorkspaceRebindTest {

    private val host = HostId.parse("owner-a")
    private val claude = NativeCliTarget("claude", NativeCliBackend.CLAUDE, "Claude default")
    private val scope = NativeCatalogScope("run-1", 1L, 1L)
    private val native = CreateProviderChoice.Native(NativeCliBackend.CLAUDE, "claude", "Claude default", scope)

    private fun proof(runId: String? = "run-1"): MutableUiActionProof =
        MutableUiActionProof(UiActionTargetToken(UiProofScreen.SESSION_CREATE, host, hostRunId = runId, generation = 1L))

    private fun form(
        notice: Boolean,
        provider: CreateProviderChoice = CreateProviderChoice.Pi,
        runId: String? = "run-1",
    ): CreateSessionDialog = CreateSessionDialog(
        owners = listOf(owner()),
        selectedHostId = host,
        workspaceDraft = "/srv/owner/new",
        proof = proof(runId),
        provider = provider,
        missingWorkspaceNotice = notice,
    )

    private fun owner(
        run: String? = "run-1",
        connection: HostConnectionState = HostConnectionState.CONNECTED,
        endpoint: String = "owner-a.invalid:8443",
        createEligible: Boolean = true,
        nativeEligible: Boolean = true,
        catalogScope: NativeCatalogScope? = scope,
    ): OwnerChoice = OwnerChoice(
        hostId = host,
        label = "Owner A",
        endpointDisplayText = endpoint,
        connection = connection,
        createEligible = createEligible,
        hostRunId = run,
        nativeTargets = if (nativeEligible) listOf(claude) else emptyList(),
        nativeCatalogScope = if (nativeEligible) catalogScope else null,
        nativeCreateEligible = nativeEligible,
    )

    @Test
    fun `an unchanged live binding keeps the notice through the refresh`() {
        val current = owner()
        assertTrue(form(notice = true).missingWorkspaceNoticeRetainedByRebind(current, current, CreateProviderChoice.Pi))
        val nativeForm = form(notice = true, provider = native)
        assertTrue(nativeForm.missingWorkspaceNoticeRetainedByRebind(current, current, native),
            "the same advertised native target keeps the notice too")
    }

    @Test
    fun `a replaced owner run clears the notice without another submit`() {
        val current = owner(run = "run-2")
        assertFalse(form(notice = true).missingWorkspaceNoticeRetainedByRebind(current, current, CreateProviderChoice.Pi))
        // A run that is no longer observed at all is equally a different destination.
        val gone = owner(run = null)
        assertFalse(form(notice = true).missingWorkspaceNoticeRetainedByRebind(gone, gone, CreateProviderChoice.Pi))
    }

    @Test
    fun `a lost connection or changed endpoint clears the notice`() {
        val previous = owner()
        assertFalse(form(notice = true).missingWorkspaceNoticeRetainedByRebind(
            previous, previous.copy(connection = HostConnectionState.DISCONNECTED), CreateProviderChoice.Pi,
        ))
        assertFalse(form(notice = true).missingWorkspaceNoticeRetainedByRebind(
            previous, previous.copy(endpointDisplayText = "owner-a-drifted.invalid:8443"), CreateProviderChoice.Pi,
        ))
        assertFalse(form(notice = true).missingWorkspaceNoticeRetainedByRebind(null, null, CreateProviderChoice.Pi),
            "a form whose selected owner vanished from the list keeps nothing")
    }

    @Test
    fun `a withdrawn or no-longer-admissible native provider clears the notice`() {
        val current = owner()
        val nativeForm = form(notice = true, provider = native)
        // Reconcile withdrew the choice: the provider is now "choose again".
        assertFalse(nativeForm.missingWorkspaceNoticeRetainedByRebind(current, current, null))
        // The catalog was withdrawn while a caller still named the old choice.
        val catalogGone = owner(nativeEligible = false)
        assertFalse(nativeForm.missingWorkspaceNoticeRetainedByRebind(catalogGone, catalogGone, native))
        // Pi on an owner that can no longer create Pi is no longer admissible either.
        assertFalse(form(notice = true).missingWorkspaceNoticeRetainedByRebind(
            owner(createEligible = false), owner(createEligible = false), CreateProviderChoice.Pi,
        ))
    }

    @Test
    fun `a form without a notice never gains one from reconciliation`() {
        val current = owner()
        assertFalse(form(notice = false).missingWorkspaceNoticeRetainedByRebind(current, current, CreateProviderChoice.Pi))
        assertFalse(form(notice = false, provider = native).missingWorkspaceNoticeRetainedByRebind(current, current, native))
    }
}
