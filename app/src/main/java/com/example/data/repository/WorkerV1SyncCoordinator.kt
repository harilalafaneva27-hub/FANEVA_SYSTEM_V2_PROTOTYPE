package com.example.data.repository

import android.content.Context
import com.example.data.local.FanevaDatabase
import com.example.data.local.entity.PendingSyncOperationEntity
import com.example.data.local.entity.SyncCursorEntity
import com.example.data.security.WorkerSyncTransport
import com.example.data.security.WorkerV1PushGateway
import com.example.data.security.WorkerV1ReadGateway
import com.example.data.security.WorkerV1ReadTransport
import com.example.domain.model.UserRole
import com.example.domain.model.UserSession
import kotlinx.coroutines.CancellationException

/** A sync engine that uses only authenticated, device-signed Worker protocol v1. */
interface WorkerV1SyncEngine {
    suspend fun sync(baseUrl: String, session: UserSession): SyncPushResult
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

    override suspend fun sync(baseUrl: String, session: UserSession): SyncPushResult {
        val initialCursor = cursorDao.getCursor() ?: SyncCursorEntity()
        if (!initialCursor.isSimulatedOnline) {
            val count = pendingDao.getPendingOperationsSnapshot().count {
                it.status == "PENDING" || it.status == "FAILED"
            }
            return SyncPushResult.Offline(count, "Mode hors-ligne actif. Aucune requête Worker n'a été envoyée.")
        }
        val origin = baseUrl.trim().ifBlank { configuredBaseUrl.trim() }
        if (origin.isBlank()) {
            return SyncPushResult.ServerNotConfigured(
                pendingDao.getPendingOperationsSnapshot().count { it.status == "PENDING" || it.status == "FAILED" },
                "Origine HTTPS Worker non configurée."
            )
        }

        var acknowledgedCount = 0
        var failedCount = 0
        return try {
            pendingDao.recoverAbandonedSyncingOperations()
            val cursor = cursorDao.getCursor() ?: SyncCursorEntity()
            var pending = pendingDao.getPendingOperationsSnapshot()
                .filter { it.status == "PENDING" || it.status == "FAILED" }
            val identityCount = database.remoteEntityIdentityDao().countAll()

            // First contact: bootstrap is the only safe way to establish server UUID mappings.
            if (identityCount == 0) {
                require(cursor.lastCursor == 0L) { "BOOTSTRAP_REQUIRED_CURSOR_NOT_ZERO" }
                require(pending.isEmpty()) { "BOOTSTRAP_BLOCKED_PENDING_OUTBOX" }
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
                    pushTransport.push(origin, batch)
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
                for (operation in batch) {
                    when (operation.idempotencyKey) {
                        in outcome.appliedKeys -> {
                            pendingDao.updateOperation(operation.copy(
                                status = "SYNCED", syncedAt = now, lastError = null
                            ))
                            acknowledgedCount++
                        }
                        in outcome.rejected.keys -> {
                            pendingDao.updateOperation(operation.copy(
                                status = "FAILED",
                                retryCount = operation.retryCount + 1,
                                lastError = outcome.rejected[operation.idempotencyKey]
                            ))
                            failedCount++
                        }
                        else -> error("WORKER_PUSH_RESULT_INCOMPLETE")
                    }
                }
            }

            // Push cursors are deliberately not committed here. Pull applies every
            // resulting server event and its cursor in the same Room transaction.
            var pullCursor = cursorDao.getCursor()?.lastCursor ?: 0L
            var completedAllPages = false
            for (pageIndex in 0 until MAX_PULL_PAGES) {
                val page = readTransport.pull(origin, afterCursor = pullCursor, limit = PULL_PAGE_SIZE)
                if (page.hasMore) require(page.nextCursor > pullCursor) {
                    "WORKER_PULL_CURSOR_STALLED"
                }
                applier.applyPullPage(
                    events = page.events,
                    afterCursor = pullCursor,
                    nextCursor = page.nextCursor,
                    highWatermark = page.highWatermark,
                    authorizedStoreIds = session.allowedStoreIds,
                    vendor = session.role == UserRole.VENDEUR
                )
                pullCursor = page.nextCursor
                if (!page.hasMore) {
                    completedAllPages = true
                    break
                }
            }
            require(completedAllPages) { "WORKER_PULL_PAGE_LIMIT_REACHED" }

            if (failedCount == 0) {
                SyncPushResult.Success(acknowledgedCount, pullCursor)
            } else {
                SyncPushResult.PartialError(
                    acknowledgedCount, failedCount,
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

    companion object {
        private const val PULL_PAGE_SIZE = 100
        private const val MAX_PULL_PAGES = 100
    }
}
