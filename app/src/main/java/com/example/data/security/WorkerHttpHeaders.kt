package com.example.data.security

/**
 * Explicit application identity for Cloudflare-facing Android HTTP requests.
 * Keep this stable and do not impersonate a browser.
 */
internal object WorkerHttpHeaders {
    const val USER_AGENT = "FANEVA-SYSTEM-V2 (Android)"
}
