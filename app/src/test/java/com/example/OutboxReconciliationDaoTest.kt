package com.example

import android.content.Context
import androidx.room.Room
import androidx.test.core.app.ApplicationProvider
import com.example.data.local.FanevaDatabase
import com.example.data.local.entity.OutboxReconciliationEntity
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [36])
class OutboxReconciliationDaoTest {
    private val context = ApplicationProvider.getApplicationContext<Context>()
    private val database = Room.inMemoryDatabaseBuilder(
        context,
        FanevaDatabase::class.java
    ).allowMainThreadQueries().build()

    @After
    fun closeDatabase() {
        database.close()
    }

    private fun record(
        reconciliationId: String,
        originalMutationId: String,
        originalIdempotencyKey: String
    ) = OutboxReconciliationEntity(
        reconciliationId = reconciliationId,
        originalMutationId = originalMutationId,
        originalEntityType = "SALE",
        originalAction = "CREATE",
        originalPayloadJson = """{"saleId":"$originalMutationId","amountMga":1200}""",
        originalIdempotencyKey = originalIdempotencyKey,
        originalStatus = "REJECTED",
        originalLastError = "VERSION_CONFLICT",
        originalCreatedAt = 100L,
        openedByUserId = "admin-1",
        openedByRole = "ADMIN",
        openedReason = "Manual audit",
        openedAt = 200L
    )

    @Test
    fun replacementAcknowledgementIsConditionalAndPreservesOriginalEvidence() = runBlocking {
        val dao = database.outboxReconciliationDao()
        dao.insert(record("rec-1", "mutation-1", "idem-1"))

        assertEquals(1, dao.attachReplacement("rec-1", "mutation-2", "idem-2"))
        assertEquals(0, dao.attachReplacement("rec-1", "mutation-3", "idem-3"))
        val first = dao.markReplacementAcknowledged(
            reconciliationId = "rec-1",
            replacementMutationId = "mutation-2",
            replacementIdempotencyKey = "idem-2",
            actorUserId = "admin-1",
            actorRole = "ADMIN",
            reason = "Validated replacement acknowledged by server",
            ackEvidenceJson = """{"status":"APPLIED","serverCursor":77}""",
            evidenceCursor = 77L,
            resolvedAt = 300L
        )
        val duplicate = dao.markReplacementAcknowledged(
            reconciliationId = "rec-1",
            replacementMutationId = "mutation-3",
            replacementIdempotencyKey = "idem-3",
            actorUserId = "admin-1",
            actorRole = "ADMIN",
            reason = "Second resolution attempt",
            ackEvidenceJson = """{"status":"APPLIED"}""",
            evidenceCursor = 78L,
            resolvedAt = 301L
        )

        assertEquals(1, first)
        assertEquals(0, duplicate)
        val saved = dao.getByOriginalMutationId("mutation-1")
        assertNotNull(saved)
        assertEquals("REPLACED", saved!!.state)
        assertEquals("mutation-2", saved.replacementMutationId)
        assertEquals("idem-2", saved.replacementIdempotencyKey)
        assertEquals("mutation-1", saved.originalMutationId)
        assertEquals("idem-1", saved.originalIdempotencyKey)
        assertEquals("""{"saleId":"mutation-1","amountMga":1200}""", saved.originalPayloadJson)
        assertEquals("REJECTED", saved.originalStatus)
        assertEquals(77L, saved.evidenceCursor)
    }

    @Test
    fun alreadyAppliedResolutionIsConditionalAndStoresEvidence() = runBlocking {
        val dao = database.outboxReconciliationDao()
        dao.insert(record("rec-2", "mutation-4", "idem-4"))

        val changed = dao.markAlreadyApplied(
            reconciliationId = "rec-2",
            actorUserId = "admin-1",
            actorRole = "ADMIN",
            reason = "Authoritative server readback confirms original effect",
            authoritativeEvidenceJson = """{"status":"APPLIED","entityId":"sale-4"}""",
            evidenceCursor = 91L,
            resolvedAt = 400L
        )
        val repeated = dao.markAlreadyApplied(
            reconciliationId = "rec-2",
            actorUserId = "admin-1",
            actorRole = "ADMIN",
            reason = "Repeated resolution",
            authoritativeEvidenceJson = """{"status":"APPLIED"}""",
            evidenceCursor = 92L,
            resolvedAt = 401L
        )

        assertEquals(1, changed)
        assertEquals(0, repeated)
        val saved = dao.getByOriginalMutationId("mutation-4")
        assertEquals("ALREADY_APPLIED", saved?.state)
        assertEquals("admin-1", saved?.resolvedByUserId)
        assertEquals("""{"status":"APPLIED","entityId":"sale-4"}""", saved?.resolutionEvidenceJson)
        assertEquals(91L, saved?.evidenceCursor)
        assertNull(saved?.replacementMutationId)
        assertTrue(dao.getOpenRecords().isEmpty())
    }

    @Test
    @Test
    fun replacementMustUseNewMutationAndIdempotencyIdentifiers() = runBlocking {
        val dao = database.outboxReconciliationDao()
        dao.insert(record("rec-3", "mutation-5", "idem-5"))
        assertEquals(1, dao.attachReplacement("rec-3", "mutation-6", "idem-6"))

        val sameMutation = dao.markReplacementAcknowledged(
            reconciliationId = "rec-3", replacementMutationId = "mutation-5",
            replacementIdempotencyKey = "idem-6", actorUserId = "admin-1", actorRole = "ADMIN",
            reason = "Invalid original mutation identifier", ackEvidenceJson = """{"status":"APPLIED"}""",
            evidenceCursor = 1L, resolvedAt = 500L
        )
        val sameKey = dao.markReplacementAcknowledged(
            reconciliationId = "rec-3", replacementMutationId = "mutation-6",
            replacementIdempotencyKey = "idem-5", actorUserId = "admin-1", actorRole = "ADMIN",
            reason = "Invalid original idempotency key", ackEvidenceJson = """{"status":"APPLIED"}""",
            evidenceCursor = 1L, resolvedAt = 501L
        )

        assertEquals(0, sameMutation)
        assertEquals(0, sameKey)
        assertEquals("OPEN", dao.getByOriginalMutationId("mutation-5")?.state)
    }
}
