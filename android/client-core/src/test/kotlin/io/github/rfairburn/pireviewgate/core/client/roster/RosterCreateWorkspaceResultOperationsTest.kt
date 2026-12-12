package io.github.rfairburn.pireviewgate.core.client.roster

import io.github.rfairburn.pireviewgate.core.protocol.native.NativeCliBackend
import io.github.rfairburn.pireviewgate.core.protocol.native.NativeCliTarget
import io.github.rfairburn.pireviewgate.core.protocol.roster.OwnerCreateFacts
import io.github.rfairburn.pireviewgate.core.protocol.roster.RosterFrame
import io.github.rfairburn.pireviewgate.core.protocol.roster.RosterWire
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import kotlin.test.assertIs

/**
 * The specific missing-destination create result through the real endpoint (#919).
 *
 * On a channel whose owner acknowledged [RosterWire.CREATE_WORKSPACE_RESULT_CAPABILITY],
 * a `workspace-missing` answer on either create lane settles the pending create as
 * exactly that fact and nothing else happens: no row, no selection, no navigation.
 * On a channel that never negotiated it, the same frame is an unagreed extension:
 * the channel fails closed and the create settles only ever as unknown — never as
 * the specific fact and never as a silently reinterpreted generic refusal. Legacy
 * results are unchanged on both kinds of channel. Synthetic owners only.
 */
class RosterCreateWorkspaceResultOperationsTest {

    private val run = RosterClientHarness.RUN_ID
    private val target = NativeCliTarget("claude-default", NativeCliBackend.CLAUDE, "Claude default")

    private val offered = listOf(
        RosterWire.CLOSE_CAPABILITY,
        RosterWire.CREATE_CAPABILITY,
        RosterWire.NATIVE_CAPABILITY,
        RosterWire.NATIVE_AVAILABILITY_CAPABILITY,
        RosterWire.CREATE_WORKSPACE_CAPABILITY,
        RosterWire.CREATE_WORKSPACE_RESULT_CAPABILITY,
    )

    private fun subscribed(
        acknowledged: List<String>,
        nativeTargets: List<NativeCliTarget>? = listOf(target),
    ): RosterClientHarness {
        val harness = RosterClientHarness(offeredCapabilities = offered)
        harness.start()
        harness.acknowledgeHandshake(listOf(RosterWire.REQUIRED_CAPABILITY) + acknowledged)
        harness.push(harness.endpoint.subscribe())
        harness.publishSnapshot(nativeCliTargets = nativeTargets)
        return harness
    }

    private fun current(harness: RosterClientHarness) =
        requireNotNull(harness.endpoint.state().projection.nativeCatalogScope)

    private fun piCreate(harness: RosterClientHarness) = RosterCreateCommand(
        run, "/srv/owner/new",
        RosterSendProof.Form(harness.generation, run, "/srv/owner/new", RosterClientHarness.TRUE_PROOF, false),
        createWorkspace = false,
    )

    private fun nativeCreate(harness: RosterClientHarness) = RosterNativeCreateCommand(
        run, "/srv/owner/new", NativeCliBackend.CLAUDE, "claude-default",
        RosterSendProof.NativeForm(
            harness.generation, run, "/srv/owner/new", NativeCliBackend.CLAUDE, "claude-default",
            current(harness), RosterClientHarness.TRUE_PROOF, false,
        ),
        createWorkspace = false,
    )

    private fun submitPi(harness: RosterClientHarness): String {
        harness.push(harness.endpoint.createSession(piCreate(harness)))
        harness.drain()
        return assertIs<RosterFrame.CreateRequest>(harness.sends.last().frame).requestId
    }

    private fun submitNative(harness: RosterClientHarness): String {
        harness.push(harness.endpoint.createNativeSession(nativeCreate(harness)))
        harness.drain()
        return assertIs<RosterFrame.NativeCreateRequest>(harness.sends.last().frame).requestId
    }

    @Test
    fun `a negotiated Pi result settles the create as the specific fact and nothing else`() {
        val harness = subscribed(listOf(
            RosterWire.CREATE_CAPABILITY,
            RosterWire.NATIVE_CAPABILITY,
            RosterWire.NATIVE_AVAILABILITY_CAPABILITY,
            RosterWire.CREATE_WORKSPACE_RESULT_CAPABILITY,
        ))
        assertTrue(harness.endpoint.state().supportsCreateWorkspaceResult)
        val rowsBefore = harness.endpoint.state().projection.rows
        val requestId = submitPi(harness)

        harness.deliver(RosterFrame.CreateResult(requestId, OwnerCreateFacts.WorkspaceMissing))

        assertEquals(
            listOf(
                Triple(
                    RosterOperationKind.CREATE,
                    requestId,
                    RosterRequestResult.OwnerResult(RosterOwnerOutcome.Create(OwnerCreateFacts.WorkspaceMissing)),
                ),
            ),
            harness.settled().filter { it.first == RosterOperationKind.CREATE },
        )
        // The result is display information only: no row appears, is selected, or
        // changes, and no second create is owed.
        assertEquals(rowsBefore, harness.endpoint.state().projection.rows)
        assertEquals(RosterProjectionState.CURRENT, harness.endpoint.state().projection.state)
        assertEquals(1, harness.countOfType("create_request"), "the result never re-sends the create")
    }

