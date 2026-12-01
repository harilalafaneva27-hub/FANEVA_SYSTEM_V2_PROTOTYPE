package com.example.data.local.entity

import androidx.room.Entity
import androidx.room.Index

/**
 * Server-owned optimistic version for each remote entity projection.
 * Global PRODUCT/CUSTOMER rows use storeId=""; scoped entities use A1..A5.
 */
@Entity(
    tableName = "remote_entity_server_versions",
    primaryKeys = ["entityType", "serverId", "storeId"],
    indices = [Index(value = ["entityType", "serverId", "storeId"], unique = true)]
)
data class RemoteEntityServerVersionEntity(
    val entityType: String,
    val serverId: String,
    val storeId: String = "",
    val serverVersion: Long,
    val updatedAt: Long = System.currentTimeMillis()
)
