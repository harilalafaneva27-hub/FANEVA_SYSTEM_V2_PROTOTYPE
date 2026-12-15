package com.example.data.security

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.net.URI

/**
 * Signed HTTP boundary for the Worker v1 authentication lifecycle.
 * The exact UTF-8 byte array passed to DeviceRequestSigner is the byte array
 * written to OkHttp; callers must not re-serialize or mutate it afterwards.
 *
 * This class performs no requests until one of its methods is explicitly called.
 */
class WorkerAuthTransport(
    baseUrl: String,
    private val signer: DeviceRequestSigner,
    private val client: OkHttpClient = OkHttpClient(),
) {
    private val baseUrl: String = validateBaseUrl(baseUrl)
    private val jsonMediaType = "application/json; charset=utf-8".toMediaType()

    data class HttpResult(val statusCode: Int, val body: String) {
        val isSuccessful: Boolean get() = statusCode in 200..299
    }

    suspend fun enroll(): HttpResult {
        val identity = signer.identity()
        val body = """{"deviceId":"${identity.deviceId}","publicKeySpkiB64Url":"${identity.publicKeySpkiB64Url}"}"""
        return execute("POST", "/v1/devices/enroll", body, null)
    }

    suspend fun bootstrap(jsonBody: String): HttpResult =
        execute("POST", "/v1/auth/bootstrap", jsonBody, null)

    /** Explicit recovery of an existing ADMIN onto an enrolled PENDING device. */
    suspend fun recoverAdminDevice(jsonBody: String): HttpResult =
        execute("POST", "/v1/auth/device-recovery", jsonBody, null)

    suspend fun login(jsonBody: String): HttpResult =
        execute("POST", "/v1/auth/login", jsonBody, null)

    suspend fun validateSession(accessToken: String): HttpResult =
        execute("GET", "/v1/auth/session", "", accessToken)

    suspend fun logout(accessToken: String): HttpResult =
        execute("POST", "/v1/auth/logout", "{}", accessToken)

    private suspend fun execute(
        method: String,
        path: String,
        jsonBody: String,
        accessToken: String?,
    ): HttpResult = withContext(Dispatchers.IO) {
        require(path.startsWith("/") && '?' !in path && '#' !in path) { "WORKER_PATH_INVALID" }
        if (accessToken != null) {
            require(accessToken.matches(Regex("[A-Za-z0-9_-]{43}"))) { "WORKER_SESSION_TOKEN_INVALID" }
        }
        val bodyBytes = jsonBody.toByteArray(Charsets.UTF_8)
        val proof = signer.sign(method, path, bodyBytes)
        val requestBody = if (method == "GET") null else bodyBytes.toRequestBody(jsonMediaType)
        val builder = Request.Builder()
            .url(baseUrl + path)
            .header("Accept", "application/json")
            .header("User-Agent", WorkerHttpHeaders.USER_AGENT)
            .header("X-Faneva-Device-Id", proof.deviceId)
            .header("X-Faneva-Timestamp", proof.timestamp)
            .header("X-Faneva-Nonce", proof.nonce)
            .header("X-Faneva-Signature", proof.signature)
        if (accessToken != null) builder.header("Authorization", "Bearer $accessToken")
        when (method) {
            "GET" -> builder.get()
            "POST" -> builder.post(requestBody!!)
            else -> error("WORKER_METHOD_UNSUPPORTED")
        }
        client.newCall(builder.build()).execute().use { response ->
            HttpResult(response.code, response.body?.string().orEmpty())
        }
    }

    companion object {
        internal fun validateBaseUrl(value: String): String {
            val normalized = value.trim().trimEnd('/')
            require(normalized.isNotEmpty()) { "WORKER_BASE_URL_REQUIRED" }
            val uri = URI(normalized)
            require(uri.scheme == "https" && !uri.host.isNullOrBlank()) { "WORKER_HTTPS_REQUIRED" }
            require(uri.rawQuery == null && uri.rawFragment == null && uri.rawPath.orEmpty().let { it.isEmpty() || it == "/" }) {
                "WORKER_BASE_URL_INVALID"
            }
            return normalized
        }
    }
}
