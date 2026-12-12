package io.github.rfairburn.pireviewgate.core.protocol.roster

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertTrue

/**
 * The specific missing-destination create result on the roster wire (#919): the
 * shared capability identifier, its create-lane dependency, its independence of
 * the mkdir capability, and the fixed path-free `workspace-missing` fact on both
 * create result frames. An unnegotiated owner keeps answering with the generic
 * `refused`, whose bytes are unchanged. Everything here is synthetic and checks
 * the settled shared contract only.
 */
class RosterCreateWorkspaceResultProtocolTest {

    private fun hello(vararg capabilities: String) = RosterFrame.Hello(
        RosterWire.SERVICE, RosterWire.MAJOR, RosterWire.MINOR, listOf(RosterWire.REQUIRED_CAPABILITY, *capabilities),
    )

    private fun ack(vararg capabilities: String) = RosterFrame.HelloAck(
        RosterWire.SERVICE, RosterWire.MAJOR, RosterWire.MINOR, listOf(RosterWire.REQUIRED_CAPABILITY, *capabilities),
    )

    private fun negotiated(vararg capabilities: String): List<String> =
        (RosterProtocol.negotiateHello(hello(*capabilities)) as RosterNegotiation.Accepted).capabilities

    @Test
    fun `the capability identifier is the settled shared string`() {
        assertEquals("roster-create-workspace-result-v1", RosterWire.CREATE_WORKSPACE_RESULT_CAPABILITY)
        assertTrue(RosterWire.CREATE_WORKSPACE_RESULT_CAPABILITY in RosterWire.KNOWN_OPTIONAL_CAPABILITIES)
    }

    @Test
    fun `the result is negotiated only beside a Pi or native create lane`() {
        val fact = RosterWire.CREATE_WORKSPACE_RESULT_CAPABILITY
        assertEquals(listOf(RosterWire.CREATE_CAPABILITY, fact), negotiated(RosterWire.CREATE_CAPABILITY, fact))
        assertEquals(listOf(RosterWire.NATIVE_CAPABILITY, fact), negotiated(RosterWire.NATIVE_CAPABILITY, fact))
        assertEquals(
            listOf(RosterWire.CREATE_CAPABILITY, RosterWire.NATIVE_CAPABILITY, fact),
            negotiated(RosterWire.CREATE_CAPABILITY, RosterWire.NATIVE_CAPABILITY, fact),
        )
        // Without any create lane the owner side never negotiates the result.
        assertEquals(listOf(RosterWire.CLOSE_CAPABILITY), negotiated(RosterWire.CLOSE_CAPABILITY, fact))
        assertEquals(emptyList(), negotiated(fact))
        assertFalse(RosterWire.dependenciesHold(listOf(fact)))
        assertTrue(RosterWire.dependenciesHold(listOf(RosterWire.CREATE_CAPABILITY, fact)))
    }

    @Test
    fun `the result is independent of the mkdir capability in both directions`() {
        val fact = RosterWire.CREATE_WORKSPACE_RESULT_CAPABILITY
        val mkdir = RosterWire.CREATE_WORKSPACE_CAPABILITY
        // The specific refusal describes a create the viewer did not ask the owner
        // to mkdir: it negotiates with the lane alone.
        assertEquals(listOf(RosterWire.CREATE_CAPABILITY, fact), negotiated(RosterWire.CREATE_CAPABILITY, fact))
        // And the mkdir flag never implies it: an owner that honors the request
        // flag but never reports the specific fact keeps the generic refusal.
        assertEquals(listOf(mkdir, RosterWire.CREATE_CAPABILITY), negotiated(mkdir, RosterWire.CREATE_CAPABILITY))
        // Each dependency stands alone: dropping one never drops the other, and
        // beside a create lane both are negotiated together.
        assertEquals(
            listOf(RosterWire.CREATE_CAPABILITY, mkdir, fact),
            negotiated(RosterWire.CREATE_CAPABILITY, mkdir, fact),
        )
        assertTrue(RosterWire.dependenciesHold(listOf(RosterWire.CREATE_CAPABILITY, mkdir)))
        assertTrue(RosterWire.dependenciesHold(listOf(RosterWire.CREATE_CAPABILITY, fact)))
    }

