package com.example.data.repository

import com.example.data.security.WorkerAuthTransport
import kotlinx.coroutines.test.runTest
import org.junit.Assert.*
import org.junit.Test

class WorkerBackedAuthRepositoryTest {
    private class FakeGateway : WorkerAuthGateway {
        var enrollResult = WorkerAuthTransport.HttpResult(
            202,
            """{"enrollmentStatus":"PENDING_OWNER_VERIFICATION","deviceId":"dev_${"a".repeat(64)}"}"""
        )
        var bootstrapResult = WorkerAuthTransport.HttpResult(201, LOGIN_JSON)
        var recoveryResult = WorkerAuthTransport.HttpResult(200, LOGIN_JSON)
        var loginResult = WorkerAuthTransport.HttpResult(200, LOGIN_JSON)
        var validateResult = WorkerAuthTransport.HttpResult(200, VALIDATION_JSON)
        var logoutResult = WorkerAuthTransport.HttpResult(200, """{"loggedOut":true}""")
        var enrollCalls = 0
        var bootstrapCalls = 0
        var recoveryCalls = 0
        var loginCalls = 0
        var validateCalls = 0
        var logoutCalls = 0

        override suspend fun enroll(): WorkerAuthTransport.HttpResult {
            enrollCalls++
            return enrollResult
        }

        override suspend fun bootstrap(jsonBody: String): WorkerAuthTransport.HttpResult {
            bootstrapCalls++
            assertTrue(jsonBody.contains("bootstrapCode"))
            assertTrue(jsonBody.contains("B".repeat(43)))
            assertTrue(jsonBody.contains("admin.user"))
            assertTrue(jsonBody.contains("secret-password"))
            assertTrue(jsonBody.contains("Admin User"))
            return bootstrapResult
        }

        override suspend fun recoverAdminDevice(jsonBody: String): WorkerAuthTransport.HttpResult {
            recoveryCalls++
            assertTrue(jsonBody.contains("recoveryCode"))
            assertTrue(jsonBody.contains("B".repeat(43)))
            assertTrue(jsonBody.contains("admin.user"))
            assertTrue(jsonBody.contains("secret-password"))
            return recoveryResult
        }

