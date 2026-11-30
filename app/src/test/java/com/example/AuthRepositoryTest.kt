package com.example

import com.example.data.repository.AuthRepository
import com.example.data.repository.AuthResult
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.flow.first
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class AuthRepositoryTest {
    private val authRepository = AuthRepository()

    @Test
    fun `hardcoded initial admin credential is rejected`() = runBlocking {
        val result = authRepository.authenticateAdmin("290493".toCharArray())
        assertTrue(result is AuthResult.Failure)
        assertEquals(
            AuthRepository.SERVER_AUTH_REQUIRED,
            (result as AuthResult.Failure).message
        )
    }

    @Test
    fun `room seller credentials are not an authentication source`() = runBlocking {
        val result = authRepository.authenticateSeller("vendeur01", "secret1".toCharArray())
        assertTrue(result is AuthResult.Failure)
        assertEquals(
            AuthRepository.SERVER_AUTH_REQUIRED,
            (result as AuthResult.Failure).message
        )
    }

    @Test
    fun `local seller creation is disabled until server authorization exists`() = runBlocking {
        val result = authRepository.createSeller("vendeur01", "Soa K.", "secret1".toCharArray())
        assertTrue(result.isFailure)
        assertEquals(AuthRepository.SERVER_AUTH_REQUIRED, result.exceptionOrNull()?.message)
    }

    @Test
    fun `local seller listing is always empty`() = runBlocking {
        val sellers = authRepository.sellers.first()
        assertTrue(sellers.isEmpty())
    }
}
