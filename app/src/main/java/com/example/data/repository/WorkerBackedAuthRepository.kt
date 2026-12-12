package com.example.data.repository

import com.example.data.security.WorkerAuthResponseParser
import com.example.data.security.WorkerAuthTransport
import com.squareup.moshi.JsonClass
import com.squareup.moshi.Moshi

/** Narrow interface keeps authentication lifecycle testable without live Worker calls. */
interface WorkerAuthGateway {
    suspend fun enroll(): WorkerAuthTransport.HttpResult =
        error("WORKER_ENROLLMENT_NOT_CONFIGURED")
    suspend fun bootstrap(jsonBody: String): WorkerAuthTransport.HttpResult =
        error("WORKER_BOOTSTRAP_NOT_CONFIGURED")
    suspend fun recoverAdminDevice(jsonBody: String): WorkerAuthTransport.HttpResult =
        error("WORKER_DEVICE_RECOVERY_NOT_CONFIGURED")
    suspend fun login(jsonBody: String): WorkerAuthTransport.HttpResult
    suspend fun validateSession(accessToken: String): WorkerAuthTransport.HttpResult
    suspend fun logout(accessToken: String): WorkerAuthTransport.HttpResult
}

class SignedWorkerAuthGateway(
    private val transport: WorkerAuthTransport,
) : WorkerAuthGateway {
    override suspend fun enroll() = transport.enroll()
    override suspend fun bootstrap(jsonBody: String) = transport.bootstrap(jsonBody)
    override suspend fun recoverAdminDevice(jsonBody: String) = transport.recoverAdminDevice(jsonBody)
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

@JsonClass(generateAdapter = true)
internal data class WorkerBootstrapRequestDto(
    val bootstrapCode: String,
    val username: String,
    val password: String,
    val displayName: String,
)

@JsonClass(generateAdapter = true)
internal data class WorkerAdminDeviceRecoveryRequestDto(
    val recoveryCode: String,
    val username: String,
    val password: String,
)

/**
 * Server-authoritative authentication lifecycle. Enrollment and owner bootstrap are
 * deliberately separate, explicit operations. Neither is invoked during app startup.
 */
class WorkerBackedAuthRepository(
    private val gateway: WorkerAuthGateway,
    private val credentials: WorkerSessionCredentials,
    private val parser: WorkerAuthResponseParser = WorkerAuthResponseParser(),
) {
    private val moshi = Moshi.Builder().build()
    private val loginAdapter = moshi.adapter(WorkerLoginRequestDto::class.java)
    private val bootstrapAdapter = moshi.adapter(WorkerBootstrapRequestDto::class.java)
    private var pendingEnrollmentDeviceId: String? = null

    suspend fun enrollDevice(): Result<String> = try {
        val response = gateway.enroll()
        require(response.statusCode == 202) { "Enrollment refusé par le serveur (HTTP ${response.statusCode})." }
        val body = moshi.adapter(Map::class.java).fromJson(response.body)
        require(body?.get("enrollmentStatus") == "PENDING_OWNER_VERIFICATION") {
            "Réponse d'enrôlement invalide."
        }
        val deviceId = body?.get("deviceId") as? String
        require(deviceId?.matches(Regex("dev_[a-f0-9]{64}")) == true) {
            "Identifiant appareil invalide."
        }
        pendingEnrollmentDeviceId = deviceId
        Result.success(deviceId)
    } catch (error: Exception) {
        Result.failure(IllegalStateException(
            error.message ?: "Enrôlement de l'appareil impossible.",
            error
        ))
    }

    /** Callable only after this process explicitly confirmed a pending enrollment. */
    suspend fun bootstrapFirstOwner(
        bootstrapCode: CharArray,
        username: String,
        password: CharArray,
        displayName: String,
    ): AuthResult {
        if (pendingEnrollmentDeviceId == null) {
            bootstrapCode.fill('\u0000')
            password.fill('\u0000')
            return AuthResult.Failure("Enrôlez explicitement cet appareil avant l'initialisation du premier ADMIN.")
        }
        val normalizedUsername = username.trim()
        val normalizedName = displayName.trim()
        if (!bootstrapCode.concatToString().matches(Regex("[A-Za-z0-9_-]{43}")) ||
            !normalizedUsername.matches(Regex("[a-z0-9._-]{3,64}")) ||
            password.size !in 12..128 ||
            normalizedName.length !in 2..100
        ) {
            bootstrapCode.fill('\u0000')
            password.fill('\u0000')
            return AuthResult.Failure("Données d'initialisation invalides.")
        }
        return try {
            val body = bootstrapAdapter.toJson(
                WorkerBootstrapRequestDto(
                    bootstrapCode = String(bootstrapCode),
                    username = normalizedUsername,
                    password = String(password),
                    displayName = normalizedName,
                )
            )
            val response = gateway.bootstrap(body)
            if (response.statusCode != 201) {
                return AuthResult.Failure("Initialisation refusée par le serveur (HTTP ${response.statusCode}).")
            }
            val session = parser.parseLogin(response.body)
            credentials.save(session.accessToken, session.expiresAt)
            pendingEnrollmentDeviceId = null
            AuthResult.Success(session.userSession)
        } catch (_: Exception) {
            AuthResult.Failure("Initialisation impossible : réponse serveur invalide ou erreur réseau.")
        } finally {
            bootstrapCode.fill('\u0000')
            password.fill('\u0000')
        }
    }

    /**
     * Recovers an existing ADMIN only after this install explicitly enrolled
     * its device and the server issued a one-time code bound to that PENDING device.
     * This is deliberately separate from first-owner bootstrap.
     */
    suspend fun recoverAdminDevice(
        recoveryCode: CharArray,
        username: String,
        password: CharArray,
    ): AuthResult {
        if (pendingEnrollmentDeviceId == null) {
            recoveryCode.fill('\\u0000')
            password.fill('\\u0000')
            return AuthResult.Failure("Enrôlez explicitement cet appareil avant la récupération ADMIN.")
        }
        val normalizedUsername = username.trim()
        if (!recoveryCode.concatToString().matches(Regex("[A-Za-z0-9_-]{43}")) ||
            !normalizedUsername.matches(Regex("[a-z0-9._-]{3,64}")) ||
            password.size !in 12..128
        ) {
            recoveryCode.fill('\\u0000')
            password.fill('\\u0000')
            return AuthResult.Failure("Code de récupération, identifiant ou mot de passe invalide.")
        }
        return try {
            val body = moshi.adapter(WorkerAdminDeviceRecoveryRequestDto::class.java).toJson(
                WorkerAdminDeviceRecoveryRequestDto(
                    recoveryCode = String(recoveryCode),
                    username = normalizedUsername,
                    password = String(password),
                )
            )
            val response = gateway.recoverAdminDevice(body)
            if (response.statusCode != 200) {
                return AuthResult.Failure(
                    "Récupération ADMIN refusée par le serveur (HTTP ${response.statusCode})."
                )
            }
            val session = parser.parseLogin(response.body)
            credentials.save(session.accessToken, session.expiresAt)
            pendingEnrollmentDeviceId = null
            AuthResult.Success(session.userSession)
        } catch (_: Exception) {
            AuthResult.Failure("Récupération ADMIN impossible : réponse serveur invalide ou erreur réseau.")
        } finally {
            recoveryCode.fill('\\u0000')
            password.fill('\\u0000')
        }
    }

    suspend fun login(username: String, password: CharArray): AuthResult {
        val normalized = username.trim()
        if (!normalized.matches(Regex("[a-z0-9._-]{3,64}")) || password.size !in 12..128) {
            password.fill('\u0000')
            return AuthResult.Failure("Identifiant ou mot de passe invalide.")
        }
        return try {
            val body = loginAdapter.toJson(WorkerLoginRequestDto(normalized, String(password)))
            val response = gateway.login(body)
            if (!response.isSuccessful) return AuthResult.Failure(loginFailureMessage(response))
            val session = parser.parseLogin(response.body)
            credentials.save(session.accessToken, session.expiresAt)
            AuthResult.Success(session.userSession)
        } catch (_: Exception) {
            AuthResult.Failure("Connexion impossible : réponse serveur invalide ou erreur réseau.")
        } finally {
            password.fill('\u0000')
        }
    }

    private fun loginFailureMessage(response: WorkerAuthTransport.HttpResult): String {
        val serverCode = runCatching {
            (moshi.adapter(Map::class.java).fromJson(response.body)?.get("error") as? String)
        }.getOrNull()
        return when (serverCode) {
            "DEVICE_NOT_ACTIVE" ->
                "Appareil non autorisé par le serveur (DEVICE_NOT_ACTIVE). Ne relancez pas Owner Bootstrap : une procédure de récupération de l'appareil est nécessaire."
            "DEVICE_REVOKED" ->
                "Cet appareil a été révoqué par le serveur (DEVICE_REVOKED)."
            "LOGIN_INVALID" ->
                "Identifiant ou mot de passe refusé par le serveur (LOGIN_INVALID)."
            else ->
                "Connexion refusée par le serveur (HTTP ${response.statusCode})."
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
            val loggedOut = moshi.adapter(Map::class.java).fromJson(response.body)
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
