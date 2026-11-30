package com.example.data.repository

import com.example.data.local.entity.SellerAccountSummary
import com.example.domain.model.UserSession
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flowOf

sealed interface AuthResult {
    data class Success(val session: UserSession) : AuthResult
    data class Failure(val message: String) : AuthResult
}

/**
 * Fail-closed authentication boundary.
 *
 * Local Room credentials are deliberately not accepted as an authentication
 * source. This repository remains unavailable until the signed Worker auth
 * transport (device enrollment, owner bootstrap, login, session validation
 * and logout) is wired in.
 */
class AuthRepository {
    val sellers: Flow<List<SellerAccountSummary>> = flowOf(emptyList())

    suspend fun authenticateAdmin(code: CharArray): AuthResult =
        AuthResult.Failure(SERVER_AUTH_REQUIRED)

    suspend fun authenticateSeller(username: String, password: CharArray): AuthResult =
        AuthResult.Failure(SERVER_AUTH_REQUIRED)

    suspend fun createSeller(
        username: String,
        displayName: String,
        password: CharArray
    ): Result<Unit> = Result.failure(IllegalStateException(SERVER_AUTH_REQUIRED))

    companion object {
        const val SERVER_AUTH_REQUIRED =
            "Connexion refusée : l'authentification doit être validée par le serveur FANEVA V2."
    }
}
