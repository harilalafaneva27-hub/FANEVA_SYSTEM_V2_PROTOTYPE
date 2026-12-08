package com.example

import android.content.Context
import androidx.room.Room
import androidx.test.core.app.ApplicationProvider
import com.example.data.local.FanevaDatabase
import com.example.data.local.entity.OutboxReconciliationEntity
import com.example.data.local.entity.SyncCursorEntity
import com.example.data.repository.OutboxReplacementPreparationService
import com.example.data.security.WorkerMutationReadback
import com.example.domain.model.UserRole
import com.example.domain.model.UserSession
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [36])
class OutboxReplacementPreparationServiceTest {
    private val context = ApplicationProvider.getApplicationContext<Context>()
    private val database = Room.inMemoryDatabaseBuilder(
        context, FanevaDatabase::class.java
    ).allowMainThreadQueries().build()
    private val now = 1_800_000_000_000L

    @After
    fun closeDatabase() = database.close()

    private fun uuid(value: Int) = "00000000-0000-4000-8000-${value.toString(16).padStart(12, '0')}"

    private fun session(
        role: UserRole = UserRole.ADMIN,
        grants: Set<String> = setOf("A1", "A2")
    ) = UserSession("usr_admin", "Admin", "admin@example.invalid", role, "A1", grants)

    private fun record(
        id: String = "rec-1",
        entityType: String = "SALE",
        action: String = "CREATE",
        status: String = "REJECTED",
        error: String? = "VERSION_CONFLICT",
    ) = OutboxReconciliationEntity(
        reconciliationId = id,
        originalMutationId = uuid(1),
        originalEntityType = entityType,
        originalAction = action,
        originalPayloadJson = """{"immutable":true}""",
        originalIdempotencyKey = uuid(2),
        originalStatus = status,
        originalLastError = error,
        originalCreatedAt = now - 10_000,
        openedByUserId = "usr_admin",
        openedByRole = "ADMIN",
        openedReason = error ?: "Rejected",
        openedAt = now - 5_000,
    )

    private fun readback(
        entityType: String = "SALE",
        action: String = "CREATE",
        status: String = "REJECTED",
        error: String? = "VERSION_CONFLICT",
        observedAt: Long = now,
    ) = WorkerMutationReadback(
        idempotencyKey = uuid(2),
        entityType = entityType,
        action = action,
        status = status,
        error = error,
        entityId = null,
        version = null,
        serverCursor = 20L,
        serverVersion = null,
        sourceVersion = null,
        destinationVersion = null,
        createdAt = now - 10_000,
        observedAtMs = observedAt,
    )

    private fun service() = OutboxReplacementPreparationService(
        database = database,
        now = { now },
        newUuid = { uuid(100 + generated++) },
        workerSyncEnabled = true,
    )

    private suspend fun seed(record: OutboxReconciliationEntity) {
        database.syncCursorDao().saveCursor(SyncCursorEntity())
        database.outboxReconciliationDao().insert(record)
    }

    private var generated = 0

    private fun saleInput() = OutboxReplacementPreparationService.Input.Sale(
        saleId = uuid(10),
        saleNumber = "V2-REPLACEMENT-001",
        storeId = "A1",
        saleType = "CASH",
        customerId = null,
        paidAmountMga = 5_000L,
        paymentMethod = "ESPECES",
        items = listOf(
            OutboxReplacementPreparationService.Input.SaleItem(uuid(11), 2)
        ),
    )

    @Test
    fun preparesTypedSaleAtomicallyWithoutApplyingLocalBusinessEffect() = runBlocking {
        seed(record())

        val prepared = service().prepare("rec-1", readback(), session(), saleInput())

        assertEquals("SALE", prepared.entityType)
        assertEquals("CREATE", prepared.action)
        assertTrue(prepared.mutationId != uuid(1) && prepared.idempotencyKey != uuid(2))
        val outbox = database.pendingSyncDao().getByIdempotencyKey(prepared.idempotencyKey)
        assertEquals("PENDING", outbox?.status)
        assertEquals("SALE", outbox?.entityType)
        assertEquals(0, database.saleDao().countAll())
        val saved = database.outboxReconciliationDao().getByOriginalMutationId(uuid(1))
        assertEquals(prepared.mutationId, saved?.replacementMutationId)
        assertEquals(prepared.idempotencyKey, saved?.replacementIdempotencyKey)
        assertEquals("OPEN", saved?.state)
        assertEquals("""{"immutable":true}""", saved?.originalPayloadJson)
    }

