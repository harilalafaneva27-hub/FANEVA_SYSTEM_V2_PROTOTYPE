package com.example

import android.content.Context
import androidx.room.Room
import androidx.test.core.app.ApplicationProvider
import com.example.data.local.FanevaDatabase
import com.example.data.local.entity.SyncCursorEntity
import com.example.data.repository.SyncPushResult
import com.example.data.repository.WorkerV1SyncCoordinator
import com.example.data.security.WorkerV1PushGateway
import com.example.data.security.WorkerV1ReadGateway
import com.example.domain.model.UserRole
import com.example.domain.model.UserSession
import kotlinx.coroutines.runBlocking
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [36])
class WorkerV1PullPaginationBoundaryTest {
    private lateinit var db: FanevaDatabase

    @Before fun setup() {
        val context = ApplicationProvider.getApplicationContext<Context>()
        db = Room.inMemoryDatabaseBuilder(context, FanevaDatabase::class.java)
            .allowMainThreadQueries().build()
        runBlocking {
            db.syncCursorDao().saveCursor(
                SyncCursorEntity(lastCursor = 0L, bootstrapCompleted = true)
            )
        }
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

    private fun pushGateway() = object : WorkerV1PushGateway {
        override suspend fun pushWithVersions(
            url: String,
            operations: List<com.example.data.local.entity.PendingSyncOperationEntity>,
            expectedVersions: Map<String, Long>
        ) = error("No pending mutations expected")

        override suspend fun push(
            url: String,
            operations: List<com.example.data.local.entity.PendingSyncOperationEntity>
        ) = error("No pending mutations expected")
    }

    private suspend fun runWith(read: WorkerV1ReadGateway): SyncPushResult {
        val coordinator = WorkerV1SyncCoordinator(
            context = ApplicationProvider.getApplicationContext(),
            database = db,
            configuredBaseUrl = "https://worker.example.test",
            pushTransport = pushGateway(),
            readTransport = read
        )
        return coordinator.sync("https://worker.example.test", session())
    }

    private fun readGateway(
        page: suspend (after: Long, through: Long?) -> WorkerV1ReadGateway.PullPage
    ) = object : WorkerV1ReadGateway {
        override suspend fun pull(
            baseUrl: String,
            afterCursor: Long,
            limit: Int,
            storeId: String?,
            throughCursor: Long?
        ) = page(afterCursor, throughCursor)

        override suspend fun bootstrap(
            baseUrl: String,
            storeId: String?
        ): WorkerV1ReadGateway.BootstrapSnapshot = error("Unexpected bootstrap")
    }

    @Test fun rejects_a_stalled_cursor_without_advancing_room_cursor() = runBlocking {
        val result = runWith(readGateway { after, _ ->
            WorkerV1ReadGateway.PullPage(emptyList(), after, 5L, true, JSONObject())
        })
        assertTrue(result is SyncPushResult.PartialError)
        assertEquals("WORKER_PULL_CURSOR_STALLED", (result as SyncPushResult.PartialError).error)
        assertEquals(0L, db.syncCursorDao().getCursor()!!.lastCursor)
    }

    @Test fun rejects_a_final_page_behind_the_pinned_watermark() = runBlocking {
        val result = runWith(readGateway { _, _ ->
            WorkerV1ReadGateway.PullPage(emptyList(), 4L, 5L, false, JSONObject())
        })
        assertTrue(result is SyncPushResult.PartialError)
        assertEquals("WORKER_PULL_FINAL_CURSOR_BEHIND_WATERMARK", (result as SyncPushResult.PartialError).error)
        assertEquals(0L, db.syncCursorDao().getCursor()!!.lastCursor)
    }

    @Test fun rejects_a_page_cursor_beyond_the_pinned_watermark() = runBlocking {
        val result = runWith(readGateway { _, _ ->
            WorkerV1ReadGateway.PullPage(emptyList(), 6L, 5L, true, JSONObject())
        })
        assertTrue(result is SyncPushResult.PartialError)
        assertEquals("WORKER_PULL_CURSOR_BEYOND_WATERMARK", (result as SyncPushResult.PartialError).error)
        assertEquals(0L, db.syncCursorDao().getCursor()!!.lastCursor)
    }

    @Test fun stops_at_the_page_limit_and_keeps_only_committed_page_cursor() = runBlocking {
        var calls = 0
        val result = runWith(readGateway { after, through ->
            calls++
            assertEquals(if (calls == 1) null else 100L, through)
            WorkerV1ReadGateway.PullPage(
                emptyList(), after + 1L, 100L, true, JSONObject()
            )
        })
        assertTrue(result is SyncPushResult.PartialError)
        assertEquals("WORKER_PULL_PAGE_LIMIT_REACHED", (result as SyncPushResult.PartialError).error)
        assertEquals(100, calls)
        assertEquals(100L, db.syncCursorDao().getCursor()!!.lastCursor)
    }
}
