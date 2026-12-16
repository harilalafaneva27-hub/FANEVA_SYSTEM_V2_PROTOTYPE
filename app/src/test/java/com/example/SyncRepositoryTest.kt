package com.example

import android.content.Context
import androidx.room.Room
import androidx.test.core.app.ApplicationProvider
import com.example.data.local.FanevaDatabase
import com.example.data.local.entity.PendingSyncOperationEntity
import com.example.data.local.entity.SyncCursorEntity
import com.example.data.repository.SyncBatchRequest
import com.example.data.repository.SyncBatchResponse
import com.example.data.repository.SyncHttpClient
import com.example.data.repository.SyncPushResult
import com.example.data.repository.SyncRepositoryImpl
import com.example.data.repository.WorkerV1SyncEngine
import com.example.data.security.WorkerMutationReadback
import com.example.domain.model.UserRole
import com.example.domain.model.UserSession
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.junit.runner.RunWith

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [36])
class SyncRepositoryTest {
    private lateinit var database: FanevaDatabase

    @Before
    fun setup() {
        val context = ApplicationProvider.getApplicationContext<Context>()
        database = Room.inMemoryDatabaseBuilder(context, FanevaDatabase::class.java)
            .allowMainThreadQueries()
            .build()
    }

    @After
    fun tearDown() = database.close()

    private fun seedOperation(mutationId: String = "M-1") = runBlocking {
        database.syncCursorDao().saveCursor(
            SyncCursorEntity(lastCursor = 10, stagingApiUrl = "https://worker.example.test/sync")
        )
        database.pendingSyncDao().insertOperation(
            PendingSyncOperationEntity(
                mutationId = mutationId,
                entityType = "CUSTOMER",
                action = "CREATE",
                payloadJson = "{\"name\":\"Client\"}",
                idempotencyKey = "CUST-1"
            )
        )
    }

    @Test
    fun `missing authenticated Worker v1 engine fails closed without legacy request`() = runBlocking {
        seedOperation()
        var legacyCalled = false
        val repository = SyncRepositoryImpl(
            database.pendingSyncDao(),
            database.syncCursorDao(),
            object : SyncHttpClient {
                override suspend fun push(url: String, request: SyncBatchRequest): SyncBatchResponse {
                    legacyCalled = true
                    return SyncBatchResponse(true, listOf("M-1"), emptyMap(), 11, "OK")
                }
            }
        )

        val result = repository.triggerSync()

        assertTrue(result is SyncPushResult.ServerNotConfigured)
        assertTrue(!legacyCalled)
        assertEquals("PENDING", database.pendingSyncDao().getPendingOperationsSnapshot().single().status)
        assertEquals(10L, database.syncCursorDao().getCursor()!!.lastCursor)
    }

    @Test
    fun `legacy transport remains blocked when Worker sync is disabled`() = runBlocking {
        seedOperation()
        var legacyCalled = false
        val repository = SyncRepositoryImpl(
            database.pendingSyncDao(),
            database.syncCursorDao(),
            object : SyncHttpClient {
                override suspend fun push(url: String, request: SyncBatchRequest): SyncBatchResponse {
                    legacyCalled = true
                    error("Unsigned protocol v2 must not be called")
                }
            },
            workerSyncEnabled = false
        )

        val result = repository.triggerSync()

        assertTrue(result is SyncPushResult.ServerNotConfigured)
        assertTrue(!legacyCalled)
        assertEquals("PENDING", database.pendingSyncDao().getPendingOperationsSnapshot().single().status)
    }

