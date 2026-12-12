package com.example

import android.content.Context
import androidx.room.Room
import androidx.test.core.app.ApplicationProvider
import com.example.data.local.FanevaDatabase
import com.example.data.local.entity.CustomerEntity
import com.example.data.local.entity.CustomerStoreAccountEntity
import com.example.data.local.entity.RemoteEntityIdentityEntity
import com.example.data.local.entity.PendingSyncOperationEntity
import com.example.data.repository.WorkerV1RoomApplier
import kotlinx.coroutines.runBlocking
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.util.UUID

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [36])
class WorkerV1RoomApplierTest {
    private lateinit var db: FanevaDatabase
    private lateinit var applier: WorkerV1RoomApplier
    private val productId = UUID.fromString("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa").toString()

    @Before fun setup() {
        val context = ApplicationProvider.getApplicationContext<Context>()
        db = Room.inMemoryDatabaseBuilder(context, FanevaDatabase::class.java)
            .allowMainThreadQueries().build()
        applier = WorkerV1RoomApplier(db)
    }

    @After fun close() = db.close()

    private fun bootstrap(vendor: Boolean = false, cursor: Long = 5L) = runBlocking {
        val product = JSONObject()
            .put("product_id", productId)
            .put("product_code", "SYNC-001")
            .put("name", "Produit serveur")
            .put("category", "Test")
            .put("selling_price_mga", 1200)
            .put("is_active", 1)
            .put("version", 3)
            .put("updated_at", 1800000000)
        if (!vendor) product.put("purchase_price_mga", 700)
        val snapshot = JSONObject()
            .put("products", JSONArray().put(product))
            .put("customers", JSONArray())
            .put("stocks", JSONArray().put(JSONObject()
                .put("store_id", "A1").put("product_id", productId)
                .put("quantity", 8).put("version", 2).put("updated_at", 1800000000)))
        applier.applyBootstrap(snapshot, cursor, listOf("A1"), setOf("A1"), vendor)
    }

    @Test fun bootstrap_keeps_event_cursor_open_for_historical_pull_replay() = runBlocking {
        bootstrap(cursor = 0L)
        assertEquals(0L, db.syncCursorDao().getCursor()!!.lastCursor)

        applier.applyPullPage(
            events = emptyList(),
            afterCursor = 0L,
            nextCursor = 5L,
            highWatermark = 5L,
            authorizedStoreIds = setOf("A1"),
            vendor = false
        )
        assertEquals(5L, db.syncCursorDao().getCursor()!!.lastCursor)
    }

    @Test fun bootstrap_imports_server_uuid_version_stock_and_cursor_atomically() = runBlocking {
        bootstrap()
        val product = db.productDao().getProductByCode("SYNC-001")!!
        val mapping = db.remoteEntityIdentityDao().getByLocalId("PRODUCT", product.id)!!
        assertEquals(productId, mapping.serverId)
        assertEquals(3L, db.remoteEntityServerVersionDao().get("PRODUCT", productId, "")!!.serverVersion)
        assertEquals(8, db.storeStockDao().getStock(product.id, "A1")!!.quantity)
        assertEquals(5L, db.syncCursorDao().getCursor()!!.lastCursor)
    }

    @Test fun bootstrap_ignores_already_acknowledged_outbox_history() = runBlocking {
        db.pendingSyncDao().insertOperation(
            PendingSyncOperationEntity(
                mutationId = UUID.randomUUID().toString(),
                entityType = "PRODUCT",
                action = "UPSERT",
                payloadJson = "{}",
                idempotencyKey = UUID.randomUUID().toString(),
                status = "SYNCED"
            )
        )
        bootstrap()
        assertEquals(5L, db.syncCursorDao().getCursor()!!.lastCursor)
    }

    @Test fun vendor_bootstrap_never_persists_purchase_price() = runBlocking {
        bootstrap(vendor = true)
        val product = db.productDao().getProductByCode("SYNC-001")!!
        assertEquals(0.0, product.purchasePrice, 0.0)
    }

    @Test fun out_of_scope_store_event_rolls_back_and_keeps_cursor() = runBlocking {
        bootstrap()
        val event = JSONObject()
            .put("cursor", 6).put("storeId", "A2").put("entityType", "PRODUCT")
            .put("entityId", productId).put("payload", JSONObject())
        assertThrows(IllegalArgumentException::class.java) {
            runBlocking { applier.applyPullPage(listOf(event), 5, 6, 6, setOf("A1"), false) }
        }
        assertEquals(5L, db.syncCursorDao().getCursor()!!.lastCursor)
    }

