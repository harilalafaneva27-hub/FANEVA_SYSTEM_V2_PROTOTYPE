package com.example.data.repository

import androidx.room.withTransaction
import com.example.data.local.FanevaDatabase
import com.example.data.local.entity.CustomerEntity
import com.example.data.local.entity.CustomerStoreAccountEntity
import com.example.data.local.entity.ProductEntity
import com.example.data.local.entity.RemoteEntityIdentityEntity
import com.example.data.local.entity.RemoteEntityServerVersionEntity
import com.example.data.local.entity.StoreStockEntity
import org.json.JSONObject

/**
 * Applies only the protocol-v1 master-data projection.
 *
 * Every row, identity, server version and cursor write is committed in one Room
 * transaction. Unsupported event types fail closed: the caller must not advance
 * the cursor past an event that this client cannot apply.
 */
internal class WorkerV1RoomApplier(private val database: FanevaDatabase) {
    data class ApplyResult(val appliedEvents: Int, val cursor: Long)

    suspend fun applyBootstrap(
        snapshot: JSONObject,
        cursor: Long,
        storeIds: List<String>,
        authorizedStoreIds: Set<String>,
        vendor: Boolean
    ): ApplyResult = database.withTransaction {
        require(cursor >= 0L) { "BOOTSTRAP_CURSOR_INVALID" }
        require(database.pendingSyncDao().getPendingOperationsSnapshot().isEmpty()) {
            "BOOTSTRAP_BLOCKED_PENDING_OUTBOX"
        }
        validateStores(storeIds, authorizedStoreIds)
        require(storeIds.isNotEmpty()) { "BOOTSTRAP_STORES_EMPTY" }

        val products = snapshot.optJSONArray("products") ?: error("BOOTSTRAP_PRODUCTS_MISSING")
        val customers = snapshot.optJSONArray("customers") ?: error("BOOTSTRAP_CUSTOMERS_MISSING")
        val stocks = snapshot.optJSONArray("stocks") ?: error("BOOTSTRAP_STOCKS_MISSING")

        for (i in 0 until products.length()) {
            val row = products.getJSONObject(i)
            val serverId = uuid(row.requiredString("product_id"), "PRODUCT_ID_INVALID")
            val version = row.requiredLong("version", 1L)
            upsertProduct(
                serverId = serverId,
                code = row.requiredString("product_code"),
                name = row.requiredString("name"),
                category = row.optString("category", ""),
                purchasePriceMga = if (vendor) 0L else row.optLong("purchase_price_mga", 0L),
                sellingPriceMga = row.requiredLong("selling_price_mga", 0L),
                active = row.optInt("is_active", 1) == 1,
                version = version,
                updatedAt = row.optLong("updated_at", System.currentTimeMillis() / 1000L) * 1000L,
                vendor = vendor
            )
        }

        // A customer may appear once per store account. Import its global identity once.
        for (i in 0 until customers.length()) {
            val row = customers.getJSONObject(i)
            val serverId = uuid(row.requiredString("customer_id"), "CUSTOMER_ID_INVALID")
            val customerVersion = row.requiredLong("version", 1L)
            val localId = upsertCustomer(
                serverId,
                row.requiredString("display_name"),
                row.optString("phone", ""),
                row.optString("address", ""),
                row.optLong("updated_at", System.currentTimeMillis() / 1000L) * 1000L
            )
            val store = row.optString("store_id").takeUnless { it.isBlank() || it == "null" }
            if (store != null) {
                require(store in storeIds) { "BOOTSTRAP_CUSTOMER_STORE_OUT_OF_SCOPE" }
                val accountVersion = row.optLong("account_version", 1L)
                val accountStatus = row.optString("account_status", "ACTIVE")
                require(accountVersion in 1..Int.MAX_VALUE.toLong() && accountStatus in setOf("ACTIVE", "INACTIVE")) {
                    "BOOTSTRAP_CUSTOMER_ACCOUNT_INVALID"
                }
                database.customerDao().upsertCustomerStoreAccount(
                    CustomerStoreAccountEntity(
                        customerId = localId,
                        storeId = store,
                        creditLimitMga = row.optLong("credit_limit_mga", 0L).also {
                            require(it >= 0L) { "BOOTSTRAP_CREDIT_LIMIT_INVALID" }
                        },
                        status = accountStatus,
                        version = accountVersion.toInt(),
                        createdAt = row.optLong("updated_at", System.currentTimeMillis() / 1000L) * 1000L,
                        updatedAt = row.optLong("updated_at", System.currentTimeMillis() / 1000L) * 1000L
                    )
                )
                putVersion("CUSTOMER_ACCOUNT", serverId, store, accountVersion)
            }
            putVersion("CUSTOMER", serverId, "", customerVersion)
        }

        for (i in 0 until stocks.length()) {
            val row = stocks.getJSONObject(i)
            val store = row.requiredString("store_id")
            require(store in storeIds) { "BOOTSTRAP_STOCK_STORE_OUT_OF_SCOPE" }
            val serverProductId = uuid(row.requiredString("product_id"), "STOCK_PRODUCT_ID_INVALID")
            val localProductId = requireLocalId(RemoteEntityIdentityEntity.PRODUCT, serverProductId)
            val quantity = row.requiredLong("quantity", 0L)
            require(quantity <= Int.MAX_VALUE.toLong()) { "BOOTSTRAP_STOCK_QUANTITY_INVALID" }
            database.storeStockDao().insertOrUpdateStock(
                StoreStockEntity(store, localProductId, quantity.toInt(),
                    row.optLong("updated_at", System.currentTimeMillis() / 1000L) * 1000L)
            )
            putVersion("STOCK", serverProductId, store, row.requiredLong("version", 1L))
        }

        val existing = database.syncCursorDao().getCursor()
        require(existing == null || existing.lastCursor <= cursor) { "BOOTSTRAP_CURSOR_REGRESSION" }
        database.syncCursorDao().saveCursor(
            (existing ?: com.example.data.local.entity.SyncCursorEntity()).copy(
                lastCursor = cursor,
                lastSyncTimestamp = System.currentTimeMillis()
            )
        )
        ApplyResult( products.length() + customers.length() + stocks.length(), cursor )
    }

