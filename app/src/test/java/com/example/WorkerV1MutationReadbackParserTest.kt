package com.example

import com.example.data.security.parseMutationReadback
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner

@RunWith(RobolectricTestRunner::class)
class WorkerV1MutationReadbackParserTest {
    private val key = "123e4567-e89b-12d3-a456-426614174000"

    private fun response(
        status: String = "APPLIED",
        resultStatus: String = status,
        extraResult: JSONObject = JSONObject()
    ) = JSONObject()
        .put("idempotencyKey", key)
        .put("entityType", "SALE")
        .put("action", "CREATE")
        .put("status", status)
        .put(
            "result",
            JSONObject()
                .put("idempotencyKey", key)
                .put("status", resultStatus)
                .put("entityId", "sale-server-1")
                .put("version", 4)
                .put("serverCursor", 1043)
                .put("serverVersion", 4)
                .put("sourceVersion", 2)
                .put("destinationVersion", 3)
                .put("error", JSONObject.NULL)
                .also { target ->
                    extraResult.keys().forEach { name -> target.put(name, extraResult.get(name)) }
                }
        )
        .put("createdAt", 1796745600)

    @Test
    fun parsesAllowlistedAppliedReadbackWithoutPayload() {
        val parsed = parseMutationReadback(response(), key)

        assertEquals(key, parsed.idempotencyKey)
        assertEquals("SALE", parsed.entityType)
        assertEquals("CREATE", parsed.action)
        assertEquals("APPLIED", parsed.status)
        assertEquals("sale-server-1", parsed.entityId)
        assertEquals(4L, parsed.version)
        assertEquals(1043L, parsed.serverCursor)
        assertEquals(4L, parsed.serverVersion)
        assertEquals(2L, parsed.sourceVersion)
        assertEquals(3L, parsed.destinationVersion)
        assertEquals(1796745600L, parsed.createdAt)
        assertNull(parsed.error)
    }

    @Test(expected = IllegalArgumentException::class)
    fun rejectsReadbackForAnotherIdempotencyKey() {
        parseMutationReadback(response(), "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
    }

    @Test(expected = IllegalArgumentException::class)
    fun rejectsMismatchBetweenEnvelopeAndResultStatus() {
        parseMutationReadback(response(status = "CONFLICT", resultStatus = "APPLIED"), key)
    }

    @Test(expected = IllegalArgumentException::class)
    fun rejectsUnallowlistedPayloadLeakage() {
        parseMutationReadback(
            response(extraResult = JSONObject().put("payload", JSONObject().put("secret", "must-not-leak"))),
            key
        )
    }

    @Test(expected = IllegalArgumentException::class)
    fun rejectsUnknownEntityType() {
        val invalid = response().put("entityType", "UNKNOWN")
        parseMutationReadback(invalid, key)
    }

    @Test(expected = IllegalArgumentException::class)
    fun rejectsNonIntegralServerCursor() {
        parseMutationReadback(response(extraResult = JSONObject().put("serverCursor", 12.5)), key)
    }
}
