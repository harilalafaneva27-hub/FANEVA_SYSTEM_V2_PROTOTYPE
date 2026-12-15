package com.example.data.repository

import com.example.data.local.FanevaDatabase
import com.example.data.local.dao.PendingSyncDao
import com.example.data.local.dao.SyncCursorDao
import com.example.data.local.entity.PendingSyncOperationEntity
import com.example.data.local.entity.SyncCursorEntity
import com.example.domain.model.UserSession
import com.example.data.security.WorkerMutationReadback
import com.squareup.moshi.JsonClass
import com.squareup.moshi.Moshi
import com.squareup.moshi.kotlin.reflect.KotlinJsonAdapterFactory
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody

@JsonClass(generateAdapter = true)
data class SyncBatchRequest(
    val protocolVersion: Int = 2,
    val deviceId: String,
    val fromCursor: Long,
    val operations: List<SyncOperationPayload>
)

@JsonClass(generateAdapter = true)
data class SyncOperationPayload(
    val mutationId: String,
    val entityType: String,
    val action: String,
    val idempotencyKey: String,
    val payloadJson: String,
    val clientTimestamp: Long
)

@JsonClass(generateAdapter = true)
data class SyncBatchResponse(
    val isSuccess: Boolean,
    val acknowledgedMutationIds: List<String> = emptyList(),
    val rejectedMutationIds: Map<String, String> = emptyMap(),
    val nextCursor: Long? = null,
    val serverMessage: String? = null
)

sealed class SyncPushResult {
    data class Success(val countSynced: Int, val updatedCursor: Long) : SyncPushResult()
    data class Offline(val pendingCount: Int, val reason: String) : SyncPushResult()
    data class ServerNotConfigured(val pendingCount: Int, val reason: String) : SyncPushResult()
    data class PartialError(val syncedCount: Int, val failedCount: Int, val error: String) : SyncPushResult()
}

interface SyncHttpClient {
    suspend fun push(url: String, request: SyncBatchRequest): SyncBatchResponse
}

class OkHttpSyncHttpClient(
    private val client: OkHttpClient = OkHttpClient(),
    private val moshi: Moshi = Moshi.Builder().add(KotlinJsonAdapterFactory()).build()
) : SyncHttpClient {
    private val mediaType = "application/json; charset=utf-8".toMediaType()
    private val requestAdapter = moshi.adapter(SyncBatchRequest::class.java)
    private val responseAdapter = moshi.adapter(SyncBatchResponse::class.java)

    override suspend fun push(url: String, request: SyncBatchRequest): SyncBatchResponse =
        withContext(Dispatchers.IO) {
            require(url.startsWith("https://")) { "L'URL du serveur doit utiliser HTTPS." }
            val body = requestAdapter.toJson(request).toRequestBody(mediaType)
            val httpRequest = Request.Builder()
                .url(url)
                .post(body)
                .header("Accept", "application/json")
                .build()
            client.newCall(httpRequest).execute().use { response ->
                val responseBody = response.body?.string().orEmpty()
                if (!response.isSuccessful) {
                    throw IllegalStateException("Réponse HTTP ${response.code}: ${responseBody.take(200)}")
                }
                require(responseBody.isNotBlank()) { "Réponse serveur vide." }
                responseAdapter.fromJson(responseBody)
                    ?: throw IllegalStateException("Réponse serveur JSON invalide.")
            }
        }
}

interface SyncRepository {
    val pendingOperations: Flow<List<PendingSyncOperationEntity>>
    val pendingCount: Flow<Int>
    val syncCursor: Flow<SyncCursorEntity?>
    val isOnlineFlow: Flow<Boolean>