    @Test
    fun `a negotiated native result settles the create as the specific fact`() {
        val harness = subscribed(listOf(
            RosterWire.NATIVE_CAPABILITY,
            RosterWire.NATIVE_AVAILABILITY_CAPABILITY,
            RosterWire.CREATE_WORKSPACE_RESULT_CAPABILITY,
        ))
        assertTrue(harness.endpoint.state().supportsCreateWorkspaceResult)
        val requestId = submitNative(harness)

        harness.deliver(RosterFrame.NativeCreateResult(requestId, OwnerCreateFacts.WorkspaceMissing))

        assertEquals(
            RosterRequestResult.OwnerResult(RosterOwnerOutcome.Create(OwnerCreateFacts.WorkspaceMissing)),
            harness.settled().filter { it.first == RosterOperationKind.CREATE }.single().third,
        )
    }

    @Test
    fun `an unnegotiated specific result fails closed and is never presented as trusted`() {
        // The owner acknowledged both create lanes but not the specific result: an
        // older owner that could never honestly send it.
        val legacy = subscribed(listOf(
            RosterWire.CREATE_CAPABILITY,
            RosterWire.NATIVE_CAPABILITY,
            RosterWire.NATIVE_AVAILABILITY_CAPABILITY,
        ))
        assertFalse(legacy.endpoint.state().supportsCreateWorkspaceResult)
        val requestId = submitPi(legacy)

        legacy.deliver(RosterFrame.CreateResult(requestId, OwnerCreateFacts.WorkspaceMissing))

        // The unagreed extension fails the channel closed instead of being trusted.
        assertTrue(legacy.closeChannelCount >= 1, "the channel fails closed")
        assertEquals(RosterStalenessReason.PROTOCOL_VIOLATION, legacy.endpoint.state().projection.reason)
        assertTrue(
            legacy.settled().none { settled ->
                val result = settled.third
                result is RosterRequestResult.OwnerResult &&
                    (result.outcome as? RosterOwnerOutcome.Create)?.facts === OwnerCreateFacts.WorkspaceMissing
            },
            "the unnegotiated specific fact is never presented",
        )
        // The pending create settles honestly as unknown — not as the specific fact
        // and not as a silently reinterpreted generic refusal.
        legacy.fireDeadline(RosterDeadlineKind.CREATE_RESULT)
        assertEquals(
            RosterRequestResult.Unknown,
            legacy.settled().filter { it.first == RosterOperationKind.CREATE }.single().third,
        )
    }

    @Test
    fun `an unnegotiated specific native result fails closed too`() {
        val legacy = subscribed(listOf(
            RosterWire.NATIVE_CAPABILITY,
            RosterWire.NATIVE_AVAILABILITY_CAPABILITY,
        ))
        val requestId = submitNative(legacy)

        legacy.deliver(RosterFrame.NativeCreateResult(requestId, OwnerCreateFacts.WorkspaceMissing))

        assertTrue(legacy.closeChannelCount >= 1)
        assertEquals(RosterStalenessReason.PROTOCOL_VIOLATION, legacy.endpoint.state().projection.reason)
        legacy.fireDeadline(RosterDeadlineKind.CREATE_RESULT)
        assertEquals(
            RosterRequestResult.Unknown,
            legacy.settled().filter { it.first == RosterOperationKind.CREATE }.single().third,
        )
    }

    @Test
    fun `an unnegotiated unsolicited specific result settles nothing and fails nothing`() {
        // No create is in flight: like every unsolicited result, it resolves nothing
        // and presents nothing — the fact never reaches the operator either way.
        val legacy = subscribed(listOf(RosterWire.CREATE_CAPABILITY), nativeTargets = null)
        legacy.deliver(RosterFrame.CreateResult("req-foreign", OwnerCreateFacts.WorkspaceMissing))
        assertEquals(0, legacy.settled().size)
        assertEquals(0, legacy.closeChannelCount)
    }

    @Test
    fun `legacy results keep their exact handling on both kinds of channel`() {
        for (acknowledged in listOf(
            listOf(
                RosterWire.CREATE_CAPABILITY,
                RosterWire.NATIVE_CAPABILITY,
                RosterWire.NATIVE_AVAILABILITY_CAPABILITY,
                RosterWire.CREATE_WORKSPACE_RESULT_CAPABILITY,
            ),
            listOf(
                RosterWire.CREATE_CAPABILITY,
                RosterWire.NATIVE_CAPABILITY,
                RosterWire.NATIVE_AVAILABILITY_CAPABILITY,
            ),
        )) {
            for (outcome in listOf<OwnerCreateFacts>(
                OwnerCreateFacts.Refused,
                OwnerCreateFacts.Unconfirmed,
                OwnerCreateFacts.Unknown,
            )) {
                val harness = subscribed(acknowledged)
                val requestId = submitPi(harness)
                harness.deliver(RosterFrame.CreateResult(requestId, outcome))
                assertEquals(
                    RosterRequestResult.OwnerResult(RosterOwnerOutcome.Create(outcome)),
                    harness.settled().filter { it.first == RosterOperationKind.CREATE }.single().third,
                    "a $outcome answer is unchanged on a channel acknowledging=$acknowledged",
                )
                assertEquals(0, harness.closeChannelCount)
            }
        }
    }
}
