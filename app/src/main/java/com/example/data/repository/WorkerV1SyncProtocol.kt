package com.example.data.repository

import com.example.data.local.entity.PendingSyncOperationEntity
import org.json.JSONArray
import org.json.JSONObject

/**
 * Strict adapter from Room business outbox records to the Cloudflare Worker
 * protocol-v1 business mutation envelope. Never forwards client prices/totals.
 */
internal object WorkerV1BusinessMutationAdapter {
    private val stores = setOf("A1", "A2", "A3", "A4", "A5")
    private val uuid = Regex("(?i)^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")

    fun toMutation(operation: PendingSyncOperationEntity, expectedVersion: Long = 0L): JSONObject {
        require(expectedVersion >= 0L) { "EXPECTED_VERSION_INVALID" }
        val expectedAction = when (operation.entityType) {
            "SALE", "TRANSFER", "DEBT_PAYMENT" -> "CREATE"
            "PRODUCT", "CUSTOMER", "CUSTOMER_ACCOUNT" -> "UPSERT"
            "STOCK" -> "SET"
            else -> throw IllegalArgumentException("BUSINESS_ENTITY_UNSUPPORTED")
        }
        require(operation.action == expectedAction) { "BUSINESS_ACTION_UNSUPPORTED" }
        require(uuid.matches(operation.mutationId)) { "MUTATION_ID_INVALID" }
        require(uuid.matches(operation.idempotencyKey)) { "IDEMPOTENCY_KEY_INVALID" }
        val source = JSONObject(operation.payloadJson)
        val mutation = JSONObject()
            .put("mutationId", operation.mutationId)
            .put("idempotencyKey", operation.idempotencyKey)
            .put("entityType", operation.entityType)
            .put("action", expectedAction)
            .put("expectedVersion", expectedVersion)

        when (operation.entityType) {
            "SALE" -> {
                val storeId = source.requiredString("storeId")
                require(storeId in stores) { "STORE_ID_INVALID" }
                val saleId = source.requiredString("saleId")
                require(uuid.matches(saleId)) { "SALE_ID_INVALID" }
                val saleNumber = source.requiredString("saleNumber")
                val saleType = source.requiredString("saleType")
                require(saleType == "CASH" || saleType == "CREDIT") { "SALE_TYPE_INVALID" }
                val paidMga = source.requiredMGA("paidAmount")
                val paymentMethod = source.requiredString("paymentMethod").toWorkerPaymentMethod()
                val sourceCustomerId = source.optString("customerId").takeUnless {
                    it.isBlank() || it == "null"
                }
                if (sourceCustomerId != null) require(uuid.matches(sourceCustomerId)) { "CUSTOMER_ID_INVALID" }
                val customerId = if (saleType == "CREDIT") sourceCustomerId else null
                if (saleType == "CREDIT") require(customerId != null) { "SALE_CUSTOMER_REQUIRED" }

                val sourceItems = source.optJSONArray("items")
                    ?: throw IllegalArgumentException("SALE_ITEMS_REQUIRED")
                require(sourceItems.length() in 1..200) { "SALE_ITEMS_INVALID" }
                val items = JSONArray()
                for (index in 0 until sourceItems.length()) {
                    val item = sourceItems.getJSONObject(index)
                    val productId = item.requiredString("productId")
                    require(uuid.matches(productId)) { "PRODUCT_ID_INVALID" }
                    val quantity = item.getInt("qty")
                    require(quantity > 0) { "SALE_QUANTITY_INVALID" }
                    // code and price are deliberately omitted: Worker prices from D1.
                    items.put(JSONObject().put("productId", productId).put("quantity", quantity))
                }
                mutation.put("entityId", saleId)
                    .put("storeId", storeId)
                    .put("payload", JSONObject()
                        .put("saleNumber", saleNumber)
                        .put("storeId", storeId)
                        .put("customerId", customerId ?: JSONObject.NULL)
                        .put("saleType", saleType)
                        .put("paidMga", paidMga)
                        .put("paymentMethod", paymentMethod)
                        .put("items", items))
            }
            "TRANSFER" -> {
                val transferId = source.requiredString("transferId")
                val productId = source.requiredString("productId")
                val fromStoreId = source.requiredString("fromStoreId")
                val toStoreId = source.requiredString("toStoreId")
                require(uuid.matches(transferId) && uuid.matches(productId)) { "TRANSFER_ID_INVALID" }
                require(fromStoreId in stores && toStoreId in stores && fromStoreId != toStoreId) {
                    "TRANSFER_STORE_INVALID"
                }
                val quantity = source.getInt("quantity")
                require(quantity > 0) { "TRANSFER_QUANTITY_INVALID" }
                mutation.put("entityId", transferId)
                    .put("storeId", fromStoreId)
                    .put("payload", JSONObject()
                        .put("productId", productId)
                        .put("fromStoreId", fromStoreId)
                        .put("toStoreId", toStoreId)
                        .put("quantity", quantity)
                        .put("reason", source.optString("reason", "")))
            }
            "DEBT_PAYMENT" -> {
                val customerId = source.requiredString("customerId")
                val storeId = source.requiredString("storeId")
                require(uuid.matches(customerId)) { "CUSTOMER_ID_INVALID" }
                require(storeId in stores) { "STORE_ID_INVALID" }
                val amountMga = source.requiredMGA("amountMga", allowZero = false)
                val paymentMethod = source.requiredString("paymentMethod").toWorkerPaymentMethod()
                // The payment producer uses the idempotency UUID as its durable payment ID.
                mutation.put("entityId", operation.idempotencyKey)
                    .put("storeId", storeId)
                    .put("payload", JSONObject()
                        .put("storeId", storeId)
                        .put("customerId", customerId)
                        .put("amountMga", amountMga)
                        .put("paymentMethod", paymentMethod)
                        .put("note", source.optString("note", "")))
            }
            "PRODUCT" -> {
                val productId = source.requiredString("productId")
                require(uuid.matches(productId)) { "PRODUCT_ID_INVALID" }
                val purchasePriceMga = source.requiredMGA("purchasePriceMga")
                val sellingPriceMga = source.requiredMGA("sellingPriceMga")
                val isActive = if (source.has("isActive")) source.get("isActive") as? Boolean
                    ?: throw IllegalArgumentException("PRODUCT_ACTIVE_INVALID") else true
                mutation.put("entityId", productId)
                    .put("payload", JSONObject()
                        .put("productCode", source.requiredString("code"))
                        .put("name", source.requiredString("name"))
                        .put("category", source.optString("category", ""))
                        .put("purchasePriceMga", purchasePriceMga)
                        .put("sellingPriceMga", sellingPriceMga)
                        .put("isActive", isActive))
            }
            "CUSTOMER" -> {
                val customerId = source.requiredString("entityId")
                require(uuid.matches(customerId)) { "CUSTOMER_ID_INVALID" }
                mutation.put("entityId", customerId)
                    .put("payload", JSONObject()
                        .put("displayName", source.requiredString("displayName"))
                        .put("phone", source.optString("phone", ""))
                        .put("address", source.optString("address", "")))
            }
            "CUSTOMER_ACCOUNT" -> {
                val customerId = source.requiredString("entityId")
                val storeId = source.requiredString("storeId")
                require(uuid.matches(customerId)) { "CUSTOMER_ID_INVALID" }
                require(storeId in stores) { "STORE_ID_INVALID" }
                mutation.put("entityId", customerId)
                    .put("storeId", storeId)
                    .put("payload", JSONObject()
                        .put("creditLimitMga", source.requiredMGA("creditLimitMga"))
                        .put("status", source.optString("status", "ACTIVE")))
            }
            "STOCK" -> {
                val productId = source.requiredString("productId")
                val storeId = source.requiredString("storeId")
                require(uuid.matches(productId)) { "PRODUCT_ID_INVALID" }
                require(storeId in stores) { "STORE_ID_INVALID" }
                val quantity = source.getInt("quantity")
                require(quantity >= 0) { "STOCK_QUANTITY_INVALID" }
                mutation.put("entityId", productId)
                    .put("storeId", storeId)
                    .put("payload", JSONObject()
                        .put("productId", productId)
                        .put("quantity", quantity))
            }
            else -> throw IllegalArgumentException("BUSINESS_ENTITY_UNSUPPORTED")
        }
        return mutation
    }