    @Test fun unsupported_event_rolls_back_and_does_not_advance_cursor() = runBlocking {
        bootstrap()
        val event = JSONObject()
            .put("cursor", 6).put("storeId", "A1").put("entityType", "UNKNOWN_EVENT")
            .put("entityId", UUID.randomUUID().toString()).put("payload", JSONObject())
        assertThrows(IllegalStateException::class.java) {
            runBlocking { applier.applyPullPage(listOf(event), 5, 6, 6, setOf("A1"), false) }
        }
        assertEquals(5L, db.syncCursorDao().getCursor()!!.lastCursor)
    }

    @Test fun pull_page_failure_rolls_back_prior_entity_version_and_cursor_writes() = runBlocking {
        bootstrap()
        val updatedBody = JSONObject().put("productCode", "SYNC-001")
            .put("name", "Updated before failure").put("category", "Test")
            .put("sellingPriceMga", 2400).put("purchasePriceMga", 700).put("isActive", true)
        val validProductEvent = JSONObject().put("cursor", 6).put("storeId", "A1")
            .put("entityType", "PRODUCT").put("entityId", productId)
            .put("payload", JSONObject().put("entityId", productId).put("version", 4)
                .put("payload", updatedBody))
        val invalidEvent = JSONObject().put("cursor", 7).put("storeId", "A1")
            .put("entityType", "UNKNOWN_EVENT").put("entityId", UUID.randomUUID().toString())
            .put("payload", JSONObject())

        assertThrows(IllegalStateException::class.java) {
            runBlocking {
                applier.applyPullPage(
                    listOf(validProductEvent, invalidEvent), 5, 7, 7, setOf("A1"), false
                )
            }
        }

        val product = db.productDao().getProductByCode("SYNC-001")!!
        assertEquals("Produit serveur", product.name)
        assertEquals(1200.0, product.sellingPrice, 0.0)
        assertEquals(3L, db.remoteEntityServerVersionDao()
            .get("PRODUCT", productId, "")!!.serverVersion)
        assertEquals(5L, db.syncCursorDao().getCursor()!!.lastCursor)
    }

    @Test fun pull_page_failure_rolls_back_stock_quantity_version_and_cursor() = runBlocking {
        bootstrap()
        val stockEvent = JSONObject().put("cursor", 6).put("storeId", "A1")
            .put("entityType", "STOCK").put("entityId", productId)
            .put("payload", JSONObject().put("version", 3)
                .put("payload", JSONObject().put("quantity", 3)))
        val invalidEvent = JSONObject().put("cursor", 7).put("storeId", "A1")
            .put("entityType", "UNKNOWN_EVENT").put("entityId", UUID.randomUUID().toString())
            .put("payload", JSONObject())

        assertThrows(IllegalStateException::class.java) {
            runBlocking {
                applier.applyPullPage(
                    listOf(stockEvent, invalidEvent), 5, 7, 7, setOf("A1"), false
                )
            }
        }

        val product = db.productDao().getProductByCode("SYNC-001")!!
        assertEquals(8, db.storeStockDao().getStock(product.id, "A1")!!.quantity)
        assertEquals(2L, db.remoteEntityServerVersionDao()
            .get("STOCK", productId, "A1")!!.serverVersion)
        assertEquals(5L, db.syncCursorDao().getCursor()!!.lastCursor)
    }

    @Test fun pull_page_failure_rolls_back_new_product_identity_mapping_and_version() = runBlocking {
        bootstrap()
        val newProductId = UUID.fromString("12121212-1212-4212-8212-121212121212").toString()
        val productBody = JSONObject().put("productCode", "SYNC-NEW-ROLLBACK")
            .put("name", "Temporary remote product").put("category", "Test")
            .put("purchasePriceMga", 500).put("sellingPriceMga", 900).put("isActive", true)
        val productEvent = JSONObject().put("cursor", 6).put("storeId", "A1")
            .put("entityType", "PRODUCT").put("entityId", newProductId)
            .put("payload", JSONObject().put("entityId", newProductId).put("version", 1)
                .put("payload", productBody))
        val invalidEvent = JSONObject().put("cursor", 7).put("storeId", "A1")
            .put("entityType", "UNKNOWN_EVENT").put("entityId", UUID.randomUUID().toString())
            .put("payload", JSONObject())

        assertThrows(IllegalStateException::class.java) {
            runBlocking {
                applier.applyPullPage(
                    listOf(productEvent, invalidEvent), 5, 7, 7, setOf("A1"), false
                )
            }
        }

        assertEquals(null, db.productDao().getProductByCode("SYNC-NEW-ROLLBACK"))
        assertEquals(null, db.remoteEntityIdentityDao()
            .getByServerId("PRODUCT", newProductId))
        assertEquals(null, db.remoteEntityServerVersionDao()
            .get("PRODUCT", newProductId, ""))
        assertEquals(5L, db.syncCursorDao().getCursor()!!.lastCursor)
    }

