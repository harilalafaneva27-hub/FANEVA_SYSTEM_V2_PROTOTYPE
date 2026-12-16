package com.example

import android.content.Context
import androidx.room.Room
import androidx.test.core.app.ApplicationProvider
import com.example.data.local.FanevaDatabase
import com.example.data.local.entity.PendingSyncOperationEntity
import com.example.data.local.entity.OutboxReconciliationEntity
import com.example.data.local.entity.ProductEntity
import com.example.data.local.entity.RemoteEntityIdentityEntity
import com.example.data.local.entity.RemoteEntityServerVersionEntity
import com.example.data.local.entity.SyncCursorEntity
import com.example.data.repository.WorkerV1SyncCoordinator
import com.example.data.repository.SyncPushResult
import com.example.data.security.WorkerV1PushGateway
import com.example.data.security.WorkerV1ReadGateway
import com.example.data.security.WorkerMutationReadback
import com.example.domain.model.UserRole
import com.example.domain.model.UserSession
import kotlinx.coroutines.runBlocking
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.util.UUID

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [36])
class WorkerV1SyncCoordinatorTest {
    private lateinit var db: FanevaDatabase

    @Before fun setup() {
        val context = ApplicationProvider.getApplicationContext<Context>()
        db = Room.inMemoryDatabaseBuilder(context, FanevaDatabase::class.java)
            .allowMainThreadQueries().build()
    }

    @After fun close() = db.close()

    private fun session(stores: Set<String> = setOf("A1")) = UserSession(
        id = "usr_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        name = "Admin",
        email = "admin",
        role = UserRole.ADMIN,
        defaultStoreId = "A1",
        allowedStoreIds = stores
    )

    private suspend fun seedPullIdentity() {
        // These tests model an already bootstrapped device; the regression test
        // below deliberately keeps this marker false.
        db.syncCursorDao().saveCursor(SyncCursorEntity(lastCursor = 0L, bootstrapCompleted = true))
        val localId = db.productDao().insertProduct(
            ProductEntity(
                code = "PULL-ANCHOR", name = "Pull anchor", category = "Test",
                purchasePrice = 100.0, sellingPrice = 200.0
            )
        )
        db.remoteEntityIdentityDao().insertIfAbsent(
            RemoteEntityIdentityEntity(
                RemoteEntityIdentityEntity.PRODUCT,
                localId,
                "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
                RemoteEntityIdentityEntity.SERVER_IMPORTED
            )
        )
    }

    @Test fun push_acknowledgement_is_followed_by_transactional_pull_and_cursor_update() = runBlocking {
        val productServerId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
        val productLocalId = db.productDao().insertProduct(
            ProductEntity(
                code = "LOCAL-1", name = "Local product", category = "Test",
                purchasePrice = 100.0, sellingPrice = 200.0
            )
        )
        db.remoteEntityIdentityDao().insertIfAbsent(
            RemoteEntityIdentityEntity(
                RemoteEntityIdentityEntity.PRODUCT,
                productLocalId,
                productServerId,
                RemoteEntityIdentityEntity.LOCAL_CREATED
            )
        )
        db.remoteEntityServerVersionDao().put(
            RemoteEntityServerVersionEntity("PRODUCT", productServerId, "", 5L)
        )
        db.syncCursorDao().saveCursor(SyncCursorEntity(lastCursor = 5L, bootstrapCompleted = true))
        val mutationId = UUID.randomUUID().toString()
        val idempotencyKey = UUID.randomUUID().toString()
        db.pendingSyncDao().insertOperation(
            PendingSyncOperationEntity(
                mutationId = mutationId,
                entityType = "PRODUCT",
                action = "UPSERT",
                payloadJson = JSONObject()
                    .put("productId", productServerId)
                    .put("code", "LOCAL-1")
                    .put("name", "Local product")
                    .put("category", "Test")
                    .put("purchasePriceMga", 100)
                    .put("sellingPriceMga", 200)
                    .put("isActive", true)
                    .toString(),
                idempotencyKey = idempotencyKey
            )
        )
        var pullAfterCursor = -1L
        var versionsSent: Map<String, Long> = emptyMap()
        val push = object : WorkerV1PushGateway {
            override suspend fun pushWithVersions(
                url: String,
                operations: List<PendingSyncOperationEntity>,
                expectedVersions: Map<String, Long>
            ): WorkerV1PushGateway.Outcome {
                versionsSent = expectedVersions
                return WorkerV1PushGateway.Outcome(
                    appliedKeys = operations.map { it.idempotencyKey }.toSet(),
                    rejected = emptyMap(),
                    nextCursor = 6L,
                    appliedVersions = mapOf(idempotencyKey to 6L)
                )
            }
            override suspend fun push(
                url: String,
                operations: List<PendingSyncOperationEntity>
            ) = WorkerV1PushGateway.Outcome(
                appliedKeys = operations.map { it.idempotencyKey }.toSet(),
                rejected = emptyMap(),
                nextCursor = 6L,
                appliedVersions = mapOf(idempotencyKey to 6L)
            )
        }
        val read = object : WorkerV1ReadGateway {
            override suspend fun pull(
                baseUrl: String,
                afterCursor: Long,
                limit: Int,
                storeId: String?,
                throughCursor: Long?
            ): WorkerV1ReadGateway.PullPage {
                pullAfterCursor = afterCursor
                val event = JSONObject()
                    .put("cursor", 6L)
                    .put("storeId", "A1")
                    .put("entityType", "STOCK")
                    .put("entityId", productServerId)
                    .put("payload", JSONObject()
                        .put("entityId", productServerId)
                        .put("version", 2L)
                        .put("payload", JSONObject().put("quantity", 4)))
                return WorkerV1ReadGateway.PullPage(
                    events = listOf(event),
                    nextCursor = 7L,
                    highWatermark = 7L,
                    hasMore = false,
                    raw = JSONObject()
                )
            }

            override suspend fun bootstrap(
                baseUrl: String,
                storeId: String?
            ): WorkerV1ReadGateway.BootstrapSnapshot = error("Unexpected bootstrap")
        }
        val coordinator = WorkerV1SyncCoordinator(
            context = ApplicationProvider.getApplicationContext(),
            database = db,
            configuredBaseUrl = "https://worker.example.test",
            pushTransport = push,
            readTransport = read
        )

        val result = coordinator.sync("https://worker.example.test", session())

        val success = result as? SyncPushResult.Success
            ?: throw AssertionError("Expected successful Worker v1 sync, got $result")
        assertEquals(5L, versionsSent[idempotencyKey])
        assertEquals(6L, db.remoteEntityServerVersionDao().get("PRODUCT", productServerId, "")!!.serverVersion)
        assertEquals(1, success.countSynced)
        assertEquals(7L, success.updatedCursor)
        assertEquals(5L, pullAfterCursor)
        assertEquals("SYNCED", db.pendingSyncDao().getPendingOperationsSnapshot().single().status)
        assertEquals(4, db.storeStockDao().getStock(productLocalId, "A1")!!.quantity)
        assertEquals(7L, db.syncCursorDao().getCursor()!!.lastCursor)
    }

