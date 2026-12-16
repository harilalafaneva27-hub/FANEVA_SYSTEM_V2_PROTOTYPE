package com.example.data.repository

import androidx.room.withTransaction
import android.content.Context
import com.example.data.local.FanevaDatabase
import com.example.data.local.entity.PendingSyncOperationEntity
import com.example.data.local.entity.OutboxReconciliationEntity
import com.example.data.local.entity.SyncCursorEntity
import com.example.data.security.WorkerSyncTransport
import com.example.data.security.WorkerV1PushGateway
import com.example.data.security.WorkerV1ReadGateway
import com.example.data.security.WorkerMutationReadback
import com.example.data.security.WorkerV1ReadTransport
import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID
import com.example.domain.model.UserRole
import com.example.domain.model.UserSession
import kotlinx.coroutines.CancellationException

/** A sync engine that uses only authenticated, device-signed Worker protocol v1. */
data class DisposableSyncProbeResult(
    val conflict: WorkerMutationReadback,
    val rejected: WorkerMutationReadback,
)

interface WorkerV1SyncEngine {
    suspend fun sync(baseUrl: String, session: UserSession): SyncPushResult

    suspend fun runDisposableConflictRejectedProbe(session: UserSession): DisposableSyncProbeResult =
        error("WORKER_DISPOSABLE_PROBE_UNSUPPORTED")

    suspend fun readbackQuarantinedMutation(
        baseUrl: String,
        mutationId: String,
        session: UserSession,
    ): WorkerMutationReadback = error("WORKER_MUTATION_READBACK_UNSUPPORTED")
}