    suspend fun applyPullPage(
        events: List<JSONObject>,
        afterCursor: Long,
        nextCursor: Long,
        highWatermark: Long,
        authorizedStoreIds: Set<String>,
        vendor: Boolean
    ): ApplyResult = database.withTransaction {
        require(afterCursor >= 0L && nextCursor >= afterCursor && highWatermark >= nextCursor) {
            "PULL_CURSOR_RANGE_INVALID"
        }
        validateStores(authorizedStoreIds.toList(), authorizedStoreIds)
        val current = database.syncCursorDao().getCursor()?.lastCursor ?: 0L
        require(current == afterCursor) { "PULL_CURSOR_STALE" }

        var previous = afterCursor
        for (event in events) {
            val cursor = event.requiredLong("cursor", 1L)
            require(cursor > previous && cursor <= nextCursor) { "PULL_EVENT_CURSOR_INVALID" }
            previous = cursor
            val store = event.requiredString("storeId")
            require(store in authorizedStoreIds) { "PULL_EVENT_STORE_OUT_OF_SCOPE" }
            val entityType = event.requiredString("entityType")
            val payload = event.optJSONObject("payload") ?: error("PULL_EVENT_PAYLOAD_MISSING")
            when (entityType) {
                "PRODUCT" -> {
                    val body = payload.optJSONObject("payload") ?: error("PULL_PRODUCT_BODY_MISSING")
                    val serverId = uuid(event.requiredString("entityId"), "PULL_PRODUCT_ID_INVALID")
                    val version = payload.requiredLong("version", 1L)
                    if (versionIsNewer("PRODUCT", serverId, "", version)) {
                        upsertProduct(
                            serverId,
                            body.requiredString("productCode"),
                            body.requiredString("name"),
                            body.optString("category", ""),
                            if (vendor) 0L else body.optLong("purchasePriceMga", 0L),
                            body.requiredLong("sellingPriceMga", 0L),
                            body.optBoolean("isActive", true),
                            version,
                            payload.optLong("updatedAt", System.currentTimeMillis() / 1000L) * 1000L,
                            vendor
                        )
                    }
                }
                "CUSTOMER" -> {
                    require(!vendor) { "VENDOR_CUSTOMER_EVENT_FORBIDDEN" }
                    val body = payload.optJSONObject("payload") ?: error("PULL_CUSTOMER_BODY_MISSING")
                    val serverId = uuid(event.requiredString("entityId"), "PULL_CUSTOMER_ID_INVALID")
                    val version = payload.requiredLong("version", 1L)
                    if (versionIsNewer("CUSTOMER", serverId, "", version)) {
                        upsertCustomer(serverId, body.requiredString("displayName"),
                            body.optString("phone", ""), body.optString("address", ""),
                            payload.optLong("updatedAt", System.currentTimeMillis() / 1000L) * 1000L)
                        putVersion("CUSTOMER", serverId, "", version)
                    }
                }
                "CUSTOMER_ACCOUNT" -> {
                    require(!vendor) { "VENDOR_CUSTOMER_ACCOUNT_EVENT_FORBIDDEN" }
                    val body = payload.optJSONObject("payload") ?: error("PULL_CUSTOMER_ACCOUNT_BODY_MISSING")
                    val serverId = uuid(event.requiredString("entityId"), "PULL_CUSTOMER_ID_INVALID")
                    val accountStore = body.requiredString("storeId")
                    require(accountStore == store && accountStore in authorizedStoreIds) {
                        "PULL_CUSTOMER_ACCOUNT_STORE_OUT_OF_SCOPE"
                    }
                    val version = payload.requiredLong("version", 1L)
                    require(version <= Int.MAX_VALUE.toLong()) { "PULL_CUSTOMER_ACCOUNT_VERSION_INVALID" }
                    if (versionIsNewer("CUSTOMER_ACCOUNT", serverId, store, version)) {
                        val customerId = requireLocalId(RemoteEntityIdentityEntity.CUSTOMER, serverId)
                        val limit = body.requiredLong("creditLimitMga", 0L)
                        require(limit >= 0L) { "PULL_CREDIT_LIMIT_INVALID" }
                        val status = body.optString("status", "ACTIVE")
                        require(status in setOf("ACTIVE", "INACTIVE")) { "PULL_ACCOUNT_STATUS_INVALID" }
                        database.customerDao().upsertCustomerStoreAccount(
                            CustomerStoreAccountEntity(customerId, store, limit, status, version.toInt())
                        )
                        putVersion("CUSTOMER_ACCOUNT", serverId, store, version)
                    }
                }
                "STOCK" -> {
                    val body = payload.optJSONObject("payload") ?: error("PULL_STOCK_BODY_MISSING")
                    val serverId = uuid(event.requiredString("entityId"), "PULL_STOCK_PRODUCT_ID_INVALID")
                    val version = payload.requiredLong("version", 1L)
                    if (versionIsNewer("STOCK", serverId, store, version)) {
                        val localId = requireLocalId(RemoteEntityIdentityEntity.PRODUCT, serverId)
                        val quantity = body.requiredLong("quantity", 0L)
                        require(quantity in 0..Int.MAX_VALUE.toLong()) { "PULL_STOCK_QUANTITY_INVALID" }
                        database.storeStockDao().insertOrUpdateStock(
                            StoreStockEntity(store, localId, quantity.toInt())
                        )
                        putVersion("STOCK", serverId, store, version)
                    }
                }
                else -> error("PULL_EVENT_UNSUPPORTED_$entityType")
            }
        }
        database.syncCursorDao().saveCursor(
            (database.syncCursorDao().getCursor()
                ?: com.example.data.local.entity.SyncCursorEntity()).copy(
                lastCursor = nextCursor,
                lastSyncTimestamp = System.currentTimeMillis()
            )
        )
        ApplyResult(events.size, nextCursor)
    }

