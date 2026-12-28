package io.github.rfairburn.pireviewgate.core.client.application

import io.github.rfairburn.pireviewgate.core.client.roster.RosterClientEvent
import io.github.rfairburn.pireviewgate.core.client.roster.RosterClientHarness
import io.github.rfairburn.pireviewgate.core.client.roster.RosterOwnerOutcome
import io.github.rfairburn.pireviewgate.core.client.roster.RosterRequestResult
import io.github.rfairburn.pireviewgate.core.client.ui.CapabilityStatus
import io.github.rfairburn.pireviewgate.core.client.ui.ClientDialogs
import io.github.rfairburn.pireviewgate.core.client.ui.ClientUiFixtures
import io.github.rfairburn.pireviewgate.core.client.ui.HostCapabilities
import io.github.rfairburn.pireviewgate.core.client.ui.HostConnectionState
import io.github.rfairburn.pireviewgate.core.client.ui.HostUiState
import io.github.rfairburn.pireviewgate.core.client.ui.MutableUiActionProof
import io.github.rfairburn.pireviewgate.core.client.ui.NativeRenameSessionDialog
import io.github.rfairburn.pireviewgate.core.client.ui.NativeRenameTarget
import io.github.rfairburn.pireviewgate.core.client.ui.RosterFreshness
import io.github.rfairburn.pireviewgate.core.client.ui.RosterSnapshot
import io.github.rfairburn.pireviewgate.core.client.ui.SessionUiState
import io.github.rfairburn.pireviewgate.core.client.ui.UiActionTargetToken
import io.github.rfairburn.pireviewgate.core.client.ui.UiProofScreen
import io.github.rfairburn.pireviewgate.core.hosts.HostId
import io.github.rfairburn.pireviewgate.core.protocol.native.NativeCliBackend
import io.github.rfairburn.pireviewgate.core.protocol.native.NativeCliTarget
import io.github.rfairburn.pireviewgate.core.protocol.native.SessionBackend
import io.github.rfairburn.pireviewgate.core.protocol.roster.OwnerCodexRenameFacts
import io.github.rfairburn.pireviewgate.core.protocol.roster.RemoteSessionMetadata
import io.github.rfairburn.pireviewgate.core.protocol.roster.RosterFrame
import io.github.rfairburn.pireviewgate.core.protocol.roster.RosterLifecycle
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** Synthetic exact-Codex submission, selection fencing, and truthful owner answers. */
internal class NativeRenameSubmissionTest {
    private val hostId = HostId.parse("host-1")
    private val run = RosterClientHarness.RUN_ID
    private val selection = "3afd7626-5ca2-48b6-80cd-7dccc0fb6f34"
    private val nextSelection = "8e210010-559e-46bb-88ee-e09380ad8a20"
    private val target = NativeCliTarget("codex-default", NativeCliBackend.CODEX, "Codex default")

    private class Opened(
        val harness: RosterClientHarness,
        val host: HostUiState,
        val form: NativeRenameSessionDialog,
        val proof: MutableUiActionProof,
    )

    private fun nativeMetadata(
        backend: SessionBackend? = SessionBackend.CODEX,
        id: String = "row-1",
        label: String = "My provider title",
        nativeNameSelection: String? = selection,
    ) = RemoteSessionMetadata(
        id = id,
        label = label,
        workspace = "/srv/owner/$id",
        lifecycle = RosterLifecycle.ALIVE,
        hasLiveProcess = true,
        inputSurface = false,
        nativeSession = null,
        backend = backend,
        nativeNameSelection = nativeNameSelection,
    )

    private fun uiRow(metadata: RemoteSessionMetadata, revision: Long) = SessionUiState(
        hostId = hostId, hostLabel = "Owner A", hostRunId = run, stale = false,
        rosterRevision = revision, metadata = metadata,
    )

    private fun host(
        row: SessionUiState,
        nativeName: CapabilityStatus = CapabilityStatus.SUPPORTED,
        native: CapabilityStatus = CapabilityStatus.SUPPORTED,
    ): HostUiState = HostUiState(
        host = ClientUiFixtures.host("host-1", label = "Owner A"),
        connection = HostConnectionState.CONNECTED,
        roster = RosterSnapshot(RosterFreshness.CURRENT, run, row.rosterRevision, listOf(row)),
        capabilities = HostCapabilities(
            negotiated = true,
            native = native,
            nativeName = nativeName,
        ),
    )