    @Test fun pull_pagination_reuses_the_first_page_high_watermark() = runBlocking {
        db.syncCursorDao().saveCursor(SyncCursorEntity(lastCursor = 0L))
        seedPullIdentity()
        val calls = mutableListOf<Pair<Long, Long?>>()
        val push = object : WorkerV1PushGateway {
            override suspend fun pushWithVersions(
                url: String, operations: List<PendingSyncOperationEntity>,
                expectedVersions: Map<String, Long>
            ) = error("No pending mutations expected")
            override suspend fun push(url: String, operations: List<PendingSyncOperationEntity>) =
                error("No pending mutations expected")
        }
        val read = object : WorkerV1ReadGateway {
            override suspend fun pull(
                baseUrl: String, afterCursor: Long, limit: Int, storeId: String?, throughCursor: Long?
            ): WorkerV1ReadGateway.PullPage {
                calls.add(afterCursor to throughCursor)
                return if (calls.size == 1) {
                    WorkerV1ReadGateway.PullPage(emptyList(), 100L, 150L, true, JSONObject())
                } else {
                    WorkerV1ReadGateway.PullPage(emptyList(), 150L, 150L, false, JSONObject())
                }
            }
            override suspend fun bootstrap(baseUrl: String, storeId: String?) =
                error("Unexpected bootstrap")
        }
        val coordinator = WorkerV1SyncCoordinator(
            context = ApplicationProvider.getApplicationContext(), database = db,
            configuredBaseUrl = "https://worker.example.test", pushTransport = push, readTransport = read
        )

        val result = coordinator.sync("https://worker.example.test", session())

        val success = result as? SyncPushResult.Success
            ?: throw AssertionError("Expected successful paginated pull, got $result")
        assertEquals(listOf(0L to null, 100L to 150L), calls)
        assertEquals(150L, success.updatedCursor)
        assertEquals(150L, db.syncCursorDao().getCursor()!!.lastCursor)
    }

    @Test fun pull_pagination_rejects_a_changed_high_watermark_without_advancing_the_second_page() = runBlocking {
        db.syncCursorDao().saveCursor(SyncCursorEntity(lastCursor = 0L))
        seedPullIdentity()
        val calls = mutableListOf<Pair<Long, Long?>>()
        val push = object : WorkerV1PushGateway {
            override suspend fun pushWithVersions(
                url: String, operations: List<PendingSyncOperationEntity>,
                expectedVersions: Map<String, Long>
            ) = error("No pending mutations expected")
            override suspend fun push(url: String, operations: List<PendingSyncOperationEntity>) =
                error("No pending mutations expected")
        }
        val read = object : WorkerV1ReadGateway {
            override suspend fun pull(
                baseUrl: String, afterCursor: Long, limit: Int, storeId: String?, throughCursor: Long?
            ): WorkerV1ReadGateway.PullPage {
                calls.add(afterCursor to throughCursor)
                return if (calls.size == 1) {
                    WorkerV1ReadGateway.PullPage(emptyList(), 100L, 150L, true, JSONObject())
                } else {
                    WorkerV1ReadGateway.PullPage(emptyList(), 151L, 151L, false, JSONObject())
                }
            }
            override suspend fun bootstrap(baseUrl: String, storeId: String?) =
                error("Unexpected bootstrap")
        }
        val coordinator = WorkerV1SyncCoordinator(
            context = ApplicationProvider.getApplicationContext(), database = db,
            configuredBaseUrl = "https://worker.example.test", pushTransport = push, readTransport = read
        )

        val result = coordinator.sync("https://worker.example.test", session())

        assertTrue(result is SyncPushResult.PartialError)
        assertEquals(listOf(0L to null, 100L to 150L), calls)
        assertEquals(100L, db.syncCursorDao().getCursor()!!.lastCursor)
    }

    @Test fun completed_bootstrap_repairs_missing_customer_identity_when_pull_requires_it() = runBlocking {
        seedPullIdentity()
        db.syncCursorDao().saveCursor(SyncCursorEntity(lastCursor = 51L, bootstrapCompleted = true))

        val customerServerId = "abababab-abab-4bab-8bab-abababababab"
        val customer = JSONObject()
            .put("customer_id", customerServerId)
            .put("display_name", "Bootstrap customer")
            .put("phone", "")
            .put("address", "")
            .put("credit_limit_mga", 0)
            .put("version", 1)
            .put("updated_at", 1800000000)
            .put("store_id", "A1")
            .put("account_status", "ACTIVE")
            .put("account_version", 1)
        val snapshot = JSONObject()
            .put("products", JSONArray())
            .put("customers", JSONArray().put(customer))
            .put("stocks", JSONArray())
        val customerAccountEvent = JSONObject()
            .put("cursor", 52L)
            .put("storeId", "A1")
            .put("entityType", "CUSTOMER_ACCOUNT")
            .put("entityId", customerServerId)
            .put("payload", JSONObject()
                .put("version", 1L)
                .put("payload", JSONObject()
                    .put("storeId", "A1")
                    .put("creditLimitMga", 0L)
                    .put("status", "ACTIVE")))

        var bootstrapCalls = 0
        val push = object : WorkerV1PushGateway {
            override suspend fun pushWithVersions(
                url: String,
                operations: List<PendingSyncOperationEntity>,
                expectedVersions: Map<String, Long>
            ) = WorkerV1PushGateway.Outcome(
                appliedKeys = emptySet(),
                rejected = emptyMap(),
                nextCursor = 0L
            )
            override suspend fun push(
                url: String,
                operations: List<PendingSyncOperationEntity>
            ) = error("Expected version-aware push")
        }
        val read = object : WorkerV1ReadGateway {
            override suspend fun bootstrap(
                baseUrl: String,
                storeId: String?
            ): WorkerV1ReadGateway.BootstrapSnapshot {
                bootstrapCalls++
                return WorkerV1ReadGateway.BootstrapSnapshot(
                    products = emptyList(),
                    customers = listOf(customer),
                    stocks = emptyList(),
                    cursor = 52L,
                    storeIds = listOf("A1"),
                    raw = JSONObject().put("snapshot", snapshot)
                )
            }
            override suspend fun pull(
                baseUrl: String,
                afterCursor: Long,
                limit: Int,
                storeId: String?,
                throughCursor: Long?
            ) = WorkerV1ReadGateway.PullPage(
                events = if (afterCursor == 51L) listOf(customerAccountEvent) else emptyList(),
                nextCursor = 52L,
                highWatermark = 52L,
                hasMore = false,
                raw = JSONObject()
            )
        }
        val coordinator = WorkerV1SyncCoordinator(
            context = ApplicationProvider.getApplicationContext(),
            database = db,
            configuredBaseUrl = "https://worker.example.test",
            pushTransport = push,
            readTransport = read
        )

        val result = coordinator.sync("https://worker.example.test", session())

        val success = result as? SyncPushResult.Success
            ?: throw AssertionError("Expected repaired bootstrap and pull, got $result")
        assertEquals(1, bootstrapCalls)
        val customerIdentity = db.remoteEntityIdentityDao()
            .getByServerId(RemoteEntityIdentityEntity.CUSTOMER, customerServerId)
        assertTrue("Missing customer identity must be imported before page replay", customerIdentity != null)
        assertEquals(52L, success.updatedCursor)
        assertEquals(52L, db.syncCursorDao().getCursor()!!.lastCursor)
        assertTrue(db.syncCursorDao().getCursor()!!.bootstrapCompleted)
    }

