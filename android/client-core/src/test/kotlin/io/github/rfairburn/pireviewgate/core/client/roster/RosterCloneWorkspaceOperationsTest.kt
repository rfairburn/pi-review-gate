package io.github.rfairburn.pireviewgate.core.client.roster

import io.github.rfairburn.pireviewgate.core.protocol.native.NativeCliBackend
import io.github.rfairburn.pireviewgate.core.protocol.native.NativeCliTarget
import io.github.rfairburn.pireviewgate.core.protocol.roster.CloneFailureReason
import io.github.rfairburn.pireviewgate.core.protocol.roster.CloneWorkspaceRequest
import io.github.rfairburn.pireviewgate.core.protocol.roster.OwnerCreateFacts
import io.github.rfairburn.pireviewgate.core.protocol.roster.RosterFrame
import io.github.rfairburn.pireviewgate.core.protocol.roster.RosterProtocol
import io.github.rfairburn.pireviewgate.core.protocol.roster.RosterWire
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * The Git clone choice through the real roster endpoint (#857).
 *
 * A clone create is admitted only on a channel whose owner acknowledged
 * [RosterWire.CLONE_WORKSPACE_CAPABILITY] beside the create-workspace flag and a
 * lane; it is never downgraded, combined with mkdir, or sent with a stale proof or
 * an invalid value. Only a clone create waits the longer clone budget, and only it
 * may be answered `clone-failed`; that answer anywhere else fails the channel
 * closed. A lost answer is unknown and is never retried. The endpoint is the same
 * for a direct owner and for an owner reached through a relay, so these cover both
 * paths at this layer. Synthetic owners only.
 */
class RosterCloneWorkspaceOperationsTest {

    private val run = RosterClientHarness.RUN_ID
    private val workspace = "/srv/owner/new-clone"
    private val target = NativeCliTarget("claude-default", NativeCliBackend.CLAUDE, "Claude default")
    private val clone = CloneWorkspaceRequest("https://git.example.test/team/repo.git", "v1.2.0")

    private val offered = listOf(
        RosterWire.CLOSE_CAPABILITY,
        RosterWire.CREATE_CAPABILITY,
        RosterWire.NATIVE_CAPABILITY,
        RosterWire.NATIVE_AVAILABILITY_CAPABILITY,
        RosterWire.CREATE_WORKSPACE_CAPABILITY,
        RosterWire.CREATE_WORKSPACE_RESULT_CAPABILITY,
        RosterWire.CLONE_WORKSPACE_CAPABILITY,
    )

    private val cloneOwner = listOf(
        RosterWire.CREATE_CAPABILITY,
        RosterWire.NATIVE_CAPABILITY,
        RosterWire.NATIVE_AVAILABILITY_CAPABILITY,
        RosterWire.CREATE_WORKSPACE_CAPABILITY,
        RosterWire.CLONE_WORKSPACE_CAPABILITY,
    )

    /** An older owner: it honours mkdir but has never heard of clone. */
    private val mkdirOnlyOwner = listOf(
        RosterWire.CREATE_CAPABILITY,
        RosterWire.NATIVE_CAPABILITY,
        RosterWire.NATIVE_AVAILABILITY_CAPABILITY,
        RosterWire.CREATE_WORKSPACE_CAPABILITY,
    )

    private fun subscribed(acknowledged: List<String> = cloneOwner): RosterClientHarness {
        val harness = RosterClientHarness(offeredCapabilities = offered)
        harness.start()
        harness.acknowledgeHandshake(listOf(RosterWire.REQUIRED_CAPABILITY) + acknowledged)
        harness.push(harness.endpoint.subscribe())
        harness.publishSnapshot(nativeCliTargets = listOf(target))
        return harness
    }

    private fun piCreate(
        harness: RosterClientHarness,
        clone: CloneWorkspaceRequest? = this.clone,
        createWorkspace: Boolean = false,
        proofClone: CloneWorkspaceRequest? = clone,
        ui: RosterUiProof = RosterClientHarness.TRUE_PROOF,
    ) = RosterCreateCommand(
        run, workspace,
        RosterSendProof.Form(harness.generation, run, workspace, ui, createWorkspace, proofClone),
        createWorkspace, clone,
    )

    private fun nativeCreate(
        harness: RosterClientHarness,
        clone: CloneWorkspaceRequest? = this.clone,
        proofClone: CloneWorkspaceRequest? = clone,
    ) = RosterNativeCreateCommand(
        run, workspace, NativeCliBackend.CLAUDE, "claude-default",
        RosterSendProof.NativeForm(
            harness.generation, run, workspace, NativeCliBackend.CLAUDE, "claude-default",
            requireNotNull(harness.endpoint.state().projection.nativeCatalogScope),
            RosterClientHarness.TRUE_PROOF, false, proofClone,
        ),
        createWorkspace = false, clone = clone,
    )

    private fun submitPi(harness: RosterClientHarness, clone: CloneWorkspaceRequest? = this.clone): RosterFrame.CreateRequest {
        harness.push(harness.endpoint.createSession(piCreate(harness, clone)))
        harness.drain()
        return assertIs<RosterFrame.CreateRequest>(harness.sends.last().frame)
    }

    private fun submitNative(harness: RosterClientHarness): RosterFrame.NativeCreateRequest {
        harness.push(harness.endpoint.createNativeSession(nativeCreate(harness)))
        harness.drain()
        return assertIs<RosterFrame.NativeCreateRequest>(harness.sends.last().frame)
    }

    private fun createDeadline(harness: RosterClientHarness): Long =
        harness.armed.entries.single { it.key.kind == RosterDeadlineKind.CREATE_RESULT }.value - harness.now

    private fun createSettlement(harness: RosterClientHarness): RosterRequestResult =
        harness.settled().filter { it.first == RosterOperationKind.CREATE }.single().third

    @Test
    fun `clone support needs the clone capability beside mkdir and a create lane`() {
        assertTrue(subscribed().endpoint.state().supportsCloneWorkspace)
        assertFalse(subscribed(mkdirOnlyOwner).endpoint.state().supportsCloneWorkspace)
    }

    @Test
    fun `a Pi clone sends the nested request verbatim and waits only the clone budget`() {
        val harness = subscribed()
        val frame = submitPi(harness)
        assertEquals(clone, frame.clone)
        assertFalse(frame.createWorkspace)
        assertEquals(workspace, frame.workspace, "the destination is the exact workspace")
        assertEquals(360_000L, createDeadline(harness))
        assertEquals(1L, frame.sequence)
    }

    @Test
    fun `a native clone sends the nested request verbatim and waits only the clone budget`() {
        val harness = subscribed()
        val frame = submitNative(harness)
        assertEquals(clone, frame.clone)
        assertFalse(frame.createWorkspace)
        assertEquals(360_000L, createDeadline(harness))
    }

    @Test
    fun `a no-clone create on a clone owner keeps its legacy bytes and wait`() {
        val harness = subscribed()
        val frame = submitPi(harness, clone = null)
        assertNull(frame.clone)
        assertEquals(15_000L, createDeadline(harness))
        assertFalse(RosterProtocol.encode(frame).decodeToString().contains("createWorkspace"))
    }

    @Test
    fun `a mixed-version owner without clone refuses the clone before any write or number`() {
        val harness = subscribed(mkdirOnlyOwner)
        harness.push(harness.endpoint.createSession(piCreate(harness)))
        harness.push(harness.endpoint.createNativeSession(nativeCreate(harness)))
        assertEquals(
            listOf(
                RosterOperationKind.CREATE to RosterNotSentReason.CAPABILITY_UNSUPPORTED,
                RosterOperationKind.CREATE to RosterNotSentReason.CAPABILITY_UNSUPPORTED,
            ),
            harness.refusals(),
        )
        assertEquals(0, harness.countOfType("create_request") + harness.countOfType("create_native_request"))
        // Never downgraded: the next plain create still takes the first number.
        assertEquals(1L, submitPi(harness, clone = null).sequence)
    }

    @Test
    fun `stale proofs, mixed choices, and invalid values are refused as never submitted`() {
        val harness = subscribed()
        val edited = CloneWorkspaceRequest("https://git.example.test/team/other.git", "v1.2.0")
        for ((command, reason) in listOf(
            piCreate(harness, proofClone = edited) to RosterNotSentReason.INVALID_REQUEST,
            piCreate(harness, proofClone = null) to RosterNotSentReason.INVALID_REQUEST,
            piCreate(harness, createWorkspace = true) to RosterNotSentReason.INVALID_REQUEST,
            piCreate(harness, clone = CloneWorkspaceRequest("https://user:pw@git.example.test/repo.git")) to
                RosterNotSentReason.INVALID_REQUEST,
            piCreate(harness, clone = CloneWorkspaceRequest("https://git.example.test/repo.git", "bad..ref")) to
                RosterNotSentReason.INVALID_REQUEST,
            piCreate(harness, ui = RosterClientHarness.FALSE_PROOF) to RosterNotSentReason.TARGET_UNAVAILABLE,
        )) {
            harness.events.clear()
            harness.push(harness.endpoint.createSession(command))
            assertEquals(listOf(RosterOperationKind.CREATE to reason), harness.refusals())
        }
        harness.events.clear()
        harness.push(harness.endpoint.createNativeSession(nativeCreate(harness, proofClone = edited)))
        assertEquals(listOf(RosterOperationKind.CREATE to RosterNotSentReason.INVALID_REQUEST), harness.refusals())
        assertEquals(0, harness.countOfType("create_request") + harness.countOfType("create_native_request"))
    }

    @Test
    fun `every clone failure reason settles a Pi or native clone as that fixed fact`() {
        for (reason in CloneFailureReason.entries) {
            val pi = subscribed()
            val piRequest = submitPi(pi)
            pi.deliver(RosterFrame.CreateResult(piRequest.requestId, OwnerCreateFacts.CloneFailed(reason)))
            assertEquals(
                RosterRequestResult.OwnerResult(RosterOwnerOutcome.Create(OwnerCreateFacts.CloneFailed(reason))),
                createSettlement(pi),
            )
            assertEquals(0, pi.closeChannelCount)

            val native = subscribed()
            val nativeRequest = submitNative(native)
            native.deliver(RosterFrame.NativeCreateResult(nativeRequest.requestId, OwnerCreateFacts.CloneFailed(reason)))
            assertEquals(
                RosterRequestResult.OwnerResult(RosterOwnerOutcome.Create(OwnerCreateFacts.CloneFailed(reason))),
                createSettlement(native),
            )
            assertEquals(1, native.countOfType("create_native_request"), "a failure is never retried")
        }
    }

    @Test
    fun `a successful clone settles as the owner's started row`() {
        val harness = subscribed()
        val request = submitPi(harness)
        harness.deliver(RosterFrame.CreateResult(request.requestId, OwnerCreateFacts.Started(run, "row-cloned")))
        assertEquals(
            RosterRequestResult.OwnerResult(RosterOwnerOutcome.Create(OwnerCreateFacts.Started(run, "row-cloned"))),
            createSettlement(harness),
        )
    }

    @Test
    fun `a clone failure answering a create that did not ask for a clone fails closed`() {
        val harness = subscribed()
        val request = submitPi(harness, clone = null)
        harness.deliver(RosterFrame.CreateResult(request.requestId, OwnerCreateFacts.CloneFailed(CloneFailureReason.GIT)))
        assertTrue(harness.closeChannelCount >= 1)
        assertEquals(RosterStalenessReason.PROTOCOL_VIOLATION, harness.endpoint.state().projection.reason)
        harness.fireDeadline(RosterDeadlineKind.CREATE_RESULT)
        assertEquals(RosterRequestResult.Unknown, createSettlement(harness))
    }

    @Test
    fun `a clone failure on a channel that never negotiated clone fails closed`() {
        val harness = subscribed(mkdirOnlyOwner)
        val request = submitPi(harness, clone = null)
        harness.deliver(RosterFrame.CreateResult(request.requestId, OwnerCreateFacts.CloneFailed(CloneFailureReason.TIMEOUT)))
        assertTrue(harness.closeChannelCount >= 1)
        assertTrue(
            harness.settled().none {
                ((it.third as? RosterRequestResult.OwnerResult)?.outcome as? RosterOwnerOutcome.Create)?.facts is
                    OwnerCreateFacts.CloneFailed
            },
            "the unagreed clone failure is never presented",
        )
    }

    @Test
    fun `a clone whose answer never arrives settles unknown and is not retried`() {
        val harness = subscribed()
        submitPi(harness)
        harness.advance(359_999L)
        assertTrue(harness.settled().none { it.first == RosterOperationKind.CREATE }, "still waiting within the budget")
        harness.advance(1L)
        harness.fireDeadline(RosterDeadlineKind.CREATE_RESULT)
        assertEquals(RosterRequestResult.Unknown, createSettlement(harness))
        assertEquals(1, harness.countOfType("create_request"), "an unknown clone outcome is never re-sent")
    }

    @Test
    fun `existing create outcomes keep their handling for a clone request`() {
        for (outcome in listOf<OwnerCreateFacts>(
            OwnerCreateFacts.Refused,
            OwnerCreateFacts.Unconfirmed,
            OwnerCreateFacts.Unknown,
        )) {
            val harness = subscribed()
            val request = submitPi(harness)
            harness.deliver(RosterFrame.CreateResult(request.requestId, outcome))
            assertEquals(RosterRequestResult.OwnerResult(RosterOwnerOutcome.Create(outcome)), createSettlement(harness))
            assertEquals(0, harness.closeChannelCount)
        }
    }

    @Test
    fun `a clone whose relayed or direct channel is lost after the write settles unknown and is not retried`() {
        for (loseRoute in listOf<(RosterClientHarness) -> Unit>(
            { it.push(it.endpoint.onChannelClosed()) },
            { it.push(it.endpoint.stop()) },
        )) {
            val harness = subscribed()
            submitPi(harness)
            loseRoute(harness)
            assertEquals(RosterRequestResult.Unknown, createSettlement(harness))
            assertEquals(1, harness.countOfType("create_request"), "a lost clone is never re-sent")
            assertTrue(harness.armed.keys.none { it.kind == RosterDeadlineKind.CREATE_RESULT })
        }
    }
}
