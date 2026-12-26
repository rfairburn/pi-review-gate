package io.github.rfairburn.pireviewgate.core.protocol.roster

import io.github.rfairburn.pireviewgate.core.protocol.roster.internal.RosterJson
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * The remote roster row boundary: every field is read exactly, unknown and absent
 * observations stay unknown, and private owner fields are refused.
 */
class RosterMetadataRowTest {

    private fun parse(json: String): RemoteSessionMetadata? = RosterMetadataRow.parse(RosterJson.parse(json))

    /** The fixture row with one extra member appended to its closed key set. */
    private fun rowWith(member: String): String =
        RosterFixtures.bareRowJson("row-1").removeSuffix("}") + ",$member}"

    @Test
    fun `decodes a full row with its nullable observations intact`() {
        val row = assertNotNull(parse(RosterFixtures.rowJson()))
        assertEquals(RosterFixtures.row(), row)
        assertNull(row.busy)
        assertNull(row.pendingInput)
        assertNull(row.backgroundTasks)
        assertNull(row.backgroundShells)
        assertNull(row.activeTasks)
        assertNull(row.activeShells)
        assertNull(row.exitCode)
        assertNull(row.error)
        assertNull(row.rosterSlotId)
    }

    @Test
    fun `decodes a minimal row without inventing observations`() {
        val row = assertNotNull(
            parse(
                """{"id":"row-2","label":"Only known fields","workspace":"C:\\work\\pi",""" +
                    """"lifecycle":"exited","hasLiveProcess":false,"inputSurface":false}""",
            ),
        )
        assertEquals(RosterLifecycle.EXITED, row.lifecycle)
        assertNull(row.busy)
        assertNull(row.pendingInput)
        assertNull(row.nativeSession)
        assertEquals(emptyList<String>(), row.activity)
        assertNull(row.exitCode)
        assertNull(row.error)
    }

    @Test
    fun `keeps ownership and activity-intent counts independent`() {
        val row = assertNotNull(
            parse(
                rowWith(
                    """"backgroundTasks":0,"backgroundShells":1,"activeTasks":7,"activeShells":4""",
                ),
            ),
        )
        assertEquals(0L, row.backgroundTasks)
        assertEquals(1L, row.backgroundShells)
        assertEquals(7L, row.activeTasks)
        assertEquals(4L, row.activeShells)
    }

    @Test
    fun `keeps a known zero exit code and treats a null exit code as absent`() {
        assertEquals(0.0, assertNotNull(parse(rowWith("\"exitCode\":0"))).exitCode)
        assertNull(assertNotNull(parse(rowWith("\"exitCode\":null"))).exitCode)
        assertEquals(130.0, assertNotNull(parse(rowWith("\"exitCode\":130"))).exitCode)
        assertRowRefused(rowWith("\"exitCode\":\"0\""))
        assertRowRefused(rowWith("\"exitCode\":1e400"))
    }

    @Test
    fun `carries the negotiated roster slot and treats null as honest absence`() {
        assertEquals("slot-a", assertNotNull(parse(rowWith("\"rosterSlotId\":\"slot-a\""))).rosterSlotId)
        assertNull(assertNotNull(parse(rowWith("\"rosterSlotId\":null"))).rosterSlotId)
        assertRowRefused(rowWith("\"rosterSlotId\":\"${"s".repeat(MAX_REMOTE_ROSTER_SLOT_ID_CHARS + 1)}\""))
        assertRowRefused(rowWith("\"rosterSlotId\":\"has\ttab\""))
    }

    @Test
    fun `reads the native tuple with its optional persistence and never a current file`() {
        val withPersistence = RosterFixtures.bareRowJson()
            .replace(""""epoch":2,"name":"Conversation row-1"}""", """"epoch":2,"name":"Conversation row-1","persistence":"saved"}""")
        val row = assertNotNull(parse(withPersistence))
        assertEquals(RemoteNativePersistence.SAVED, row.nativeSession?.persistence)
        assertEquals(2L, row.nativeSession?.epoch)

        val unknownPersistence = withPersistence.replace("\"persistence\":\"saved\"", "\"persistence\":\"archived\"")
        assertRowRefused(unknownPersistence)

        val withCurrentFile = withPersistence.replace(
            """"name":"Conversation row-1","persistence":"saved"}""",
            """"name":"Conversation row-1","persistence":"saved","currentFile":""" +
                RosterFixtures.jsonText(RosterFixtures.SECRET_CURRENT_FILE) + "}",
        )
        assertRowRefused(withCurrentFile)
        assertRowRefused(RosterFixtures.bareRowJson().replace("\"epoch\":2", "\"epoch\":0"))
        assertRowRefused(RosterFixtures.bareRowJson().replace("\"sessionId\":\"conversation-row-1\"", "\"sessionId\":\"../escape\""))
        assertRowRefused(RosterFixtures.bareRowJson().replace("\"name\":\"Conversation row-1\"", "\"name\":\" padded \""))
    }