    @Test fun first_bootstrap_keeps_cursor_at_zero_so_pull_replays_history() = runBlocking {
        db.syncCursorDao().saveCursor(SyncCursorEntity(lastCursor = 0L))
        val productServerId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
        val product = JSONObject()
            .put("product_id", productServerId)
            .put("product_code", "SERVER-1")
            .put("name", "Server product")
            .put("category", "Test")
            .put("purchase_price_mga", 100)
            .put("selling_price_mga", 200)
            .put("is_active", 1)
            .put("version", 4)
            .put("updated_at", 1800000000)
        val snapshot = JSONObject()
            .put("products", JSONArray().put(product))
            .put("customers", JSONArray())
            .put("stocks", JSONArray())
        var pullAfterCursor = -1L
        val push = object : WorkerV1PushGateway {
            override suspend fun push(
                url: String,
                operations: List<PendingSyncOperationEntity>
            ): WorkerV1PushGateway.Outcome = error("No pending mutations expected")
        }
        val read = object : WorkerV1ReadGateway {
            override suspend fun pull(
                baseUrl: String,
                afterCursor: Long,
                limit: Int,
                storeId: String?,
                throughCursor: Long?
            ): WorkerV1ReadGateway.PullPage {
                pullAfterCursor = afterCursor
                return WorkerV1ReadGateway.PullPage(
                    events = emptyList(),
                    nextCursor = 5L,
                    highWatermark = 5L,
                    hasMore = false,
                    raw = JSONObject()
                )
            }

            override suspend fun bootstrap(
                baseUrl: String,
                storeId: String?
            ): WorkerV1ReadGateway.BootstrapSnapshot = WorkerV1ReadGateway.BootstrapSnapshot(
                products = listOf(product),
                customers = emptyList(),
                stocks = emptyList(),
                cursor = 5L,
                storeIds = listOf("A1"),
                raw = JSONObject().put("snapshot", snapshot)
            )
        }
        val coordinator = WorkerV1SyncCoordinator(
            context = ApplicationProvider.getApplicationContext(),
            database = db,
            configuredBaseUrl = "https://worker.example.test",
            pushTransport = push,
            readTransport = read
        )

        val result = coordinator.sync("https://worker.example.test", session())

        val success = result as? SyncPushResult.Success
            ?: throw AssertionError("Expected successful bootstrap and pull, got $result")
        assertEquals(0L, pullAfterCursor)
        assertEquals(5L, success.updatedCursor)
        val importedProduct = db.productDao().getProductByCode("SERVER-1")!!
        assertEquals(productServerId, db.remoteEntityIdentityDao()
            .getByLocalId(RemoteEntityIdentityEntity.PRODUCT, importedProduct.id)?.serverId)
    } 
    @Test fun first_bootstrap_runs_even_when_a_local_created_product_identity_already_exists() = runBlocking {
        val localProductId = db.productDao().insertProduct(
            ProductEntity(code = "LOCAL-FIRST", name = "Local first product", category = "Test",
                purchasePrice = 100.0, sellingPrice = 200.0)
        )
        val productServerId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
        db.remoteEntityIdentityDao().insertIfAbsent(
            RemoteEntityIdentityEntity(
                RemoteEntityIdentityEntity.PRODUCT, localProductId, productServerId,
                RemoteEntityIdentityEntity.LOCAL_CREATED
            )
        )
        db.syncCursorDao().saveCursor(SyncCursorEntity(lastCursor = 0L))
        val customerServerId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
        val paymentId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc"
        val paymentKey = "dddddddd-dddd-4ddd-8ddd-dddddddddddd"
        val customer = JSONObject()
            .put("customer_id", customerServerId)
            .put("display_name", "Bootstrap customer")
            .put("phone", "")
            .put("address", "")
            .put("credit_limit_mga", 5000)
            .put("version", 1)
            .put("updated_at", 1800000000)
            .put("current_debt_mga", 1000)
            .put("store_id", "A1")
            .put("account_status", "ACTIVE")
            .put("account_version", 1)
        val snapshot = JSONObject()
            .put("products", JSONArray())
            .put("customers", JSONArray().put(customer))
            .put("stocks", JSONArray())
        val paymentEvent = JSONObject()
            .put("cursor", 1L)
            .put("storeId", "A1")
            .put("entityType", "DEBT_PAYMENT")
            .put("entityId", paymentId)
            .put("createdAt", 1800000000)
            .put("payload", JSONObject()
                .put("paymentId", paymentId)
                .put("storeId", "A1")
                .put("customerId", customerServerId)
                .put("amountMga", 1000)
                .put("paymentMethod", "CASH")
                .put("note", "Bootstrap mapping test")
                .put("idempotencyKey", paymentKey)
                .put("actorPrincipalId", "principal-admin-01"))
        var bootstrapCalled = false
        val push = object : WorkerV1PushGateway {
            override suspend fun push(
                url: String, operations: List<PendingSyncOperationEntity>
            ) = error("No pending mutations expected")
        }
        val read = object : WorkerV1ReadGateway {
            override suspend fun pull(
                baseUrl: String, afterCursor: Long, limit: Int, storeId: String?,
                throughCursor: Long?
            ) = WorkerV1ReadGateway.PullPage(
                events = listOf(paymentEvent), nextCursor = 1L, highWatermark = 1L,
                hasMore = false, raw = JSONObject()
            )

            override suspend fun bootstrap(
                baseUrl: String, storeId: String?
            ): WorkerV1ReadGateway.BootstrapSnapshot {
                bootstrapCalled = true
                return WorkerV1ReadGateway.BootstrapSnapshot(
                    products = emptyList(), customers = listOf(customer), stocks = emptyList(),
                    cursor = 1L, storeIds = listOf("A1"),
                    raw = JSONObject().put("snapshot", snapshot)
                )
            }
        }
        val coordinator = WorkerV1SyncCoordinator(
            context = ApplicationProvider.getApplicationContext(), database = db,
            configuredBaseUrl = "https://worker.example.test", pushTransport = push,
            readTransport = read
        )

        val result = coordinator.sync("https://worker.example.test", session())

        assertTrue("Bootstrap must run despite a LOCAL_CREATED product identity", bootstrapCalled)
        assertTrue(result is SyncPushResult.Success)
        val localCustomerId = db.remoteEntityIdentityDao()
            .getByServerId(RemoteEntityIdentityEntity.CUSTOMER, customerServerId)!!.localId
        assertEquals("Bootstrap customer", db.customerDao().getCustomerById(localCustomerId)!!.name)
        assertEquals(localCustomerId, db.debtPaymentDao().getPaymentById(paymentId)!!.customerId)
        assertTrue(db.syncCursorDao().getCursor()!!.bootstrapCompleted)
        assertEquals(1L, db.syncCursorDao().getCursor()!!.lastCursor)
    }

