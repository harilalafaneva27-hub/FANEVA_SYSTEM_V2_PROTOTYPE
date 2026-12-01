package com.example

import android.content.Context
import androidx.room.Room
import androidx.test.core.app.ApplicationProvider
import com.example.data.local.FanevaDatabase
import com.example.data.local.entity.CustomerEntity
import com.example.data.local.entity.CustomerStoreAccountEntity
import com.example.data.local.entity.DebtPaymentEntity
import com.example.data.local.entity.SaleEntity
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [36])
class CustomerStoreScopeRoomTest {
    private lateinit var database: FanevaDatabase

    @Before
    fun setUp() {
        val context = ApplicationProvider.getApplicationContext<Context>()
        database = Room.inMemoryDatabaseBuilder(context, FanevaDatabase::class.java)
            .allowMainThreadQueries()
            .build()
    }

    @After
    fun tearDown() {
        database.close()
    }

    @Test
    fun oneGlobalCustomerHasIndependentA1AndA2LimitsAndBalances() = runBlocking {
        val customerId = database.customerDao().insertCustomer(
            CustomerEntity(
                name = "Shared Customer",
                phone = "0340000000",
                address = "Antananarivo",
                creditLimit = 0.0,
                currentDebt = 777.0
            )
        )
        database.customerDao().upsertCustomerStoreAccount(
            CustomerStoreAccountEntity(customerId, "A1", 1000L)
        )
        database.customerDao().upsertCustomerStoreAccount(
            CustomerStoreAccountEntity(customerId, "A2", 2000L)
        )

        database.saleDao().insertSale(sale("sale-a1", customerId, "A1", 800.0))
        database.saleDao().insertSale(sale("sale-a2", customerId, "A2", 400.0))
        database.debtPaymentDao().insertPayment(payment("payment-a1", customerId, "A1", 300.0))
        database.debtPaymentDao().insertPayment(payment("payment-a2", customerId, "A2", 100.0))

        val a1 = database.customerDao().getCustomersForStore("A1", false).first().single()
        val a2 = database.customerDao().getCustomersForStore("A2", false).first().single()

        assertEquals(customerId, a1.id)
        assertEquals(customerId, a2.id)
        assertEquals("A1", a1.storeId)
        assertEquals("A2", a2.storeId)
        assertEquals(1000.0, a1.creditLimit, 0.0)
        assertEquals(2000.0, a2.creditLimit, 0.0)
        assertEquals(500.0, a1.currentDebt, 0.0)
        assertEquals(300.0, a2.currentDebt, 0.0)
        assertEquals(0.0, a1.unassignedLegacyDebt, 0.0)
        assertEquals(0.0, a2.unassignedLegacyDebt, 0.0)
    }

    @Test
    fun unassignedLegacyCustomerDebtIsVisibleOnlyAsUnassignedAdminProjection() = runBlocking {
        val customerId = database.customerDao().insertCustomer(
            CustomerEntity(
                name = "Legacy Unassigned",
                phone = "0340000001",
                address = "Tana",
                creditLimit = 900000.0,
                currentDebt = 125000.0
            )
        )

        assertTrue(database.customerDao().getCustomersForStore("A1", false).first().isEmpty())
        val adminRows = database.customerDao().getCustomersForStore("A1", true).first()
        val legacy = adminRows.single()

        assertEquals(customerId, legacy.id)
        assertNull(legacy.storeId)
        assertEquals(0.0, legacy.creditLimit, 0.0)
        assertEquals(0.0, legacy.currentDebt, 0.0)
        assertEquals(125000.0, legacy.unassignedLegacyDebt, 0.0)
    }

    private fun sale(id: String, customerId: Long, storeId: String, remaining: Double) =
        SaleEntity(
            id = id,
            saleNumber = "SALE-$id",
            storeId = storeId,
            customerId = customerId,
            customerName = "Shared Customer",
            sellerId = "seller",
            sellerName = "Seller",
            saleType = "CREDIT",
            totalAmount = remaining,
            paidAmount = 0.0,
            remainingAmount = remaining,
            paymentMethod = "CASH",
            idempotencyKey = "IDEMP-$id"
        )

    private fun payment(id: String, customerId: Long, storeId: String, amount: Double) =
        DebtPaymentEntity(
            id = id,
            customerId = customerId,
            customerName = "Shared Customer",
            amountPaid = amount,
            paymentMethod = "CASH",
            note = "",
            receiptNumber = "REC-$id",
            idempotencyKey = "IDEMP-$id",
            storeId = storeId
        )
}
