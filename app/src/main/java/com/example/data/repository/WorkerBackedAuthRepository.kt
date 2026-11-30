package com.example.data.repository

import com.example.data.security.ValidatedWorkerSession
import com.example.data.security.WorkerAuthResponseParser
import com.example.data.security.WorkerAuthTransport
import com.example.domain.model.UserSession
import com.squareup.moshi.JsonClass
import com.squareup.moshi.Moshi

/** Narrow interface keeps authentication lifecycle testable without live Worker calls. */
interface WorkerAuthGateway {
    suspend fun login(jsonBody: String): WorkerAuthTransport.HttpResult
    suspend fun validateSession(accessToken: String): WorkerAuthTransport.HttpResult
    suspend fun logout(accessToken: String): WorkerAuthTransport.HttpResult
}

class SignedWorkerAuthGateway(
    private val transport: WorkerAuthTransport,
) : WorkerAuthGateway {
    override suspend fun login(jsonBody: String) = transport.login(jsonBody)
    override suspend fun validateSession(accessToken: String) = transport.validateSession(accessToken)
    override suspend fun logout(accessToken: String) = transport.logout(accessToken)
}

interface WorkerSessionCredentials {
    data class Stored(val accessToken: String, val expiresAt: Long)
    fun save(accessToken: String, expiresAt: Long)
    fun read(): Stored?
    fun clear()
}

class EncryptedWorkerSessionCredentials(
    private val store: com.example.data.security.WorkerSessionStore,
) : WorkerSessionCredentials {
    override fun save(accessToken: String, expiresAt: Long) = store.save(accessToken, expiresAt)
    override fun read(): WorkerSessionCredentials.Stored? =
        store.read()?.let { WorkerSessionCredentials.Stored(it.accessToken, it.expiresAt) }
    override fun clear() = store.clear()
}

@JsonClass(generateAdapter = true)
internal data class WorkerLoginRequestDto(
    val username: String,
    val password: String,
)

/**
 * Server-authoritative authentication lifecycle. This class never accepts a local role,
 * local password verifier, or locally fabricated session as proof of authentication.
 */
class WorkerBackedAuthRepository(
    private val gateway: WorkerAuthGateway,
    private val credentials: WorkerSessionCredentials,
    private val parser: WorkerAuthResponseParser = WorkerAuthResponseParser(),
) {
    private val loginAdapter = Moshi.Builder().build().adapter(WorkerLoginRequestDto::class.java)

    suspend fun login(username: String, password: CharArray): AuthResult {
        val normalized = username.trim()
        if (!normalized.matches(Regex("[a-z0-9._-]{3,64}")) || password.size !in 12..128) {
            password.fill('\u0000')
            return AuthResult.Failure("Identifiant ou mot de passe invalide.")
        }
        return try {
            val body = loginAdapter.toJson(WorkerLoginRequestDto(normalized, String(password)))
            val response = gateway.login(body)
            if (!response.isSuccessful) return AuthResult.Failure("Connexion refusée par le serveur (HTTP ${response.statusCode}).")
            val session = parser.parseLogin(response.body)
            credentials.save(session.accessToken, session.expiresAt)
            AuthResult.Success(session.userSession)
        } catch (_: Exception) {
            AuthResult.Failure("Connexion impossible : réponse serveur invalide ou erreur réseau.")
        } finally {
            password.fill('\u0000')
        }
    }

    suspend fun restoreSession(): AuthResult {
        val stored = credentials.read() ?: return AuthResult.Failure("Aucune session serveur enregistrée.")
        if (stored.expiresAt <= System.currentTimeMillis() / 1000L) {
            credentials.clear()
            return AuthResult.Failure("Session expirée.")
        }
        val response = try {
            gateway.validateSession(stored.accessToken)
        } catch (_: Exception) {
            // Preserve the encrypted credential on transient network failure, but remain signed out.
            return AuthResult.Failure("Validation de session impossible : authentification refusée par défaut.")
        }
        if (response.statusCode == 401 || response.statusCode == 403) {
            credentials.clear()
            return AuthResult.Failure("Session serveur révoquée ou invalide.")
        }
        if (!response.isSuccessful) {
            return AuthResult.Failure("Validation de session indisponible (HTTP ${response.statusCode}).")
        }
        return try {
            AuthResult.Success(parser.parseSessionValidation(response.body, stored.expiresAt))
        } catch (_: Exception) {
            credentials.clear()
            AuthResult.Failure("Réponse de session invalide ; identifiants locaux effacés.")
        }
    }

    suspend fun logout(): Result<Unit> {
        val stored = credentials.read() ?: return Result.success(Unit)
        return try {
            val response = gateway.logout(stored.accessToken)
            if (!response.isSuccessful) return Result.failure(IllegalStateException("Déconnexion serveur non confirmée (HTTP ${response.statusCode})."))
            val loggedOut = Moshi.Builder().build().adapter(Map::class.java).fromJson(response.body)
            if (loggedOut?.get("loggedOut") != true) {
                return Result.failure(IllegalStateException("Réponse de déconnexion invalide."))
            }
            credentials.clear()
            Result.success(Unit)
        } catch (_: Exception) {
            Result.failure(IllegalStateException("Déconnexion serveur impossible ; session locale conservée."))
        }
    }
}