    @Test fun imported_global_identities_can_create_missing_store_scoped_rows_at_version_zero() = runBlocking {
        db.syncCursorDao().saveCursor(SyncCursorEntity(lastCursor = 0L, bootstrapCompleted = true))
        val productServerId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc"
        val customerServerId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd"
        val productLocalId = db.productDao().insertProduct(
            ProductEntity(code = "IMPORTED-1", name = "Imported product", category = "Test",
                purchasePrice = 100.0, sellingPrice = 200.0)
        )
        val customerLocalId = db.customerDao().insertCustomer(
            com.example.data.local.entity.CustomerEntity(name = "Imported customer",
                phone = "", address = "", creditLimit = 0.0)
        )
        db.remoteEntityIdentityDao().insertIfAbsent(
            RemoteEntityIdentityEntity(RemoteEntityIdentityEntity.PRODUCT, productLocalId,
                productServerId, RemoteEntityIdentityEntity.SERVER_IMPORTED)
        )
        db.remoteEntityIdentityDao().insertIfAbsent(
            RemoteEntityIdentityEntity(RemoteEntityIdentityEntity.CUSTOMER, customerLocalId,
                customerServerId, RemoteEntityIdentityEntity.SERVER_IMPORTED)
        )
        val accountKey = UUID.randomUUID().toString()
        val stockKey = UUID.randomUUID().toString()
        val operations = listOf(
            PendingSyncOperationEntity(
                mutationId = UUID.randomUUID().toString(), entityType = "CUSTOMER_ACCOUNT",
                action = "UPSERT",
                payloadJson = JSONObject().put("entityId", customerServerId)
                    .put("storeId", "A2").put("creditLimitMga", 500).put("status", "ACTIVE").toString(),
                idempotencyKey = accountKey
            ),
            PendingSyncOperationEntity(
                mutationId = UUID.randomUUID().toString(), entityType = "STOCK",
                action = "SET",
                payloadJson = JSONObject().put("productId", productServerId)
                    .put("storeId", "A2").put("quantity", 8).toString(),
                idempotencyKey = stockKey
            )
        )
        operations.forEach { db.pendingSyncDao().insertOperation(it) }
        var sentVersions: Map<String, Long> = emptyMap()
        var pushCalled = false
        val push = object : WorkerV1PushGateway {
            override suspend fun pushWithVersions(
                url: String, operations: List<PendingSyncOperationEntity>,
                expectedVersions: Map<String, Long>
            ): WorkerV1PushGateway.Outcome {
                pushCalled = true
                sentVersions = expectedVersions
                return WorkerV1PushGateway.Outcome(
                    appliedKeys = operations.map { it.idempotencyKey }.toSet(),
                    rejected = emptyMap(), nextCursor = 0L,
                    appliedVersions = mapOf(accountKey to 1L, stockKey to 1L)
                )
            }
            override suspend fun push(
                url: String, operations: List<PendingSyncOperationEntity>
            ) = error("Expected version-aware push")
        }
        val read = object : WorkerV1ReadGateway {
            override suspend fun pull(
                baseUrl: String, afterCursor: Long, limit: Int, storeId: String?, throughCursor: Long?
            ) = WorkerV1ReadGateway.PullPage(
                events = emptyList(), nextCursor = afterCursor, highWatermark = afterCursor,
                hasMore = false, raw = JSONObject()
            )
            override suspend fun bootstrap(baseUrl: String, storeId: String?) =
                error("Unexpected bootstrap")
        }
        val coordinator = WorkerV1SyncCoordinator(
            context = ApplicationProvider.getApplicationContext(), database = db,
            configuredBaseUrl = "https://worker.example.test", pushTransport = push, readTransport = read
        )

        val result = coordinator.sync("https://worker.example.test", session(setOf("A1", "A2")))

        assertTrue("Expected push to run for new scoped rows", pushCalled)
        assertEquals(0L, sentVersions[accountKey])
        assertEquals(0L, sentVersions[stockKey])
        assertTrue(result is SyncPushResult.Success)
    }

    @Test fun existing_store_scoped_rows_without_server_versions_fail_closed() = runBlocking {
        db.syncCursorDao().saveCursor(SyncCursorEntity(lastCursor = 0L, bootstrapCompleted = true))
        val productServerId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee"
        val productLocalId = db.productDao().insertProduct(
            ProductEntity(code = "IMPORTED-2", name = "Imported product 2", category = "Test",
                purchasePrice = 100.0, sellingPrice = 200.0)
        )
        db.remoteEntityIdentityDao().insertIfAbsent(
            RemoteEntityIdentityEntity(RemoteEntityIdentityEntity.PRODUCT, productLocalId,
                productServerId, RemoteEntityIdentityEntity.SERVER_IMPORTED)
        )
        db.storeStockDao().insertOrUpdateStock(
            com.example.data.local.entity.StoreStockEntity("A2", productLocalId, 3)
        )
        val key = UUID.randomUUID().toString()
        db.pendingSyncDao().insertOperation(PendingSyncOperationEntity(
            mutationId = UUID.randomUUID().toString(), entityType = "STOCK", action = "SET",
            payloadJson = JSONObject().put("productId", productServerId)
                .put("storeId", "A2").put("quantity", 4).toString(),
            idempotencyKey = key
        ))
        var pushCalled = false
        val push = object : WorkerV1PushGateway {
            override suspend fun pushWithVersions(
                url: String, operations: List<PendingSyncOperationEntity>,
                expectedVersions: Map<String, Long>
            ): WorkerV1PushGateway.Outcome {
                pushCalled = true
                return WorkerV1PushGateway.Outcome(operations.map { it.idempotencyKey }.toSet(),
                    emptyMap(), 0L)
            }
            override suspend fun push(url: String, operations: List<PendingSyncOperationEntity>) =
                error("Expected version-aware push")
        }
        val read = object : WorkerV1ReadGateway {
            override suspend fun pull(
                baseUrl: String, afterCursor: Long, limit: Int, storeId: String?, throughCursor: Long?
            ) = WorkerV1ReadGateway.PullPage(emptyList(), afterCursor, afterCursor, false, JSONObject())
            override suspend fun bootstrap(baseUrl: String, storeId: String?) =
                error("Unexpected bootstrap")
        }
        val coordinator = WorkerV1SyncCoordinator(
            context = ApplicationProvider.getApplicationContext(), database = db,
            configuredBaseUrl = "https://worker.example.test", pushTransport = push, readTransport = read
        )

        val result = coordinator.sync("https://worker.example.test", session(setOf("A1", "A2")))

        assertTrue("Existing scoped row with missing version must not be pushed", !pushCalled)
        assertTrue(result is SyncPushResult.PartialError)
        assertEquals("FAILED", db.pendingSyncDao().getPendingOperationsSnapshot().single().status)
    }