internal class WorkerV1SyncCoordinator(
    context: Context,
    private val database: FanevaDatabase,
    private val configuredBaseUrl: String,
    private val pushTransport: WorkerV1PushGateway = WorkerSyncTransport(context.applicationContext),
    private val readTransport: WorkerV1ReadGateway = WorkerV1ReadTransport(context.applicationContext),
    private val applier: WorkerV1RoomApplier = WorkerV1RoomApplier(database),
) : WorkerV1SyncEngine {
    private val pendingDao = database.pendingSyncDao()
    private val cursorDao = database.syncCursorDao()

    companion object {
        const val DISPOSABLE_WORKER_ORIGIN =
            "https://faneva-v2-disposable-sync-preview.fanyaina29.workers.dev"
        private const val PULL_PAGE_SIZE = 100
        private const val MAX_PULL_PAGES = 100
    }

    override suspend fun runDisposableConflictRejectedProbe(
        session: UserSession,
    ): DisposableSyncProbeResult {
        require(session.role == UserRole.ADMIN) { "DISPOSABLE_PROBE_ADMIN_REQUIRED" }
        val origin = DISPOSABLE_WORKER_ORIGIN
        val conflictKey = UUID.randomUUID().toString()
        val rejectedKey = UUID.randomUUID().toString()
        val conflictEntityId = UUID.randomUUID().toString()
        val rejectedEntityId = UUID.randomUUID().toString()

        // A random, non-existent PRODUCT ID plus expectedVersion=1 deterministically
        // produces VERSION_CONFLICT(serverVersion=0), without touching a business row.
        val conflictMutation = JSONObject()
            .put("mutationId", UUID.randomUUID().toString())
            .put("idempotencyKey", conflictKey)
            .put("entityType", "PRODUCT")
            .put("action", "UPSERT")
            .put("entityId", conflictEntityId)
            .put("expectedVersion", 1)
            .put("payload", JSONObject()
                .put("productCode", "PROBE-CONFLICT")
                .put("name", "Disposable conflict probe")
                .put("category", "DIAGNOSTIC")
                .put("purchasePriceMga", 100)
                .put("sellingPriceMga", 200)
                .put("isActive", true))

        // Missing productCode is rejected before any business_products write.
        val rejectedMutation = JSONObject()
            .put("mutationId", UUID.randomUUID().toString())
            .put("idempotencyKey", rejectedKey)
            .put("entityType", "PRODUCT")
            .put("action", "UPSERT")
            .put("entityId", rejectedEntityId)
            .put("expectedVersion", 0)
            .put("payload", JSONObject()
                .put("name", "Disposable rejected probe")
                .put("category", "DIAGNOSTIC")
                .put("purchasePriceMga", 100)
                .put("sellingPriceMga", 200)
                .put("isActive", true))

        val envelope = JSONObject()
            .put("protocolVersion", 1)
            .put("mutations", JSONArray().put(conflictMutation).put(rejectedMutation))
        val pushed = readTransport.pushProbe(origin, envelope)
        require(pushed.optInt("protocolVersion", -1) == 1) { "DISPOSABLE_PROBE_PROTOCOL_INVALID" }
        val results = pushed.optJSONArray("results") ?: error("DISPOSABLE_PROBE_RESULTS_MISSING")
        require(results.length() == 2) { "DISPOSABLE_PROBE_RESULTS_COUNT_INVALID" }
        val conflictPush = results.optJSONObject(0) ?: error("DISPOSABLE_PROBE_CONFLICT_RESULT_INVALID")
        val rejectedPush = results.optJSONObject(1) ?: error("DISPOSABLE_PROBE_REJECTED_RESULT_INVALID")
        require(conflictPush.optString("idempotencyKey") == conflictKey &&
            conflictPush.optString("status") == "CONFLICT" &&
            conflictPush.optString("error") == "VERSION_CONFLICT") {
            "DISPOSABLE_PROBE_CONFLICT_RESPONSE_INVALID"
        }
        require(rejectedPush.optString("idempotencyKey") == rejectedKey &&
            rejectedPush.optString("status") == "REJECTED" &&
            rejectedPush.optString("error") == "PRODUCT_PAYLOAD_INVALID") {
            "DISPOSABLE_PROBE_REJECTED_RESPONSE_INVALID"
        }

        val conflictReadback = readTransport.readMutation(origin, conflictKey)
        val rejectedReadback = readTransport.readMutation(origin, rejectedKey)
        require(conflictReadback.entityType == "PRODUCT" &&
            conflictReadback.status == "CONFLICT" &&
            conflictReadback.error == "VERSION_CONFLICT" &&
            conflictReadback.serverVersion == 0L) {
            "DISPOSABLE_PROBE_CONFLICT_READBACK_INVALID"
        }
        require(rejectedReadback.entityType == "PRODUCT" &&
            rejectedReadback.status == "REJECTED" &&
            rejectedReadback.error == "PRODUCT_PAYLOAD_INVALID") {
            "DISPOSABLE_PROBE_REJECTED_READBACK_INVALID"
        }
        return DisposableSyncProbeResult(conflictReadback, rejectedReadback)
    }

    override suspend fun readbackQuarantinedMutation(
        baseUrl: String,
        mutationId: String,
        session: UserSession,
    ): WorkerMutationReadback {
        require(session.role == UserRole.ADMIN) { "RECONCILIATION_ADMIN_REQUIRED" }
        require(mutationId.isNotBlank()) { "RECONCILIATION_MUTATION_ID_REQUIRED" }
        val record = database.outboxReconciliationDao().getByOriginalMutationId(mutationId)
            ?: error("RECONCILIATION_RECORD_NOT_FOUND")
        require(record.state == "OPEN") { "RECONCILIATION_RECORD_NOT_OPEN" }
        require(record.originalStatus == "CONFLICT" || record.originalStatus == "REJECTED") {
            "RECONCILIATION_ORIGINAL_STATUS_INVALID"
        }
        val origin = baseUrl.trim().ifBlank { configuredBaseUrl.trim() }
        val readback = readTransport.readMutation(origin, record.originalIdempotencyKey)
        require(readback.idempotencyKey == record.originalIdempotencyKey &&
            readback.entityType == record.originalEntityType &&
            readback.action == record.originalAction) {
            "RECONCILIATION_READBACK_ORIGINAL_MISMATCH"
        }
        // Preserve the server-authoritative outcome even when it differs from the local
        // quarantine classification. The UI must surface the mismatch for human review;
        // readback alone never resolves the immutable ledger.
        return readback
    }

    override suspend fun sync(baseUrl: String, session: UserSession): SyncPushResult {
        val initialCursor = cursorDao.getCursor() ?: SyncCursorEntity()
        if (initialCursor.protocolVersion != 1) {
            return SyncPushResult.PartialError(
                0, 1, "WORKER_PROTOCOL_TRANSITION_REQUIRED; open/migrate the database before syncing."
            )
        }
        if (!initialCursor.isSimulatedOnline) {
            val count = pendingDao.getPendingOperationsSnapshot().count {
                it.status in setOf("PENDING", "FAILED", "CONFLICT", "REJECTED")
            }
            return SyncPushResult.Offline(count, "Mode hors-ligne actif. Aucune requête Worker n'a été envoyée.")
        }
        val origin = baseUrl.trim().ifBlank { configuredBaseUrl.trim() }
        if (origin.isBlank()) {
            return SyncPushResult.ServerNotConfigured(
                pendingDao.getPendingOperationsSnapshot().count { it.status in setOf("PENDING", "FAILED", "CONFLICT", "REJECTED") },
                "Origine HTTPS Worker non configurée."
            )
        }

        var acknowledgedCount = 0
        var failedCount = 0
        return try {
            pendingDao.recoverAbandonedSyncingOperations()
            val cursor = cursorDao.getCursor() ?: SyncCursorEntity()
            val outboxSnapshot = pendingDao.getPendingOperationsSnapshot()
            val legacyBlockedCount = outboxSnapshot.count { it.status == "BLOCKED_LEGACY_V2" }
            val quarantinedCount = outboxSnapshot.count { it.status == "CONFLICT" || it.status == "REJECTED" }
            var pending = outboxSnapshot
                .filter { it.status == "PENDING" || it.status == "FAILED" }
            // Bootstrap completion is explicit. A LOCAL_CREATED product/customer identity
            // may exist before first contact and must never suppress the server snapshot.
            if (!cursor.bootstrapCompleted) {
                require(cursor.lastCursor == 0L) { "BOOTSTRAP_REQUIRED_CURSOR_NOT_ZERO" }
                val unresolvedReconciliations = database.outboxReconciliationDao().getOpenRecords()
                require(
                    outboxSnapshot.none { it.status in setOf("PENDING", "SYNCING", "FAILED", "CONFLICT", "REJECTED") } &&
                        unresolvedReconciliations.isEmpty()
                ) {
                    "BOOTSTRAP_BLOCKED_PENDING_OUTBOX_OR_RECONCILIATION"
                }
                val snapshot = readTransport.bootstrap(origin)
                require(snapshot.storeIds.toSet() == session.allowedStoreIds) {
                    "BOOTSTRAP_STORE_GRANTS_MISMATCH"
                }
                require(snapshot.cursor >= cursor.lastCursor) { "BOOTSTRAP_CURSOR_BEHIND_LOCAL" }
                // Bootstrap is a master-data snapshot at snapshot.cursor, but it does
                // not contain historical sales/transfers/payments. Keep the old event
                // cursor so Pull replays those events; version guards protect the
                // newer master-data snapshot from being overwritten by older events.
                applier.applyBootstrap(
                    snapshot.raw.getJSONObject("snapshot"),
                    cursor.lastCursor,
                    snapshot.storeIds,
                    session.allowedStoreIds,
                    session.role == UserRole.VENDEUR
                )
            }

            val dependencyOrder = mapOf(
                "PRODUCT" to 0, "CUSTOMER" to 1, "CUSTOMER_ACCOUNT" to 2,
                "STOCK" to 3, "SALE" to 4, "TRANSFER" to 5, "DEBT_PAYMENT" to 6
            )
            pending = pending.sortedWith(
                compareBy<PendingSyncOperationEntity>(
                    { dependencyOrder[it.entityType] ?: Int.MAX_VALUE },
                    { it.createdAt },
                    { it.mutationId }
                )
            )

            for (batch in pending.chunked(50)) {
                batch.forEach { pendingDao.updateOperation(it.copy(status = "SYNCING", lastError = null)) }
                val outcome = try {
                    pushTransport.pushWithVersions(origin, batch, resolveExpectedVersions(batch, session.allowedStoreIds))
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (error: Exception) {
                    batch.forEach { operation ->
                        pendingDao.updateOperation(operation.copy(
                            status = "FAILED",
                            retryCount = operation.retryCount + 1,
                            lastError = error.message ?: "WORKER_PUSH_FAILED"
                        ))
                    }
                    failedCount += batch.size
                    break
                }
                val now = System.currentTimeMillis()
                var batchAcknowledged = 0
                var batchFailed = 0
                try {
                    database.withTransaction {
                        for (operation in batch) {
                            when (operation.idempotencyKey) {
                                in outcome.appliedKeys -> {
                                    persistAcknowledgedServerVersion(operation, outcome.appliedVersions[operation.idempotencyKey])
                                    pendingDao.updateOperation(operation.copy(
                                        status = "SYNCED", syncedAt = now, lastError = null
                                    ))
                                    val ledgerDao = database.outboxReconciliationDao()
                                    val linkedRecord = ledgerDao.getByReplacementMutationId(operation.mutationId)
                                    if (linkedRecord != null) {
                                        require(linkedRecord.state == "OPEN" && linkedRecord.replacementIdempotencyKey == operation.idempotencyKey && linkedRecord.replacementMutationId == operation.mutationId) { "RECONCILIATION_REPLACEMENT_ACK_MISMATCH" }
                                        val version = outcome.appliedVersions[operation.idempotencyKey]
                                        val evidence = org.json.JSONObject().put("status", "APPLIED").put("mutationId", operation.mutationId).put("idempotencyKey", operation.idempotencyKey).put("serverVersion", version ?: org.json.JSONObject.NULL).put("serverCursor", outcome.nextCursor).toString()
                                        val changed = ledgerDao.markReplacementAcknowledged(
                                            reconciliationId = linkedRecord.reconciliationId,
                                            replacementMutationId = operation.mutationId,
                                            replacementIdempotencyKey = operation.idempotencyKey,
                                            actorUserId = session.id,
                                            actorRole = session.role.name,
                                            reason = "Replacement mutation acknowledged by authenticated Worker",
                                            ackEvidenceJson = evidence,
                                            evidenceCursor = outcome.nextCursor,
                                            resolvedAt = now
                                        )
                                        require(changed == 1) { "RECONCILIATION_REPLACEMENT_RESOLUTION_RACE" }
                                    }
                                    batchAcknowledged++
                                }
                                in outcome.rejected.keys -> {
                                    val rejection = outcome.rejected[operation.idempotencyKey].orEmpty()
                                    // A deterministic server result is not a transport retry.
                                    // Replaying the same idempotency key would return the cached rejection forever.
                                    val quarantinedStatus = if (rejection == "VERSION_CONFLICT") "CONFLICT" else "REJECTED"
                                    val quarantinedOperation = operation.copy(
                                        status = quarantinedStatus,
                                        retryCount = operation.retryCount + 1,
                                        lastError = rejection
                                    )
                                    // The quarantine status and immutable evidence must commit together.
                                    // A retry may encounter an existing record; verify it rather than
                                    // replacing or silently changing the original evidence.
                                    val ledgerDao = database.outboxReconciliationDao()
                                    val existingEvidence = ledgerDao.getByOriginalMutationId(operation.mutationId)
                                    if (existingEvidence == null) {
                                        ledgerDao.insert(
                                            OutboxReconciliationEntity(
                                                reconciliationId = java.util.UUID.randomUUID().toString(),
                                                originalMutationId = operation.mutationId,
                                                originalEntityType = operation.entityType,
                                                originalAction = operation.action,
                                                originalPayloadJson = operation.payloadJson,
                                                originalIdempotencyKey = operation.idempotencyKey,
                                                originalStatus = quarantinedStatus,
                                                originalLastError = rejection,
                                                originalCreatedAt = operation.createdAt,
                                                openedByUserId = session.id,
                                                openedByRole = session.role.name,
                                                openedReason = rejection,
                                                openedAt = now
                                            )
                                        )
                                    } else {
                                        require(
                                            existingEvidence.originalEntityType == operation.entityType &&
                                                existingEvidence.originalAction == operation.action &&
                                                existingEvidence.originalPayloadJson == operation.payloadJson &&
                                                existingEvidence.originalIdempotencyKey == operation.idempotencyKey &&
                                                existingEvidence.originalStatus == quarantinedStatus &&
                                                existingEvidence.originalLastError == rejection &&
                                                existingEvidence.originalCreatedAt == operation.createdAt
                                        ) { "OUTBOX_RECONCILIATION_EVIDENCE_MISMATCH" }
                                    }
                                    pendingDao.updateOperation(quarantinedOperation)
                                    batchFailed++
                                }
                                else -> error("WORKER_PUSH_RESULT_INCOMPLETE")
                            }
                        }
                    }
                    acknowledgedCount += batchAcknowledged
                    failedCount += batchFailed
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (error: Exception) {
                    batch.forEach { operation ->
                        pendingDao.updateOperation(operation.copy(
                            status = "FAILED",
                            retryCount = operation.retryCount + 1,
                            lastError = error.message ?: "WORKER_PUSH_ACK_PERSIST_FAILED"
                        ))
                    }
                    failedCount += batch.size
                    break
                }
            }

            // Push cursors are deliberately not committed here. Pull applies every
            // resulting server event and its cursor in the same Room transaction.
            var pullCursor = cursorDao.getCursor()?.lastCursor ?: 0L
            var pinnedHighWatermark: Long? = null
            var completedAllPages = false
            for (pageIndex in 0 until MAX_PULL_PAGES) {
                val page = readTransport.pull(
                    origin,
                    afterCursor = pullCursor,
                    limit = PULL_PAGE_SIZE,
                    throughCursor = pinnedHighWatermark
                )
                if (pinnedHighWatermark == null) {
                    pinnedHighWatermark = page.highWatermark
                } else {
                    require(page.highWatermark == pinnedHighWatermark) {
                        "WORKER_PULL_WATERMARK_CHANGED"
                    }
                }
                require(page.nextCursor <= pinnedHighWatermark) {
                    "WORKER_PULL_CURSOR_BEYOND_WATERMARK"
                }
                if (page.hasMore) {
                    require(page.nextCursor > pullCursor) { "WORKER_PULL_CURSOR_STALLED" }
                } else {
                    require(page.nextCursor == pinnedHighWatermark) {
                        "WORKER_PULL_FINAL_CURSOR_BEHIND_WATERMARK"
                    }
                }
                try {
                    applier.applyPullPage(
                        events = page.events,
                        afterCursor = pullCursor,
                        nextCursor = page.nextCursor,
                        highWatermark = pinnedHighWatermark,
                        authorizedStoreIds = session.allowedStoreIds,
                        vendor = session.role == UserRole.VENDEUR
                    )
                } catch (error: Exception) {
                    // A partially populated identity map can outlive a completed bootstrap.
                    // Repair it only for the precise missing-CUSTOMER condition, then replay
                    // the same page at the unchanged cursor. All writes remain transactional.
                    if (error.message != "REMOTE_IDENTITY_REQUIRED_CUSTOMER" ||
                        session.role == UserRole.VENDEUR) throw error
                    val snapshot = readTransport.bootstrap(origin)
                    require(snapshot.storeIds.toSet() == session.allowedStoreIds) {
                        "BOOTSTRAP_STORE_GRANTS_MISMATCH"
                    }
                    require(snapshot.cursor >= pullCursor) { "BOOTSTRAP_CURSOR_BEHIND_LOCAL" }
                    applier.applyBootstrap(
                        snapshot.raw.getJSONObject("snapshot"),
                        pullCursor,
                        snapshot.storeIds,
                        session.allowedStoreIds,
                        vendor = false
                    )
                    applier.applyPullPage(
                        events = page.events,
                        afterCursor = pullCursor,
                        nextCursor = page.nextCursor,
                        highWatermark = pinnedHighWatermark,
                        authorizedStoreIds = session.allowedStoreIds,
                        vendor = false
                    )
                }
                pullCursor = page.nextCursor
                if (!page.hasMore) {
                    completedAllPages = true
                    break
                }
            }
            require(completedAllPages) { "WORKER_PULL_PAGE_LIMIT_REACHED" }

            if (legacyBlockedCount > 0) {
                SyncPushResult.PartialError(
                    acknowledgedCount, legacyBlockedCount,
                    "LEGACY_PROTOCOL_V2_OUTBOX_BLOCKED: old pending records are preserved; reconcile before manual resubmission."
                )
            } else if (failedCount + quarantinedCount == 0) {
                SyncPushResult.Success(acknowledgedCount, pullCursor)
            } else {
                SyncPushResult.PartialError(
                    acknowledgedCount, failedCount + quarantinedCount,
                    "Nisy mutation nolavin'ny Worker; jereo ny antony ao amin'ny outbox."
                )
            }
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (error: Exception) {
            SyncPushResult.PartialError(
                acknowledgedCount,
                maxOf(failedCount, 1),
                error.message ?: "WORKER_V1_SYNC_FAILED"
            )
        }
    }

    /**
     * Persist the server's authoritative entity version atomically with the outbox ACK.
     * Without this, a LOCAL_CREATED entity would keep retrying with expectedVersion=0
     * after its first successful create and every later update would conflict.
     */
    private suspend fun persistAcknowledgedServerVersion(
        operation: PendingSyncOperationEntity,
        serverVersion: Long?
    ) {
        val type = operation.entityType
        if (type !in setOf("PRODUCT", "CUSTOMER", "CUSTOMER_ACCOUNT", "STOCK")) return
        val version = serverVersion ?: error("WORKER_PUSH_SERVER_VERSION_MISSING")
        require(version > 0L) { "WORKER_PUSH_SERVER_VERSION_INVALID" }
        val payload = org.json.JSONObject(operation.payloadJson)
        val serverId = when (type) {
            "PRODUCT", "STOCK" -> payload.optString("productId")
            "CUSTOMER", "CUSTOMER_ACCOUNT" -> payload.optString("entityId")
            else -> ""
        }.trim()
        require(serverId.isNotBlank() && serverId != "null") {
            "WORKER_PUSH_SERVER_ID_MISSING"
        }
        val storeId = if (type == "CUSTOMER_ACCOUNT" || type == "STOCK") {
            payload.optString("storeId").trim()
        } else ""
        val dao = database.remoteEntityServerVersionDao()
        val current = dao.get(type, serverId, storeId)?.serverVersion ?: 0L
        if (version > current) {
            dao.put(com.example.data.local.entity.RemoteEntityServerVersionEntity(
                entityType = type,
                serverId = serverId,
                storeId = storeId,
                serverVersion = version
            ))
        }
    }

    /**
     * Optimistic concurrency is keyed by the exact server UUID and store scope.
     * Global entities may start at zero only when LOCAL_CREATED. Store-scoped rows
     * may start at zero for LOCAL_CREATED entities or when the scoped local row is
     * absent; imported existing scoped rows without a version are blocked.
     */
    private suspend fun resolveExpectedVersions(
        operations: List<PendingSyncOperationEntity>,
        authorizedStoreIds: Set<String>
    ): Map<String, Long> {
        val identityDao = database.remoteEntityIdentityDao()
        val versionDao = database.remoteEntityServerVersionDao()
        return operations.mapNotNull { operation ->
            val type = operation.entityType
            if (type !in setOf("PRODUCT", "CUSTOMER", "CUSTOMER_ACCOUNT", "STOCK")) {
                return@mapNotNull null
            }
            val payload = org.json.JSONObject(operation.payloadJson)
            val serverId = when (type) {
                "PRODUCT", "STOCK" -> payload.optString("productId")
                "CUSTOMER", "CUSTOMER_ACCOUNT" -> payload.optString("entityId")
                else -> ""
            }.trim()
            require(serverId.isNotBlank() && serverId != "null") {
                "EXPECTED_VERSION_SERVER_ID_MISSING"
            }
            val identityType = if (type == "PRODUCT" || type == "STOCK") "PRODUCT" else "CUSTOMER"
            val identity = identityDao.getByServerId(identityType, serverId)
                ?: error("EXPECTED_VERSION_IDENTITY_MAPPING_MISSING")
            val storeId = if (type == "CUSTOMER_ACCOUNT" || type == "STOCK") {
                payload.optString("storeId").trim().also {
                    require(it in setOf("A1", "A2", "A3", "A4", "A5")) {
                        "EXPECTED_VERSION_STORE_INVALID"
                    }
                    require(it in authorizedStoreIds) {
                        "EXPECTED_VERSION_STORE_OUT_OF_SCOPE"
                    }
                }
            } else ""
            val persistedVersion = versionDao.get(type, serverId, storeId)?.serverVersion
            val version = persistedVersion ?: when (type) {
                // These entities have global identity and global server versions.
                "PRODUCT", "CUSTOMER" -> {
                    if (identity.origin == com.example.data.local.entity.RemoteEntityIdentityEntity.LOCAL_CREATED) {
                        0L
                    } else {
                        error("EXPECTED_VERSION_SERVER_VERSION_MISSING")
                    }
                }
                // These entities are scoped by store. A globally imported product/customer
                // can legitimately have no row yet in this particular store. Only treat
                // that as a create when the corresponding local scoped row is also absent.
                "STOCK" -> {
                    if (identity.origin != com.example.data.local.entity.RemoteEntityIdentityEntity.LOCAL_CREATED) {
                        require(database.storeStockDao().getStock(identity.localId, storeId) == null) {
                            "EXPECTED_VERSION_SERVER_VERSION_MISSING"
                        }
                    }
                    0L
                }
                "CUSTOMER_ACCOUNT" -> {
                    if (identity.origin != com.example.data.local.entity.RemoteEntityIdentityEntity.LOCAL_CREATED) {
                        require(database.customerDao().getCustomerStoreAccountEntity(identity.localId, storeId) == null) {
                            "EXPECTED_VERSION_SERVER_VERSION_MISSING"
                        }
                    }
                    0L
                }
                else -> error("EXPECTED_VERSION_ENTITY_UNSUPPORTED")
            }
            require(version >= 0L) { "EXPECTED_VERSION_INVALID" }
            operation.idempotencyKey to version
        }.toMap()
    }

}