    @Test fun replayed_pull_page_is_rejected_by_cursor_guard() = runBlocking {
        bootstrap()
        val body = JSONObject().put("productCode", "SYNC-001")
            .put("name", "Produit serveur").put("category", "Test")
            .put("sellingPriceMga", 1300).put("purchasePriceMga", 700).put("isActive", true)
        val payload = JSONObject().put("entityId", productId).put("version", 4)
            .put("payload", body)
        val event = JSONObject().put("cursor", 6).put("storeId", "A1")
            .put("entityType", "PRODUCT").put("entityId", productId).put("payload", payload)
        applier.applyPullPage(listOf(event), 5, 6, 6, setOf("A1"), false)
        assertThrows(IllegalArgumentException::class.java) {
            runBlocking { applier.applyPullPage(listOf(event), 5, 6, 6, setOf("A1"), false) }
        }
        assertEquals(6L, db.syncCursorDao().getCursor()!!.lastCursor)
        assertEquals(1300.0, db.productDao().getProductByCode("SYNC-001")!!.sellingPrice, 0.0)
    }

    @Test fun vendor_sale_import_is_redacted_and_replay_is_idempotent() = runBlocking {
        bootstrap(vendor = true)
        val saleId = UUID.fromString("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb").toString()
        val key = UUID.fromString("cccccccc-cccc-4ccc-8ccc-cccccccccccc").toString()
        val actor = "principal-vendor-01"
        fun saleEvent(cursor: Long) = JSONObject()
            .put("cursor", cursor).put("createdAt", 1800000000)
            .put("storeId", "A1").put("entityType", "SALE").put("entityId", saleId)
            .put("payload", JSONObject()
                .put("saleId", saleId).put("saleNumber", "VNT-REMOTE-001")
                .put("storeId", "A1").put("actorPrincipalId", actor)
                .put("idempotencyKey", key).put("saleType", "CREDIT")
                .put("totalMga", 1200).put("paidMga", 500)
                .put("paymentMethod", "CASH")
                .put("lines", JSONArray().put(JSONObject()
                    .put("productId", productId).put("productCode", "SYNC-001")
                    .put("productName", "Produit serveur").put("quantity", 1)
                    .put("unitPriceMga", 1200).put("lineTotalMga", 1200)))
                .put("stockVersions", JSONArray().put(JSONObject()
                    .put("productId", productId).put("storeId", "A1")
                    .put("quantity", 7).put("version", 3))))
        applier.applyPullPage(listOf(saleEvent(6)), 5, 6, 6, setOf("A1"), true)
        val sale = db.saleDao().getSaleById(saleId)!!
        assertEquals(null, sale.customerId)
        assertEquals(null, sale.customerName)
        assertEquals(0.0, sale.remainingAmount, 0.0)
        assertEquals(actor, sale.sellerId)
        assertEquals(1, db.saleDao().getSaleItems(saleId).size)
        assertEquals(7, db.storeStockDao().getStock(
            db.productDao().getProductByCode("SYNC-001")!!.id, "A1"
        )!!.quantity)
        applier.applyPullPage(listOf(saleEvent(7)), 6, 7, 7, setOf("A1"), true)
        assertEquals(1, db.saleDao().getSaleItems(saleId).size)
        assertEquals(7L, db.syncCursorDao().getCursor()!!.lastCursor)
    }

    @Test fun transfer_source_and_destination_events_update_each_store_once() = runBlocking {
        bootstrap()
        val transferId = UUID.fromString("dddddddd-dddd-4ddd-8ddd-dddddddddddd").toString()
        val actor = "principal-admin-01"
        val product = db.productDao().getProductByCode("SYNC-001")!!
        val sourceEvent = JSONObject().put("cursor", 6).put("createdAt", 1800000000)
            .put("storeId", "A1").put("entityType", "TRANSFER").put("entityId", transferId)
            .put("payload", JSONObject().put("transferId", transferId)
                .put("productId", productId).put("fromStoreId", "A1").put("toStoreId", "A2")
                .put("quantity", 2).put("reason", "Réapprovisionnement")
                .put("actorPrincipalId", actor).put("fromQuantity", 6).put("fromVersion", 3))
        val destinationEvent = JSONObject().put("cursor", 7).put("createdAt", 1800000000)
            .put("storeId", "A2").put("entityType", "TRANSFER").put("entityId", transferId)
            .put("payload", JSONObject().put("transferId", transferId)
                .put("productId", productId).put("fromStoreId", "A1").put("toStoreId", "A2")
                .put("quantity", 2).put("reason", "Réapprovisionnement")
                .put("actorPrincipalId", actor).put("toQuantity", 2).put("toVersion", 1))
        applier.applyPullPage(listOf(sourceEvent), 5, 6, 7, setOf("A1"), false)
        applier.applyPullPage(listOf(destinationEvent), 6, 7, 7, setOf("A2"), false)
        assertEquals(6, db.storeStockDao().getStock(product.id, "A1")!!.quantity)
        assertEquals(2, db.storeStockDao().getStock(product.id, "A2")!!.quantity)
        assertEquals(transferId, db.stockMovementDao()
            .getMovementByReference(transferId, "TRANSFERT")!!.id)
    }

