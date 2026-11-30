package com.example.data.security

import com.example.domain.model.UserRole
import com.example.domain.model.UserSession
import com.squareup.moshi.JsonClass
import com.squareup.moshi.Moshi

@JsonClass(generateAdapter = true)
data class WorkerPrincipalDto(
    val principalId: String,
    val username: String,
    val role: String,
    val displayName: String,
    val storeIds: List<String>,
)

@JsonClass(generateAdapter = true)
data class WorkerSessionDto(
    val accessToken: String,
    val tokenType: String,
    val expiresAt: Long,
)

@JsonClass(generateAdapter = true)
data class WorkerLoginResponseDto(
    val principal: WorkerPrincipalDto,
    val session: WorkerSessionDto,
)

@JsonClass(generateAdapter = true)
data class WorkerSessionValidationResponseDto(
    val authenticated: Boolean,
    val principal: WorkerPrincipalDto,
)

/** A server-validated identity and opaque bearer token. Never construct from local preferences. */
data class ValidatedWorkerSession(
    val userSession: UserSession,
    val accessToken: String,
    val expiresAt: Long,
    val allowedStoreIds: Set<String>,
)

class WorkerAuthResponseParser(
    private val nowEpochSeconds: () -> Long = { System.currentTimeMillis() / 1000L },
) {
    private val moshi = Moshi.Builder().build()
    private val loginAdapter = moshi.adapter(WorkerLoginResponseDto::class.java)
    private val validationAdapter = moshi.adapter(WorkerSessionValidationResponseDto::class.java)

    fun parseLogin(json: String): ValidatedWorkerSession {
        val dto = loginAdapter.fromJson(json) ?: error("WORKER_LOGIN_RESPONSE_EMPTY")
        require(dto.session.tokenType == "Bearer") { "WORKER_TOKEN_TYPE_INVALID" }
        require(dto.session.accessToken.matches(TOKEN_PATTERN)) { "WORKER_SESSION_TOKEN_INVALID" }
        require(dto.session.expiresAt > nowEpochSeconds()) { "WORKER_SESSION_EXPIRED" }
        val principal = validatePrincipal(dto.principal)
        return ValidatedWorkerSession(
            userSession = principal.toUserSession(),
            accessToken = dto.session.accessToken,
            expiresAt = dto.session.expiresAt,
            allowedStoreIds = principal.storeIds.toSet(),
        )
    }

    /** Session validation has no token/expiry in its response; retain only the locally stored expiry. */
    fun parseSessionValidation(json: String, storedExpiresAt: Long): UserSession {
        require(storedExpiresAt > nowEpochSeconds()) { "WORKER_SESSION_EXPIRED" }
        val dto = validationAdapter.fromJson(json) ?: error("WORKER_SESSION_RESPONSE_EMPTY")
        require(dto.authenticated) { "WORKER_SESSION_NOT_AUTHENTICATED" }
        return validatePrincipal(dto.principal).toUserSession()
    }

    private fun validatePrincipal(dto: WorkerPrincipalDto): ValidatedPrincipal {
        require(dto.principalId.matches(PRINCIPAL_ID_PATTERN)) { "WORKER_PRINCIPAL_ID_INVALID" }
        require(dto.username.matches(USERNAME_PATTERN)) { "WORKER_USERNAME_INVALID" }
        require(dto.displayName.trim().length in 2..100) { "WORKER_DISPLAY_NAME_INVALID" }
        val role = UserRole.entries.firstOrNull { it.code == dto.role }
            ?: error("WORKER_ROLE_INVALID")
        require(dto.storeIds.isNotEmpty()) { "WORKER_STORE_GRANTS_EMPTY" }
        require(dto.storeIds.size == dto.storeIds.toSet().size) { "WORKER_STORE_GRANTS_DUPLICATE" }
        require(dto.storeIds.all { it in ALLOWED_STORES }) { "WORKER_STORE_GRANT_INVALID" }
        return ValidatedPrincipal(
            id = dto.principalId,
            username = dto.username,
            displayName = dto.displayName.trim(),
            role = role,
            storeIds = dto.storeIds.sorted(),
        )
    }

    private data class ValidatedPrincipal(
        val id: String,
        val username: String,
        val displayName: String,
        val role: UserRole,
        val storeIds: List<String>,
    ) {
        fun toUserSession() = UserSession(
            id = id,
            name = displayName,
            email = username,
            role = role,
            defaultStoreId = storeIds.first(),
            allowedStoreIds = storeIds.toSet(),
        )
    }

    companion object {
        private val TOKEN_PATTERN = Regex("[A-Za-z0-9_-]{43}")
        private val PRINCIPAL_ID_PATTERN = Regex("usr_[a-f0-9]{32}")
        private val USERNAME_PATTERN = Regex("[a-z0-9._-]{3,64}")
        private val ALLOWED_STORES = setOf("A1", "A2", "A3", "A4", "A5")
    }
}
