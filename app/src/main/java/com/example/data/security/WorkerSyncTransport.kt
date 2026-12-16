package com.example.data.security

import android.content.Context
import com.example.data.local.entity.PendingSyncOperationEntity
import com.example.data.repository.WorkerV1BusinessMutationAdapter
import com.example.data.repository.WorkerV1PushResponseParser
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.net.URI

/**
 * Authenticated and device-signed Worker v1 PUSH transport.
 * The same UTF-8 bytes are signed and sent; no request is issued without a
 * currently valid encrypted Worker session.
 */
internal interface WorkerV1PushGateway {
    data class Outcome(
        val appliedKeys: Set<String>,
        val rejected: Map<String, String>,
        val nextCursor: Long?,
        val appliedVersions: Map<String, Long> = emptyMap(),
    )
    suspend fun push(url: String, operations: List<PendingSyncOperationEntity>): Outcome
    suspend fun pushWithVersions(
        url: String,
        operations: List<PendingSyncOperationEntity>,
        expectedVersions: Map<String, Long>
    ): Outcome = push(url, operations)
}

internal class WorkerSyncTransport(
    context: Context,
    private val signer: DeviceRequestSigner = DeviceRequestSigner(),
    private val client: OkHttpClient = WorkerSyncHttpClient.create(),
) : WorkerV1PushGateway {
    private val sessions = WorkerSessionStore(context.applicationContext)
    private val jsonMediaType = "application/json; charset=utf-8".toMediaType()

    override suspend fun push(
        url: String,
        operations: List<PendingSyncOperationEntity>
    ): WorkerV1PushGateway.Outcome = pushWithVersions(url, operations, emptyMap())

    override suspend fun pushWithVersions(
        url: String,
        operations: List<PendingSyncOperationEntity>,
        expectedVersions: Map<String, Long>
    ): WorkerV1PushGateway.Outcome = withContext(Dispatchers.IO) {
            val session = sessions.read() ?: error("WORKER_SESSION_REQUIRED")
            require(session.expiresAt > System.currentTimeMillis() / 1000L) {
                "WORKER_SESSION_EXPIRED"
            }
            val base = validateBaseUrl(url)
            val path = "/v1/sync/push"
            val bodyBytes = WorkerV1BusinessMutationAdapter.pushRequest(operations, expectedVersions)
                .toString()
                .toByteArray(Charsets.UTF_8)
            val proof = signer.sign("POST", path, bodyBytes)
            val request = Request.Builder()
                .url(base + path)
                .post(bodyBytes.toRequestBody(jsonMediaType))
                .header("Accept", "application/json")
                .header("User-Agent", WorkerHttpHeaders.USER_AGENT)
                .header("Authorization", "Bearer ${session.accessToken}")
                .header("X-Faneva-Device-Id", proof.deviceId)
                .header("X-Faneva-Timestamp", proof.timestamp)
                .header("X-Faneva-Nonce", proof.nonce)
                .header("X-Faneva-Signature", proof.signature)
                .build()
            client.newCall(request).execute().use { response ->
                val responseBody = response.body?.string().orEmpty()
                if (!response.isSuccessful) {
                    throw IllegalStateException(
                        "WORKER_SYNC_HTTP_${response.code}:${responseBody.take(160)}"
                    )
                }
                val expected = operations.map { it.idempotencyKey }.toSet()
                val parsed = WorkerV1PushResponseParser.parse(responseBody, expected)
                WorkerV1PushGateway.Outcome(parsed.appliedKeys, parsed.rejected, parsed.nextCursor, parsed.appliedVersions)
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