    @Test fun local_created_entities_can_push_their_preexisting_local_store_rows_at_version_zero() = runBlocking {
        db.syncCursorDao().saveCursor(SyncCursorEntity(lastCursor = 0L, bootstrapCompleted = true))
        val productServerId = "12121212-1212-4121-8121-121212121212"
        val customerServerId = "13131313-1313-4131-8131-131313131313"
        val productLocalId = db.productDao().insertProduct(
            ProductEntity(code = "LOCAL-STORE-P", name = "Local scoped product", category = "Test",
                purchasePrice = 100.0, sellingPrice = 200.0)
        )
        val customerLocalId = db.customerDao().insertCustomer(
            com.example.data.local.entity.CustomerEntity(name = "Local scoped customer",
                phone = "", address = "", creditLimit = 0.0)
        )
        db.remoteEntityIdentityDao().insertIfAbsent(
            RemoteEntityIdentityEntity(RemoteEntityIdentityEntity.PRODUCT, productLocalId,
                productServerId, RemoteEntityIdentityEntity.LOCAL_CREATED)
        )
        db.remoteEntityIdentityDao().insertIfAbsent(
            RemoteEntityIdentityEntity(RemoteEntityIdentityEntity.CUSTOMER, customerLocalId,
                customerServerId, RemoteEntityIdentityEntity.LOCAL_CREATED)
        )
        db.storeStockDao().insertOrUpdateStock(
            com.example.data.local.entity.StoreStockEntity("A2", productLocalId, 5)
        )
        db.customerDao().upsertCustomerStoreAccount(
            com.example.data.local.entity.CustomerStoreAccountEntity(customerLocalId, "A2", 900L)
        )
        val accountKey = UUID.randomUUID().toString()
        val stockKey = UUID.randomUUID().toString()
        val operations = listOf(
            PendingSyncOperationEntity(
                mutationId = UUID.randomUUID().toString(), entityType = "CUSTOMER_ACCOUNT",
                action = "UPSERT",
                payloadJson = JSONObject().put("entityId", customerServerId)
                    .put("storeId", "A2").put("creditLimitMga", 900).toString(),
                idempotencyKey = accountKey
            ),
            PendingSyncOperationEntity(
                mutationId = UUID.randomUUID().toString(), entityType = "STOCK", action = "SET",
                payloadJson = JSONObject().put("productId", productServerId)
                    .put("storeId", "A2").put("quantity", 5).toString(),
                idempotencyKey = stockKey
            )
        )
        operations.forEach { db.pendingSyncDao().insertOperation(it) }
        var versions: Map<String, Long> = emptyMap()
        val push = object : WorkerV1PushGateway {
            override suspend fun pushWithVersions(
                url: String, operations: List<PendingSyncOperationEntity>,
                expectedVersions: Map<String, Long>
            ): WorkerV1PushGateway.Outcome {
                versions = expectedVersions
                return WorkerV1PushGateway.Outcome(
                    operations.map { it.idempotencyKey }.toSet(), emptyMap(), 0L,
                    mapOf(accountKey to 1L, stockKey to 1L)
                )
            }
            override suspend fun push(url: String, operations: List<PendingSyncOperationEntity>) =
                error("Expected version-aware push")
        }
        val read = object : WorkerV1ReadGateway {
            override suspend fun pull(
                baseUrl: String, afterCursor: Long, limit: Int, storeId: String?, throughCursor: Long?
            ) = WorkerV1ReadGateway.PullPage(emptyList(), afterCursor, afterCursor, false, JSONObject())
            override suspend fun bootstrap(baseUrl: String, storeId: String?) =
                error("Unexpected bootstrap")
        }
        val coordinator = WorkerV1SyncCoordinator(
            context = ApplicationProvider.getApplicationContext(), database = db,
            configuredBaseUrl = "https://worker.example.test", pushTransport = push, readTransport = read
        )

        val result = coordinator.sync("https://worker.example.test", session(setOf("A1", "A2")))

        assertEquals(0L, versions[accountKey])
        assertEquals(0L, versions[stockKey])
        assertTrue(result is SyncPushResult.Success)
        assertEquals(1L, db.remoteEntityServerVersionDao().get("CUSTOMER_ACCOUNT", customerServerId, "A2")!!.serverVersion)
        assertEquals(1L, db.remoteEntityServerVersionDao().get("STOCK", productServerId, "A2")!!.serverVersion)
    }