    @Test
    fun `authenticated session routes sync only through Worker v1 engine`() = runBlocking {
        database.syncCursorDao().saveCursor(
            SyncCursorEntity(lastCursor = 10, stagingApiUrl = "")
        )
        var receivedOrigin: String? = null
        var receivedSession: UserSession? = null
        var legacyCalled = false
        val session = UserSession(
            id = "usr_0123456789abcdef0123456789abcdef",
            name = "Admin",
            email = "admin",
            role = UserRole.ADMIN,
            defaultStoreId = "A1",
            allowedStoreIds = setOf("A1", "A2")
        )
        val repository = SyncRepositoryImpl(
            database.pendingSyncDao(),
            database.syncCursorDao(),
            object : SyncHttpClient {
                override suspend fun push(url: String, request: SyncBatchRequest): SyncBatchResponse {
                    legacyCalled = true
                    error("Unsigned protocol v2 must not be called")
                }
            },
            workerV1Sync = object : WorkerV1SyncEngine {
                override suspend fun sync(baseUrl: String, session: UserSession): SyncPushResult {
                    receivedOrigin = baseUrl
                    receivedSession = session
                    return SyncPushResult.Success(0, 10)
                }
            },
            workerBaseUrl = "https://faneva-v2-staging-api.example.workers.dev"
        )
        repository.setWorkerSession(session)

        val result = repository.triggerSync()

        assertTrue(result is SyncPushResult.Success)
        assertEquals("https://faneva-v2-staging-api.example.workers.dev", receivedOrigin)
        assertEquals(session, receivedSession)
        assertTrue(!legacyCalled)
    }

    @Test
    fun `Worker v1 configured without server session fails closed`() = runBlocking {
        database.syncCursorDao().saveCursor(
            SyncCursorEntity(stagingApiUrl = "https://worker.example.test")
        )
        var workerCalled = false
        var legacyCalled = false
        val repository = SyncRepositoryImpl(
            database.pendingSyncDao(),
            database.syncCursorDao(),
            object : SyncHttpClient {
                override suspend fun push(url: String, request: SyncBatchRequest): SyncBatchResponse {
                    legacyCalled = true
                    error("Legacy transport must not be used")
                }
            },
            workerV1Sync = object : WorkerV1SyncEngine {
                override suspend fun sync(baseUrl: String, session: UserSession): SyncPushResult {
                    workerCalled = true
                    return SyncPushResult.Success(0, 0)
                }
            },
            workerBaseUrl = "https://worker.example.test"
        )

        val result = repository.triggerSync()

        assertTrue(result is SyncPushResult.PartialError)
        assertTrue(!workerCalled)
        assertTrue(!legacyCalled)
    }

    @Test
    fun `blank server configuration never reports success`() = runBlocking {
        database.syncCursorDao().saveCursor(SyncCursorEntity(stagingApiUrl = ""))
        database.pendingSyncDao().insertOperation(
            PendingSyncOperationEntity("M-2", "PRODUCT", "CREATE", "{}", "PRD-1")
        )
        val repository = SyncRepositoryImpl(
            database.pendingSyncDao(),
            database.syncCursorDao(),
            object : SyncHttpClient {
                override suspend fun push(url: String, request: SyncBatchRequest): SyncBatchResponse {
                    error("Le client ne doit pas être appelé")
                }
            }
        )
        assertTrue(repository.triggerSync() is SyncPushResult.ServerNotConfigured)
        assertEquals("PENDING", database.pendingSyncDao().getPendingOperationsSnapshot().single().status)
    }
    @Test
    fun `readback is blocked in simulated offline mode before Worker network access`() = runBlocking {
        val session = UserSession(
            id = "usr_0123456789abcdef0123456789abcdef",
            name = "Admin",
            email = "admin",
            role = UserRole.ADMIN,
            defaultStoreId = "A1",
            allowedStoreIds = setOf("A1")
        )
        database.syncCursorDao().saveCursor(
            SyncCursorEntity(
                lastCursor = 10,
                stagingApiUrl = "https://worker.example.test",
                isSimulatedOnline = false
            )
        )
        var readbackCalled = false
        val engine = object : WorkerV1SyncEngine {
            override suspend fun sync(baseUrl: String, session: UserSession) =
                SyncPushResult.Success(0, 10)
            override suspend fun readbackQuarantinedMutation(
                baseUrl: String,
                mutationId: String,
                session: UserSession
            ): WorkerMutationReadback {
                readbackCalled = true
                error("Offline readback must not reach Worker")
            }
        }
        val repository = SyncRepositoryImpl(
            database.pendingSyncDao(),
            database.syncCursorDao(),
            workerV1Sync = engine,
            workerBaseUrl = "https://worker.example.test"
        )
        repository.setWorkerSession(session)

        try {
            repository.readbackQuarantinedMutation("mutation-1")
            throw AssertionError("Expected offline readback block")
        } catch (expected: IllegalArgumentException) {
            assertEquals("WORKER_READBACK_BLOCKED_OFFLINE", expected.message)
        }
        assertTrue(!readbackCalled)
    }

}
