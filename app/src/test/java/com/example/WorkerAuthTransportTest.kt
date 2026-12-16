package com.example

import com.example.data.security.WorkerAuthTransport
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test

class WorkerAuthTransportTest {
    @Test
    fun acceptsHttpsOriginAndNormalizesTrailingSlash() {
        assertEquals(
            "https://api.example.test",
            WorkerAuthTransport.validateBaseUrl("  https://api.example.test/  ")
        )
    }

    @Test
    fun rejectsHttpAndEmptyBaseUrls() {
        assertThrows(IllegalArgumentException::class.java) {
            WorkerAuthTransport.validateBaseUrl("http://api.example.test")
        }
        assertThrows(IllegalArgumentException::class.java) {
            WorkerAuthTransport.validateBaseUrl("")
        }
    }

    @Test
    fun rejectsBaseUrlWithPathQueryOrFragment() {
        listOf(
            "https://api.example.test/v1",
            "https://api.example.test?debug=1",
            "https://api.example.test#fragment",
        ).forEach { value ->
            assertThrows(IllegalArgumentException::class.java) {
                WorkerAuthTransport.validateBaseUrl(value)
            }
        }
    }
    @Test
    fun usesExplicitNonBrowserWorkerUserAgent() {
        assertEquals(
            "FANEVA-SYSTEM-V2 (Android)",
            com.example.data.security.WorkerHttpHeaders.USER_AGENT
        )
    }

}
