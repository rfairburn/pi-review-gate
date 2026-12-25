package io.github.rfairburn.pireviewgate.core.client.application

import io.github.rfairburn.pireviewgate.core.client.roster.*
import io.github.rfairburn.pireviewgate.core.client.ui.*
import io.github.rfairburn.pireviewgate.core.protocol.roster.*
import kotlin.test.*

/** The Resume/Retry card action, its stale-tap fence, and its in-flight record (#922). */
class SessionRecoveryTest {
    private fun row(recovery: RemoteRecovery? = RemoteRecovery.RETRY, revision: Long = 7, label: String = "display-row-1",
                    stale: Boolean = false): SessionUiState {
        val base = ClientUiFixtures.row("a", rowId = "row-1", label = label, revision = revision, stale = stale)
        return base.copy(metadata = base.metadata.copy(recovery = recovery))
    }

    private fun host(rows: List<SessionUiState>, connection: HostConnectionState = HostConnectionState.CONNECTED,
                     recover: CapabilityStatus = CapabilityStatus.SUPPORTED,
                     freshness: RosterFreshness = RosterFreshness.CURRENT,
                     run: String = ClientUiFixtures.RUN_A) = HostUiState(
        host = ClientUiFixtures.host("a", label = "Owner A"),
        connection = connection,
        roster = RosterSnapshot(freshness, run, 7, rows),
        capabilities = HostCapabilities(negotiated = true, close = CapabilityStatus.SUPPORTED, recover = recover),
    )

    private val target = SessionActionTarget.of(row())
    private val key = SessionRowKey.of(row())

    private fun refusal(host: HostUiState?, of: SessionActionTarget = target) =
        assertIs<RecoverRowAdmission.Refused>(RecoverRowFence.current(host, of)).reason

    @Test fun aRevisionOrTitleRefreshKeepsTheTapAndReadsTheCurrentOffer() {
        val refreshed = row(RemoteRecovery.RESUME, revision = 8, label = "new title")
        assertEquals(RecoverRowAdmission.Admitted(refreshed, RemoteRecovery.RESUME),
            RecoverRowFence.current(host(listOf(refreshed)), target))
    }

    @Test fun everyStaleTapIsRefusedForItsOwnReason() {
        assertEquals(RecoverRowRefusal.HOST_ABSENT, refusal(null))
        for (connection in HostConnectionState.entries - HostConnectionState.CONNECTED) {
            assertEquals(RecoverRowRefusal.DISCONNECTED, refusal(host(listOf(row()), connection = connection)))
        }
        for (status in listOf(CapabilityStatus.UNKNOWN, CapabilityStatus.UNSUPPORTED)) {
            assertEquals(RecoverRowRefusal.CAPABILITY_UNSUPPORTED, refusal(host(listOf(row()), recover = status)))
        }
        assertEquals(RecoverRowRefusal.ROSTER_NOT_CURRENT, refusal(host(listOf(row()), freshness = RosterFreshness.STALE)))
        assertEquals(RecoverRowRefusal.RUN_CHANGED,
            refusal(host(listOf(row().copy(hostRunId = ClientUiFixtures.RUN_B)), run = ClientUiFixtures.RUN_B)))
        assertEquals(RecoverRowRefusal.ROW_MISSING, refusal(host(emptyList())))
        assertEquals(RecoverRowRefusal.STALE, refusal(host(listOf(row(stale = true)))))
        assertEquals(RecoverRowRefusal.NOT_OFFERED, refusal(host(listOf(row(recovery = null)))))
    }

    @Test fun theCardDrawsOnlyTheOwnersOwnOffer() {
        val none = SessionRecoveryUiState.NONE
        for (recovery in RemoteRecovery.entries) {
            val offered = row(recovery)
            assertEquals(SessionCardRecovery(recovery, inProgress = false), sessionCardRecovery(offered, host(listOf(offered)), none))
        }
        val offered = row()
        assertNull(sessionCardRecovery(row(recovery = null), host(listOf(offered)), none))
        assertNull(sessionCardRecovery(row(stale = true), host(listOf(offered)), none))
        assertNull(sessionCardRecovery(offered, null, none))
        assertNull(sessionCardRecovery(offered, host(listOf(offered), freshness = RosterFreshness.STALE), none))
        assertNull(sessionCardRecovery(offered, host(listOf(offered), connection = HostConnectionState.RETRYING), none))
        assertNull(sessionCardRecovery(offered, host(listOf(offered), recover = CapabilityStatus.UNSUPPORTED), none))
    }