    @Test fun debt_payment_maps_customer_uuid_and_never_mutates_global_debt() = runBlocking {
        bootstrap()
        val customerServerId = UUID.fromString("eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee").toString()
        val paymentId = UUID.fromString("ffffffff-ffff-4fff-8fff-ffffffffffff").toString()
        val key = UUID.fromString("99999999-9999-4999-8999-999999999999").toString()
        val localCustomerId = db.customerDao().insertCustomer(
            CustomerEntity(name = "Client local", phone = "", address = "",
                creditLimit = 0.0, currentDebt = 123.0)
        )
        db.remoteEntityIdentityDao().insertIfAbsent(
            RemoteEntityIdentityEntity(RemoteEntityIdentityEntity.CUSTOMER, localCustomerId,
                customerServerId, RemoteEntityIdentityEntity.SERVER_IMPORTED)
        )
        db.customerDao().upsertCustomerStoreAccount(
            CustomerStoreAccountEntity(localCustomerId, "A1", 5000L)
        )
        val event = JSONObject().put("cursor", 6).put("createdAt", 1800000000)
            .put("storeId", "A1").put("entityType", "DEBT_PAYMENT").put("entityId", paymentId)
            .put("payload", JSONObject().put("paymentId", paymentId)
                .put("customerId", customerServerId).put("storeId", "A1")
                .put("amountMga", 1000).put("paymentMethod", "CASH").put("note", "Paiement")
                .put("idempotencyKey", key).put("actorPrincipalId", "principal-admin-01"))
        applier.applyPullPage(listOf(event), 5, 6, 6, setOf("A1"), false)
        val payment = db.debtPaymentDao().getPaymentById(paymentId)!!
        assertEquals(localCustomerId, payment.customerId)
        assertEquals(1000.0, payment.amountPaid, 0.0)
        assertEquals(123.0, db.customerDao().getCustomerById(localCustomerId)!!.currentDebt, 0.0)
        assertEquals(6L, db.syncCursorDao().getCursor()!!.lastCursor)
    }

    @Test fun vendor_cannot_apply_debt_payment_even_if_worker_filter_is_bypassed() = runBlocking {
        bootstrap()
        val event = JSONObject().put("cursor", 6).put("storeId", "A1")
            .put("entityType", "DEBT_PAYMENT")
            .put("entityId", UUID.randomUUID().toString()).put("payload", JSONObject())
        assertThrows(IllegalArgumentException::class.java) {
            runBlocking { applier.applyPullPage(listOf(event), 5, 6, 6, setOf("A1"), true) }
        }
        assertEquals(5L, db.syncCursorDao().getCursor()!!.lastCursor)
    }

    @Test fun historical_event_older_than_bootstrap_version_is_skipped_but_cursor_advances() = runBlocking {
        bootstrap(cursor = 0L)
        val oldBody = JSONObject().put("productCode", "SYNC-001")
            .put("name", "Stale historical name").put("category", "Old")
            .put("sellingPriceMga", 999).put("purchasePriceMga", 500).put("isActive", true)
        val oldEvent = JSONObject().put("cursor", 1).put("storeId", "A1")
            .put("entityType", "PRODUCT").put("entityId", productId)
            .put("payload", JSONObject().put("entityId", productId).put("version", 1)
                .put("payload", oldBody))
        applier.applyPullPage(
            events = listOf(oldEvent), afterCursor = 0L, nextCursor = 1L,
            highWatermark = 5L, authorizedStoreIds = setOf("A1"), vendor = false
        )
        val product = db.productDao().getProductByCode("SYNC-001")!!
        assertEquals("Produit serveur", product.name)
        assertEquals(1200.0, product.sellingPrice, 0.0)
        assertEquals(3L, db.remoteEntityServerVersionDao().get("PRODUCT", productId, "")!!.serverVersion)
        assertEquals(1L, db.syncCursorDao().getCursor()!!.lastCursor)
    }

}
