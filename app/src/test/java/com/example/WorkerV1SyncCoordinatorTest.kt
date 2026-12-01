package com.example

import android.content.Context
import androidx.room.Room
import androidx.test.core.app.ApplicationProvider
import com.example.data.local.FanevaDatabase
import com.example.data.local.entity.PendingSyncOperationEntity
import com.example.data.local.entity.ProductEntity
import com.example.data.local.entity.RemoteEntityIdentityEntity
import com.example.data.local.entity.RemoteEntityServerVersionEntity
import com.example.data.local.entity.SyncCursorEntity
import com.example.data.repository.WorkerV1SyncCoordinator
import com.example.data.repository.SyncPushResult
import com.example.data.security.WorkerV1PushGateway
import com.example.data.security.WorkerV1ReadGateway
import com.example.domain.model.UserRole
import com.example.domain.model.UserSession
import kotlinx.coroutines.runBlocking
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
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

    private fun session() = UserSession(
        id = "usr_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        name = "Admin",
        email = "admin",
        role = UserRole.ADMIN,
        defaultStoreId = "A1",
        allowedStoreIds = setOf("A1")
    )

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
        db.syncCursorDao().saveCursor(SyncCursorEntity(lastCursor = 5L))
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
                    nextCursor = 6L
                )
            }
            override suspend fun push(
                url: String,
                operations: List<PendingSyncOperationEntity>
            ) = WorkerV1PushGateway.Outcome(
                appliedKeys = operations.map { it.idempotencyKey }.toSet(),
                rejected = emptyMap(),
                nextCursor = 6L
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
        assertEquals(1, success.countSynced)
        assertEquals(7L, success.updatedCursor)
        assertEquals(5L, pullAfterCursor)
        assertEquals("SYNCED", db.pendingSyncDao().getPendingOperationsSnapshot().single().status)
        assertEquals(4, db.storeStockDao().getStock(productLocalId, "A1")!!.quantity)
        assertEquals(7L, db.syncCursorDao().getCursor()!!.lastCursor)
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
}