    @Test fun push_uses_server_versions_for_product_customer_customer_account_and_stock() = runBlocking {
        db.syncCursorDao().saveCursor(SyncCursorEntity(lastCursor = 0L, bootstrapCompleted = true))
        val productServerId = "12121212-1212-4121-8121-121212121212"
        val customerServerId = "34343434-3434-4434-8434-343434343434"
        val productLocalId = db.productDao().insertProduct(
            ProductEntity(code = "VERSION-P", name = "Versioned product", category = "Test",
                purchasePrice = 100.0, sellingPrice = 200.0)
        )
        val customerLocalId = db.customerDao().insertCustomer(
            com.example.data.local.entity.CustomerEntity(
                name = "Versioned customer", phone = "", address = "", creditLimit = 500.0
            )
        )
        db.remoteEntityIdentityDao().insertIfAbsent(
            RemoteEntityIdentityEntity(RemoteEntityIdentityEntity.PRODUCT, productLocalId,
                productServerId, RemoteEntityIdentityEntity.SERVER_IMPORTED)
        )
        db.remoteEntityIdentityDao().insertIfAbsent(
            RemoteEntityIdentityEntity(RemoteEntityIdentityEntity.CUSTOMER, customerLocalId,
                customerServerId, RemoteEntityIdentityEntity.SERVER_IMPORTED)
        )
        db.remoteEntityServerVersionDao().put(RemoteEntityServerVersionEntity("PRODUCT", productServerId, "", 11L))
        db.remoteEntityServerVersionDao().put(RemoteEntityServerVersionEntity("CUSTOMER", customerServerId, "", 12L))
        db.remoteEntityServerVersionDao().put(RemoteEntityServerVersionEntity("CUSTOMER_ACCOUNT", customerServerId, "A2", 13L))
        db.remoteEntityServerVersionDao().put(RemoteEntityServerVersionEntity("STOCK", productServerId, "A2", 14L))

        val operations = listOf(
            PendingSyncOperationEntity(
                mutationId = UUID.randomUUID().toString(), entityType = "PRODUCT", action = "UPSERT",
                payloadJson = JSONObject().put("productId", productServerId).put("code", "VERSION-P")
                    .put("name", "Versioned product").put("category", "Test")
                    .put("purchasePriceMga", 100).put("sellingPriceMga", 200).put("isActive", true).toString(),
                idempotencyKey = UUID.randomUUID().toString()
            ),
            PendingSyncOperationEntity(
                mutationId = UUID.randomUUID().toString(), entityType = "CUSTOMER", action = "UPSERT",
                payloadJson = JSONObject().put("entityId", customerServerId)
                    .put("displayName", "Versioned customer").put("phone", "").put("address", "").toString(),
                idempotencyKey = UUID.randomUUID().toString()
            ),
            PendingSyncOperationEntity(
                mutationId = UUID.randomUUID().toString(), entityType = "CUSTOMER_ACCOUNT", action = "UPSERT",
                payloadJson = JSONObject().put("entityId", customerServerId).put("storeId", "A2")
                    .put("creditLimitMga", 700).put("status", "ACTIVE").toString(),
                idempotencyKey = UUID.randomUUID().toString()
            ),
            PendingSyncOperationEntity(
                mutationId = UUID.randomUUID().toString(), entityType = "STOCK", action = "SET",
                payloadJson = JSONObject().put("productId", productServerId)
                    .put("storeId", "A2").put("quantity", 9).toString(),
                idempotencyKey = UUID.randomUUID().toString()
            )
        )
        operations.forEach { db.pendingSyncDao().insertOperation(it) }
        var versionsSent: Map<String, Long> = emptyMap()
        val push = object : WorkerV1PushGateway {
            override suspend fun pushWithVersions(
                url: String, operations: List<PendingSyncOperationEntity>,
                expectedVersions: Map<String, Long>
            ): WorkerV1PushGateway.Outcome {
                versionsSent = expectedVersions
                return WorkerV1PushGateway.Outcome(
                    appliedKeys = operations.map { it.idempotencyKey }.toSet(),
                    rejected = emptyMap(), nextCursor = 0L,
                    appliedVersions = operations.associate { it.idempotencyKey to (expectedVersions[it.idempotencyKey]!! + 1L) }
                )
            }
            override suspend fun push(
                url: String, operations: List<PendingSyncOperationEntity>
            ): WorkerV1PushGateway.Outcome = error("Expected version-aware Push")
        }
        val read = object : WorkerV1ReadGateway {
            override suspend fun pull(
                baseUrl: String, afterCursor: Long, limit: Int, storeId: String?, throughCursor: Long?
            ) = WorkerV1ReadGateway.PullPage(
                events = emptyList(), nextCursor = afterCursor, highWatermark = afterCursor,
                hasMore = false, raw = JSONObject()
            )
            override suspend fun bootstrap(baseUrl: String, storeId: String?) =
                error("Unexpected bootstrap")
        }
        val coordinator = WorkerV1SyncCoordinator(
            context = ApplicationProvider.getApplicationContext(), database = db,
            configuredBaseUrl = "https://worker.example.test", pushTransport = push, readTransport = read
        )

        val result = coordinator.sync("https://worker.example.test", session(setOf("A1", "A2")))

        assertTrue("Expected successful version-aware Push", result is SyncPushResult.Success)
        assertEquals(11L, versionsSent[operations[0].idempotencyKey])
        assertEquals(12L, versionsSent[operations[1].idempotencyKey])
        assertEquals(13L, versionsSent[operations[2].idempotencyKey])
        assertEquals(14L, versionsSent[operations[3].idempotencyKey])
        // The fake Worker ACK returns expectedVersion + 1 for every accepted mutation.
        assertEquals(12L, db.remoteEntityServerVersionDao().get("PRODUCT", productServerId, "")!!.serverVersion)
        assertEquals(13L, db.remoteEntityServerVersionDao().get("CUSTOMER", customerServerId, "")!!.serverVersion)
        assertEquals(14L, db.remoteEntityServerVersionDao().get("CUSTOMER_ACCOUNT", customerServerId, "A2")!!.serverVersion)
        assertEquals(15L, db.remoteEntityServerVersionDao().get("STOCK", productServerId, "A2")!!.serverVersion)
    }


    @Test fun server_rejection_keeps_outbox_failed_and_does_not_acknowledge_it() = runBlocking {
        db.syncCursorDao().saveCursor(SyncCursorEntity(lastCursor = 0L))
        // A non-empty identity map means this is an established device, not first-contact bootstrap.
        // Pending outbox mutations are intentionally blocked until bootstrap completes.
        seedPullIdentity()
        val mutationId = UUID.randomUUID().toString()
        val idempotencyKey = UUID.randomUUID().toString()
        val rejectedMutationId = UUID.randomUUID().toString()
        val rejectedIdempotencyKey = UUID.randomUUID().toString()
        db.pendingSyncDao().insertOperation(
            PendingSyncOperationEntity(
                mutationId = mutationId,
                entityType = "SALE",
                action = "CREATE",
                payloadJson = "{}",
                idempotencyKey = idempotencyKey
            )
        )
        db.pendingSyncDao().insertOperation(
            PendingSyncOperationEntity(
                mutationId = rejectedMutationId,
                entityType = "DEBT_PAYMENT",
                action = "CREATE",
                payloadJson = """{"paymentId":"payment-rejected"}""",
                idempotencyKey = rejectedIdempotencyKey
            )
        )
        var pushCalls = 0
        val push = object : WorkerV1PushGateway {
            override suspend fun pushWithVersions(
                url: String,
                operations: List<PendingSyncOperationEntity>,
                expectedVersions: Map<String, Long>
            ): WorkerV1PushGateway.Outcome {
                pushCalls++
                return WorkerV1PushGateway.Outcome(
                    appliedKeys = emptySet(),
                    rejected = mapOf(
                        idempotencyKey to "VERSION_CONFLICT",
                        rejectedIdempotencyKey to "VALIDATION_REJECTED"
                    ),
                    nextCursor = 0L
                )
            }
            override suspend fun push(
                url: String,
                operations: List<PendingSyncOperationEntity>
            ) = error("Expected protocol-v1 version-aware push")
        }
        val read = object : WorkerV1ReadGateway {
            override suspend fun pull(
                baseUrl: String,
                afterCursor: Long,
                limit: Int,
                storeId: String?,
                throughCursor: Long?
            ) = WorkerV1ReadGateway.PullPage(
                events = emptyList(),
                nextCursor = afterCursor,
                highWatermark = afterCursor,
                hasMore = false,
                raw = JSONObject()
            )
            override suspend fun bootstrap(baseUrl: String, storeId: String?) =
                error("Unexpected bootstrap")
        }
        val coordinator = WorkerV1SyncCoordinator(
            context = ApplicationProvider.getApplicationContext(),
            database = db,
            configuredBaseUrl = "https://worker.example.test",
            pushTransport = push,
            readTransport = read
        )

        val result = coordinator.sync("https://worker.example.test", session())

        assertTrue("A server rejection must produce a partial sync result", result is SyncPushResult.PartialError)
        val operations = db.pendingSyncDao().getPendingOperationsSnapshot().associateBy { it.mutationId }
        val conflictOperation = operations[mutationId]!!
        val rejectedOperation = operations[rejectedMutationId]!!
        assertEquals("CONFLICT", conflictOperation.status)
        assertEquals(1, conflictOperation.retryCount)
        assertEquals("VERSION_CONFLICT", conflictOperation.lastError)
        assertEquals("REJECTED", rejectedOperation.status)
        assertEquals(1, rejectedOperation.retryCount)
        assertEquals("VALIDATION_REJECTED", rejectedOperation.lastError)
        val evidence = db.outboxReconciliationDao().getByOriginalMutationId(mutationId)
            ?: throw AssertionError("Quarantine evidence must be persisted with the outbox status")
        assertEquals(mutationId, evidence.originalMutationId)
        assertEquals("SALE", evidence.originalEntityType)
        assertEquals("CREATE", evidence.originalAction)
        assertEquals("{}", evidence.originalPayloadJson)
        assertEquals(idempotencyKey, evidence.originalIdempotencyKey)
        assertEquals("CONFLICT", evidence.originalStatus)
        assertEquals("VERSION_CONFLICT", evidence.originalLastError)
        assertEquals("usr_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", evidence.openedByUserId)
        assertEquals("ADMIN", evidence.openedByRole)
        assertEquals("OPEN", evidence.state)
        val rejectedEvidence = db.outboxReconciliationDao().getByOriginalMutationId(rejectedMutationId)
            ?: throw AssertionError("REJECTED mutation evidence must also be persisted")
        assertEquals("REJECTED", rejectedEvidence.originalStatus)
        assertEquals("VALIDATION_REJECTED", rejectedEvidence.originalLastError)
        assertEquals("payment-rejected", JSONObject(rejectedEvidence.originalPayloadJson).getString("paymentId"))
        assertEquals(2, db.outboxReconciliationDao().getOpenRecords().size)
        assertEquals(0L, db.syncCursorDao().getCursor()!!.lastCursor)

        // A later manual sync must not replay or duplicate deterministic conflict/rejection evidence.
        val secondResult = coordinator.sync("https://worker.example.test", session())
        assertTrue(secondResult is SyncPushResult.PartialError)
        assertEquals(1, pushCalls)
        assertEquals(2, db.outboxReconciliationDao().getOpenRecords().size)
        assertEquals(evidence.reconciliationId, db.outboxReconciliationDao()
            .getByOriginalMutationId(mutationId)!!.reconciliationId)
        assertEquals(rejectedEvidence.reconciliationId, db.outboxReconciliationDao()
            .getByOriginalMutationId(rejectedMutationId)!!.reconciliationId)
    }