    private suspend fun upsertProduct(
        serverId: String, code: String, name: String, category: String,
        purchasePriceMga: Long, sellingPriceMga: Long, active: Boolean,
        version: Long, updatedAt: Long, vendor: Boolean
    ) {
        require(code.isNotBlank() && name.isNotBlank()) { "REMOTE_PRODUCT_INVALID" }
        require(purchasePriceMga >= 0L && sellingPriceMga >= 0L && version > 0L) {
            "REMOTE_PRODUCT_PRICE_OR_VERSION_INVALID"
        }
        val localId = localIdOrNull(RemoteEntityIdentityEntity.PRODUCT, serverId)
        if (localId == null) {
            // Never guess identity from product code/name. A collision means a legacy
            // local row needs an explicit reconciliation, not an automatic association.
            require(database.productDao().getProductByCode(code) == null) {
                "BOOTSTRAP_LEGACY_PRODUCT_IDENTITY_COLLISION"
            }
            require(database.remoteEntityIdentityDao().getByServerId(RemoteEntityIdentityEntity.PRODUCT, serverId) == null) { "REMOTE_PRODUCT_SERVER_ID_COLLISION" }
            val id = database.productDao().insertProduct(
                ProductEntity(code = code, name = name, category = category,
                    purchasePrice = purchasePriceMga.toDouble(),
                    sellingPrice = sellingPriceMga.toDouble(), isActive = active,
                    createdAt = updatedAt)
            )
            database.remoteEntityIdentityDao().insertIfAbsent(
                RemoteEntityIdentityEntity(RemoteEntityIdentityEntity.PRODUCT, id, serverId,
                    RemoteEntityIdentityEntity.SERVER_IMPORTED)
            )
        } else {
            val existing = database.productDao().getProductById(localId)
                ?: error("REMOTE_PRODUCT_MAPPING_ORPHANED")
            database.productDao().updateProduct(existing.copy(
                code = code, name = name, category = category,
                purchasePrice = if (vendor) existing.purchasePrice else purchasePriceMga.toDouble(),
                sellingPrice = sellingPriceMga.toDouble(), isActive = active
            ))
        }
        putVersion("PRODUCT", serverId, "", version)
    }