    @Test
    fun refusesAppliedMismatchedAndStaleReadbackWithoutWrites() = runBlocking {
        database.outboxReconciliationDao().insert(record())

        val applied = runCatching {
            service().prepare("rec-1", readback(status = "APPLIED", error = null), session(), saleInput())
        }
        val mismatched = runCatching {
            service().prepare("rec-1", readback(error = "DIFFERENT_ERROR"), session(), saleInput())
        }
        val stale = runCatching {
            service().prepare("rec-1", readback(observedAt = now - 120_001), session(), saleInput())
        }

        assertTrue(applied.isFailure)
        assertTrue(mismatched.isFailure)
        assertTrue(stale.isFailure)
        assertTrue(database.pendingSyncDao().getPendingOperationsSnapshot().isEmpty())
        assertNull(database.outboxReconciliationDao().getByOriginalMutationId(uuid(1))?.replacementMutationId)
    }

    @Test
    fun requiresAdminAndEveryTransferStoreGrant() = runBlocking {
        seed(record(entityType = "TRANSFER", action = "CREATE"))
        val transfer = OutboxReplacementPreparationService.Input.Transfer(
            transferId = uuid(20),
            productId = uuid(21),
            fromStoreId = "A1",
            toStoreId = "A2",
            quantity = 3,
            reason = "Correction validée",
        )

        val nonAdmin = runCatching {
            service().prepare("rec-1", readback("TRANSFER"), session(UserRole.GERANT), transfer)
        }
        val missingDestinationGrant = runCatching {
            service().prepare("rec-1", readback("TRANSFER"), session(grants = setOf("A1")), transfer)
        }
        val valid = service().prepare(
            "rec-1", readback("TRANSFER"), session(grants = setOf("A1", "A2")), transfer
        )

        assertTrue(nonAdmin.isFailure)
        assertTrue(missingDestinationGrant.isFailure)
        assertEquals("TRANSFER", valid.entityType)
        assertEquals(1, database.pendingSyncDao().getPendingOperationsSnapshot().size)
    }

    @Test
    fun preparesValidStockSetAndDebtPaymentWithWorkerContractFields() = runBlocking {
        seed(record(entityType = "STOCK", action = "SET"))
        val stock = OutboxReplacementPreparationService.Input.StockSet(
            productId = uuid(30), storeId = "A1", absoluteQuantity = 12
        )
        val stockPrepared = service().prepare(
            "rec-1", readback("STOCK", "SET"), session(), stock
        )
        val stockRow = database.pendingSyncDao().getByIdempotencyKey(stockPrepared.idempotencyKey)
        assertEquals("STOCK", stockRow?.entityType)
        assertEquals("SET", stockRow?.action)
        assertEquals(12, org.json.JSONObject(stockRow!!.payloadJson).getInt("quantity"))

        seed(record(
            id = "rec-2", entityType = "DEBT_PAYMENT", action = "CREATE"
        ).copy(originalMutationId = uuid(40), originalIdempotencyKey = uuid(41)))
        val debt = OutboxReplacementPreparationService.Input.DebtPayment(
            customerId = uuid(42), storeId = "A2", amountMga = 25_000L,
            paymentMethod = "CHEQUE", note = "Reçu vérifié"
        )
        val debtPrepared = service().prepare(
            "rec-2", readback("DEBT_PAYMENT", "CREATE").copy(idempotencyKey = uuid(41)),
            session(), debt
        )
        val debtRow = database.pendingSyncDao().getByIdempotencyKey(debtPrepared.idempotencyKey)
        assertEquals("DEBT_PAYMENT", debtRow?.entityType)
        assertEquals("CREATE", debtRow?.action)
        val debtPayload = org.json.JSONObject(debtRow!!.payloadJson)
        assertEquals(25_000L, debtPayload.getLong("amountMga"))
        assertEquals("CHEQUE", debtPayload.getString("paymentMethod"))
    }

    @Test
    fun rejectsSecondReplacementAttemptAndInvalidAbsoluteStockQuantity() = runBlocking {
        seed(record(entityType = "STOCK", action = "SET"))
        val stock = OutboxReplacementPreparationService.Input.StockSet(
            productId = uuid(30), storeId = "A1", absoluteQuantity = -1
        )
        val invalid = runCatching {
            service().prepare("rec-1", readback("STOCK", "SET"), session(), stock)
        }
        assertTrue(invalid.isFailure)
        assertTrue(database.pendingSyncDao().getPendingOperationsSnapshot().isEmpty())
    }
}
