package io.github.rfairburn.pireviewgate.ui

import androidx.test.ext.junit.runners.AndroidJUnit4
import io.github.rfairburn.pireviewgate.client.application.ClientApplicationController
import io.github.rfairburn.pireviewgate.core.client.roster.RosterClientPhase
import io.github.rfairburn.pireviewgate.core.client.roster.RosterProjectionState
import io.github.rfairburn.pireviewgate.core.client.runtime.HostAttachResult
import io.github.rfairburn.pireviewgate.core.client.runtime.HostChannelBinding
import io.github.rfairburn.pireviewgate.core.client.ui.ClientDraft
import io.github.rfairburn.pireviewgate.core.client.ui.ClientIntent
import io.github.rfairburn.pireviewgate.core.client.ui.NativeRenameTarget
import io.github.rfairburn.pireviewgate.core.protocol.native.NativeCliBackend
import io.github.rfairburn.pireviewgate.core.protocol.native.SessionBackend
import io.github.rfairburn.pireviewgate.core.protocol.roster.RemoteSessionMetadata
import io.github.rfairburn.pireviewgate.ui.WorkspaceObservedState as ObservedState
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.util.concurrent.CopyOnWriteArrayList

/**
 * The production controller boundary for the exact Codex rename form. The owner is
 * an in-memory scripted channel; no host, provider, transport, or account is used.
 */
@RunWith(AndroidJUnit4::class)
class NativeRenameControllerComponentTest : WorkspaceControllerHarness() {
    override fun registryObservation() = ObservedState.registry()
    override fun runtimeObservation() = ObservedState.runtime()

    private val owners = CopyOnWriteArrayList<ScriptedOwner>()

    @After fun closeOwners() {
        owners.forEach { it.lose() }
    }

    @Test fun rosterCaptionIsContextAndOnlyAnExplicitNameCanBeSubmitted() {
        val start = start(consumeRuntimeEvents = true)
        val caption = "Display-only roster caption"
        val selection = "3afd7626-5ca2-48b6-80cd-7dccc0fb6f34"
        val row = ObservedState.row.copy(
            label = caption,
            backend = SessionBackend.CODEX,
            nativeSession = null,
            nativeNameSelection = selection,
        )
        observeCodexRow(start, row)
        val owner = attachOwner(start, row)

        val target = requireNotNull(start.ui.value.sessions
            .single { it.hostId == ObservedState.hostA && it.rowId == row.id }
            .let { NativeRenameTarget.of(it) })
        compose.runOnIdle { start.intent(ClientIntent.RequestNativeSessionRename(target)) }
        val opened = requireNotNull(start.ui.value.dialogs.nativeRenameSession)
        assertEquals("the display-only caption is not a rename draft", "", opened.nameDraft)
        assertEquals(caption, opened.target.currentCaption)
        assertEquals(selection, opened.target.nativeNameSelection)

        commit(opened.proof)
        compose.runOnIdle {
            start.intent(ClientIntent.SubmitNativeSessionRename(opened.target, opened.nameDraft, opened.proof))
        }
        compose.waitUntil(10_000) { start.status.value == "Operation not submitted: INVALID_REQUEST" }
        assertTrue("an untouched form must not send a Codex rename", owner.nativeRenameRequests().isEmpty())

        val intendedName = "Intended session name"
        compose.runOnIdle {
            start.intent(ClientIntent.UpdateDraft(ClientDraft.NativeRename(opened.target, intendedName)))
        }
        val edited = requireNotNull(start.ui.value.dialogs.nativeRenameSession)
        assertEquals(intendedName, edited.nameDraft)
        commit(edited.proof)
        compose.runOnIdle {
            start.intent(ClientIntent.SubmitNativeSessionRename(edited.target, edited.nameDraft, edited.proof))
        }
        compose.waitUntil(10_000) { owner.nativeRenameRequests().size == 1 }
        val request = owner.nativeRenameRequests().single()
        assertEquals(intendedName, request.name)
        assertEquals(selection, request.nativeNameSelection)
        assertEquals(ObservedState.runA, request.hostRunId)
        assertEquals(row.id, request.rowId)
        assertEquals(NativeCliBackend.CODEX, request.backend)
    }

    /** Keep the controller's synthetic projection on the same Codex row as the real lane. */
    private fun observeCodexRow(start: ClientApplicationController, row: RemoteSessionMetadata) = compose.runOnIdle {
        val current = ObservedState.runtime()
        val hosts = current.hosts.map { host ->
            if (host.hostId != ObservedState.hostA) host else host.copy(
                roster = host.roster.copy(
                    projection = host.roster.projection.copy(rows = listOf(row)),
                ),
            )
        }
        requireNotNull(observedRuntime).value = current.copy(hosts = hosts)
        refresh(start)
    }

    private fun attachOwner(start: ClientApplicationController, row: RemoteSessionMetadata): ScriptedOwner {
        val owner = ScriptedOwner(ObservedState.runA, ObservedState.supporting, row)
        owners += owner
        assertEquals(HostAttachResult.Accepted, start.runtime.attachHost(
            HostChannelBinding(ObservedState.hostA, owner, ObservedState.generation),
        ))
        compose.waitUntil(10_000) {
            start.runtime.hostState(ObservedState.hostA)?.roster?.phase == RosterClientPhase.READY
        }
        runBlocking { start.runtime.subscribeRoster(ObservedState.hostA) }
        compose.waitUntil(10_000) {
            start.runtime.hostState(ObservedState.hostA)?.roster?.projection?.let {
                it.state == RosterProjectionState.CURRENT && it.hostRunId == ObservedState.runA
            } == true
        }
        return owner
    }
}
