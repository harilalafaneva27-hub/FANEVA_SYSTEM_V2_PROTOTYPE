package com.example.data.security

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Test

class WorkerV1MutationReadbackParserTest {
    private val key = "123e4567-e89b-42d3-a456-426614174000"

    @Test fun parsesMinimalConflictReadbackWithoutMutationPayload() {
        val response = JSONObject()
            .put("idempotencyKey", key)
            .put("entityType", "SALE")
            .put("action", "CREATE")
            .put("status", "CONFLICT")
            .put("createdAt", 1_796_745_677L)
            .put("result", JSONObject()
                .put("idempotencyKey", key)
                .put("status", "CONFLICT")
                .put("error", "VERSION_CONFLICT")
                .put("entityId", "sale-123")
                .put("version", 4)
                .put("serverCursor", 1042))

        val parsed = parseMutationReadback(response, key)

        assertEquals(key, parsed.idempotencyKey)
        assertEquals("SALE", parsed.entityType)
        assertEquals("CREATE", parsed.action)
        assertEquals("CONFLICT", parsed.status)
        assertEquals("VERSION_CONFLICT", parsed.error)
        assertEquals("sale-123", parsed.entityId)
        assertEquals(4L, parsed.version)
        assertEquals(1042L, parsed.serverCursor)
        assertNull(parsed.serverVersion)
    }

    @Test fun rejectsReadbackThatEchoesOriginalPayload() {
        val response = JSONObject()
            .put("idempotencyKey", key)
            .put("entityType", "SALE")
            .put("action", "CREATE")
            .put("status", "REJECTED")
            .put("createdAt", 100L)
            .put("result", JSONObject()
                .put("idempotencyKey", key)
                .put("status", "REJECTED")
                .put("payload", JSONObject().put("total", 999999)))

        assertThrows(IllegalArgumentException::class.java) {
            parseMutationReadback(response, key)
        }
    }

    @Test fun rejectsReadbackForAnotherIdempotencyKey() {
        val response = JSONObject()
            .put("idempotencyKey", "123e4567-e89b-42d3-a456-426614174001")
            .put("entityType", "SALE")
            .put("action", "CREATE")
            .put("status", "APPLIED")
            .put("createdAt", 100L)
            .put("result", JSONObject()
                .put("idempotencyKey", "123e4567-e89b-42d3-a456-426614174001")
                .put("status", "APPLIED"))

        assertThrows(IllegalArgumentException::class.java) {
            parseMutationReadback(response, key)
        }
    }

    @Test fun rejectsUnknownOrNonterminalStatus() {
        val response = JSONObject()
            .put("idempotencyKey", key)
            .put("entityType", "SALE")
            .put("action", "CREATE")
            .put("status", "PENDING")
            .put("createdAt", 100L)
            .put("result", JSONObject()
                .put("idempotencyKey", key)
                .put("status", "PENDING"))

        assertThrows(IllegalArgumentException::class.java) {
            parseMutationReadback(response, key)
        }
    }
}
