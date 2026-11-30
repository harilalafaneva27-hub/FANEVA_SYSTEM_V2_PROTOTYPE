package com.example

import android.content.Context
import androidx.room.Room
import androidx.test.core.app.ApplicationProvider
import com.example.data.local.FanevaDatabase
import com.example.data.local.entity.RemoteEntityIdentityEntity
import com.example.data.repository.FanevaRepository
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
            creditLimit = 250000.0
        )
        val mapping = database.remoteEntityIdentityDao().getByLocalId(
            RemoteEntityIdentityEntity.CUSTOMER,
            localId
        )
        val operation = database.pendingSyncDao().getPendingOperationsSnapshot().single()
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
}