    @Test
    fun `preserves literal owner workspace paths from other systems without rewriting`() {
        for (workspace in listOf(
            "C:\\Users\\Casey\\Source\\pi",
            "D:/work/review-gate",
            "/home/casey/My Project/../pi",
            "\\\\server\\share\\pi",
            "/home/casey/odd\tname\nand\u001b[31msegment",
        )
        ) {
            val row = assertNotNull(parse(rowWith("\"workspace\":${RosterFixtures.jsonText(workspace)}")))
            assertEquals(workspace, row.workspace)
        }
        assertRowRefused(rowWith("\"workspace\":${RosterFixtures.jsonText("Z".repeat(MAX_REMOTE_WORKSPACE_BYTES + 1))}"))
        assertRowRefused(rowWith("\"workspace\":\"\""))
    }

    @Test
    fun `refuses rows outside the closed schema`() {
        assertRowRefused("""{"id":"row-1","label":"L","workspace":"/srv","lifecycle":"alive","hasLiveProcess":true}""")
        assertRowRefused(rowWith("\"agentDir\":${RosterFixtures.jsonText(RosterFixtures.SECRET_AGENT_DIR)}"))
        assertRowRefused(rowWith("\"token\":\"secret\""))
        assertRowRefused(rowWith("\"env\":{\"OPENAI_API_KEY\":\"sk-provider-secret-value\"}"))
        assertRowRefused(rowWith("\"prompt\":${RosterFixtures.jsonText("private prompt body")}"))
        assertRowRefused(rowWith("\"currentFile\":${RosterFixtures.jsonText(RosterFixtures.SECRET_CURRENT_FILE)}"))
        assertRowRefused(rowWith("\"background_tasks\":3"))
        assertRowRefused(rowWith("\"ID\":\"row-1\""))
        assertRowRefused("null")
        assertRowRefused("[]")
        assertRowRefused("\"row\"")
    }

    @Test
    fun `refuses malformed observations instead of defaulting them`() {
        assertRowRefused(rowWith("\"lifecycle\":\"running\""))
        assertRowRefused(rowWith("\"busy\":\"yes\""))
        assertRowRefused(rowWith("\"inputSurface\":1"))
        assertRowRefused(rowWith("\"hasLiveProcess\":null"))
        assertRowRefused(rowWith("\"backgroundTasks\":-1"))
        assertRowRefused(rowWith("\"activeTasks\":1.5"))
        assertRowRefused(rowWith("\"activity\":\"one string\""))
        assertRowRefused(rowWith("\"activity\":[\"a\",\"b\",\"c\"]"))
        assertRowRefused(
            rowWith("\"activity\":[${RosterFixtures.jsonText("A".repeat(MAX_REMOTE_ACTIVITY_LINE_CHARS + 1))}]"),
        )
        assertRowRefused(rowWith("\"activity\":[${RosterFixtures.jsonText("bad\u001bline")}]"))
        assertRowRefused(rowWith("\"label\":${RosterFixtures.jsonText("L".repeat(MAX_REMOTE_LABEL_CHARS + 1))}"))
    }

    @Test
    fun `keeps safe diagnostics useful and bounds them`() {
        val ordinary = "Workspace directory is no longer available"
        assertEquals(ordinary, assertNotNull(parse(rowWith("\"error\":${RosterFixtures.jsonText(ordinary)}"))).error)

        val long = assertNotNull(parse(rowWith("\"error\":${RosterFixtures.jsonText("E".repeat(1000))}")))
        assertEquals(MAX_REMOTE_ERROR_CHARS, long.error?.length)
    }

