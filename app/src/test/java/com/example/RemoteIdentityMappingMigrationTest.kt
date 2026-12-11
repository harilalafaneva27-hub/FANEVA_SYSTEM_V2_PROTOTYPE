package com.example

import android.content.Context
import androidx.room.Room
import androidx.sqlite.db.SupportSQLiteDatabase
import androidx.sqlite.db.SupportSQLiteOpenHelper
import androidx.sqlite.db.framework.FrameworkSQLiteOpenHelperFactory
import androidx.test.core.app.ApplicationProvider
import com.example.data.local.FanevaDatabase
import com.example.data.local.MIGRATION_3_4
import com.example.data.local.MIGRATION_4_5
import com.example.data.local.MIGRATION_5_6
import com.example.data.local.MIGRATION_6_7
import com.example.data.local.MIGRATION_7_8
import com.example.data.local.MIGRATION_8_9
import com.example.data.local.MIGRATION_9_10
import com.example.data.repository.RemoteIdentityMappingStore
import com.example.data.local.entity.RemoteEntityIdentityEntity
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import kotlinx.coroutines.runBlocking

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [36])
class RemoteIdentityMappingMigrationTest {

    private fun loadVersion4Schema(): JSONObject {
        val stream = javaClass.classLoader?.getResourceAsStream(
            "com/example/data/local/FanevaDatabase/4.json"
        ) ?: error("Schema Room v4 introuvable dans test resources")
        return JSONObject(stream.bufferedReader().use { it.readText() })
            .getJSONObject("database")
    }

    private fun createVersion4Database(context: Context, dbName: String) {
        val schema = loadVersion4Schema()
        val callback = object : SupportSQLiteOpenHelper.Callback(4) {
            override fun onCreate(db: SupportSQLiteDatabase) {
                val entities = schema.getJSONArray("entities")
                for (i in 0 until entities.length()) {
                    val entity = entities.getJSONObject(i)
                    val tableName = entity.getString("tableName")
                    db.execSQL(
                        entity.getString("createSql")
                            .replace("${'$'}{TABLE_NAME}", tableName)
                    )
                    val indices = entity.optJSONArray("indices") ?: JSONArray()
                    for (j in 0 until indices.length()) {
                        db.execSQL(
                            indices.getJSONObject(j).getString("createSql")
                                .replace("${'$'}{TABLE_NAME}", tableName)
                        )
                    }
                }
                val setupQueries = schema.getJSONArray("setupQueries")
                for (i in 0 until setupQueries.length()) {
                    db.execSQL(setupQueries.getString(i))
                }

                db.execSQL(
                    """
                    INSERT INTO products
                    (id, code, name, category, purchasePrice, sellingPrice,
                     minStockAlert, unit, barcode, isActive, createdAt)
                    VALUES (7, 'PRD-OLD-7', 'Legacy product', 'Test', 100, 150,
                            1, 'Pcs', '', 1, 1000)
                    """.trimIndent()
                )
                db.execSQL(
                    """
                    INSERT INTO customers
                    (id, name, phone, address, creditLimit, currentDebt, createdAt)
                    VALUES (9, 'Legacy customer', '+261340000009', 'Tana',
                            500000, 0, 2000)
                    """.trimIndent()
                )
                db.execSQL(
                    """
                    INSERT INTO debt_payments
                    (id, customerId, customerName, amountPaid, paymentMethod, note,
                     receiptNumber, idempotencyKey, createdAt)
                    VALUES ('legacy-payment-v4', 9, 'Legacy customer', 10000,
                            'CASH', 'legacy', 'REC-LEGACY', 'legacy-payment-v4', 2500)
                    """.trimIndent()
                )
                db.execSQL(
                    "INSERT INTO sync_cursor (id, lastCursor, stagingApiUrl, isSimulatedOnline, lastSyncTimestamp) " +
                        "VALUES (1, 9876, 'https://legacy.example.test', 1, 5000)"
                )
                db.execSQL(
                    """
                    INSERT INTO pending_sync_operations
                    (mutationId, entityType, action, payloadJson, idempotencyKey,
                     status, retryCount, lastError, createdAt, syncedAt)
                    VALUES ('legacy-mutation', 'CUSTOMER', 'CREATE', '{}',
                            'legacy-idempotency', 'PENDING', 0, NULL, 3000, NULL)
                    """.trimIndent()
                )
            }

            override fun onUpgrade(
                db: SupportSQLiteDatabase,
                oldVersion: Int,
                newVersion: Int
            ) {
                throw AssertionError("Unexpected upgrade while preparing Room v4 database")
            }
        }

        val configuration = SupportSQLiteOpenHelper.Configuration.builder(context)
            .name(dbName)
            .callback(callback)
            .build()
        val helper = FrameworkSQLiteOpenHelperFactory().create(configuration)
        try {
            assertEquals(4, helper.writableDatabase.version)
        } finally {
            helper.close()
        }
    }