    private suspend fun upsertCustomer(
        serverId: String, name: String, phone: String, address: String, updatedAt: Long
    ): Long {
        val localId = localIdOrNull(RemoteEntityIdentityEntity.CUSTOMER, serverId)
        if (localId != null) {
            val existing = database.customerDao().getCustomerById(localId)
                ?: error("REMOTE_CUSTOMER_MAPPING_ORPHANED")
            database.customerDao().updateCustomer(existing.copy(
                name = name, phone = phone, address = address
            ))
            return localId
        }
        require(database.remoteEntityIdentityDao().getByServerId(RemoteEntityIdentityEntity.CUSTOMER, serverId) == null) { "REMOTE_CUSTOMER_SERVER_ID_COLLISION" }
        val id = database.customerDao().insertCustomer(
            CustomerEntity(name = name, phone = phone, address = address,
                creditLimit = 0.0, currentDebt = 0.0, createdAt = updatedAt)
        )
        database.remoteEntityIdentityDao().insertIfAbsent(
            RemoteEntityIdentityEntity(RemoteEntityIdentityEntity.CUSTOMER, id, serverId,
                RemoteEntityIdentityEntity.SERVER_IMPORTED)
        )
        return id
    }

    private suspend fun localIdOrNull(type: String, serverId: String): Long? =
        database.remoteEntityIdentityDao().getByServerId(type, serverId)?.localId

    private suspend fun requireLocalId(type: String, serverId: String): Long =
        localIdOrNull(type, serverId) ?: error("REMOTE_IDENTITY_REQUIRED_$type")

    private suspend fun versionIsNewer(type: String, id: String, store: String, incoming: Long): Boolean {
        require(incoming > 0L) { "REMOTE_SERVER_VERSION_INVALID" }
        val current = database.remoteEntityServerVersionDao().get(type, id, store)?.serverVersion ?: 0L
        return incoming > current
    }

    private suspend fun putVersion(type: String, id: String, store: String, version: Long) {
        require(version > 0L) { "REMOTE_SERVER_VERSION_INVALID" }
        val current = database.remoteEntityServerVersionDao().get(type, id, store)?.serverVersion ?: 0L
        require(version >= current) { "REMOTE_SERVER_VERSION_REGRESSION" }
        database.remoteEntityServerVersionDao().put(
            RemoteEntityServerVersionEntity(type, id, store, version)
        )
    }

    private suspend fun validateStores(stores: List<String>, authorized: Set<String>) {
        require(authorized.isNotEmpty() && authorized.all { it.matches(Regex("A[1-5]")) }) {
            "AUTHORIZED_STORE_SCOPE_INVALID"
        }
        require(stores.isNotEmpty() && stores.all { it.matches(Regex("A[1-5]")) && it in authorized }) {
            "REMOTE_STORE_SCOPE_DENIED"
        }
    }

    private fun uuid(value: String, errorCode: String): String {
        val parsed = try { java.util.UUID.fromString(value) } catch (_: Exception) { throw IllegalArgumentException(errorCode) }
        require(parsed.toString().equals(value, true) && value.length == 36) { errorCode }
        return value.lowercase()
    }

    private fun JSONObject.requiredString(key: String): String =
        optString(key).trim().also { require(it.isNotEmpty() && it != "null") { "REMOTE_${key}_REQUIRED" } }

    private fun JSONObject.requiredLong(key: String, minimum: Long): Long {
        val raw = opt(key)
        val number = (raw as? Number)?.toDouble() ?: Double.NaN
        require(number.isFinite() && number % 1.0 == 0.0 && number >= minimum &&
            number <= 9007199254740991.0) { "REMOTE_${key}_INVALID" }
        return number.toLong()
    }
}