    @Test
    fun `strips terminal controls and redacts recognizable credentials`() {
        val cases = listOf(
            "Launch failed: token=ghp_abcdefghijklmnopqrstuvwxyz0123456789 \u001b[31mretry\u001b[0m" to
                "ghp_abcdefghijklmnopqrstuvwxyz0123456789",
            "Authentication failed: Authorization: Basic dXNlcjpwYXNzd29yZA==" to "dXNlcjpwYXNzd29yZA==",
            "Cookie: sid=abc123; theme=dark" to "sid=abc123",
            "https://casey:hunter2@example.test/repo" to "hunter2",
            "api_key=sk-abcdefghijklmnop" to "sk-abcdefghijklmnop",
        )
        for ((diagnostic, secret) in cases) {
            val error = assertNotNull(parse(rowWith("\"error\":${RosterFixtures.jsonText(diagnostic)}"))).error
            assertNotNull(error)
            assertTrue(!error.contains(secret), "the diagnostic leaked its secret: $error")
            assertTrue(error.contains("[REDACTED]"), "the diagnostic kept no redaction marker: $error")
            assertTrue(!error.contains('\u001b'), "the diagnostic kept a control character: $error")
        }
    }

    @Test
    fun `header-consuming recognizers keep the useful prefix`() {
        assertEquals(
            "Authentication failed: Authorization: [REDACTED]",
            assertNotNull(
                parse(
                    rowWith(
                        "\"error\":\"Authentication failed: Authorization: Digest username=\\\"casey\\\", " +
                            "nonce=\\\"challenge\\\", response=\\\"6629fae49393a05397450978507c4ef1\\\"\"",
                    ),
                ),
            ).error,
        )
        assertEquals(
            "Cookie: [REDACTED]",
            assertNotNull(parse(rowWith("\"error\":\"Cookie: sid=abc123; theme=dark\""))).error,
        )
        assertEquals(
            "https://[REDACTED]@example.test/repo",
            assertNotNull(parse(rowWith("\"error\":\"https://casey:hunter2@example.test/repo\""))).error,
        )
    }

    @Test
    fun `unsafe diagnostics fail closed to the fixed generic message`() {
        val privateBody = "MIIEprivateKeyMaterialThatMustNotEscape"
        val diagnostics = listOf(
            "failed\n    at Object.<anonymous> (/Users/casey/private/stack.js:1:1)",
            "failed \t password=hunter2",
            "failed \u001b]0;unterminated control string",
            "failed \u001b[31",
            "failed -----BEGIN RSA PRIVATE KEY-----\\n$privateBody",
            "-----BEGIN OPENSSH PRIVATE KEY-----",
            "x".repeat(5000) + " token=ghp_abcdefghijklmnopqrstuvwxyz0123456789",
            "Launch failed: password=\"hunter2",
            "Launch failed: password=prefix,private-tail",
            "   ",
        )
        for (diagnostic in diagnostics) {
            val error = assertNotNull(parse(rowWith("\"error\":${RosterFixtures.jsonText(diagnostic)}"))).error
            assertEquals(REMOTE_ERROR_FALLBACK_TEXT, error, "diagnostic must fail closed: $diagnostic")
        }
    }

    @Test
    fun `control splitting cannot unmask a credential`() {
        for (diagnostic in listOf(
            "password=hu\u0000nter2",
            "token=abc\u001b[31mdefghijklmnopqrstuvwxyz",
            "password=hu\u001b]0;injected title\u0007nter2",
        )
        ) {
            val error = assertNotNull(parse(rowWith("\"error\":${RosterFixtures.jsonText(diagnostic)}"))).error
            assertNotNull(error)
            assertTrue(!error.contains("hunter2"), "a split credential was reassembled: $error")
            assertTrue(!error.contains("injected title"), "an injected title survived: $error")
            assertTrue(error.contains("[REDACTED]"), "no redaction marker remained: $error")
        }
    }