        override suspend fun login(jsonBody: String): WorkerAuthTransport.HttpResult {
            loginCalls++
            assertTrue(jsonBody.contains("admin.user"))
            assertTrue(jsonBody.contains("secret-password"))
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

    @Test fun loginReportsInactiveDeviceWithoutTreatingItAsBadCredentials() = runTest {
        val gateway = FakeGateway().apply {
            loginResult = WorkerAuthTransport.HttpResult(401, """{"error":"DEVICE_NOT_ACTIVE"}""")
        }
        val result = WorkerBackedAuthRepository(gateway, FakeCredentials())
            .login("admin.user", "secret-password".toCharArray())
        assertTrue(result is AuthResult.Failure)
        val failure = result as AuthResult.Failure
        assertTrue(failure.message.contains("DEVICE_NOT_ACTIVE"))
        assertTrue(failure.message.contains("Owner Bootstrap"))

    }
    @Test fun loginReportsInvalidCredentialsSeparately() = runTest {
        val gateway = FakeGateway().apply {
            loginResult = WorkerAuthTransport.HttpResult(401, """{"error":"LOGIN_INVALID"}""")
        }
        val result = WorkerBackedAuthRepository(gateway, FakeCredentials())
            .login("admin.user", "secret-password".toCharArray())
        assertTrue(result is AuthResult.Failure)
        val failure = result as AuthResult.Failure
        assertTrue(failure.message.contains("LOGIN_INVALID"))
        assertFalse(failure.message.contains("Owner Bootstrap"))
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

    @Test fun enrollmentIsAnExplicitSeparateStep() = runTest {
        val gateway = FakeGateway()
        val credentials = FakeCredentials()
        val repository = WorkerBackedAuthRepository(gateway, credentials)
        val enrolled = repository.enrollDevice()
        assertTrue(enrolled.isSuccess)
        assertEquals(1, gateway.enrollCalls)
        assertEquals(0, gateway.bootstrapCalls)
        assertNull(credentials.stored)
    }

    @Test fun ownerBootstrapCannotRunBeforeExplicitEnrollment() = runTest {
        val gateway = FakeGateway()
        val credentials = FakeCredentials()
        val result = WorkerBackedAuthRepository(gateway, credentials).bootstrapFirstOwner(
            "B".repeat(43).toCharArray(),
            "admin.user",
            "secret-password".toCharArray(),
            "Admin User",
        )
        assertTrue(result is AuthResult.Failure)
        assertEquals(0, gateway.bootstrapCalls)
        assertNull(credentials.stored)
    }

    @Test fun ownerBootstrapRunsOnlyAfterPendingEnrollmentAndPersistsValidatedSession() = runTest {
        val gateway = FakeGateway()
        val credentials = FakeCredentials()
        val repository = WorkerBackedAuthRepository(gateway, credentials)
        assertTrue(repository.enrollDevice().isSuccess)
        val result = repository.bootstrapFirstOwner(
            "B".repeat(43).toCharArray(),
            "admin.user",
            "secret-password".toCharArray(),
            "Admin User",
        )
        assertTrue(result is AuthResult.Success)
        assertEquals(1, gateway.enrollCalls)
        assertEquals(1, gateway.bootstrapCalls)
        assertEquals(TOKEN, credentials.stored?.accessToken)
    }

    @Test fun adminDeviceRecoveryCannotRunBeforeExplicitEnrollment() = runTest {
        val gateway = FakeGateway()
        val repository = WorkerBackedAuthRepository(gateway, FakeCredentials())
        val code = "B".repeat(43).toCharArray()
        val password = "secret-password".toCharArray()
        val result = repository.recoverAdminDevice(code, "admin.user", password)
        assertTrue(result is AuthResult.Failure)
        assertEquals(0, gateway.recoveryCalls)
        assertTrue(code.all { it == '\\u0000' })
        assertTrue(password.all { it == '\\u0000' })
    }

    @Test fun adminDeviceRecoveryRequiresEnrollmentAndPersistsOnlyValidatedServerSession() = runTest {
        val gateway = FakeGateway()
        val credentials = FakeCredentials()
        val repository = WorkerBackedAuthRepository(gateway, credentials)
        assertTrue(repository.enrollDevice().isSuccess)
        val code = "B".repeat(43).toCharArray()
        val password = "secret-password".toCharArray()
        val result = repository.recoverAdminDevice(code, "admin.user", password)
        assertTrue(result is AuthResult.Success)
        assertEquals(1, gateway.enrollCalls)
        assertEquals(1, gateway.recoveryCalls)
        assertEquals(0, gateway.bootstrapCalls)
        assertEquals(TOKEN, credentials.stored?.accessToken)
        assertTrue(code.all { it == '\\u0000' })
        assertTrue(password.all { it == '\\u0000' })
    }

    @Test fun rejectedAdminDeviceRecoveryDoesNotPersistSession() = runTest {
        val gateway = FakeGateway().apply {
            recoveryResult = WorkerAuthTransport.HttpResult(401, """{"error":"RECOVERY_CHALLENGE_INVALID"}""")
        }
        val credentials = FakeCredentials()
        val repository = WorkerBackedAuthRepository(gateway, credentials)
        assertTrue(repository.enrollDevice().isSuccess)
        val result = repository.recoverAdminDevice(
            "B".repeat(43).toCharArray(), "admin.user", "secret-password".toCharArray()
        )
        assertTrue(result is AuthResult.Failure)
        assertNull(credentials.stored)
        assertEquals(0, gateway.bootstrapCalls)
    }

    @Test fun invalidEnrollmentResponseBlocksOwnerBootstrap() = runTest {
        val gateway = FakeGateway().apply {
            enrollResult = WorkerAuthTransport.HttpResult(
                200,
                """{"enrollmentStatus":"ACTIVE","deviceId":"invalid"}"""
            )
        }
        val repository = WorkerBackedAuthRepository(gateway, FakeCredentials())
        assertTrue(repository.enrollDevice().isFailure)
        val result = repository.bootstrapFirstOwner(
            "B".repeat(43).toCharArray(),
            "admin.user",
            "secret-password".toCharArray(),
            "Admin User",
        )
        assertTrue(result is AuthResult.Failure)
        assertEquals(0, gateway.bootstrapCalls)
    }

    companion object {
        private const val TOKEN = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
        private const val PRINCIPAL = "\"principal\":{\"principalId\":\"usr_0123456789abcdef0123456789abcdef\",\"username\":\"admin.user\",\"role\":\"ADMIN\",\"displayName\":\"Admin User\",\"storeIds\":[\"A1\"]}"
        private const val LOGIN_JSON = "{$PRINCIPAL,\"session\":{\"accessToken\":\"$TOKEN\",\"tokenType\":\"Bearer\",\"expiresAt\":4102444800}}"
        private const val VALIDATION_JSON = "{\"authenticated\":true,$PRINCIPAL}"
    }
}