    private fun committedProof(screen: UiProofScreen = UiProofScreen.NATIVE_SESSION_RENAME): MutableUiActionProof =
        MutableUiActionProof(
            UiActionTargetToken(screen, hostId, hostRunId = run, rowId = "row-1", generation = 1),
        ).also {
            it.setCriticalIdentityReadable(true)
            assertTrue(it.markCommitted(it.beginDraw()))
        }

    private fun opened(
        draft: String = "New session name",
        metadata: RemoteSessionMetadata = nativeMetadata(),
    ): Opened {
        val harness = RosterClientHarness()
        harness.subscribed()
        harness.publishSnapshot(rows = listOf(metadata), nativeCliTargets = listOf(target))
        val drawn = uiRow(harness.endpoint.state().projection.rows.single(), 1L)
        val nativeTarget = assertNotNull(NativeRenameTarget.of(drawn))
        val proof = committedProof()
        return Opened(
            harness,
            host(drawn),
            NativeRenameSessionDialog(nativeTarget, draft, proof),
            proof,
        )
    }

    private fun ownerResult(facts: OwnerCodexRenameFacts): RosterRequestResult =
        RosterRequestResult.OwnerResult(RosterOwnerOutcome.NativeRename(facts))

    @Test
    fun `begin admits the exact Codex row and builds no Pi tuple`() {
        val opened = opened()
        val submission = assertNotNull(
            NativeRenameSubmission.begin(opened.host, opened.harness.generation, opened.form, opened.proof),
        )
        assertEquals(run, submission.command.hostRunId)
        assertEquals("row-1", submission.command.rowId)
        assertEquals(NativeCliBackend.CODEX, submission.command.backend)
        assertEquals(selection, submission.command.nativeNameSelection)
        assertEquals(selection, submission.command.proof?.nativeNameSelection)
        assertEquals("New session name", submission.command.name)
        assertEquals(NativeCliBackend.CODEX, submission.command.proof?.backend)
        assertTrue(!submission.command.toString().contains("expectedSession"))
        assertNull(NativeRenameSubmission.begin(
            opened.host.copy(capabilities = opened.host.capabilities.copy(nativeName = CapabilityStatus.UNSUPPORTED)),
            opened.harness.generation, opened.form, opened.proof,
        ))
        assertNull(NativeRenameSubmission.begin(
            opened.host.copy(capabilities = opened.host.capabilities.copy(native = CapabilityStatus.UNSUPPORTED)),
            opened.harness.generation, opened.form, opened.proof,
        ))
    }

    @Test
    fun `only confirmed rename closes exactly that Codex form`() {
        val opened = opened()
        val submission = assertNotNull(
            NativeRenameSubmission.begin(opened.host, opened.harness.generation, opened.form, opened.proof),
        )
        val current = ClientDialogs(nativeRenameSession = opened.form.copy(proof = opened.proof))
        assertNull(submission.closeIfConfirmed(current, run, ownerResult(OwnerCodexRenameFacts.RENAMED)).nativeRenameSession)
        for (facts in listOf(OwnerCodexRenameFacts.REFUSED, OwnerCodexRenameFacts.UNKNOWN)) {
            assertEquals(
                opened.form,
                submission.closeIfConfirmed(current, run, ownerResult(facts)).nativeRenameSession,
            )
        }
    }

    @Test
    fun `a refusal unknown never sent or foreign form leaves the form untouched`() {
        val opened = opened()
        val submission = assertNotNull(
            NativeRenameSubmission.begin(opened.host, opened.harness.generation, opened.form, opened.proof),
        )
        val current = ClientDialogs(nativeRenameSession = opened.form)
        for (result in listOf(
            RosterRequestResult.Unknown,
            RosterRequestResult.NotSent(
                io.github.rfairburn.pireviewgate.core.client.roster.RosterNotSentReason.BUSY,
            ),
        )) {
            assertEquals(opened.form, submission.closeIfConfirmed(current, run, result).nativeRenameSession)
        }
        assertEquals(
            opened.form,
            submission.closeIfConfirmed(current, "other-run", ownerResult(OwnerCodexRenameFacts.RENAMED))
                .nativeRenameSession,
        )
        assertNull(submission.closeIfConfirmed(ClientDialogs(), run, ownerResult(OwnerCodexRenameFacts.RENAMED))
            .nativeRenameSession)
    }

