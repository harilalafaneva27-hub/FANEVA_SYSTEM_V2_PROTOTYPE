package com.example

import com.example.data.security.canonicalDeviceRequest
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertThrows
import org.junit.Test

class DeviceRequestSignerCanonicalizationTest {
    @Test
    fun canonicalBytesMatchWorkerV1ContractExactly() {
        val actual = canonicalDeviceRequest(
            method = "post",
            pathname = "/v1/auth/login",
            timestamp = "1796060000",
            nonce = "0123456789abcdef0123456789abcdef",
            deviceId = "dev_" + "a".repeat(64),
            bodySha256 = "B".repeat(64),
        )
        val expected = (
            "FANEVA-V2-REQUEST\n" +
                "1\n" +
                "POST\n" +
                "/v1/auth/login\n" +
                "1796060000\n" +
                "0123456789abcdef0123456789abcdef\n" +
                "dev_" + "a".repeat(64) + "\n" +
                "b".repeat(64)
            ).toByteArray(Charsets.UTF_8)
        assertArrayEquals(expected, actual)
    }

    @Test
    fun rejectsQueryStringInSignedPath() {
        assertThrows(IllegalArgumentException::class.java) {
            canonicalDeviceRequest(
                "GET", "/v1/auth/session?x=1", "1796060000",
                "0123456789abcdef0123456789abcdef", "dev_" + "a".repeat(64), "b".repeat(64),
            )
        }
    }

    @Test
    fun rejectsMalformedTimestampAndBodyHash() {
        assertThrows(IllegalArgumentException::class.java) {
            canonicalDeviceRequest(
                "POST", "/v1/auth/login", "123", "0123456789abcdef0123456789abcdef",
                "dev_" + "a".repeat(64), "b".repeat(64),
            )
        }
        assertThrows(IllegalArgumentException::class.java) {
            canonicalDeviceRequest(
                "POST", "/v1/auth/login", "1796060000", "0123456789abcdef0123456789abcdef",
                "dev_" + "a".repeat(64), "not-a-hash",
            )
        }
    }
}