    @Test
    fun `an observation count beyond the safe-integer range is refused on the write side`() {
        val base = RosterFixtures.observedRow()

        // The largest value this lane can carry is written and read back unchanged.
        val atCeiling = base.copy(
            backgroundTasks = MAX_SAFE_INTEGER,
            backgroundShells = MAX_SAFE_INTEGER,
            activeTasks = MAX_SAFE_INTEGER,
            activeShells = MAX_SAFE_INTEGER,
        )
        val written = parse(RosterMetadataRow.encode(atCeiling))
        assertNotNull(written)
        assertEquals(MAX_SAFE_INTEGER, written.backgroundTasks)
        assertEquals(MAX_SAFE_INTEGER, written.backgroundShells)
        assertEquals(MAX_SAFE_INTEGER, written.activeTasks)
        assertEquals(MAX_SAFE_INTEGER, written.activeShells)

        // One past it, and the largest Long, cannot be represented on the wire: the
        // row is refused here rather than shipped as bytes that cannot round-trip.
        val setters = listOf<(Long) -> RemoteSessionMetadata>(
            { value -> base.copy(backgroundTasks = value) },
            { value -> base.copy(backgroundShells = value) },
            { value -> base.copy(activeTasks = value) },
            { value -> base.copy(activeShells = value) },
        )
        for (setter in setters) {
            for (value in listOf(MAX_SAFE_INTEGER + 1L, Long.MAX_VALUE, -1L)) {
                val failure = runCatching { RosterMetadataRow.encode(setter(value)) }.exceptionOrNull()
                assertTrue(
                    failure is RosterProtocolException && failure.code == RosterFailureCode.INVALID_FRAME,
                    "count $value must be refused on encode, got $failure",
                )
            }
        }
    }

    @Test
    fun `a native session epoch beyond the safe-integer range is refused on the write side`() {
        val base = RosterFixtures.observedRow()
        val session = checkNotNull(base.nativeSession)

        val atCeiling = base.copy(nativeSession = session.copy(epoch = MAX_SAFE_INTEGER))
        val written = parse(RosterMetadataRow.encode(atCeiling))
        assertNotNull(written)
        assertEquals(MAX_SAFE_INTEGER, checkNotNull(written.nativeSession).epoch)

        for (epoch in listOf(0L, -1L, MAX_SAFE_INTEGER + 1L, Long.MAX_VALUE)) {
            val row = base.copy(nativeSession = session.copy(epoch = epoch))
            val failure = runCatching { RosterMetadataRow.encode(row) }.exceptionOrNull()
            assertTrue(
                failure is RosterProtocolException && failure.code == RosterFailureCode.INVALID_FRAME,
                "epoch $epoch must be refused on encode, got $failure",
            )
        }
    }

    @Test
    fun `decodes and round-trips the degraded callback-delivery state exactly`() {
        val row = assertNotNull(parse(RosterFixtures.degradedRowJson()))
        assertEquals(RosterFixtures.degradedRow(), row)
        assertEquals(RemoteCallbackDelivery(RemoteCallbackDeliveryState.DEGRADED, 3L), row.callbackDelivery)
        // The canonical text this side writes is byte-identical to the owner's.
        assertEquals(RosterFixtures.degradedRowJson(), RosterMetadataRow.encode(row))

        for (undelivered in listOf(0L, 1L, 9_999L, 10_000L, MAX_SAFE_INTEGER)) {
            val degraded = RosterFixtures.degradedRow(undelivered = undelivered)
            val text = RosterMetadataRow.encode(degraded)
            assertEquals(RosterFixtures.degradedRowJson(undelivered = undelivered), text)
            assertEquals(degraded, parse(text))
        }
    }

    @Test
    fun `decodes and round-trips the paused callback-delivery state exactly`() {
        val text = RosterFixtures.degradedRowJson().replace("\"degraded\"", "\"paused\"")
        val row = assertNotNull(parse(text))
        assertEquals(RemoteCallbackDelivery(RemoteCallbackDeliveryState.PAUSED, 3L), row.callbackDelivery)
        assertEquals(text, RosterMetadataRow.encode(row))
        for (value in listOf("""{"state":"Paused","undelivered":0}""", """{"state":"paused"}""")) {
            assertRowRefused(rowWith(""""callbackDelivery":$value"""))
        }
    }

    @Test
    fun `an absent callback-delivery key is the normal row and is never written`() {
        val row = assertNotNull(parse(RosterFixtures.rowJson()))
        assertNull(row.callbackDelivery)
        assertTrue(!RosterMetadataRow.encode(row).contains("callbackDelivery"))
        assertEquals(RosterFixtures.rowJson(), RosterMetadataRow.encode(row))
    }

