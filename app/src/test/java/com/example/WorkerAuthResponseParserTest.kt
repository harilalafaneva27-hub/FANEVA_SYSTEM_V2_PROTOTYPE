package com.example

import com.example.data.security.WorkerAuthResponseParser
import com.example.domain.model.UserRole
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test

class WorkerAuthResponseParserTest {
    private val parser = WorkerAuthResponseParser { 1_800_000_000L }

    private fun login(
        role: String = "VENDEUR",
        stores: String = """["A2","A1"]""",
        token: String = "A".repeat(43),
        expiry: Long = 1_800_000_100L,
        tokenType: String = "Bearer",
    ) = """{
      "principal":{"principalId":"usr_0123456789abcdef0123456789abcdef","username":"vendeur01",
        "role":"$role","displayName":"Vendeur Test","storeIds":$stores},
      "session":{"accessToken":"$token","tokenType":"$tokenType","expiresAt":$expiry}
    }"""

    @Test fun validLoginMapsServerRoleAndOnlyGrantedStores() {
        val session = parser.parseLogin(login())
        assertEquals(UserRole.VENDEUR, session.userSession.role)
        assertEquals("A1", session.userSession.defaultStoreId)
        assertEquals(setOf("A1", "A2"), session.allowedStoreIds)
        assertEquals(setOf("A1", "A2"), session.userSession.allowedStoreIds)
        assertEquals(1_800_000_100L, session.expiresAt)
    }

    @Test fun rejectsUnknownRoleAndUnknownStoreGrant() {
        assertThrows(IllegalStateException::class.java) { parser.parseLogin(login(role = "OWNER")) }
        assertThrows(IllegalArgumentException::class.java) {
            parser.parseLogin(login(stores = """["A1","A9"]"""))
        }
    }

    @Test fun rejectsDuplicateOrEmptyStoreGrants() {
        assertThrows(IllegalArgumentException::class.java) {
            parser.parseLogin(login(stores = """["A1","A1"]"""))
        }
        assertThrows(IllegalArgumentException::class.java) {
            parser.parseLogin(login(stores = "[]"))
        }
    }

    @Test fun rejectsInvalidTokenTypeAndExpiredSession() {
        assertThrows(IllegalArgumentException::class.java) {
            parser.parseLogin(login(tokenType = "Basic"))
        }
        assertThrows(IllegalArgumentException::class.java) {
            parser.parseLogin(login(expiry = 1_800_000_000L))
        }
    }

    @Test fun validatesSessionPrincipalAndRetainsOnlyUnexpiredStoredExpiry() {
        val json = """{"authenticated":true,"principal":{
          "principalId":"usr_0123456789abcdef0123456789abcdef","username":"admin01",
          "role":"ADMIN","displayName":"Admin","storeIds":["A1","A3"]}}"""
        val session = parser.parseSessionValidation(json, 1_800_000_050L)
        assertEquals(UserRole.ADMIN, session.role)
        assertEquals("A1", session.defaultStoreId)
        assertEquals(setOf("A1", "A3"), session.allowedStoreIds)
        assertThrows(IllegalArgumentException::class.java) {
            parser.parseSessionValidation(json, 1_800_000_000L)
        }
    }

    @Test fun rejectsUnauthenticatedSessionResponse() {
        val json = """{"authenticated":false,"principal":{
          "principalId":"usr_0123456789abcdef0123456789abcdef","username":"admin01",
          "role":"ADMIN","displayName":"Admin","storeIds":["A1"]}}"""
        assertThrows(IllegalArgumentException::class.java) {
            parser.parseSessionValidation(json, 1_800_000_050L)
        }
    }
}