    @Test fun anUnsettledRequestKeepsItsActionShownInProgress() {
        val pending = SessionRecoveryUiState(mapOf(key to RemoteRecovery.RETRY))
        // The owner may withdraw its offer while the attempt runs; progress stays visible.
        for (current in listOf(row(), row(recovery = null))) {
            assertEquals(SessionCardRecovery(RemoteRecovery.RETRY, inProgress = true),
                sessionCardRecovery(current, host(listOf(current)), pending))
        }
    }

    @Test fun oneRequestPerRowEndsOnceAndADuplicateClaimsNothing() {
        val tracker = SessionRecoveryTracker()
        val other = key.copy(rowId = "row-2")
        assertTrue(tracker.begin(key, RemoteRecovery.RETRY))
        assertFalse(tracker.begin(key, RemoteRecovery.RETRY))
        assertTrue(tracker.begin(other, RemoteRecovery.RESUME))
        tracker.settle(key, "A", SessionRecoveryOutcome.FAILED)
        tracker.settle(key, "A", SessionRecoveryOutcome.REOPENED)
        assertEquals(SessionRecoveryUiState(mapOf(other to RemoteRecovery.RESUME),
            SessionRecoveryNotice("A", SessionRecoveryOutcome.FAILED)), tracker.state)
        assertTrue(tracker.begin(key, RemoteRecovery.RETRY))
        assertNull(tracker.state.notice, "a new attempt replaces the old outcome")
    }

    @Test fun aStaleTapOnlySaysSoAndIsDismissible() {
        val tracker = SessionRecoveryTracker()
        tracker.stale("A")
        assertEquals(SessionRecoveryUiState(notice = SessionRecoveryNotice("A", SessionRecoveryOutcome.STALE)), tracker.state)
        tracker.dismissNotice()
        assertEquals(SessionRecoveryUiState.NONE, tracker.state)
    }

    @Test fun everySettlementHasOnePlainOutcome() {
        fun owner(facts: OwnerRecoverFacts) =
            SessionRecoveryOutcome.of(RosterRequestResult.OwnerResult(RosterOwnerOutcome.Recover(facts)))
        assertEquals(SessionRecoveryOutcome.REOPENED, owner(OwnerRecoverFacts.Reopened("row-new")))
        assertEquals(SessionRecoveryOutcome.FAILED, owner(OwnerRecoverFacts.Failed))
        assertEquals(SessionRecoveryOutcome.REFUSED, owner(OwnerRecoverFacts.Refused))
        assertEquals(SessionRecoveryOutcome.BUSY, owner(OwnerRecoverFacts.Busy))
        assertEquals(SessionRecoveryOutcome.UNKNOWN, owner(OwnerRecoverFacts.Unknown))
        assertEquals(SessionRecoveryOutcome.UNKNOWN, SessionRecoveryOutcome.of(RosterRequestResult.Unknown))
        for (reason in RosterNotSentReason.entries) {
            val expected = when (reason) {
                RosterNotSentReason.TARGET_UNAVAILABLE -> SessionRecoveryOutcome.STALE
                RosterNotSentReason.BUSY -> SessionRecoveryOutcome.BUSY
                else -> SessionRecoveryOutcome.NOT_SENT
            }
            assertEquals(expected, SessionRecoveryOutcome.of(RosterRequestResult.NotSent(reason)), reason.name)
        }
    }

    @Test fun onlyARecoveryRowInErrorWithoutAProcessWithholdsOpenTerminal() {
        fun openable(recovery: RemoteRecovery?, lifecycle: RosterLifecycle, live: Boolean) = row().let {
            it.copy(metadata = it.metadata.copy(recovery = recovery, lifecycle = lifecycle, hasLiveProcess = live)).terminalOpenable
        }
        assertFalse(openable(RemoteRecovery.RETRY, RosterLifecycle.ERROR, live = false))
        assertTrue(openable(null, RosterLifecycle.ERROR, live = false), "the ordinary rule is unchanged")
        assertTrue(openable(RemoteRecovery.RESUME, RosterLifecycle.EXITED, live = false))
        assertTrue(openable(RemoteRecovery.RETRY, RosterLifecycle.ERROR, live = true))
    }

    @Test fun capabilityStatusIsUnknownUntilAcknowledged() {
        assertEquals(CapabilityStatus.UNKNOWN, HostCapabilities.UNKNOWN.statusOf(RosterWire.RECOVER_CAPABILITY))
        assertTrue(host(emptyList()).capabilities.supports(RosterWire.RECOVER_CAPABILITY))
    }
}