    fun pushRequest(
        operations: List<PendingSyncOperationEntity>,
        expectedVersions: Map<String, Long> = emptyMap()
    ): JSONObject {
        require(operations.isNotEmpty() && operations.size <= 50) { "SYNC_BATCH_SIZE_INVALID" }
        val dependencyOrder = mapOf(
            "PRODUCT" to 0,
            "CUSTOMER" to 1,
            "CUSTOMER_ACCOUNT" to 2,
            "STOCK" to 3,
            "SALE" to 4,
            "TRANSFER" to 5,
            "DEBT_PAYMENT" to 6,
        )
        val ordered = operations.withIndex().sortedWith(
            compareBy<IndexedValue<PendingSyncOperationEntity>>(
                { dependencyOrder[it.value.entityType] ?: Int.MAX_VALUE },
                { it.value.createdAt },
                { it.index },
            )
        ).map { it.value }
        return JSONObject()
            .put("protocolVersion", 1)
            .put("mutations", JSONArray().also { array ->
                ordered.forEach { operation ->
                    val expected = expectedVersions[operation.idempotencyKey] ?: 0L
                    array.put(toMutation(operation, expected))
                }
            })
    }

    private fun JSONObject.requiredString(key: String): String {
        val value = optString(key).trim()
        require(value.isNotEmpty() && value != "null") { "${key.uppercase()}_REQUIRED" }
        return value
    }

