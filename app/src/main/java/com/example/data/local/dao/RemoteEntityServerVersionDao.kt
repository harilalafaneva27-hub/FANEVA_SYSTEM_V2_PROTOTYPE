package com.example.data.local.dao

import androidx.room.Dao
import androidx.room.Insert
import androidx.room.OnConflictStrategy
import androidx.room.Query
import com.example.data.local.entity.RemoteEntityServerVersionEntity

@Dao
interface RemoteEntityServerVersionDao {
    @Query("""
        SELECT * FROM remote_entity_server_versions
        WHERE entityType = :entityType AND serverId = :serverId AND storeId = :storeId
        LIMIT 1
    """)
    suspend fun get(entityType: String, serverId: String, storeId: String = ""): RemoteEntityServerVersionEntity?

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun put(version: RemoteEntityServerVersionEntity)

    @Query("""
        DELETE FROM remote_entity_server_versions
        WHERE entityType = :entityType AND serverId = :serverId AND storeId = :storeId
    """)
    suspend fun delete(entityType: String, serverId: String, storeId: String = "")
}
