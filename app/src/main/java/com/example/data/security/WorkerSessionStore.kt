package com.example.data.security

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * AES-256-GCM encrypted storage for the opaque Worker access token.
 * The AES key is non-exportable and held by Android Keystore.
 */
class WorkerSessionStore(context: Context) {
    private val preferences = context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    data class StoredSession(val accessToken: String, val expiresAt: Long)

    @Synchronized
    fun save(accessToken: String, expiresAt: Long) {
        require(accessToken.matches(Regex("[A-Za-z0-9_-]{43}"))) { "SESSION_TOKEN_INVALID" }
        require(expiresAt > System.currentTimeMillis() / 1000L) { "SESSION_EXPIRY_INVALID" }
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.ENCRYPT_MODE, getOrCreateKey())
        val encrypted = cipher.doFinal(accessToken.toByteArray(Charsets.UTF_8))
        val packed = cipher.iv + encrypted
        check(preferences.edit()
            .putString(KEY_CIPHERTEXT, Base64.encodeToString(packed, Base64.NO_WRAP))
            .putLong(KEY_EXPIRES_AT, expiresAt)
            .commit()) { "SESSION_STORAGE_FAILED" }
    }

    @Synchronized
    fun read(): StoredSession? {
        val expiresAt = preferences.getLong(KEY_EXPIRES_AT, 0L)
        val encoded = preferences.getString(KEY_CIPHERTEXT, null) ?: return null
        if (expiresAt <= System.currentTimeMillis() / 1000L) {
            clear()
            return null
        }
        return try {
            val packed = Base64.decode(encoded, Base64.NO_WRAP)
            if (packed.size <= IV_LENGTH) return clearAndNull()
            val iv = packed.copyOfRange(0, IV_LENGTH)
            val ciphertext = packed.copyOfRange(IV_LENGTH, packed.size)
            val cipher = Cipher.getInstance(TRANSFORMATION)
            cipher.init(Cipher.DECRYPT_MODE, getOrCreateKey(), GCMParameterSpec(TAG_BITS, iv))
            val token = String(cipher.doFinal(ciphertext), Charsets.UTF_8)
            if (!token.matches(Regex("[A-Za-z0-9_-]{43}"))) return clearAndNull()
            StoredSession(token, expiresAt)
        } catch (_: Exception) {
            clearAndNull()
        }
    }

    @Synchronized
    fun readSyncScopeFingerprint(): String? =
        preferences.getString(KEY_SYNC_SCOPE_FINGERPRINT, null)

    @Synchronized
    fun saveSyncScopeFingerprint(fingerprint: String) {
        require(fingerprint.matches(Regex("[a-f0-9]{64}"))) { "SYNC_SCOPE_FINGERPRINT_INVALID" }
        check(preferences.edit().putString(KEY_SYNC_SCOPE_FINGERPRINT, fingerprint).commit()) {
            "SYNC_SCOPE_FINGERPRINT_STORAGE_FAILED"
        }
    }

    @Synchronized
    fun clear() {
        // Keep the last sync-scope fingerprint across logout so a different
        // principal/role/store grant forces a fresh bootstrap before pulling.
        preferences.edit().remove(KEY_CIPHERTEXT).remove(KEY_EXPIRES_AT).commit()
    }

    private fun clearAndNull(): StoredSession? {
        clear()
        return null
    }

    private fun getOrCreateKey(): SecretKey {
        val keyStore = KeyStore.getInstance(ANDROID_KEY_STORE).apply { load(null) }
        (keyStore.getKey(KEY_ALIAS, null) as? SecretKey)?.let { return it }
        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEY_STORE)
        generator.init(
            KeyGenParameterSpec.Builder(
                KEY_ALIAS,
                KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
            )
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .setRandomizedEncryptionRequired(true)
                .build(),
        )
        return generator.generateKey()
    }

    companion object {
        private const val ANDROID_KEY_STORE = "AndroidKeyStore"
        private const val KEY_ALIAS = "faneva-v2-session-aes-gcm-v1"
        private const val PREFS = "faneva_v2_secure_session"
        private const val KEY_CIPHERTEXT = "access_token_ciphertext"
        private const val KEY_EXPIRES_AT = "access_token_expires_at"
        private const val KEY_SYNC_SCOPE_FINGERPRINT = "sync_scope_fingerprint"
        private const val TRANSFORMATION = "AES/GCM/NoPadding"
        private const val IV_LENGTH = 12
        private const val TAG_BITS = 128
    }
}
