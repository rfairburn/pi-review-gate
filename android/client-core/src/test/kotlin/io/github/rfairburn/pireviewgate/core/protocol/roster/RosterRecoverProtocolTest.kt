package io.github.rfairburn.pireviewgate.core.protocol.roster

import io.github.rfairburn.pireviewgate.core.client.runtime.ClientRuntimeConfig
import io.github.rfairburn.pireviewgate.core.protocol.roster.internal.RosterJson
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** The `roster-recover-v1` wire contract (#922): capability, row field, and both frames. */
class RosterRecoverProtocolTest {
    private val run = RosterFixtures.HOST_RUN_ID
    private val request = """{"type":"recover_request","requestId":"req-1","hostRunId":"$run","rowId":"row-1"}"""
    private fun result(outcome: String) = """{"type":"recover_result","requestId":"req-1","outcome":$outcome}"""
    private fun parse(json: String) = RosterMetadataRow.parse(RosterJson.parse(json))
    private fun rowWith(value: String) = RosterFixtures.bareRowJson().removeSuffix("}") + ",\"recovery\":$value}"

    private fun assertBadFrame(json: String) {
        val failure = runCatching { RosterProtocol.decode(json.encodeToByteArray()) }.exceptionOrNull()
        assertTrue(failure is RosterProtocolException && failure.code == RosterFailureCode.BAD_FRAME, "$json: $failure")
    }

    @Test
    fun `recover is a known optional capability with no dependency and is offered by default`() {
        assertEquals("roster-recover-v1", RosterWire.RECOVER_CAPABILITY)
        assertTrue(RosterWire.dependenciesHold(listOf(RosterWire.RECOVER_CAPABILITY)))
        assertTrue(RosterWire.RECOVER_CAPABILITY in ClientRuntimeConfig.DEFAULT_ROSTER_CAPABILITIES)
        val offered = listOf(RosterWire.REQUIRED_CAPABILITY, RosterWire.RECOVER_CAPABILITY)
        for (acknowledged in listOf(offered, listOf(RosterWire.REQUIRED_CAPABILITY))) {
            assertEquals(
                RosterAckVerdict.Accepted(RosterWire.MINOR, acknowledged),
                RosterProtocol.reviewHelloAck(
                    RosterFrame.HelloAck(RosterWire.SERVICE, RosterWire.MAJOR, RosterWire.MINOR, acknowledged),
                    offered,
                ),
            )
        }
    }

    @Test
    fun `the requester waits ninety seconds by default`() {
        assertEquals(90_000L, RosterBounds.DEFAULT.recoverResultTimeoutMs)
    }

    @Test
    fun `both frames have exactly the contract keys in both directions`() {
        val frames = mapOf(
            request to RosterFrame.RecoverRequest("req-1", run, "row-1"),
            result("""{"kind":"reopened","rowId":"row-9"}""") to
                RosterFrame.RecoverResult("req-1", OwnerRecoverFacts.Reopened("row-9")),
            result("""{"kind":"failed"}""") to RosterFrame.RecoverResult("req-1", OwnerRecoverFacts.Failed),
            result("""{"kind":"refused"}""") to RosterFrame.RecoverResult("req-1", OwnerRecoverFacts.Refused),
            result("""{"kind":"busy"}""") to RosterFrame.RecoverResult("req-1", OwnerRecoverFacts.Busy),
            result("""{"kind":"unknown"}""") to RosterFrame.RecoverResult("req-1", OwnerRecoverFacts.Unknown),
        )
        for ((json, frame) in frames) {
            assertEquals(json, RosterProtocol.encode(frame).decodeToString())
            assertEquals(frame, RosterProtocol.decode(json.encodeToByteArray()))
        }
    }

    @Test
    fun `refuses an extra missing or wrongly typed request field`() {
        for (extra in listOf("\"recovery\":\"retry\"", "\"workspace\":\"/srv/owner\"", "\"confirmed\":true")) {
            assertBadFrame(request.removeSuffix("}") + ",$extra}")
        }
        assertBadFrame("""{"type":"recover_request","requestId":"req-1","hostRunId":"$run"}""")
        assertBadFrame("""{"type":"recover_request","requestId":"req-1","rowId":"row-1"}""")
        assertBadFrame("""{"type":"recover_request","hostRunId":"$run","rowId":"row-1"}""")
        for (row in listOf("null", "1", "\"\"", "\"${"x".repeat(RosterBounds.DEFAULT.maxIdentifierBytes.toInt() + 1)}\"")) {
            assertBadFrame("""{"type":"recover_request","requestId":"req-1","hostRunId":"$run","rowId":$row}""")
        }
    }

    @Test
    fun `refuses any outcome outside the closed fact set`() {
        for (outcome in listOf(
            "null", "\"failed\"", "{}", """{"kind":null}""", """{"kind":"resumed"}""", """{"kind":"Failed"}""",
            """{"kind":"reopened"}""", """{"kind":"reopened","rowId":null}""", """{"kind":"reopened","rowId":""}""",
            """{"kind":"reopened","rowId":"row-9","hostRunId":"$run"}""",
            """{"kind":"failed","reason":"spawn"}""", """{"kind":"refused","rowId":"row-1"}""",
            """{"kind":"busy","rowId":"row-1"}""", """{"kind":"unknown","detail":"x"}""",
        )) assertBadFrame(result(outcome))
        assertBadFrame("""{"type":"recover_result","requestId":"req-1"}""")
        assertBadFrame(result("""{"kind":"failed"}""").removeSuffix("}") + ""","rowId":"row-1"}""")
    }

    @Test
    fun `a row carries exactly resume or retry and absence offers nothing`() {
        for (recovery in RemoteRecovery.entries) {
            val row = parse(rowWith("\"${recovery.wireName}\""))
            assertEquals(recovery, row?.recovery)
            assertEquals(row, parse(RosterMetadataRow.encode(requireNotNull(row))))
        }
        assertEquals(listOf("resume", "retry"), RemoteRecovery.entries.map { it.wireName })
        val absent = requireNotNull(parse(RosterFixtures.bareRowJson()))
        assertNull(absent.recovery)
        assertFalse(RosterMetadataRow.encode(absent).contains("recovery"))
        // Never inferred: an errored row with no process and an error text offers nothing.
        assertNull(parse(RosterFixtures.bareRowJson().replace("\"alive\"", "\"error\"")
            .replace("\"hasLiveProcess\":true", "\"hasLiveProcess\":false")
            .removeSuffix("}") + ",\"error\":\"retry\"}")?.recovery)
    }

    @Test
    fun `any other present recovery is a malformed row and fails its whole page`() {
        for (value in listOf("null", "\"\"", "\"Retry\"", "\"retry \"", "\"reopen\"", "true", "1", "{}", "[\"retry\"]")) {
            assertNull(parse(rowWith(value)), "recovery $value")
            assertBadFrame("""{"type":"snapshot_page","subscriptionId":"sub-1","transferId":"t-1","pageIndex":0,""" +
                """"rows":[${RosterFixtures.rowJson("row-2")},${rowWith(value)}]}""")
        }
    }

    @Test
    fun `a saved slot without a process decodes as an ordinary retry row`() {
        val row = requireNotNull(parse("""{"id":"slot:9f2c","rosterSlotId":"slot-1","label":"Quiet work",""" +
            """"workspace":"/srv/owner/work","lifecycle":"error","hasLiveProcess":false,"busy":null,""" +
            """"pendingInput":null,"inputSurface":false,"activity":["The saved conversation could not start"],""" +
            """"nativeSession":null,"backgroundTasks":null,"backgroundShells":null,"activeTasks":null,""" +
            """"activeShells":null,"recovery":"retry"}"""))
        assertEquals("slot:9f2c", row.id)
        assertEquals(RosterLifecycle.ERROR, row.lifecycle)
        assertFalse(row.hasLiveProcess)
        assertNull(row.nativeSession)
        assertEquals(RemoteRecovery.RETRY, row.recovery)
    }
}
