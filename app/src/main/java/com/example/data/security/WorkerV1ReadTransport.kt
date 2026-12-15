package com.example.data.security

import android.content.Context
import org.json.JSONObject
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.net.URI

/**
 * Signed read-side transport for Worker protocol v1.
 *
 * This deliberately returns validated JSON envelopes rather than mutating Room:
 * applying a bootstrap or event page must be coordinated with UUID mappings,
 * server versions and the cursor in one Room transaction by the sync repository.
 */
data class WorkerMutationReadback(
    val idempotencyKey: String,
    val entityType: String,
    val action: String,
    val status: String,
    val error: String?,
    val entityId: String?,
    val version: Long?,
    val serverCursor: Long?,
    val serverVersion: Long?,
    val sourceVersion: Long?,
    val destinationVersion: Long?,
    val createdAt: Long,
    /** Local observation time; stale cached readbacks cannot authorize replacement preparation. */
    val observedAtMs: Long = System.currentTimeMillis(),
)

internal interface WorkerV1ReadGateway {
    data class PullPage(
        val events: List<JSONObject>,
        val nextCursor: Long,
        val highWatermark: Long,
        val hasMore: Boolean,
        val raw: JSONObject,
    )
    data class BootstrapSnapshot(
        val products: List<JSONObject>,
        val customers: List<JSONObject>,
        val stocks: List<JSONObject>,
        val cursor: Long,
        val storeIds: List<String>,
        val raw: JSONObject,
    )
    suspend fun pull(
        baseUrl: String,
        afterCursor: Long,
        limit: Int = 100,
        storeId: String? = null,
        throughCursor: Long? = null,
    ): PullPage
    suspend fun bootstrap(baseUrl: String, storeId: String? = null): BootstrapSnapshot

    /** Read-only, server-authoritative lookup of one mutation previously sent by this device. */
    suspend fun readMutation(baseUrl: String, idempotencyKey: String): WorkerMutationReadback =
        error("WORKER_MUTATION_READBACK_UNSUPPORTED")

    /** Sends an explicitly constructed diagnostic envelope through the normal signed session transport. */
    suspend fun pushProbe(baseUrl: String, request: JSONObject): JSONObject =
        error("WORKER_DIAGNOSTIC_PUSH_UNSUPPORTED")
}

