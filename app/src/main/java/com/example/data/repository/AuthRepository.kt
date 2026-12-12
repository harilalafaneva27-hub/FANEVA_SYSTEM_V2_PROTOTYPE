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
 * V2 authentication boundary. Local Room credentials are never accepted.
 * Worker operations are unavailable unless a reviewed HTTPS origin is configured.
 */
class AuthRepository(
    private val workerAuth: WorkerBackedAuthRepository? = null,
) {
    val sellers: Flow<List<SellerAccountSummary>> = flowOf(emptyList())
    val isWorkerConfigured: Boolean get() = workerAuth != null

    suspend fun loginWithWorker(username: String, password: CharArray): AuthResult =
        workerAuth?.login(username, password)
            ?: run {
                password.fill('\u0000')
                AuthResult.Failure(WORKER_ORIGIN_REQUIRED)
            }

    suspend fun restoreWorkerSession(): AuthResult =
        workerAuth?.restoreSession()
            ?: AuthResult.Failure(WORKER_ORIGIN_REQUIRED)

    suspend fun enrollDevice(): Result<String> =
        workerAuth?.enrollDevice()
            ?: Result.failure(IllegalStateException(WORKER_ORIGIN_REQUIRED))

    suspend fun bootstrapFirstOwner(
        bootstrapCode: CharArray,
        username: String,
        password: CharArray,
        displayName: String,
    ): AuthResult =
        workerAuth?.bootstrapFirstOwner(bootstrapCode, username, password, displayName)
            ?: run {
                bootstrapCode.fill('\u0000')
                password.fill('\u0000')
                AuthResult.Failure(WORKER_ORIGIN_REQUIRED)
            }

    suspend fun recoverAdminDevice(
        recoveryCode: CharArray,
        username: String,
        password: CharArray,
    ): AuthResult =
        workerAuth?.recoverAdminDevice(recoveryCode, username, password)
            ?: run {
                recoveryCode.fill('\\u0000')
                password.fill('\\u0000')
                AuthResult.Failure(WORKER_ORIGIN_REQUIRED)
            }

    suspend fun logoutWorker(): Result<Unit> =
        workerAuth?.logout()
            ?: Result.failure(IllegalStateException(WORKER_ORIGIN_REQUIRED))

    @Deprecated("Use the explicit Worker login lifecycle.")
    suspend fun authenticateAdmin(code: CharArray): AuthResult {
        code.fill('\u0000')
        return AuthResult.Failure(SERVER_AUTH_REQUIRED)
    }

    @Deprecated("Use loginWithWorker; local seller credentials are never accepted.")
    suspend fun authenticateSeller(username: String, password: CharArray): AuthResult {
        password.fill('\u0000')
        return AuthResult.Failure(SERVER_AUTH_REQUIRED)
    }

    suspend fun createSeller(
        username: String,
        displayName: String,
        password: CharArray
    ): Result<Unit> {
        password.fill('\u0000')
        return Result.failure(IllegalStateException(SERVER_AUTH_REQUIRED))
    }

    companion object {
        const val WORKER_ORIGIN_REQUIRED =
            "Connexion désactivée : aucune origine HTTPS Worker FANEVA V2 vérifiée n'est configurée."
        const val SERVER_AUTH_REQUIRED =
            "Connexion refusée : l'authentification doit être validée par le serveur FANEVA V2."
    }
}
