package com.example.data.security

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.MessageDigest
import java.security.SecureRandom
import java.security.Signature
import java.security.spec.ECGenParameterSpec

/**
 * Hardware-backed where supported Android Keystore identity for Worker request proofs.
 *
 * The private key is non-exportable. The public key is registered with /v1/devices/enroll;
 * the server derives the device ID from SHA-256(SPKI).
 */
class DeviceRequestSigner(
    private val keyAlias: String = DEFAULT_KEY_ALIAS,
    private val clockSeconds: () -> Long = { System.currentTimeMillis() / 1000L },
    private val random: SecureRandom = SecureRandom(),
) {
    data class Identity(
        val deviceId: String,
        val publicKeySpkiB64Url: String,
    )

    data class SignedHeaders(
        val deviceId: String,
        val timestamp: String,
        val nonce: String,
        val signature: String,
    )

    @Synchronized
    fun identity(): Identity {
        val keyStore = loadKeyStore()
        var entry = keyStore.getEntry(keyAlias, null) as? KeyStore.PrivateKeyEntry
        if (entry == null) {
            val generator = KeyPairGenerator.getInstance(
                KeyProperties.KEY_ALGORITHM_EC,
                ANDROID_KEY_STORE,
            )
            generator.initialize(
                KeyGenParameterSpec.Builder(
                    keyAlias,
                    KeyProperties.PURPOSE_SIGN or KeyProperties.PURPOSE_VERIFY,
                )
                    .setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1"))
                    .setDigests(KeyProperties.DIGEST_SHA256)
                    .setUserAuthenticationRequired(false)
                    .build(),
            )
            generator.generateKeyPair()
            entry = loadKeyStore().getEntry(keyAlias, null) as? KeyStore.PrivateKeyEntry
                ?: error("DEVICE_PRIVATE_KEY_UNAVAILABLE")
        }
        val spki = entry.certificate.publicKey.encoded
        val fingerprint = sha256(spki).joinToString("") { "%02x".format(it) }
        return Identity(
            deviceId = "dev_$fingerprint",
            publicKeySpkiB64Url = Base64.encodeToString(
                spki,
                Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING,
            ),
        )
    }

    fun sign(method: String, pathname: String, body: ByteArray): SignedHeaders {
        require(method.isNotBlank()) { "HTTP_METHOD_REQUIRED" }
        require(pathname.startsWith("/") && '?' !in pathname && '#' !in pathname) {
            "HTTP_PATH_INVALID"
        }
        val identity = identity()
        val timestamp = clockSeconds().toString()
        val nonceBytes = ByteArray(16).also(random::nextBytes)
        val nonce = nonceBytes.joinToString("") { "%02x".format(it) }
        val bodyHash = sha256(body).joinToString("") { "%02x".format(it) }
        val canonical = canonicalDeviceRequest(
            method = method,
            pathname = pathname,
            timestamp = timestamp,
            nonce = nonce,
            deviceId = identity.deviceId,
            bodySha256 = bodyHash,
        )

        val privateEntry = loadKeyStore().getEntry(keyAlias, null) as? KeyStore.PrivateKeyEntry
            ?: error("DEVICE_PRIVATE_KEY_UNAVAILABLE")
        val signer = Signature.getInstance("SHA256withECDSA")
        signer.initSign(privateEntry.privateKey, random)
        signer.update(canonical)
        val signature = signer.sign()
        return SignedHeaders(
            deviceId = identity.deviceId,
            timestamp = timestamp,
            nonce = nonce,
            signature = Base64.encodeToString(
                signature,
                Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING,
            ),
        )
    }

    private fun loadKeyStore(): KeyStore =
        KeyStore.getInstance(ANDROID_KEY_STORE).apply { load(null) }

    private fun sha256(value: ByteArray): ByteArray =
        MessageDigest.getInstance("SHA-256").digest(value)

    companion object {
        private const val ANDROID_KEY_STORE = "AndroidKeyStore"
        private const val DEFAULT_KEY_ALIAS = "faneva-v2-device-p256-v1"
    }
}

/**
 * Exact UTF-8 canonical message shared with Worker crypto.ts.
 * Kept pure so contract tests can verify bytes without touching Android Keystore.
 */
internal fun canonicalDeviceRequest(
    method: String,
    pathname: String,
    timestamp: String,
    nonce: String,
    deviceId: String,
    bodySha256: String,
): ByteArray {
    require(method.isNotBlank()) { "HTTP_METHOD_REQUIRED" }
    require(pathname.startsWith("/") && '?' !in pathname && '#' !in pathname) {
        "HTTP_PATH_INVALID"
    }
    require(timestamp.matches(Regex("\\d{10}"))) { "HTTP_TIMESTAMP_INVALID" }
    require(nonce.matches(Regex("[A-Fa-f0-9]{32,128}"))) { "HTTP_NONCE_INVALID" }
    require(deviceId.matches(Regex("dev_[a-f0-9]{64}"))) { "HTTP_DEVICE_ID_INVALID" }
    require(bodySha256.matches(Regex("[A-Fa-f0-9]{64}"))) { "HTTP_BODY_HASH_INVALID" }
    return listOf(
        "FANEVA-V2-REQUEST",
        "1",
        method.uppercase(),
        pathname,
        timestamp,
        nonce,
        deviceId,
        bodySha256.lowercase(),
    ).joinToString("\n").toByteArray(Charsets.UTF_8)
}