internal class WorkerV1ReadTransport(
    context: Context,
    private val signer: DeviceRequestSigner = DeviceRequestSigner(),
    private val client: OkHttpClient = WorkerSyncHttpClient.create(),
) : WorkerV1ReadGateway {
    private val sessions = WorkerSessionStore(context.applicationContext)
    private val jsonMediaType = "application/json; charset=utf-8".toMediaType()

    override suspend fun pull(
        baseUrl: String,
        afterCursor: Long,
        limit: Int,
        storeId: String?,
        throughCursor: Long?,
    ): WorkerV1ReadGateway.PullPage {
        require(afterCursor >= 0L) { "WORKER_PULL_CURSOR_INVALID" }
        require(limit in 1..200) { "WORKER_PULL_LIMIT_INVALID" }
        require(throughCursor == null || throughCursor >= afterCursor) {
            "WORKER_PULL_WATERMARK_INVALID"
        }
        val body = JSONObject()
            .put("afterCursor", afterCursor)
            .put("limit", limit)
        if (storeId != null) body.put("storeId", storeId)
        if (throughCursor != null) body.put("throughCursor", throughCursor)
        val response = post(baseUrl, "/v1/sync/pull", body)
        require(response.optInt("protocolVersion", -1) == 1) {
            "WORKER_PULL_PROTOCOL_INVALID"
        }
        val eventsJson = response.optJSONArray("events")
            ?: error("WORKER_PULL_EVENTS_MISSING")
        val events = (0 until eventsJson.length()).map { index ->
            eventsJson.optJSONObject(index) ?: error("WORKER_PULL_EVENT_INVALID")
        }
        val next = response.optLong("nextCursor", -1L)
        val high = response.optLong("highWatermark", -1L)
        require(next >= afterCursor && high >= next) { "WORKER_PULL_CURSOR_INVALID" }
        require(response.has("hasMore") && response.opt("hasMore") is Boolean) {
            "WORKER_PULL_HAS_MORE_INVALID"
        }
        return WorkerV1ReadGateway.PullPage(events, next, high, response.getBoolean("hasMore"), response)
    }

    override suspend fun pushProbe(baseUrl: String, request: JSONObject): JSONObject {
        require(request.optInt("protocolVersion", -1) == 1) { "WORKER_DIAGNOSTIC_PROTOCOL_INVALID" }
        val mutations = request.optJSONArray("mutations")
            ?: error("WORKER_DIAGNOSTIC_MUTATIONS_MISSING")
        require(mutations.length() == 2) { "WORKER_DIAGNOSTIC_MUTATION_COUNT_INVALID" }
        return post(baseUrl, "/v1/sync/push", request)
    }

    override suspend fun readMutation(
        baseUrl: String,
        idempotencyKey: String,
    ): WorkerMutationReadback {
        require(idempotencyKey.matches(Regex("[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89aAbB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}"))) {
            "WORKER_READBACK_IDEMPOTENCY_KEY_INVALID"
        }
        val body = JSONObject()
            .put("originalDeviceId", signer.identity().deviceId)
            .put("idempotencyKey", idempotencyKey)
        val response = post(baseUrl, "/v1/sync/mutations/readback", body)
        return parseMutationReadback(response, idempotencyKey)
    }

    override suspend fun bootstrap(baseUrl: String, storeId: String?): WorkerV1ReadGateway.BootstrapSnapshot {
        val body = JSONObject()
        if (storeId != null) body.put("storeId", storeId)
        val response = post(baseUrl, "/v1/sync/bootstrap", body)
        require(response.optInt("protocolVersion", -1) == 1) {
            "WORKER_BOOTSTRAP_PROTOCOL_INVALID"
        }
        val snapshot = response.optJSONObject("snapshot")
            ?: error("WORKER_BOOTSTRAP_SNAPSHOT_MISSING")
        fun rows(key: String): List<JSONObject> {
            val array = snapshot.optJSONArray(key) ?: error("WORKER_BOOTSTRAP_${key.uppercase()}_MISSING")
            return (0 until array.length()).map { index ->
                array.optJSONObject(index) ?: error("WORKER_BOOTSTRAP_${key.uppercase()}_ROW_INVALID")
            }
        }
        val cursor = response.optLong("cursor", -1L)
        require(cursor >= 0L) { "WORKER_BOOTSTRAP_CURSOR_INVALID" }
        val storesArray = response.optJSONArray("storeIds")
            ?: error("WORKER_BOOTSTRAP_STORES_MISSING")
        val stores = (0 until storesArray.length()).map { index ->
            storesArray.optString(index).also { require(it.matches(Regex("A[1-5]")) ) {
                "WORKER_BOOTSTRAP_STORE_INVALID"
            } }
        }
        require(stores.isNotEmpty()) { "WORKER_BOOTSTRAP_STORES_EMPTY" }
        return WorkerV1ReadGateway.BootstrapSnapshot(
            products = rows("products"),
            customers = rows("customers"),
            stocks = rows("stocks"),
            cursor = cursor,
            storeIds = stores,
            raw = response,
        )
    }

    private suspend fun post(baseUrl: String, path: String, body: JSONObject): JSONObject =
        withContext(Dispatchers.IO) {
            val session = sessions.read() ?: error("WORKER_SESSION_REQUIRED")
            require(session.expiresAt > System.currentTimeMillis() / 1000L) {
                "WORKER_SESSION_EXPIRED"
            }
            val base = validateBaseUrl(baseUrl)
            // Sign and transmit exactly the same UTF-8 representation.
            val bytes = body.toString().toByteArray(Charsets.UTF_8)
            val proof = signer.sign("POST", path, bytes)
            val request = Request.Builder()
                .url(base + path)
                .post(bytes.toRequestBody(jsonMediaType))
                .header("Accept", "application/json")
                .header("User-Agent", WorkerHttpHeaders.USER_AGENT)
                .header("Authorization", "Bearer ${session.accessToken}")
                .header("X-Faneva-Device-Id", proof.deviceId)
                .header("X-Faneva-Timestamp", proof.timestamp)
                .header("X-Faneva-Nonce", proof.nonce)
                .header("X-Faneva-Signature", proof.signature)
                .build()
            client.newCall(request).execute().use { response ->
                val text = response.body?.string().orEmpty()
                if (!response.isSuccessful) {
                    throw IllegalStateException("WORKER_SYNC_HTTP_${response.code}:${text.take(160)}")
                }
                require(text.isNotBlank()) { "WORKER_SYNC_RESPONSE_EMPTY" }
                JSONObject(text)
            }
        }

    private fun validateBaseUrl(value: String): String {
        val normalized = value.trim().trimEnd('/')
        require(normalized.isNotEmpty()) { "WORKER_BASE_URL_REQUIRED" }
        val uri = URI(normalized)
        require(uri.scheme == "https" && !uri.host.isNullOrBlank()) { "WORKER_HTTPS_REQUIRED" }
        require(uri.rawQuery == null && uri.rawFragment == null &&
            uri.rawPath.orEmpty().let { it.isEmpty() || it == "/" }) {
            "WORKER_BASE_URL_INVALID"
        }
        return normalized
    }
}