    suspend fun triggerSync(): SyncPushResult
    suspend fun runDisposableConflictRejectedProbe(): DisposableSyncProbeResult =
        error("WORKER_DISPOSABLE_PROBE_UNSUPPORTED")
    suspend fun readbackQuarantinedMutation(mutationId: String): WorkerMutationReadback =
        error("WORKER_MUTATION_READBACK_UNSUPPORTED")
    suspend fun prepareQuarantinedReplacement(
        originalMutationId: String,
        readback: WorkerMutationReadback,
        input: OutboxReplacementPreparationService.Input,
    ): OutboxReplacementPreparationService.Prepared =
        error("WORKER_REPLACEMENT_PREPARATION_UNSUPPORTED")
    suspend fun prepareQuarantinedReplacementFromLocalIds(
        originalMutationId: String,
        readback: WorkerMutationReadback,
        input: OutboxReplacementPreparationService.LocalInput,
    ): OutboxReplacementPreparationService.Prepared =
        error("WORKER_REPLACEMENT_LOCAL_ID_PREPARATION_UNSUPPORTED")
    suspend fun purgeSyncedOperations()
    suspend fun setSimulatedNetwork(isOnline: Boolean)
    suspend fun setStagingUrl(url: String)
    fun setWorkerSession(session: UserSession?) {}
}

