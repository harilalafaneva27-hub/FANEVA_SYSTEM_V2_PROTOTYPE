package com.example.data.local.dao

import androidx.room.Dao
import androidx.room.Insert
import androidx.room.OnConflictStrategy
import androidx.room.Query
import com.example.data.local.entity.RemoteEntityIdentityEntity

@Dao
interface RemoteEntityIdentityDao {
    @Query("SELECT COUNT(*) FROM remote_entity_identities")
    suspend fun countAll(): Int

    @Query("SELECT COUNT(*) FROM remote_entity_identities WHERE entityType = :entityType")
    suspend fun countByEntityType(entityType: String): Int

    @Query(
        "SELECT * FROM remote_entity_identities " +
            "WHERE entityType = :entityType AND localId = :localId LIMIT 1"
    )
    suspend fun getByLocalId(
        entityType: String,
        localId: Long
    ): RemoteEntityIdentityEntity?

    @Query(
        "SELECT * FROM remote_entity_identities " +
            "WHERE entityType = :entityType AND serverId = :serverId LIMIT 1"
    )
    suspend fun getByServerId(
        entityType: String,
        serverId: String
    ): RemoteEntityIdentityEntity?

    @Insert(onConflict = OnConflictStrategy.IGNORE)
    suspend fun insertIfAbsent(mapping: RemoteEntityIdentityEntity): Long
}
