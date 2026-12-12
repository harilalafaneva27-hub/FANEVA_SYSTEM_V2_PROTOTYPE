package com.example.data.security

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Test

class WorkerSyncHttpClientTest {
    @Test
    fun usesBoundedTimeoutsAndDisablesAutomaticNonceReuseRetries() {
        val client = WorkerSyncHttpClient.create()

        assertEquals(20_000, client.connectTimeoutMillis)
        assertEquals(30_000, client.writeTimeoutMillis)
        assertEquals(45_000, client.readTimeoutMillis)
        assertEquals(60_000, client.callTimeoutMillis)
        assertFalse(client.retryOnConnectionFailure)
    }
}