    @Test
    fun `migration 4 to 10 preserves local data and does not invent legacy UUIDs`() {
        val context = ApplicationProvider.getApplicationContext<Context>()
        val dbName = "remote_identity_migration_4_9_test.db"
        context.deleteDatabase(dbName)
        createVersion4Database(context, dbName)

        val roomDb = Room.databaseBuilder(
            context,
            FanevaDatabase::class.java,
            dbName
        ).addMigrations(
            FanevaDatabase.MIGRATION_1_2,
            FanevaDatabase.MIGRATION_2_3,
            MIGRATION_3_4,
            MIGRATION_4_5,
            MIGRATION_5_6,
            MIGRATION_6_7,
            MIGRATION_7_8,
            MIGRATION_8_9,
            MIGRATION_9_10
        ).build()

        try {
            val db = roomDb.openHelper.writableDatabase
            assertEquals(10, db.version)

            db.query("SELECT id, code FROM products WHERE id = 7").use {
                assertTrue(it.moveToFirst())
                assertEquals(7L, it.getLong(0))
                assertEquals("PRD-OLD-7", it.getString(1))
            }
            db.query("SELECT id, name FROM customers WHERE id = 9").use {
                assertTrue(it.moveToFirst())
                assertEquals(9L, it.getLong(0))
                assertEquals("Legacy customer", it.getString(1))
            }
            db.query("SELECT storeId FROM debt_payments WHERE id = 'legacy-payment-v4'").use {
                assertTrue(it.moveToFirst())
                assertTrue("Legacy debt payment must remain unassigned", it.isNull(0))
            }
            db.query("SELECT COUNT(*) FROM customer_store_accounts").use {
                assertTrue(it.moveToFirst())
                assertEquals("No store accounts are backfilled automatically", 0, it.getInt(0))
            }
            db.query(
                "SELECT mutationId, status FROM pending_sync_operations WHERE mutationId = 'legacy-mutation'"
            ).use {
                assertTrue(it.moveToFirst())
                assertEquals("legacy-mutation", it.getString(0))
                assertEquals("BLOCKED_LEGACY_V2", it.getString(1))
            }
            db.query(
                "SELECT lastError FROM pending_sync_operations WHERE mutationId = 'legacy-mutation'"
            ).use {
                assertTrue(it.moveToFirst())
                assertTrue(it.getString(0).contains("LEGACY_PROTOCOL_V2_QUARANTINED"))
            }
            db.query("SELECT lastCursor, protocolVersion FROM sync_cursor WHERE id = 1").use {
                assertTrue(it.moveToFirst())
                assertEquals(0L, it.getLong(0))
                assertEquals(1, it.getInt(1))
            }

            db.query(
                "SELECT name FROM sqlite_master WHERE type='table' AND name='remote_entity_identities'"
            ).use { assertTrue("UUID mapping table missing", it.moveToFirst()) }
            db.query(
                "SELECT name FROM sqlite_master WHERE type='index' AND name='index_remote_entity_identities_entityType_serverId'"
            ).use { assertTrue("UUID uniqueness index missing", it.moveToFirst()) }

            db.query("SELECT name FROM sqlite_master WHERE type='table' AND name='remote_entity_server_versions'").use {
                assertTrue("Server version table missing after 6→7", it.moveToFirst())
            }
            db.query("SELECT COUNT(*) FROM outbox_reconciliation_records").use {
                assertTrue(it.moveToFirst())
                assertEquals("Migration must not fabricate reconciliation records", 0, it.getInt(0))
            }

            runBlocking {
                assertNull(
                    roomDb.remoteEntityIdentityDao().getByLocalId(
                        RemoteEntityIdentityEntity.PRODUCT,
                        7L
                    )
                )
            }
            val store = RemoteIdentityMappingStore(roomDb)
            val blocked = runBlocking {
                try {
                    store.requireServerId(RemoteEntityIdentityEntity.CUSTOMER, 9L)
                    false
                } catch (_: IllegalStateException) {
                    true
                }
            }
            assertTrue("Legacy row without Worker UUID must fail closed", blocked)
        } finally {
            roomDb.close()
            context.deleteDatabase(dbName)
        }
    }
}
