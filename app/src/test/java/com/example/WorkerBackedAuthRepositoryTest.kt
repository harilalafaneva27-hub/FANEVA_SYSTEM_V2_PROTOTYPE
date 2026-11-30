package com.example.data.repository

import com.example.data.security.WorkerAuthTransport
import kotlinx.coroutines.test.runTest
import org.junit.Assert.*
import org.junit.Test

class WorkerBackedAuthRepositoryTest {
    private class FakeGateway : WorkerAuthGateway {
        var loginResult = WorkerAuthTransport.HttpResult(200, LOGIN_JSON)
        var validateResult = WorkerAuthTransport.HttpResult(200, VALIDATION_JSON)
        var logoutResult = WorkerAuthTransport.HttpResult(200, """{"loggedOut":true}""")
        var loginCalls = 0
        var validateCalls = 0
        var logoutCalls = 0
        override suspend fun login(jsonBody: String): WorkerAuthTransport.HttpResult {
            loginCalls++
            assertTrue(jsonBody.contains("\"username\":\"admin.user\""))
            assertTrue(jsonBody.contains("\"password\":\"secret-password\""))
            return loginResult
        }
        override suspend fun validateSession(accessToken: String): WorkerAuthTransport.HttpResult {
            validateCalls++
            assertEquals(TOKEN, accessToken)
            return validateResult
        }
        override suspend fun logout(accessToken: String): WorkerAuthTransport.HttpResult {
            logoutCalls++
            assertEquals(TOKEN, accessToken)
            return logoutResult
        }
    }

    private class FakeCredentials : WorkerSessionCredentials {
        var stored: WorkerSessionCredentials.Stored? = null
        override fun save(accessToken: String, expiresAt: Long) {
            stored = WorkerSessionCredentials.Stored(accessToken, expiresAt)
        }
        override fun read() = stored
        override fun clear() { stored = null }
    }

    @Test fun loginPersistsOnlyValidatedServerSession() = runTest {
        val gateway = FakeGateway()
        val credentials = FakeCredentials()
        val repository = WorkerBackedAuthRepository(gateway, credentials)
        val result = repository.login("admin.user", "secret-password".toCharArray())
        assertTrue(result is AuthResult.Success)
        assertEquals(TOKEN, credentials.stored?.accessToken)
        assertEquals(1, gateway.loginCalls)
    }

    @Test fun invalidLoginResponseDoesNotPersistToken() = runTest {
        val gateway = FakeGateway().apply {
            loginResult = WorkerAuthTransport.HttpResult(200, """{"principal":{},"session":{}}""")
        }
        val credentials = FakeCredentials()
        val result = WorkerBackedAuthRepository(gateway, credentials)
            .login("admin.user", "secret-password".toCharArray())
        assertTrue(result is AuthResult.Failure)
        assertNull(credentials.stored)
    }

    @Test fun sessionRestoreRequiresWorkerValidation() = runTest {
        val gateway = FakeGateway()
        val credentials = FakeCredentials().apply {
            stored = WorkerSessionCredentials.Stored(TOKEN, 4_102_444_800L)
        }
        val result = WorkerBackedAuthRepository(gateway, credentials).restoreSession()
        assertTrue(result is AuthResult.Success)
        assertEquals(1, gateway.validateCalls)
    }

    @Test fun unauthorizedSessionClearsEncryptedCredential() = runTest {
        val gateway = FakeGateway().apply {
            validateResult = WorkerAuthTransport.HttpResult(401, """{"error":"unauthorized"}""")
        }
        val credentials = FakeCredentials().apply {
            stored = WorkerSessionCredentials.Stored(TOKEN, 4_102_444_800L)
        }
        val result = WorkerBackedAuthRepository(gateway, credentials).restoreSession()
        assertTrue(result is AuthResult.Failure)
        assertNull(credentials.stored)
    }

    @Test fun logoutClearsCredentialOnlyAfterConfirmedServerResponse() = runTest {
        val gateway = FakeGateway().apply {
            logoutResult = WorkerAuthTransport.HttpResult(503, "")
        }
        val credentials = FakeCredentials().apply {
            stored = WorkerSessionCredentials.Stored(TOKEN, 4_102_444_800L)
        }
        val result = WorkerBackedAuthRepository(gateway, credentials).logout()
        assertTrue(result.isFailure)
        assertNotNull(credentials.stored)
        gateway.logoutResult = WorkerAuthTransport.HttpResult(200, """{"loggedOut":true}""")
        assertTrue(WorkerBackedAuthRepository(gateway, credentials).logout().isSuccess)
        assertNull(credentials.stored)
    }

    companion object {
        private const val TOKEN = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
        private const val PRINCIPAL = "\"principal\":{\"principalId\":\"usr_0123456789abcdef0123456789abcdef\",\"username\":\"admin.user\",\"role\":\"ADMIN\",\"displayName\":\"Admin User\",\"storeIds\":[\"A1\"]}"
        private const val LOGIN_JSON = "{$PRINCIPAL,\"session\":{\"accessToken\":\"$TOKEN\",\"tokenType\":\"Bearer\",\"expiresAt\":4102444800}}"
        private const val VALIDATION_JSON = "{\"authenticated\":true,$PRINCIPAL}"
    }
}