    @Test
    fun `a selection move missing selection or non Codex row is refused without retargeting`() {
        val opened = opened()
        val rotated = uiRow(nativeMetadata(nativeNameSelection = nextSelection), 2L)
        val rotatedAdmission = NativeRenameRowFence.current(opened.host.copy(
            roster = opened.host.roster?.copy(rows = listOf(rotated), revision = 2L),
        ), opened.form.target)
        assertEquals(NativeRenameRowRefusal.NATIVE_NAME_SELECTION_CHANGED,
            (rotatedAdmission as NativeRenameRowAdmission.Refused).reason)
        assertNull(NativeRenameSubmission.begin(
            opened.host.copy(roster = opened.host.roster?.copy(rows = listOf(rotated), revision = 2L)),
            opened.harness.generation, opened.form, opened.proof,
        ))

        val missing = uiRow(nativeMetadata(nativeNameSelection = null), 2L)
        val missingAdmission = NativeRenameRowFence.current(opened.host.copy(
            roster = opened.host.roster?.copy(rows = listOf(missing), revision = 2L),
        ), opened.form.target)
        assertEquals(NativeRenameRowRefusal.NO_NATIVE_NAME_SELECTION,
            (missingAdmission as NativeRenameRowAdmission.Refused).reason)

        val claude = uiRow(nativeMetadata(backend = SessionBackend.CLAUDE), 2L)
        assertEquals(NativeRenameRowRefusal.NON_CODEX_BACKEND,
            (NativeRenameRowFence.current(opened.host.copy(
                roster = opened.host.roster?.copy(rows = listOf(claude), revision = 2L),
            ), opened.form.target) as NativeRenameRowAdmission.Refused).reason)
        assertNull(NativeRenameTarget.of(claude))

        val replacedRun = opened.host.copy(roster = opened.host.roster?.copy(hostRunId = "run-2"))
        assertNull(NativeRenameRowFence.row(replacedRun, opened.form.target))
        assertNull(NativeRenameSubmission.begin(
            replacedRun, opened.harness.generation, opened.form, opened.proof,
        ))
        val disconnected = opened.host.copy(connection = HostConnectionState.DISCONNECTED)
        assertNull(NativeRenameRowFence.row(disconnected, opened.form.target))
        val missingRow = opened.host.copy(roster = opened.host.roster?.copy(rows = emptyList()))
        assertNull(NativeRenameRowFence.row(missingRow, opened.form.target))
    }

    @Test
    fun `the endpoint result preserves the exact owner fact`() {
        val opened = opened()
        val submission = assertNotNull(
            NativeRenameSubmission.begin(opened.host, opened.harness.generation, opened.form, opened.proof),
        )
        opened.harness.push(opened.harness.endpoint.renameNativeSession(submission.command))
        val frame = opened.harness.sends.last().frame as RosterFrame.NativeRenameRequest
        assertEquals(selection, frame.nativeNameSelection)
        opened.harness.drain()
        opened.harness.deliver(RosterFrame.NativeRenameResult(frame.requestId, OwnerCodexRenameFacts.RENAMED))
        val settled = opened.harness.events.filterIsInstance<RosterClientEvent.OperationSettled>().single()
        val facts = ((settled.result as RosterRequestResult.OwnerResult).outcome as RosterOwnerOutcome.NativeRename).facts
        assertEquals(OwnerCodexRenameFacts.RENAMED, facts)
        assertNull(submission.closeIfConfirmed(
            ClientDialogs(nativeRenameSession = opened.form), run, settled.result,
        ).nativeRenameSession)
    }

    @Test
    fun `a Pi rename proof cannot begin the Codex form`() {
        val opened = opened()
        val piProof = committedProof(UiProofScreen.SESSION_RENAME)
        val form = opened.form.copy(proof = piProof)
        assertNull(NativeRenameSubmission.begin(
            opened.host, opened.harness.generation, form, piProof,
        ))
    }
}
