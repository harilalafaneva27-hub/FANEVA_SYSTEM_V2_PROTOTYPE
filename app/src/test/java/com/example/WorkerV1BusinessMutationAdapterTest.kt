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
    private fun operation(
        type: String,
        payload: String,
        key: String = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        action: String = "CREATE",
        createdAt: Long = 100L,
    ) = PendingSyncOperationEntity(
        mutationId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        entityType = type,
        action = action,
        payloadJson = payload,
        idempotencyKey = key,
        createdAt = createdAt,
    )

    @Test fun saleUsesWorkerFieldNamesAndDropsClientPricing() {
        val mutation = WorkerV1BusinessMutationAdapter.toMutation(operation(
            "SALE",
            """{"saleId":"cccccccc-cccc-4ccc-8ccc-cccccccccccc","saleNumber":"VNT-1","storeId":"A1","saleType":"CASH","totalAmount":5000,"paidAmount":5000,"remainingAmount":0,"paymentMethod":"ESPECES","customerId":"eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee","items":[{"productId":"dddddddd-dddd-4ddd-8ddd-dddddddddddd","code":"P1","qty":2,"price":2500}]}"""
        ))
        assertEquals("SALE", mutation.getString("entityType"))
        assertEquals(0, mutation.getInt("expectedVersion"))
        val payload = mutation.getJSONObject("payload")
        assertEquals(5000L, payload.getLong("paidMga"))
        assertEquals("CASH", payload.getString("paymentMethod"))
        assertTrue(payload.isNull("customerId"))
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
            """{"customerId":"dddddddd-dddd-4ddd-8ddd-dddddddddddd","storeId":"A3","amountMga":12000,"paymentMethod":"CHEQUE","note":"receipt"}""",
            key
        ))
        assertEquals(key, mutation.getString("entityId"))
        assertEquals("A3", mutation.getString("storeId"))
        assertEquals(12000L, mutation.getJSONObject("payload").getLong("amountMga"))
        assertEquals("BANK", mutation.getJSONObject("payload").getString("paymentMethod"))
    }

    @Test fun productMapsLocalFieldsToWorkerMgaContract() {
        val mutation = WorkerV1BusinessMutationAdapter.toMutation(operation(
            "PRODUCT",
            """{"productId":"cccccccc-cccc-4ccc-8ccc-cccccccccccc","code":"P-01","name":"Ciment","category":"BTP","purchasePriceMga":12000,"sellingPriceMga":15000,"isActive":true}""",
            action = "UPSERT"
        ))
        assertEquals("UPSERT", mutation.getString("action"))
        assertEquals("cccccccc-cccc-4ccc-8ccc-cccccccccccc", mutation.getString("entityId"))
        val payload = mutation.getJSONObject("payload")
        assertEquals("P-01", payload.getString("productCode"))
        assertEquals(12000L, payload.getLong("purchasePriceMga"))
        assertEquals(15000L, payload.getLong("sellingPriceMga"))
    }

    @Test fun customerAndStoreAccountUseSeparateScopedMutations() {
        val customerId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc"
        val customer = WorkerV1BusinessMutationAdapter.toMutation(operation(
            "CUSTOMER",
            """{"entityId":"$customerId","displayName":"Client Test","phone":"0340000000","address":"Tana"}""",
            action = "UPSERT"
        ))
        assertEquals(customerId, customer.getString("entityId"))
        assertEquals("Client Test", customer.getJSONObject("payload").getString("displayName"))

        val account = WorkerV1BusinessMutationAdapter.toMutation(operation(
            "CUSTOMER_ACCOUNT",
            """{"entityId":"$customerId","storeId":"A2","creditLimitMga":250000,"status":"ACTIVE"}""",
            key = "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
            action = "UPSERT"
        ))
        assertEquals(customerId, account.getString("entityId"))
        assertEquals("A2", account.getString("storeId"))
        assertEquals(250000L, account.getJSONObject("payload").getLong("creditLimitMga"))
        assertFalse(account.getJSONObject("payload").has("storeId"))
    }

    @Test fun stockSetUsesProductIdAndStoreScope() {
        val productId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc"
        val mutation = WorkerV1BusinessMutationAdapter.toMutation(operation(
            "STOCK",
            """{"productId":"$productId","storeId":"A4","quantity":17}""",
            action = "SET"
        ))
        assertEquals(productId, mutation.getString("entityId"))
        assertEquals("A4", mutation.getString("storeId"))
        assertEquals(productId, mutation.getJSONObject("payload").getString("productId"))
        assertEquals(17, mutation.getJSONObject("payload").getInt("quantity"))
    }

    @Test fun pushUsesPersistedExpectedVersionForAllVersionedBusinessTypes() {
        val product = operation("PRODUCT",
            """{"productId":"cccccccc-cccc-4ccc-8ccc-cccccccccccc","code":"P","name":"P","category":"","purchasePriceMga":1,"sellingPriceMga":2}""",
            action = "UPSERT")
        val customer = operation("CUSTOMER",
            """{"entityId":"dddddddd-dddd-4ddd-8ddd-dddddddddddd","displayName":"C","phone":"","address":""}""",
            key = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee", action = "UPSERT")
        val account = operation("CUSTOMER_ACCOUNT",
            """{"entityId":"dddddddd-dddd-4ddd-8ddd-dddddddddddd","storeId":"A2","creditLimitMga":10}""",
            key = "ffffffff-ffff-4fff-8fff-ffffffffffff", action = "UPSERT")
        val stock = operation("STOCK",
            """{"productId":"cccccccc-cccc-4ccc-8ccc-cccccccccccc","storeId":"A2","quantity":9}""",
            key = "11111111-1111-4111-8111-111111111111", action = "SET")
        val versions = mapOf(
            product.idempotencyKey to 3L,
            customer.idempotencyKey to 7L,
            account.idempotencyKey to 2L,
            stock.idempotencyKey to 11L
        )
        val body = WorkerV1BusinessMutationAdapter.pushRequest(
            listOf(product, customer, account, stock), versions
        )
        val mutations = body.getJSONArray("mutations")
        val actual = (0 until mutations.length()).associate {
            val mutation = mutations.getJSONObject(it)
            mutation.getString("entityType") to mutation.getLong("expectedVersion")
        }
        assertEquals(mapOf("PRODUCT" to 3L, "CUSTOMER" to 7L,
            "CUSTOMER_ACCOUNT" to 2L, "STOCK" to 11L), actual)
    }

    @Test fun pushOrdersCatalogAndStoreDependenciesBeforeBusinessTransactions() {
        val product = operation("PRODUCT",
            """{"productId":"cccccccc-cccc-4ccc-8ccc-cccccccccccc","code":"P","name":"P","category":"","purchasePriceMga":1,"sellingPriceMga":2}""",
            action = "UPSERT")
        val stock = operation("STOCK",
            """{"productId":"cccccccc-cccc-4ccc-8ccc-cccccccccccc","storeId":"A1","quantity":2}""",
            key = "dddddddd-dddd-4ddd-8ddd-dddddddddddd", action = "SET")
        val sale = operation("SALE",
            """{"saleId":"eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee","saleNumber":"VNT-1","storeId":"A1","saleType":"CASH","paidAmount":2,"paymentMethod":"CASH","customerId":null,"items":[{"productId":"cccccccc-cccc-4ccc-8ccc-cccccccccccc","qty":1}]}""",
            key = "ffffffff-ffff-4fff-8fff-ffffffffffff")
        val body = WorkerV1BusinessMutationAdapter.pushRequest(listOf(sale, stock, product))
        val mutations = body.getJSONArray("mutations")
        assertEquals("PRODUCT", mutations.getJSONObject(0).getString("entityType"))
        assertEquals("STOCK", mutations.getJSONObject(1).getString("entityType"))
        assertEquals("SALE", mutations.getJSONObject(2).getString("entityType"))
    }

    @Test fun responseOnlyAcknowledgesExplicitAppliedAndCorrelatesByIdempotencyKey() {
        val first = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
        val second = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
        val parsed = WorkerV1PushResponseParser.parse(
            """{"protocolVersion":1,"results":[{"idempotencyKey":"$first","status":"APPLIED","entityId":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa","version":6,"serverCursor":18},{"idempotencyKey":"$second","status":"CONFLICT","error":"VERSION_CONFLICT","serverCursor":19}]}""",
            setOf(first, second)
        )
        assertEquals(setOf(first), parsed.appliedKeys)
        assertEquals(6L, parsed.appliedVersions[first])
        assertEquals("VERSION_CONFLICT", parsed.rejected[second])
        assertEquals(19L, parsed.nextCursor)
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