/** Strictly parse the server's allowlisted readback envelope; never accept payload data. */
internal fun parseMutationReadback(
    response: JSONObject,
    expectedIdempotencyKey: String,
): WorkerMutationReadback {
    val allowedTopLevel = setOf("idempotencyKey", "entityType", "action", "status", "result", "createdAt")
    require(response.keys().asSequence().all { it in allowedTopLevel } &&
        allowedTopLevel.all(response::has)) { "WORKER_READBACK_ENVELOPE_INVALID" }
    val key = response.optString("idempotencyKey")
    require(key == expectedIdempotencyKey) { "WORKER_READBACK_IDEMPOTENCY_KEY_MISMATCH" }
    val entityType = response.optString("entityType")
    require(entityType in setOf("PRODUCT", "CUSTOMER", "CUSTOMER_ACCOUNT", "STOCK", "SALE", "TRANSFER", "DEBT_PAYMENT")) {
        "WORKER_READBACK_ENTITY_TYPE_INVALID"
    }
    val action = response.optString("action")
    require(action in setOf("CREATE", "UPSERT", "SET")) {
        "WORKER_READBACK_ACTION_INVALID"
    }
    val status = response.optString("status")
    require(status in setOf("APPLIED", "REJECTED", "CONFLICT")) {
        "WORKER_READBACK_STATUS_INVALID"
    }
    val result = response.optJSONObject("result") ?: error("WORKER_READBACK_RESULT_INVALID")
    val allowedResult = setOf(
        "idempotencyKey", "status", "error", "entityId", "version",
        "serverCursor", "serverVersion", "sourceVersion", "destinationVersion"
    )
    require(result.keys().asSequence().all { it in allowedResult } &&
        result.has("idempotencyKey") && result.has("status")) {
        "WORKER_READBACK_RESULT_FIELDS_INVALID"
    }
    require(result.optString("idempotencyKey") == key && result.optString("status") == status) {
        "WORKER_READBACK_RESULT_MISMATCH"
    }
    fun optionalString(name: String): String? {
        if (!result.has(name) || result.isNull(name)) return null
        val value = result.opt(name)
        require(value is String && value.length <= 128) { "WORKER_READBACK_" + name.uppercase() + "_INVALID" }
        return value
    }
    fun optionalLong(name: String): Long? {
        if (!result.has(name) || result.isNull(name)) return null
        val value = result.opt(name)
        require(value is Number) { "WORKER_READBACK_" + name.uppercase() + "_INVALID" }
        val number = value.toDouble()
        require(number.isFinite() && number >= 0.0 && number <= 9007199254740991.0 &&
            number % 1.0 == 0.0) { "WORKER_READBACK_" + name.uppercase() + "_INVALID" }
        return number.toLong()
    }
    val createdAtValue = response.opt("createdAt")
    require(createdAtValue is Number && createdAtValue.toDouble().isFinite() &&
        createdAtValue.toDouble() >= 0.0 && createdAtValue.toDouble() <= 9007199254740991.0 && createdAtValue.toDouble() % 1.0 == 0.0) {
        "WORKER_READBACK_CREATED_AT_INVALID"
    }
    return WorkerMutationReadback(
        idempotencyKey = key,
        entityType = entityType,
        action = action,
        status = status,
        error = optionalString("error"),
        entityId = optionalString("entityId"),
        version = optionalLong("version"),
        serverCursor = optionalLong("serverCursor"),
        serverVersion = optionalLong("serverVersion"),
        sourceVersion = optionalLong("sourceVersion"),
        destinationVersion = optionalLong("destinationVersion"),
        createdAt = createdAtValue.toString().toDouble().toLong(),
    )
}
