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
    /** Minimal allowlisted terminal result; never contains the original mutation payload. */
    data class MutationReadback(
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
    )
    suspend fun readbackMutation(baseUrl: String, idempotencyKey: String): MutationReadback
    suspend fun pull(
        baseUrl: String,
        afterCursor: Long,
        limit: Int = 100,
        storeId: String? = null,
        throughCursor: Long? = null,
    ): PullPage
    suspend fun bootstrap(baseUrl: String, storeId: String? = null): BootstrapSnapshot
}

internal class WorkerV1ReadTransport(
    context: Context,
    private val signer: DeviceRequestSigner = DeviceRequestSigner(),
    private val client: OkHttpClient = OkHttpClient(),
) : WorkerV1ReadGateway {
    private val sessions = WorkerSessionStore(context.applicationContext)
    private val jsonMediaType = "application/json; charset=utf-8".toMediaType()

    override suspend fun readbackMutation(
        baseUrl: String,
        idempotencyKey: String,
    ): WorkerV1ReadGateway.MutationReadback {
        require(idempotencyKey.matches(Regex("(?i)^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"))) {
            "WORKER_READBACK_IDEMPOTENCY_KEY_INVALID"
        }
        // The server looks up the original mutation under this exact device identity.
        // It independently authorizes the active ADMIN session and all original store scopes.
        val body = JSONObject()
            .put("originalDeviceId", signer.identity().deviceId)
            .put("idempotencyKey", idempotencyKey)
        val response = post(baseUrl, "/v1/sync/mutations/readback", body)
        return parseMutationReadback(response, idempotencyKey)
    }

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

/** Strictly parse the Worker readback allowlist and reject payload-bearing responses. */
internal fun parseMutationReadback(
    response: JSONObject,
    expectedIdempotencyKey: String,
): WorkerV1ReadGateway.MutationReadback {
    val status = response.optString("status")
    require(status in setOf("APPLIED", "REJECTED", "CONFLICT")) {
        "WORKER_READBACK_STATUS_INVALID"
    }
    val idempotencyKey = response.optString("idempotencyKey")
    require(idempotencyKey == expectedIdempotencyKey) {
        "WORKER_READBACK_IDEMPOTENCY_KEY_MISMATCH"
    }
    val entityType = response.optString("entityType")
    require(entityType in setOf("PRODUCT", "CUSTOMER", "CUSTOMER_ACCOUNT", "STOCK", "SALE", "TRANSFER", "DEBT_PAYMENT")) {
        "WORKER_READBACK_ENTITY_TYPE_INVALID"
    }
    val action = response.optString("action")
    require(action in setOf("UPSERT", "SET", "CREATE")) { "WORKER_READBACK_ACTION_INVALID" }
    val result = response.optJSONObject("result") ?: error("WORKER_READBACK_RESULT_MISSING")
    require(!result.has("payload") && !result.has("originalPayload") && !result.has("request")) {
        "WORKER_READBACK_PAYLOAD_FORBIDDEN"
    }
    require(result.optString("idempotencyKey") == expectedIdempotencyKey &&
        result.optString("status") == status) {
        "WORKER_READBACK_RESULT_MISMATCH"
    }
    fun optionalString(key: String): String? {
        if (!result.has(key) || result.isNull(key)) return null
        return result.optString(key).also { require(it.length <= 128) { "WORKER_READBACK_FIELD_INVALID" } }
    }
    fun optionalLong(key: String): Long? {
        if (!result.has(key) || result.isNull(key)) return null
        val raw = result.get(key)
        require(raw is Number) { "WORKER_READBACK_FIELD_INVALID" }
        val value = raw.toDouble()
        require(value.isFinite() && value >= 0.0 && value <= Long.MAX_VALUE.toDouble() && value % 1.0 == 0.0) {
            "WORKER_READBACK_FIELD_INVALID"
        }
        return raw.toLong()
    }
    val createdAt = response.optLong("createdAt", -1L)
    require(createdAt >= 0L) { "WORKER_READBACK_CREATED_AT_INVALID" }
    return WorkerV1ReadGateway.MutationReadback(
        idempotencyKey = idempotencyKey,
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
        createdAt = createdAt,
    )
}
