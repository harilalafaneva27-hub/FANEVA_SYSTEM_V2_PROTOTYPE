package com.example.data.local.entity

import androidx.room.Entity
import androidx.room.Index

@Entity(
    tableName = "remote_entity_identities",
    primaryKeys = ["entityType", "localId"],
    indices = [Index(value = ["entityType", "serverId"], unique = true)]
)
data class RemoteEntityIdentityEntity(
    val entityType: String,
    val localId: Long,
    val serverId: String,
    val origin: String,
    val createdAt: Long = System.currentTimeMillis()
) {
    companion object {
        const val PRODUCT = "PRODUCT"
        const val CUSTOMER = "CUSTOMER"
        const val LOCAL_CREATED = "LOCAL_CREATED"
        const val SERVER_IMPORTED = "SERVER_IMPORTED"
    }
}