    @Test fun quarantine_status_rolls_back_when_evidence_insert_fails() = runBlocking {
        db.syncCursorDao().saveCursor(SyncCursorEntity(lastCursor = 0L))
        seedPullIdentity()
        val mutationId = UUID.randomUUID().toString()
        val idempotencyKey = UUID.randomUUID().toString()
        db.pendingSyncDao().insertOperation(
            PendingSyncOperationEntity(
                mutationId = mutationId,
                entityType = "SALE",
                action = "CREATE",
                payloadJson = """{"saleId":"sale-rollback"}""",
                idempotencyKey = idempotencyKey
            )
        )
        db.openHelper.writableDatabase.execSQL(
            """
            CREATE TRIGGER reject_reconciliation_evidence
            BEFORE INSERT ON outbox_reconciliation_records
            BEGIN
                SELECT RAISE(ABORT, 'TEST_LEDGER_INSERT_FAILURE');
            END
            """.trimIndent()
        )
        val push = object : WorkerV1PushGateway {
            override suspend fun pushWithVersions(
                url: String,
                operations: List<PendingSyncOperationEntity>,
                expectedVersions: Map<String, Long>
            ) = WorkerV1PushGateway.Outcome(
                appliedKeys = emptySet(),
                rejected = mapOf(idempotencyKey to "VERSION_CONFLICT"),
                nextCursor = 0L
            )
            override suspend fun push(
                url: String,
                operations: List<PendingSyncOperationEntity>
            ) = error("Expected protocol-v1 version-aware push")
        }
        val read = object : WorkerV1ReadGateway {
            override suspend fun pull(
                baseUrl: String,
                afterCursor: Long,
                limit: Int,
                storeId: String?,
                throughCursor: Long?
            ) = WorkerV1ReadGateway.PullPage(
                events = emptyList(),
                nextCursor = afterCursor,
                highWatermark = afterCursor,
                hasMore = false,
                raw = JSONObject()
            )
            override suspend fun bootstrap(baseUrl: String, storeId: String?) =
                error("Unexpected bootstrap")
        }
        val coordinator = WorkerV1SyncCoordinator(
            context = ApplicationProvider.getApplicationContext(),
            database = db,
            configuredBaseUrl = "https://worker.example.test",
            pushTransport = push,
            readTransport = read
        )

        val result = coordinator.sync("https://worker.example.test", session())

        assertTrue(result is SyncPushResult.PartialError)
        val savedOperation = db.pendingSyncDao().getPendingOperationsSnapshot().single()
        assertEquals("FAILED", savedOperation.status)
        assertEquals(1, savedOperation.retryCount)
        assertNull(db.outboxReconciliationDao().getByOriginalMutationId(mutationId))
        assertTrue(db.outboxReconciliationDao().getOpenRecords().isEmpty())
    }

    @Test fun first_bootstrap_is_blocked_by_open_reconciliation_even_if_outbox_row_is_gone() = runBlocking {
        db.syncCursorDao().saveCursor(SyncCursorEntity(lastCursor = 0L))
        val mutationId = UUID.randomUUID().toString()
        db.outboxReconciliationDao().insert(
            OutboxReconciliationEntity(
                reconciliationId = UUID.randomUUID().toString(),
                originalMutationId = mutationId,
                originalEntityType = "SALE",
                originalAction = "CREATE",
                originalPayloadJson = """{"saleId":"quarantined-sale"}""",
                originalIdempotencyKey = UUID.randomUUID().toString(),
                originalStatus = "CONFLICT",
                originalLastError = "VERSION_CONFLICT",
                originalCreatedAt = 100L,
                openedByUserId = session().id,
                openedByRole = session().role.name,
                openedReason = "VERSION_CONFLICT",
                openedAt = 200L
            )
        )
        // Simulate a missing/purged outbox row: the immutable ledger remains authoritative.
        db.pendingSyncDao().deleteOperation(mutationId)
        var bootstrapCalled = false
        val push = object : WorkerV1PushGateway {
            override suspend fun push(url: String, operations: List<PendingSyncOperationEntity>) =
                error("No push should occur during blocked bootstrap")
        }
        val read = object : WorkerV1ReadGateway {
            override suspend fun pull(
                baseUrl: String,
                afterCursor: Long,
                limit: Int,
                storeId: String?,
                throughCursor: Long?
            ): WorkerV1ReadGateway.PullPage = error("Pull must not run after blocked bootstrap")

            override suspend fun bootstrap(
                baseUrl: String,
                storeId: String?
            ): WorkerV1ReadGateway.BootstrapSnapshot {
                bootstrapCalled = true
                error("Bootstrap must be blocked by the unresolved ledger")
            }
        }
        val coordinator = WorkerV1SyncCoordinator(
            context = ApplicationProvider.getApplicationContext(),
            database = db,
            configuredBaseUrl = "https://worker.example.test",
            pushTransport = push,
            readTransport = read
        )

        val result = coordinator.sync("https://worker.example.test", session())

        assertTrue(result is SyncPushResult.PartialError)
        assertEquals(false, bootstrapCalled)
        assertEquals(1, db.outboxReconciliationDao().getOpenRecords().size)
        assertEquals(0, db.remoteEntityIdentityDao().countAll())
    }

