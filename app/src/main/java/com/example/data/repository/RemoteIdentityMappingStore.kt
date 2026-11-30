package com.example.data.repository

import androidx.room.withTransaction
import com.example.data.local.FanevaDatabase
import com.example.data.local.entity.RemoteEntityIdentityEntity
import java.util.UUID

/**
 * Owns the durable mapping between Room's numeric IDs and Worker UUIDs.
 *
 * Existing local rows are deliberately not backfilled with random UUIDs during migration:
 * their server identity must come from an authenticated server import/bootstrap.
 */
class RemoteIdentityMappingStore(
    private val database: FanevaDatabase
) {
    private val dao get() = database.remoteEntityIdentityDao()

    suspend fun getOrCreateLocalIdentity(
        entityType: String,
        localId: Long,
        candidateServerId: String = UUID.randomUUID().toString()
    ): RemoteEntityIdentityEntity = database.withTransaction {
        validateKey(entityType, localId)
        requireCanonicalUuid(candidateServerId)

        val existing = dao.getByLocalId(entityType, localId)
        if (existing != null) return@withTransaction existing

        dao.insertIfAbsent(
            RemoteEntityIdentityEntity(
                entityType = entityType,
                localId = localId,
                serverId = candidateServerId,
                origin = RemoteEntityIdentityEntity.LOCAL_CREATED
            )
        )
        dao.getByLocalId(entityType, localId)
            ?: error("UUID mapping could not be persisted.")
    }

    /**
     * Resolves an existing mapping only. It never invents an identity for legacy rows.
     */
    suspend fun requireServerId(entityType: String, localId: Long): String {
        validateKey(entityType, localId)
        return dao.getByLocalId(entityType, localId)?.serverId
            ?: throw IllegalStateException(
                "Missing Worker UUID mapping for $entityType localId=$localId; sync must remain blocked."
            )
    }

    /**
     * Records the exact UUID received from the Worker. Existing mappings are immutable:
     * a different UUID for the same local row is a contract conflict, not an update.
     */
    suspend fun importServerIdentity(
        entityType: String,
        localId: Long,
        serverId: String
    ): RemoteEntityIdentityEntity = database.withTransaction {
        validateKey(entityType, localId)
        requireCanonicalUuid(serverId)

        val existing = dao.getByLocalId(entityType, localId)
        if (existing != null) {
            check(existing.serverId == serverId) {
                "Remote identity conflict for $entityType localId=$localId."
            }
            return@withTransaction existing
        }

        val collision = dao.getByServerId(entityType, serverId)
        check(collision == null || collision.localId == localId) {
            "Worker UUID is already mapped to another local row."
        }

        dao.insertIfAbsent(
            RemoteEntityIdentityEntity(
                entityType = entityType,
                localId = localId,
                serverId = serverId,
                origin = RemoteEntityIdentityEntity.SERVER_IMPORTED
            )
        )
        val saved = dao.getByLocalId(entityType, localId)
            ?: error("Imported UUID mapping could not be persisted.")
        check(saved.serverId == serverId) {
            "Concurrent UUID mapping conflict; refusing to replace the existing identity."
        }
        saved
    }

    private fun validateKey(entityType: String, localId: Long) {
        require(
            entityType == RemoteEntityIdentityEntity.PRODUCT ||
                entityType == RemoteEntityIdentityEntity.CUSTOMER
        ) { "Unsupported remote identity type: $entityType" }
        require(localId > 0) { "Local entity ID must be positive." }
    }

    private fun requireCanonicalUuid(value: String) {
        val parsed = try {
            UUID.fromString(value)
        } catch (_: IllegalArgumentException) {
            throw IllegalArgumentException("Worker identity must be a canonical UUID.")
        }
        require(parsed.toString().equals(value, ignoreCase = true) && value.length == 36) {
            "Worker identity must be a canonical UUID."
        }
    }
}