    private fun String.toWorkerPaymentMethod(): String = when (this) {
        "ESPECES" -> "CASH"
        "MVOLA" -> "MVOLA"
        "AIRTEL_MONEY" -> "AIRTEL_MONEY"
        "ORANGE_MONEY" -> "ORANGE_MONEY"
        "CHEQUE", "VIREMENT" -> "BANK"
        "CASH", "BANK", "OTHER" -> this
        else -> throw IllegalArgumentException("PAYMENT_METHOD_INVALID")
    }

    private fun JSONObject.requiredMGA(key: String, allowZero: Boolean = true): Long {
        val value = opt(key)
        val number = when (value) {
            is Number -> value.toDouble()
            else -> Double.NaN
        }
        require(number.isFinite() && number % 1.0 == 0.0 &&
            number <= 9007199254740991.0 && number >= if (allowZero) 0.0 else 1.0) {
            "${key.uppercase()}_INVALID"
        }
        return number.toLong()
    }
}

/** Worker v1 returns per-mutation results keyed by idempotencyKey, not mutationId. */
internal object WorkerV1PushResponseParser {
    data class Parsed(val appliedKeys: Set<String>, val rejected: Map<String, String>, val nextCursor: Long?, val appliedVersions: Map<String, Long> = emptyMap())

    fun parse(body: String, expectedIdempotencyKeys: Set<String>): Parsed {
        val root = JSONObject(body)
        require(root.optInt("protocolVersion", -1) == 1) { "SYNC_PROTOCOL_VERSION_INVALID" }
        val results = root.optJSONArray("results") ?: throw IllegalArgumentException("SYNC_RESULTS_MISSING")
        val applied = linkedSetOf<String>()
        val rejected = linkedMapOf<String, String>()
        val appliedVersions = linkedMapOf<String, Long>()
        for (index in 0 until results.length()) {
            val result = results.getJSONObject(index)
            val key = result.optString("idempotencyKey")
            require(key in expectedIdempotencyKeys) { "SYNC_RESULT_KEY_UNKNOWN" }
            require(key !in applied && key !in rejected) { "SYNC_RESULT_KEY_DUPLICATE" }
            when (result.optString("status")) {
                "APPLIED" -> {
                    applied += key
                    if (result.has("version") && !result.isNull("version")) {
                        val version = result.optLong("version", -1L)
                        require(version > 0L) { "SYNC_SERVER_VERSION_INVALID" }
                        appliedVersions[key] = version
                    }
                }
                "REJECTED", "CONFLICT" -> rejected[key] = result.optString("error", result.optString("status"))
                else -> throw IllegalArgumentException("SYNC_RESULT_STATUS_INVALID")
            }
        }
        require(applied.size + rejected.size == expectedIdempotencyKeys.size) { "SYNC_RESULT_INCOMPLETE" }
        val cursors = mutableListOf<Long>()
        if (root.has("nextCursor") && !root.isNull("nextCursor")) {
            val value = root.optLong("nextCursor", -1L)
            require(value >= 0L) { "SYNC_CURSOR_INVALID" }
            cursors += value
        }
        for (index in 0 until results.length()) {
            val result = results.getJSONObject(index)
            if (result.has("serverCursor") && !result.isNull("serverCursor")) {
                val value = result.optLong("serverCursor", -1L)
                require(value >= 0L) { "SYNC_CURSOR_INVALID" }
                cursors += value
            }
        }
        return Parsed(applied, rejected, cursors.maxOrNull(), appliedVersions)
    }
}