    @Test fun admin_readback_uses_the_open_ledger_idempotency_key_and_verifies_original_identity() = runBlocking {
        db.syncCursorDao().saveCursor(SyncCursorEntity(lastCursor = 0L))
        val mutationId = UUID.randomUUID().toString()
        val idempotencyKey = UUID.randomUUID().toString()
        db.outboxReconciliationDao().insert(
            OutboxReconciliationEntity(
                reconciliationId = UUID.randomUUID().toString(),
                originalMutationId = mutationId,
                originalEntityType = "SALE",
                originalAction = "CREATE",
                originalPayloadJson = """{"saleId":"local-sale"}""",
                originalIdempotencyKey = idempotencyKey,
                originalStatus = "CONFLICT",
                originalLastError = "VERSION_CONFLICT",
                originalCreatedAt = 100L,
                openedByUserId = session().id,
                openedByRole = "ADMIN",
                openedReason = "VERSION_CONFLICT",
                openedAt = 200L
            )
        )
        var requestedKey: String? = null
        val push = object : WorkerV1PushGateway {
            override suspend fun push(url: String, operations: List<PendingSyncOperationEntity>) =
                error("Readback must not push mutations")
        }
        val read = object : WorkerV1ReadGateway {
            override suspend fun pull(
                baseUrl: String, afterCursor: Long, limit: Int, storeId: String?, throughCursor: Long?
            ) = error("Readback must not pull events")
            override suspend fun bootstrap(baseUrl: String, storeId: String?) =
                error("Readback must not bootstrap")
            override suspend fun readMutation(
                baseUrl: String,
                idempotencyKey: String
            ): WorkerMutationReadback {
                requestedKey = idempotencyKey
                return WorkerMutationReadback(
                    idempotencyKey = idempotencyKey,
                    entityType = "SALE",
                    action = "CREATE",
                    status = "CONFLICT",
                    error = "VERSION_CONFLICT",
                    entityId = "sale-server-1",
                    version = null,
                    serverCursor = 1043L,
                    serverVersion = null,
                    sourceVersion = null,
                    destinationVersion = null,
                    createdAt = 1796745600L
                )
            }
        }
        val coordinator = WorkerV1SyncCoordinator(
            context = ApplicationProvider.getApplicationContext(),
            database = db,
            configuredBaseUrl = "https://worker.example.test",
            pushTransport = push,
            readTransport = read
        )

        val result = coordinator.readbackQuarantinedMutation(
            "https://worker.example.test",
            mutationId,
            session()
        )

        assertEquals(idempotencyKey, requestedKey)
        assertEquals("CONFLICT", result.status)
        assertEquals("VERSION_CONFLICT", result.error)
        assertEquals("sale-server-1", result.entityId)
        assertEquals(1043L, result.serverCursor)
        assertEquals("OPEN", db.outboxReconciliationDao()
            .getByOriginalMutationId(mutationId)!!.state)
    }

    @Test fun non_admin_cannot_readback_quarantine_records() = runBlocking {
        var readbackCalled = false
        val push = object : WorkerV1PushGateway {
            override suspend fun push(url: String, operations: List<PendingSyncOperationEntity>) =
                error("No push expected")
        }
        val read = object : WorkerV1ReadGateway {
            override suspend fun pull(
                baseUrl: String, afterCursor: Long, limit: Int, storeId: String?, throughCursor: Long?
            ) = error("No pull expected")
            override suspend fun bootstrap(baseUrl: String, storeId: String?) =
                error("No bootstrap expected")
            override suspend fun readMutation(
                baseUrl: String,
                idempotencyKey: String
            ): WorkerMutationReadback {
                readbackCalled = true
                error("Non-admin readback must be denied before network access")
            }
        }
        val coordinator = WorkerV1SyncCoordinator(
            context = ApplicationProvider.getApplicationContext(),
            database = db,
            configuredBaseUrl = "https://worker.example.test",
            pushTransport = push,
            readTransport = read
        )

        try {
            coordinator.readbackQuarantinedMutation(
                "https://worker.example.test",
                UUID.randomUUID().toString(),
                session().copy(role = UserRole.GERANT)
            )
            throw AssertionError("Expected ADMIN authorization failure")
        } catch (expected: IllegalArgumentException) {
            assertEquals("RECONCILIATION_ADMIN_REQUIRED", expected.message)
        }
        assertEquals(false, readbackCalled)
    }

    @Test fun admin_readback_surfaces_server_outcome_mismatch_without_resolving_ledger() = runBlocking {
        val mutationId = UUID.randomUUID().toString()
        val idempotencyKey = UUID.randomUUID().toString()
        db.outboxReconciliationDao().insert(
            OutboxReconciliationEntity(
                reconciliationId = UUID.randomUUID().toString(),
                originalMutationId = mutationId,
                originalEntityType = "SALE",
                originalAction = "CREATE",
                originalPayloadJson = """{"saleId":"local-sale"}""",
                originalIdempotencyKey = idempotencyKey,
                originalStatus = "CONFLICT",
                originalLastError = "VERSION_CONFLICT",
                originalCreatedAt = 100L,
                openedByUserId = session().id,
                openedByRole = "ADMIN",
                openedReason = "VERSION_CONFLICT",
                openedAt = 200L
            )
        )
        val push = object : WorkerV1PushGateway {
            override suspend fun push(url: String, operations: List<PendingSyncOperationEntity>) =
                error("Readback must not push")
        }
        val read = object : WorkerV1ReadGateway {
            override suspend fun pull(
                baseUrl: String, afterCursor: Long, limit: Int, storeId: String?, throughCursor: Long?
            ) = error("Readback must not pull")
            override suspend fun bootstrap(baseUrl: String, storeId: String?) =
                error("Readback must not bootstrap")
            override suspend fun readMutation(
                baseUrl: String,
                idempotencyKey: String
            ): WorkerMutationReadback = WorkerMutationReadback(
                idempotencyKey = idempotencyKey,
                entityType = "SALE",
                action = "CREATE",
                status = "APPLIED",
                error = null,
                entityId = "sale-server-1",
                version = null,
                serverCursor = 1043L,
                serverVersion = null,
                sourceVersion = null,
                destinationVersion = null,
                createdAt = 1796745600L
            )
        }
        val coordinator = WorkerV1SyncCoordinator(
            context = ApplicationProvider.getApplicationContext(),
            database = db,
            configuredBaseUrl = "https://worker.example.test",
            pushTransport = push,
            readTransport = read
        )

        val result = coordinator.readbackQuarantinedMutation(
            "https://worker.example.test", mutationId, session()
        )

        assertEquals("APPLIED", result.status)
        assertEquals("sale-server-1", result.entityId)
        assertEquals("OPEN", db.outboxReconciliationDao()
            .getByOriginalMutationId(mutationId)!!.state)
    }
}
