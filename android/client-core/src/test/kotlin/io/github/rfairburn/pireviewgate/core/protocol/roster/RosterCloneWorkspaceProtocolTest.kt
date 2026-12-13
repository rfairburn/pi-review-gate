package io.github.rfairburn.pireviewgate.core.protocol.roster

import io.github.rfairburn.pireviewgate.core.protocol.native.NativeCliBackend
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * The Git clone choice on the roster wire (#857): the shared capability
 * identifier, its dependency on the create-workspace flag and a create lane, the
 * nested `createWorkspace` clone object on both create request frames, the fixed
 * `clone-failed` outcome on both create result frames, the clone-only wait, and
 * byte-identical no-clone frames. Synthetic values only; nothing here runs Git.
 */
class RosterCloneWorkspaceProtocolTest {

    private val clone = RosterWire.CLONE_WORKSPACE_CAPABILITY
    private val mkdir = RosterWire.CREATE_WORKSPACE_CAPABILITY

    private fun hello(vararg capabilities: String) = RosterFrame.Hello(
        RosterWire.SERVICE, RosterWire.MAJOR, RosterWire.MINOR, listOf(RosterWire.REQUIRED_CAPABILITY, *capabilities),
    )

    private fun ack(vararg capabilities: String) = RosterFrame.HelloAck(
        RosterWire.SERVICE, RosterWire.MAJOR, RosterWire.MINOR, listOf(RosterWire.REQUIRED_CAPABILITY, *capabilities),
    )

    private fun negotiated(vararg capabilities: String): List<String> =
        (RosterProtocol.negotiateHello(hello(*capabilities)) as RosterNegotiation.Accepted).capabilities

    private fun decode(json: String): RosterFrame = RosterProtocol.decode(json.encodeToByteArray())

    private fun piRequest(createWorkspace: Boolean = false, clone: CloneWorkspaceRequest? = null) =
        RosterFrame.CreateRequest("req-1", "run-1", "/srv/owner/new", 2L, createWorkspace, clone)

    private fun nativeRequest(createWorkspace: Boolean = false, clone: CloneWorkspaceRequest? = null) =
        RosterFrame.NativeCreateRequest(
            "req-1", "run-1", "/srv/owner/new", NativeCliBackend.CLAUDE, "claude", 3L, createWorkspace, clone,
        )

    @Test
    fun `the capability identifier is the agreed shared string`() {
        assertEquals("roster-clone-workspace-v1", RosterWire.CLONE_WORKSPACE_CAPABILITY)
        assertTrue(clone in RosterWire.KNOWN_OPTIONAL_CAPABILITIES)
    }

    @Test
    fun `clone is negotiated only beside the create-workspace flag and a create lane`() {
        assertEquals(
            listOf(RosterWire.CREATE_CAPABILITY, mkdir, clone),
            negotiated(RosterWire.CREATE_CAPABILITY, mkdir, clone),
        )
        assertEquals(
            listOf(RosterWire.NATIVE_CAPABILITY, mkdir, clone),
            negotiated(RosterWire.NATIVE_CAPABILITY, mkdir, clone),
        )
        // Without the flag it nests in, or without any lane, it is never negotiated.
        assertEquals(listOf(RosterWire.CREATE_CAPABILITY), negotiated(RosterWire.CREATE_CAPABILITY, clone))
        assertEquals(listOf(RosterWire.CLOSE_CAPABILITY), negotiated(RosterWire.CLOSE_CAPABILITY, mkdir, clone))
        assertEquals(emptyList(), negotiated(clone))
        assertFalse(RosterWire.dependenciesHold(listOf(clone)))
        assertFalse(RosterWire.dependenciesHold(listOf(RosterWire.CREATE_CAPABILITY, clone)))
        assertFalse(RosterWire.dependenciesHold(listOf(mkdir, clone)))
        assertTrue(RosterWire.dependenciesHold(listOf(RosterWire.CREATE_CAPABILITY, mkdir, clone)))
        // The older capabilities never imply clone.
        assertEquals(
            listOf(RosterWire.CREATE_CAPABILITY, mkdir, RosterWire.CREATE_WORKSPACE_RESULT_CAPABILITY),
            negotiated(RosterWire.CREATE_CAPABILITY, mkdir, RosterWire.CREATE_WORKSPACE_RESULT_CAPABILITY),
        )
    }

    @Test
    fun `an acknowledgement of clone without its dependencies is a protocol violation`() {
        val offered = listOf(
            RosterWire.REQUIRED_CAPABILITY, RosterWire.CREATE_CAPABILITY, RosterWire.NATIVE_CAPABILITY, mkdir, clone,
        )
        for (bad in listOf(listOf(clone), listOf(RosterWire.CREATE_CAPABILITY, clone), listOf(mkdir, clone))) {
            assertEquals(
                RosterAckVerdict.Refused(RosterWireErrorCode.PROTOCOL_VIOLATION),
                RosterProtocol.reviewHelloAck(ack(*bad.toTypedArray()), offered),
                "acknowledging $bad",
            )
        }
        for (lane in listOf(RosterWire.CREATE_CAPABILITY, RosterWire.NATIVE_CAPABILITY)) {
            val accepted = assertIs<RosterAckVerdict.Accepted>(RosterProtocol.reviewHelloAck(ack(lane, mkdir, clone), offered))
            assertTrue(clone in accepted.capabilities)
        }
        // A mixed-version owner that only knows mkdir stays fully accepted, without clone.
        val older = assertIs<RosterAckVerdict.Accepted>(
            RosterProtocol.reviewHelloAck(ack(RosterWire.CREATE_CAPABILITY, mkdir), offered),
        )
        assertFalse(clone in older.capabilities)
        // A clone acknowledgement this side never offered widens nothing.
        assertEquals(
            RosterAckVerdict.Refused(RosterWireErrorCode.PROTOCOL_VIOLATION),
            RosterProtocol.reviewHelloAck(
                ack(RosterWire.CREATE_CAPABILITY, mkdir, clone),
                listOf(RosterWire.REQUIRED_CAPABILITY, RosterWire.CREATE_CAPABILITY, mkdir),
            ),
        )
    }

    @Test
    fun `no-clone create frames stay byte-identical`() {
        assertEquals(
            """{"type":"create_request","requestId":"req-1","hostRunId":"run-1","workspace":"/srv/owner/new","sequence":2}""",
            RosterProtocol.encode(piRequest()).decodeToString(),
        )
        assertEquals(
            """{"type":"create_request","requestId":"req-1","hostRunId":"run-1","workspace":"/srv/owner/new",""" +
                """"sequence":2,"createWorkspace":true}""",
            RosterProtocol.encode(piRequest(createWorkspace = true)).decodeToString(),
        )
        assertEquals(
            """{"type":"create_native_request","requestId":"req-1","hostRunId":"run-1","workspace":"/srv/owner/new",""" +
                """"backend":"claude","targetId":"claude","sequence":3}""",
            RosterProtocol.encode(nativeRequest()).decodeToString(),
        )
        assertNull((decode(RosterProtocol.encode(piRequest(createWorkspace = true)).decodeToString()) as RosterFrame.CreateRequest).clone)
    }

    @Test
    fun `a clone request travels as exactly the nested createWorkspace object on both lanes`() {
        val withBranch = CloneWorkspaceRequest("https://git.example.test/team/repo.git", "release/1.2")
        val defaultBranch = CloneWorkspaceRequest("git@git.example.test:team/repo.git")
        assertEquals(
            """{"type":"create_request","requestId":"req-1","hostRunId":"run-1","workspace":"/srv/owner/new",""" +
                """"sequence":2,"createWorkspace":{"clone":{"url":"https://git.example.test/team/repo.git",""" +
                """"branch":"release/1.2"}}}""",
            RosterProtocol.encode(piRequest(clone = withBranch)).decodeToString(),
        )
        assertEquals(
            """{"type":"create_native_request","requestId":"req-1","hostRunId":"run-1","workspace":"/srv/owner/new",""" +
                """"backend":"claude","targetId":"claude","sequence":3,""" +
                """"createWorkspace":{"clone":{"url":"git@git.example.test:team/repo.git"}}}""",
            RosterProtocol.encode(nativeRequest(clone = defaultBranch)).decodeToString(),
        )
        for (frame in listOf(piRequest(clone = withBranch), nativeRequest(clone = defaultBranch))) {
            val decoded = decode(RosterProtocol.encode(frame).decodeToString())
            assertEquals(frame, decoded, "the clone choice round trips verbatim")
        }
        val decoded = assertIs<RosterFrame.CreateRequest>(decode(RosterProtocol.encode(piRequest(clone = withBranch)).decodeToString()))
        assertFalse(decoded.createWorkspace, "the nested clone object is never the boolean mkdir flag")
    }

    @Test
    fun `a clone combined with mkdir or outside its rule is not encodable`() {
        val valid = CloneWorkspaceRequest("https://git.example.test/repo.git")
        for (frame in listOf(
            piRequest(createWorkspace = true, clone = valid),
            nativeRequest(createWorkspace = true, clone = valid),
            piRequest(clone = CloneWorkspaceRequest("https://user:token@git.example.test/repo.git")),
            piRequest(clone = CloneWorkspaceRequest("/srv/local/repo")),
            piRequest(clone = CloneWorkspaceRequest("https://git.example.test/repo.git", "")),
            piRequest(clone = CloneWorkspaceRequest("https://git.example.test/repo.git", "--upload-pack=x")),
        )) {
            val error = assertFailsWith<RosterProtocolException> { RosterProtocol.encode(frame) }
            assertEquals(RosterFailureCode.INVALID_FRAME, error.code)
        }
    }

    @Test
    fun `a malformed nested clone value is refused rather than coerced or dropped`() {
        val prefix = """{"type":"create_request","requestId":"req-1","hostRunId":"run-1","workspace":"/srv/owner/new","sequence":2,"createWorkspace":"""
        for (value in listOf(
            """{}""",
            """{"clone":{}}""",
            """{"clone":null}""",
            """{"clone":"https://git.example.test/repo.git"}""",
            """{"clone":{"url":"https://git.example.test/repo.git"},"extra":1}""",
            """{"clone":{"url":"https://git.example.test/repo.git","depth":1}}""",
            """{"clone":{"url":null}}""",
            """{"clone":{"url":1}}""",
            """{"clone":{"url":""}}""",
            """{"clone":{"url":" https://git.example.test/repo.git"}}""",
            """{"clone":{"url":"https://git.example.test/repo.git","branch":null}}""",
            """{"clone":{"url":"https://git.example.test/repo.git","branch":""}}""",
            """{"clone":{"url":"https://git.example.test/repo.git","branch":"main\n"}}""",
            """{"clone":{"url":"file:///srv/repo"}}""",
            """{"clone":{"url":"ext::sh -c x"}}""",
            """{"mkdir":true}""",
            """null""",
            """"true"""",
        )) {
            val error = assertFailsWith<RosterProtocolException>("createWorkspace=$value") { decode("$prefix$value}") }
            assertEquals(RosterFailureCode.BAD_FRAME, error.code)
        }
    }

    @Test
    fun `the fixed clone failure round trips on both create result frames for every reason`() {
        assertEquals(
            listOf("destination", "git", "timeout", "cancelled"),
            CloneFailureReason.entries.map { it.wireName },
        )
        for (reason in CloneFailureReason.entries) {
            for (type in listOf("create_result", "create_native_result")) {
                val json = """{"type":"$type","requestId":"req-1","outcome":{"kind":"clone-failed","reason":"${reason.wireName}"}}"""
                val frame = decode(json)
                val outcome = when (frame) {
                    is RosterFrame.CreateResult -> frame.outcome
                    is RosterFrame.NativeCreateResult -> frame.outcome
                    else -> error("unexpected $frame")
                }
                assertEquals(OwnerCreateFacts.CloneFailed(reason), outcome)
                assertEquals(json, RosterProtocol.encode(frame).decodeToString())
            }
        }
    }

    @Test
    fun `a clone failure with any other shape is refused`() {
        for (outcome in listOf(
            """{"kind":"clone-failed"}""",
            """{"kind":"clone-failed","reason":"network"}""",
            """{"kind":"clone-failed","reason":"checkout"}""",
            """{"kind":"clone-failed","reason":"git","detail":"fatal: repository not found"}""",
            """{"kind":"clone-failed","reason":"git","url":"https://git.example.test/repo.git"}""",
            """{"kind":"clone-failed","reason":null}""",
            """{"kind":"clone-failed","reason":1}""",
            """{"kind":"refused","reason":"git"}""",
        )) {
            for (type in listOf("create_result", "create_native_result")) {
                val error = assertFailsWith<RosterProtocolException>(outcome) {
                    decode("""{"type":"$type","requestId":"req-1","outcome":$outcome}""")
                }
                assertEquals(RosterFailureCode.BAD_FRAME, error.code)
            }
        }
    }

    @Test
    fun `only clone creates wait the longer clone budget`() {
        assertEquals(15_000L, RosterBounds.DEFAULT.createResultTimeoutMs, "every other create is unchanged")
        assertEquals(360_000L, RosterBounds.DEFAULT.cloneCreateResultTimeoutMs)
        assertFailsWith<RosterProtocolException> { RosterBounds(cloneCreateResultTimeoutMs = 0L) }
    }

    @Test
    fun `a clone request never prints its URL or branch`() {
        val request = CloneWorkspaceRequest("https://git.example.test/secret-repo.git", "private-branch")
        assertFalse(request.toString().contains("secret-repo"))
        assertFalse(request.toString().contains("private-branch"))
    }
}