    @Test
    fun `callback-delivery spellings of an exact safe integer mirror the owner reader`() {
        for ((literal, expected) in listOf("0" to 0L, "-0" to 0L, "0.0" to 0L, "1.0" to 1L, "1e2" to 100L, "1E+2" to 100L,
            "0e2147483648" to 0L, "-0.000E-99999999999" to 0L,
            "2.5e1" to 25L, "9007199254740991" to MAX_SAFE_INTEGER, "9.007199254740991e15" to MAX_SAFE_INTEGER)) {
            val row = assertNotNull(
                parse(rowWith(""""callbackDelivery":{"state":"degraded","undelivered":$literal}""")),
                "undelivered $literal must decode",
            )
            assertEquals(RemoteCallbackDelivery(RemoteCallbackDeliveryState.DEGRADED, expected), row.callbackDelivery)
        }
    }

    @Test
    fun `refuses an explicit null or any malformed callback-delivery value`() {
        val values = listOf(
            "null",
            "true",
            "\"degraded\"",
            "3",
            "[]",
            "{}",
            """{"state":"degraded"}""",
            """{"undelivered":1}""",
            """{"state":"degraded","undelivered":1,"reason":"timeout"}""",
            """{"state":"degraded","undelivered":1,"endpoint":"http://127.0.0.1"}""",
            """{"state":"ok","undelivered":0}""",
            """{"state":"DEGRADED","undelivered":0}""",
            """{"state":"degraded ","undelivered":0}""",
            """{"state":null,"undelivered":0}""",
            """{"state":1,"undelivered":0}""",
            """{"state":"degraded","undelivered":null}""",
            """{"state":"degraded","undelivered":"3"}""",
            """{"state":"degraded","undelivered":true}""",
            """{"state":"degraded","undelivered":false}""",
            """{"state":"degraded","undelivered":[1]}""",
            """{"state":"degraded","undelivered":{}}""",
            """{"state":"degraded","undelivered":-1}""",
            """{"state":"degraded","undelivered":-1e0}""",
            """{"state":"degraded","undelivered":0.5}""",
            """{"state":"degraded","undelivered":1.5}""",
            """{"state":"degraded","undelivered":1e-1}""",
            // Values a double would round into a safe integer are still refused.
            """{"state":"degraded","undelivered":1.0000000000000001}""",
            """{"state":"degraded","undelivered":9007199254740990.5}""",
            """{"state":"degraded","undelivered":9007199254740991.5}""",
            """{"state":"degraded","undelivered":9007199254740992}""",
            """{"state":"degraded","undelivered":9007199254740993}""",
            """{"state":"degraded","undelivered":1e16}""",
            """{"state":"degraded","undelivered":1e400}""",
            """{"state":"degraded","undelivered":1e99999999999}""",
            """{"state":"degraded","undelivered":1e2147483648}""",
            """{"state":"degraded","undelivered":1e-2147483649}""",
            """{"state":"degraded","undelivered":-1e2147483648}""",
            // Literals outside the JSON number grammar are refused.
            """{"state":"degraded","undelivered":01}""",
            """{"state":"degraded","undelivered":+1}""",
            """{"state":"degraded","undelivered":1.}""",
            """{"state":"degraded","undelivered":.5}""",
            """{"state":"degraded","undelivered":1d}""",
            """{"state":"degraded","undelivered":1f}""",
            """{"state":"degraded","undelivered":0x10p0}""",
            """{"state":"degraded","undelivered":Infinity}""",
            """{"state":"degraded","undelivered":NaN}""",
        )
        for (value in values) {
            assertNull(parse(rowWith(""""callbackDelivery":$value""")), "callbackDelivery $value must be refused")
            assertRowRefused(rowWith(""""callbackDelivery":$value"""))
        }
    }

    @Test
    fun `a callback-delivery count outside the safe-integer range is refused on the write side`() {
        for (undelivered in listOf(-1L, MAX_SAFE_INTEGER + 1L, Long.MAX_VALUE, Long.MIN_VALUE)) {
            val failure = runCatching {
                RosterMetadataRow.encode(RosterFixtures.degradedRow(undelivered = undelivered))
            }.exceptionOrNull()
            assertTrue(
                failure is RosterProtocolException && failure.code == RosterFailureCode.INVALID_FRAME,
                "undelivered $undelivered must be refused on encode, got $failure",
            )
        }
    }

    private fun assertRowRefused(json: String) {
        val frame = """{"type":"snapshot_page","subscriptionId":"sub-1","transferId":"t-1","pageIndex":0,"rows":[$json]}"""
        assertDecodeRefused(frame.encodeToByteArray(), RosterFailureCode.BAD_FRAME)
    }
}