class SyncRepositoryImpl(
    private val pendingSyncDao: PendingSyncDao,
    private val syncCursorDao: SyncCursorDao,
    private val httpClient: SyncHttpClient = OkHttpSyncHttpClient(),
    private val deviceId: String = "android-client",
    private val workerV1Sync: WorkerV1SyncEngine? = null,
    private val workerBaseUrl: String = "",
    private val workerSyncEnabled: Boolean = true,
    private val database: FanevaDatabase? = null,
) : SyncRepository {
    @Volatile private var workerSession: UserSession? = null

    override fun setWorkerSession(session: UserSession?) {
        workerSession = session
    }
    override val pendingOperations: Flow<List<PendingSyncOperationEntity>> =
        pendingSyncDao.getAllPendingOperations()

    override val pendingCount: Flow<Int> = pendingSyncDao.getPendingCount()

    override val syncCursor: Flow<SyncCursorEntity?> = syncCursorDao.getCursorFlow()

    override val isOnlineFlow: Flow<Boolean> =
        syncCursorDao.getCursorFlow().map { it?.isSimulatedOnline ?: true }

    override suspend fun readbackQuarantinedMutation(
        mutationId: String
    ): WorkerMutationReadback {
        require(workerSyncEnabled) { "WORKER_SYNC_DISABLED" }
        val session = workerSession ?: error("WORKER_SESSION_REQUIRED")
        require(session.role == com.example.domain.model.UserRole.ADMIN) {
            "RECONCILIATION_ADMIN_REQUIRED"
        }
        val engine = workerV1Sync ?: error("WORKER_SYNC_ENGINE_REQUIRED")
        val cursor = syncCursorDao.getCursor() ?: SyncCursorEntity()
        require(cursor.isSimulatedOnline) { "WORKER_READBACK_BLOCKED_OFFLINE" }
        val origin = cursor.stagingApiUrl.trim().ifBlank { workerBaseUrl.trim() }
        require(origin.isNotBlank()) { "WORKER_BASE_URL_REQUIRED" }
        return engine.readbackQuarantinedMutation(origin, mutationId, session)
    }

    override suspend fun prepareQuarantinedReplacement(
        originalMutationId: String,
        readback: WorkerMutationReadback,
        input: OutboxReplacementPreparationService.Input,
    ): OutboxReplacementPreparationService.Prepared {
        require(workerSyncEnabled) { "WORKER_SYNC_DISABLED" }
        val session = workerSession ?: error("WORKER_SESSION_REQUIRED")
        require(session.role == com.example.domain.model.UserRole.ADMIN) {
            "RECONCILIATION_ADMIN_REQUIRED"
        }
        val cursor = syncCursorDao.getCursor() ?: error("WORKER_SYNC_CURSOR_REQUIRED")
        require(cursor.isSimulatedOnline) { "WORKER_READBACK_BLOCKED_OFFLINE" }
        val db = database ?: error("WORKER_REPLACEMENT_DATABASE_REQUIRED")
        val record = db.outboxReconciliationDao().getByOriginalMutationId(originalMutationId)
            ?: error("RECONCILIATION_RECORD_NOT_FOUND")
        return OutboxReplacementPreparationService(
            database = db,
            workerSyncEnabled = workerSyncEnabled,
        ).prepare(record.reconciliationId, readback, session, input)
    }
    override suspend fun prepareQuarantinedReplacementFromLocalIds(
        originalMutationId: String,
        readback: WorkerMutationReadback,
        input: OutboxReplacementPreparationService.LocalInput,
    ): OutboxReplacementPreparationService.Prepared {
        require(workerSyncEnabled) { "WORKER_SYNC_DISABLED" }
        val session = workerSession ?: error("WORKER_SESSION_REQUIRED")
        require(session.role == com.example.domain.model.UserRole.ADMIN) {
            "RECONCILIATION_ADMIN_REQUIRED"
        }
        val cursor = syncCursorDao.getCursor() ?: error("WORKER_SYNC_CURSOR_REQUIRED")
        require(cursor.isSimulatedOnline) { "WORKER_READBACK_BLOCKED_OFFLINE" }
        val db = database ?: error("WORKER_REPLACEMENT_DATABASE_REQUIRED")
        val record = db.outboxReconciliationDao().getByOriginalMutationId(originalMutationId)
            ?: error("RECONCILIATION_RECORD_NOT_FOUND")
        return OutboxReplacementPreparationService(
            database = db,
            workerSyncEnabled = workerSyncEnabled,
        ).prepareFromLocalIds(record.reconciliationId, readback, session, input)
    }

    override suspend fun triggerSync(): SyncPushResult {
        val cursor = syncCursorDao.getCursor() ?: SyncCursorEntity()
        val pendingCount = pendingSyncDao.getPendingOperationsSnapshot().count {
            it.status in setOf("PENDING", "FAILED", "CONFLICT", "REJECTED")
        }
        if (!workerSyncEnabled) {
            return SyncPushResult.ServerNotConfigured(
                pendingCount,
                "Worker sync disabled by build configuration; no remote request is permitted."
            )
        }

        // Production and normal V2 operation must use the authenticated, device-signed
        // Worker protocol v1 engine. Never fall back to the legacy unsigned protocol v2.
        val engine = workerV1Sync ?: return SyncPushResult.ServerNotConfigured(
            pendingCount,
            "Authenticated Worker v1 engine is not configured; legacy unsigned protocol v2 is disabled."
        )
        val session = workerSession ?: return SyncPushResult.PartialError(
            0,
            pendingCount,
            "WORKER_SESSION_REQUIRED"
        )
        val origin = cursor.stagingApiUrl.trim().ifBlank { workerBaseUrl.trim() }
        if (origin.isBlank()) return SyncPushResult.ServerNotConfigured(
            pendingCount,
            "Origine HTTPS Worker non configurée."
        )
        if (!cursor.isSimulatedOnline) return SyncPushResult.Offline(
            pendingCount,
            "Mode hors-ligne actif. Aucune synchronisation serveur n'a été tentée."
        )
        return engine.sync(origin, session)
    }

    override suspend fun runDisposableConflictRejectedProbe(): DisposableSyncProbeResult {
        require(workerSyncEnabled) { "WORKER_SYNC_DISABLED" }
        val session = workerSession ?: error("WORKER_SESSION_REQUIRED")
        require(session.role == com.example.domain.model.UserRole.ADMIN) {
            "DISPOSABLE_PROBE_ADMIN_REQUIRED"
        }
        val engine = workerV1Sync ?: error("WORKER_SYNC_ENGINE_REQUIRED")
        return engine.runDisposableConflictRejectedProbe(session)
    }

    override suspend fun purgeSyncedOperations() = pendingSyncDao.purgeSyncedOperations()

    override suspend fun setSimulatedNetwork(isOnline: Boolean) {
        val cursor = syncCursorDao.getCursor() ?: SyncCursorEntity()
        syncCursorDao.saveCursor(cursor.copy(isSimulatedOnline = isOnline))
    }

    override suspend fun setStagingUrl(url: String) {
        val cursor = syncCursorDao.getCursor() ?: SyncCursorEntity()
        syncCursorDao.saveCursor(cursor.copy(stagingApiUrl = url.trim()))
    }
}
