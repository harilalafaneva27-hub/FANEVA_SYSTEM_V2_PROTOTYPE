package com.example

import android.content.Context
import androidx.room.Room
import androidx.test.core.app.ApplicationProvider
import com.example.data.local.FanevaDatabase
import com.example.data.repository.RemoteIdentityMappingStore
import com.example.data.local.entity.RemoteEntityIdentityEntity
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.util.UUID

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [36])
class RemoteIdentityMappingStoreTest {
    private lateinit var database: FanevaDatabase
    private lateinit var store: RemoteIdentityMappingStore

    @Before
    fun setup() {
        val context = ApplicationProvider.getApplicationContext<Context>()
        database = Room.inMemoryDatabaseBuilder(context, FanevaDatabase::class.java)
            .allowMainThreadQueries()
            .build()
        store = RemoteIdentityMappingStore(database)
    }

    @After
    fun tearDown() {
        database.close()
    }

    @Test
    fun `retry reuses the first persisted UUID even when a new candidate is supplied`() = runBlocking {
        val firstCandidate = UUID.randomUUID().toString()
        val retryCandidate = UUID.randomUUID().toString()

        val first = store.getOrCreateLocalIdentity(
            RemoteEntityIdentityEntity.PRODUCT,
            localId = 17L,
            candidateServerId = firstCandidate
        )
        val retry = store.getOrCreateLocalIdentity(
            RemoteEntityIdentityEntity.PRODUCT,
            localId = 17L,
            candidateServerId = retryCandidate
        )

        assertEquals(firstCandidate, first.serverId)
        assertEquals(first.serverId, retry.serverId)
        assertEquals(RemoteEntityIdentityEntity.LOCAL_CREATED, retry.origin)
    }

    @Test
    fun `mapping survives database close and reopen for the next retry`() = runBlocking {
        val context = ApplicationProvider.getApplicationContext<Context>()
        val databaseName = "remote-identity-persistence-test.db"
        context.deleteDatabase(databaseName)
        database.close()

        var persistentDb = Room.databaseBuilder(
            context,
            FanevaDatabase::class.java,
            databaseName
        ).allowMainThreadQueries().build()
        var persistentStore = RemoteIdentityMappingStore(persistentDb)
        val originalUuid = UUID.randomUUID().toString()
        val saved = persistentStore.getOrCreateLocalIdentity(
            RemoteEntityIdentityEntity.PRODUCT,
            localId = 91L,
            candidateServerId = originalUuid
        )
        persistentDb.close()

        persistentDb = Room.databaseBuilder(
            context,
            FanevaDatabase::class.java,
            databaseName
        ).allowMainThreadQueries().build()
        persistentStore = RemoteIdentityMappingStore(persistentDb)
        val afterRestart = persistentStore.getOrCreateLocalIdentity(
            RemoteEntityIdentityEntity.PRODUCT,
            localId = 91L,
            candidateServerId = UUID.randomUUID().toString()
        )

        assertEquals(saved.serverId, afterRestart.serverId)
        assertEquals(originalUuid, afterRestart.serverId)
        persistentDb.close()
        context.deleteDatabase(databaseName)

        database = Room.inMemoryDatabaseBuilder(context, FanevaDatabase::class.java)
            .allowMainThreadQueries()
            .build()
        store = RemoteIdentityMappingStore(database)
    }

    @Test
    fun `missing mapping is rejected instead of inventing an identity for legacy rows`() = runBlocking {
        val failure = try {
            store.requireServerId(RemoteEntityIdentityEntity.PRODUCT, 404L)
            null
        } catch (error: IllegalStateException) {
            error
        }
        assertTrue(failure?.message?.contains("sync must remain blocked") == true)
    }

    @Test
    fun `server import preserves exact Worker UUID and is idempotent`() = runBlocking {
        val workerUuid = UUID.randomUUID().toString()

        val imported = store.importServerIdentity(
            RemoteEntityIdentityEntity.CUSTOMER,
            localId = 8L,
            serverId = workerUuid
        )
        val repeated = store.importServerIdentity(
            RemoteEntityIdentityEntity.CUSTOMER,
            localId = 8L,
            serverId = workerUuid
        )

        assertEquals(workerUuid, imported.serverId)
        assertEquals(workerUuid, repeated.serverId)
        assertEquals(RemoteEntityIdentityEntity.SERVER_IMPORTED, repeated.origin)
    }

    @Test
    fun `server import cannot silently replace an existing local UUID`(): Unit = runBlocking {
        store.getOrCreateLocalIdentity(
            RemoteEntityIdentityEntity.PRODUCT,
            localId = 5L,
            candidateServerId = UUID.randomUUID().toString()
        )

        assertThrows(IllegalStateException::class.java) {
            runBlocking {
                store.importServerIdentity(
                    RemoteEntityIdentityEntity.PRODUCT,
                    localId = 5L,
                    serverId = UUID.randomUUID().toString()
                )
            }
        }
        Unit
    }

    @Test
    fun `same Worker UUID cannot map to two local rows of the same type`(): Unit = runBlocking {
        val workerUuid = UUID.randomUUID().toString()
        store.importServerIdentity(
            RemoteEntityIdentityEntity.PRODUCT,
            localId = 1L,
            serverId = workerUuid
        )

        assertThrows(IllegalStateException::class.java) {
            runBlocking {
                store.importServerIdentity(
                    RemoteEntityIdentityEntity.PRODUCT,
                    localId = 2L,
                    serverId = workerUuid
                )
            }
        }
        Unit
    }
}
