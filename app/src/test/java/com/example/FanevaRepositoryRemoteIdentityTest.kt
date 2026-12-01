package com.example

import android.content.Context
import androidx.room.Room
import androidx.test.core.app.ApplicationProvider
import com.example.data.local.FanevaDatabase
import com.example.data.local.entity.RemoteEntityIdentityEntity
import com.example.data.local.entity.SaleEntity
import com.example.data.repository.FanevaRepository
import com.example.domain.model.CartItem
import com.example.domain.model.PaymentMethod
import com.example.domain.model.SaleType
import kotlinx.coroutines.runBlocking
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.util.UUID

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [36])
class FanevaRepositoryRemoteIdentityTest {
    private lateinit var database: FanevaDatabase
    private lateinit var repository: FanevaRepository

    @Before
    fun setup() {
        val context = ApplicationProvider.getApplicationContext<Context>()
        database = Room.inMemoryDatabaseBuilder(context, FanevaDatabase::class.java)
            .allowMainThreadQueries()
            .build()
        repository = FanevaRepository(database)
    }

    @After
    fun tearDown() {
        database.close()
    }

    @Test
    fun `new customer outbox stores stable Worker UUID and UUID idempotency key`() = runBlocking {
        val localId = repository.addNewCustomer(
            name = "Client test",
            phone = "+261340000001",
            address = "Antananarivo",
            creditLimit = 250000.0,
            storeId = "A1"
        )
        val mapping = database.remoteEntityIdentityDao().getByLocalId(
            RemoteEntityIdentityEntity.CUSTOMER,
            localId
        )
        val operation = database.pendingSyncDao().getPendingOperationsSnapshot()
            .single { it.entityType == "CUSTOMER" }
        val payload = JSONObject(operation.payloadJson)

        assertNotNull(mapping)
        assertEquals(mapping!!.serverId, payload.getString("customerId"))
        assertTrue(UUID.fromString(operation.mutationId).toString() == operation.mutationId)
        assertTrue(UUID.fromString(operation.idempotencyKey).toString() == operation.idempotencyKey)
    }

    @Test
    fun `new product outbox stores stable Worker UUID and UUID idempotency key`() = runBlocking {
        val localId = repository.addNewProduct(
            code = "PRD-UUID-TEST",
            name = "Produit test",
            category = "Test",
            purchasePrice = 1000.0,
            sellingPrice = 1500.0,
            minAlert = 1,
            unit = "Pcs",
            initialStoreStocks = emptyMap()
        )
        val mapping = database.remoteEntityIdentityDao().getByLocalId(
            RemoteEntityIdentityEntity.PRODUCT,
            localId
        )
        val operation = database.pendingSyncDao().getPendingOperationsSnapshot().single()
        val payload = JSONObject(operation.payloadJson)

        assertNotNull(mapping)
        assertEquals(mapping!!.serverId, payload.getString("productId"))
        assertTrue(UUID.fromString(operation.mutationId).toString() == operation.mutationId)
        assertTrue(UUID.fromString(operation.idempotencyKey).toString() == operation.idempotencyKey)
    }

    @Test
    fun `sale outbox resolves product UUID and remains blocked without legacy mapping`() = runBlocking {
        val productId = repository.addNewProduct(
            code = "PRD-SALE-UUID",
            name = "Produit vente",
            category = "Test",
            purchasePrice = 1000.0,
            sellingPrice = 1500.0,
            minAlert = 1,
            unit = "Pcs",
            initialStoreStocks = mapOf("A1" to 10)
        )
        val mapping = database.remoteEntityIdentityDao().getByLocalId(
            RemoteEntityIdentityEntity.PRODUCT, productId
        )!!
        val result = repository.processSale(
            storeId = "A1",
            cartItems = listOf(CartItem(productId, "PRD-SALE-UUID", "Produit vente", "Pcs", 1500.0, 1000.0, 2, 10)),
            saleType = SaleType.CASH,
            paymentMethod = PaymentMethod.ESPECES,
            customerId = null,
            customerName = null,
            sellerId = "seller-1",
            sellerName = "Seller",
            paidAmount = 3000.0
        )
        assertTrue(result.isSuccess)
        val operation = database.pendingSyncDao().getPendingOperationsSnapshot()
            .first { it.entityType == "SALE" }
        val item = JSONObject(operation.payloadJson).getJSONArray("items").getJSONObject(0)
        assertEquals(mapping.serverId, item.getString("productId"))
    }

    @Test
    fun `transfer outbox resolves stable product Worker UUID`() = runBlocking {
        val productId = repository.addNewProduct(
            code = "PRD-TRANSFER-UUID",
            name = "Produit transfert",
            category = "Test",
            purchasePrice = 1000.0,
            sellingPrice = 1500.0,
            minAlert = 1,
            unit = "Pcs",
            initialStoreStocks = mapOf("A1" to 10, "A2" to 0)
        )
        val mapping = database.remoteEntityIdentityDao().getByLocalId(
            RemoteEntityIdentityEntity.PRODUCT, productId
        )!!
        val result = repository.transferStock(
            productId = productId,
            productName = "Produit transfert",
            fromStoreId = "A1",
            toStoreId = "A2",
            quantity = 2,
            operatorName = "Admin",
            reason = "Test UUID"
        )
        assertTrue(result.isSuccess)
        val operation = database.pendingSyncDao().getPendingOperationsSnapshot()
            .first { it.entityType == "TRANSFER" }
        assertEquals(mapping.serverId, JSONObject(operation.payloadJson).getString("productId"))
    }

    @Test
    fun `debt payment outbox resolves stable customer Worker UUID`() = runBlocking {
        val customerId = repository.addNewCustomer(
            name = "Client dette",
            phone = "+261340000002",
            address = "Antananarivo",
            creditLimit = 500000.0,
            storeId = "A1"
        )
        val mapping = database.remoteEntityIdentityDao().getByLocalId(
            RemoteEntityIdentityEntity.CUSTOMER, customerId
        )!!
        // Debt is derived from completed CREDIT sales scoped to this store.
        // Do not mutate the legacy global customers.currentDebt field in this test.
        database.saleDao().insertSale(
            SaleEntity(
                id = UUID.randomUUID().toString(),
                saleNumber = "VNT-DEBT-UUID-${UUID.randomUUID()}",
                storeId = "A1",
                customerId = customerId,
                customerName = "Client dette",
                sellerId = "seller-1",
                sellerName = "Seller",
                saleType = SaleType.CREDIT.name,
                totalAmount = 10000.0,
                paidAmount = 0.0,
                remainingAmount = 10000.0,
                paymentMethod = PaymentMethod.ESPECES.name,
                status = "COMPLETED",
                idempotencyKey = UUID.randomUUID().toString()
            )
        )
        val result = repository.recordDebtPayment(
            customerId = customerId,
            storeId = "A1",
            amount = 2500.0,
            paymentMethod = PaymentMethod.ESPECES,
            note = "Test UUID",
            operatorName = "Admin"
        )
        assertTrue(result.isSuccess)
        val operation = database.pendingSyncDao().getPendingOperationsSnapshot()
            .first { it.entityType == "DEBT_PAYMENT" }
        val payload = JSONObject(operation.payloadJson)
        assertEquals(mapping.serverId, payload.getString("customerId"))
        assertEquals(2500L, payload.getLong("amountMga"))
    }

}