    @Test
    fun `an acknowledgement of the result without a create lane is a protocol violation`() {
        val fact = RosterWire.CREATE_WORKSPACE_RESULT_CAPABILITY
        val offered = listOf(
            RosterWire.REQUIRED_CAPABILITY,
            RosterWire.CLOSE_CAPABILITY,
            RosterWire.CREATE_CAPABILITY,
            RosterWire.NATIVE_CAPABILITY,
            fact,
        )
        assertEquals(
            RosterAckVerdict.Refused(RosterWireErrorCode.PROTOCOL_VIOLATION),
            RosterProtocol.reviewHelloAck(ack(fact), offered),
        )
        assertEquals(
            RosterAckVerdict.Refused(RosterWireErrorCode.PROTOCOL_VIOLATION),
            RosterProtocol.reviewHelloAck(ack(RosterWire.CLOSE_CAPABILITY, fact), offered),
        )
        for (lane in listOf(RosterWire.CREATE_CAPABILITY, RosterWire.NATIVE_CAPABILITY)) {
            val accepted = assertIs<RosterAckVerdict.Accepted>(
                RosterProtocol.reviewHelloAck(ack(lane, fact), offered),
            )
            assertTrue(fact in accepted.capabilities)
        }
        // An older owner that never heard of the specific result stays fully accepted.
        val legacy = assertIs<RosterAckVerdict.Accepted>(
            RosterProtocol.reviewHelloAck(ack(RosterWire.CREATE_CAPABILITY, RosterWire.NATIVE_CAPABILITY), offered),
        )
        assertFalse(fact in legacy.capabilities)
        // An acknowledgement of a result this side never offered widens nothing.
        assertEquals(
            RosterAckVerdict.Refused(RosterWireErrorCode.PROTOCOL_VIOLATION),
            RosterProtocol.reviewHelloAck(
                ack(RosterWire.CREATE_CAPABILITY, fact),
                listOf(RosterWire.REQUIRED_CAPABILITY, RosterWire.CREATE_CAPABILITY),
            ),
        )
    }

    @Test
    fun `the fixed path-free fact round trips on both create result frames`() {
        for (type in listOf("create_result", "create_native_result")) {
            val json = """{"type":"$type","requestId":"req-1","outcome":{"kind":"workspace-missing"}}"""
            val decoded = RosterProtocol.decode(json.encodeToByteArray())
            val outcome = when (decoded) {
                is RosterFrame.CreateResult -> {
                    assertEquals(RosterFixtures.REQUEST_ID, decoded.requestId)
                    decoded.outcome
                }
                is RosterFrame.NativeCreateResult -> {
                    assertEquals(RosterFixtures.REQUEST_ID, decoded.requestId)
                    decoded.outcome
                }
                else -> error("unreachable")
            }
            assertEquals(OwnerCreateFacts.WorkspaceMissing, outcome)
            val reencoded = when (decoded) {
                is RosterFrame.CreateResult -> RosterProtocol.encode(decoded)
                is RosterFrame.NativeCreateResult -> RosterProtocol.encode(decoded)
                else -> error("unreachable")
            }
            assertEquals(json, reencoded.decodeToString())
        }
    }

    @Test
    fun `the specific fact carries nothing beyond its kind`() {
        // A path, a name, or any other private field rides along on no fact.
        for (extra in listOf(
            ""","path":"/srv/owner/gone"""",
            ""","workspace":"/srv/owner/gone"""",
            ""","reason":"missing"""",
        )) {
            assertBadFrame(
                """{"type":"create_result","requestId":"req-1",""" +
                    """"outcome":{"kind":"workspace-missing"$extra}}""",
            )
        }
        // A near-miss kind is not the fixed fact.
        for (kind in listOf("workspace_missing", "workspaceMissing", "workspace-missing ")) {
            assertBadFrame(
                """{"type":"create_native_result","requestId":"req-1","outcome":{"kind":"$kind"}}""",
            )
        }
    }

    @Test
    fun `the legacy single-kind results keep their exact bytes`() {
        for (outcome in listOf(
            OwnerCreateFacts.Unconfirmed,
            OwnerCreateFacts.Refused,
            OwnerCreateFacts.Unknown,
        )) {
            val wire = when (outcome) {
                OwnerCreateFacts.Unconfirmed -> "unconfirmed"
                OwnerCreateFacts.Refused -> "refused"
                else -> "unknown"
            }
            val legacy = """{"type":"create_result","requestId":"req-1","outcome":{"kind":"$wire"}}"""
            val frame = RosterFrame.CreateResult(RosterFixtures.REQUEST_ID, outcome)
            assertEquals(legacy, RosterProtocol.encode(frame).decodeToString())
            assertEquals(frame, RosterProtocol.decode(legacy.encodeToByteArray()))
        }
    }
}
