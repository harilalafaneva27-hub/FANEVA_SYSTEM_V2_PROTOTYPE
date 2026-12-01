package com.example

import com.example.data.local.entity.PendingSyncOperationEntity
import com.example.data.repository.WorkerV1BusinessMutationAdapter
import com.example.data.repository.WorkerV1PushResponseParser
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [36])
class WorkerV1BusinessMutationAdapterTest {
    private fun operation(type: String, payload: String, key: String = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa") =
        PendingSyncOperationEntity(
            mutationId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
            entityType = type,
            action = "CREATE",
            payloadJson = payload,
            idempotencyKey = key
        )

    @Test fun saleUsesWorkerFieldNamesAndDropsClientPricing() {
        val mutation = WorkerV1BusinessMutationAdapter.toMutation(operation(
            "SALE",
            """{"saleId":"cccccccc-cccc-4ccc-8ccc-cccccccccccc","saleNumber":"VNT-1","storeId":"A1","saleType":"CASH","totalAmount":5000,"paidAmount":5000,"remainingAmount":0,"paymentMethod":"CASH","customerId":null,"items":[{"productId":"dddddddd-dddd-4ddd-8ddd-dddddddddddd","code":"P1","qty":2,"price":2500}]}"""
        ))
        assertEquals("SALE", mutation.getString("entityType"))
        assertEquals(0, mutation.getInt("expectedVersion"))
        val payload = mutation.getJSONObject("payload")
        assertEquals(5000L, payload.getLong("paidMga"))
        assertFalse(payload.has("totalAmount"))
        val line = payload.getJSONArray("items").getJSONObject(0)
        assertEquals(2, line.getInt("quantity"))
        assertFalse(line.has("price"))
        assertFalse(line.has("qty"))
    }

    @Test fun transferUsesSourceStoreAsEnvelopeScope() {
        val mutation = WorkerV1BusinessMutationAdapter.toMutation(operation(
            "TRANSFER",
            """{"transferId":"cccccccc-cccc-4ccc-8ccc-cccccccccccc","productId":"dddddddd-dddd-4ddd-8ddd-dddddddddddd","fromStoreId":"A1","toStoreId":"A2","quantity":3,"reason":"replenish","operator":"local"}"""
        ))
        assertEquals("A1", mutation.getString("storeId"))
        assertEquals("A1", mutation.getJSONObject("payload").getString("fromStoreId"))
        assertFalse(mutation.getJSONObject("payload").has("operator"))
    }

    @Test fun debtPaymentUsesStableIdempotencyKeyAsEntityId() {
        val key = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
        val mutation = WorkerV1BusinessMutationAdapter.toMutation(operation(
            "DEBT_PAYMENT",
            """{"customerId":"dddddddd-dddd-4ddd-8ddd-dddddddddddd","storeId":"A3","amountMga":12000,"paymentMethod":"MVOLA","note":"receipt"}""",
            key
        ))
        assertEquals(key, mutation.getString("entityId"))
        assertEquals("A3", mutation.getString("storeId"))
        assertEquals(12000L, mutation.getJSONObject("payload").getLong("amountMga"))
    }

    @Test fun responseOnlyAcknowledgesExplicitAppliedAndCorrelatesByIdempotencyKey() {
        val first = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
        val second = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
        val parsed = WorkerV1PushResponseParser.parse(
            """{"protocolVersion":1,"results":[{"idempotencyKey":"$first","status":"APPLIED"},{"idempotencyKey":"$second","status":"CONFLICT","error":"VERSION_CONFLICT"}]}""",
            setOf(first, second)
        )
        assertEquals(setOf(first), parsed.appliedKeys)
        assertEquals("VERSION_CONFLICT", parsed.rejected[second])
    }

    @Test fun responseRejectsMissingOrUnknownMutationResult() {
        val expected = setOf("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
        try {
            WorkerV1PushResponseParser.parse("""{"protocolVersion":1,"results":[]}""", expected)
            fail("incomplete response must fail closed")
        } catch (error: IllegalArgumentException) {
            assertEquals("SYNC_RESULT_INCOMPLETE", error.message)
        }
    }
}
