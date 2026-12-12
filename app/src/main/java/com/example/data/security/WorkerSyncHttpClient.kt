package com.example.data.security

import okhttp3.OkHttpClient
import java.util.concurrent.TimeUnit

/**
 * Shared bounded timeouts for authenticated Worker sync traffic.
 *
 * Sync requests may perform several D1 operations and can be slower on mobile
 * networks. Automatic transport retries are disabled because each signed
 * request carries a one-time nonce; the app-level outbox/idempotency protocol
 * owns any later retry with a fresh signature and nonce.
 */
internal object WorkerSyncHttpClient {
    fun create(): OkHttpClient = OkHttpClient.Builder()
        .connectTimeout(20, TimeUnit.SECONDS)
        .writeTimeout(30, TimeUnit.SECONDS)
        .readTimeout(45, TimeUnit.SECONDS)
        .callTimeout(60, TimeUnit.SECONDS)
        .retryOnConnectionFailure(false)
        .build()
}
