package com.example

import android.content.Context
import androidx.room.Room
import androidx.test.core.app.ApplicationProvider
import com.example.data.local.FanevaDatabase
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

    private fun bootstrap(vendor: Boolean = false) = runBlocking {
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
        applier.applyBootstrap(snapshot, 5L, listOf("A1"), setOf("A1"), vendor)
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
            .put("cursor", 6).put("storeId", "A1").put("entityType", "SALE")
            .put("entityId", UUID.randomUUID().toString()).put("payload", JSONObject())
        assertThrows(IllegalStateException::class.java) {
            runBlocking { applier.applyPullPage(listOf(event), 5, 6, 6, setOf("A1"), false) }
        }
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
}
