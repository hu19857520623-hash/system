package com.takealot.pda.data

import android.content.SharedPreferences
import com.google.gson.JsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.IOException

class SecurityAndRetryTest {
    @Test
    fun `resolveBaseUrl upgrades cleartext http to https in release mode`() {
        assertEquals(
            "https://staging.example.com/api",
            SessionStore.resolveBaseUrl("http://staging.example.com/api", allowCleartext = false),
        )
        assertEquals(
            "https://www.erp.sztekeluo.com/api",
            SessionStore.resolveBaseUrl("http://www.erp.sztekeluo.com/api", allowCleartext = true),
        )
        assertEquals(
            "https://www.erp.sztekeluo.com/api",
            SessionStore.resolveBaseUrl("http://192.168.1.10:3000/api", allowCleartext = false),
        )
        assertEquals(
            "http://staging.example.com/api",
            SessionStore.resolveBaseUrl("http://staging.example.com/api", allowCleartext = true),
        )
    }

    @Test
    fun `SecurePrefs migrates legacy plaintext entries and wipes source`() {
        val legacy = InMemorySharedPreferences(
            mutableMapOf(
                "token" to "jwt.secret.token",
                "user_id" to 42,
                "username" to "warehouse1",
                "perms" to "inbound.receive,outbound.pick",
            ),
        )
        val encrypted = InMemorySharedPreferences()

        assertTrue(SecurePrefs.migrateLegacyPrefs(legacy, encrypted))
        assertEquals("jwt.secret.token", encrypted.getString("token", null))
        assertEquals(42, encrypted.getInt("user_id", 0))
        assertEquals("warehouse1", encrypted.getString("username", null))
        assertEquals("inbound.receive,outbound.pick", encrypted.getString("perms", null))
        assertTrue("Legacy plaintext preferences must be wiped after migration", legacy.all.isEmpty())

        // Second migration call is a no-op
        legacy.edit().putString("token", "stale").commit()
        assertFalse(SecurePrefs.migrateLegacyPrefs(legacy, encrypted))
        assertEquals("jwt.secret.token", encrypted.getString("token", null))
    }

    @Test
    fun `InFlightRequestGuard blocks concurrent duplicate and post-confirm replay`() {
        val guard = InFlightRequestGuard(maxConfirmedHistory = 4)

        guard.acquire("req-100")
        try {
            guard.acquire("req-100")
            fail("Expected concurrent duplicate to be blocked")
        } catch (e: ErpException) {
            assertTrue(e.retriable)
            assertTrue(e.message.orEmpty().contains("正在提交中"))
        }

        // Release without confirm -> retry is allowed
        guard.release("req-100")
        guard.acquire("req-100")
        guard.markConfirmed("req-100")
        guard.release("req-100")
        assertTrue(guard.isConfirmed("req-100"))

        // Replay after confirm is rejected
        try {
            guard.acquire("req-100")
            fail("Expected confirmed request replay to be blocked")
        } catch (e: ErpException) {
            assertFalse(e.retriable)
            assertTrue(e.message.orEmpty().contains("已确认"))
        }
    }

    @Test
    fun `extractClientRequestId reads from map and JsonObject`() {
        assertEquals("cid-1", extractClientRequestId(mapOf("clientRequestId" to "  cid-1  ")))
        val json = JsonObject().apply { addProperty("clientRequestId", "cid-2") }
        assertEquals("cid-2", extractClientRequestId(json))
        assertNull(extractClientRequestId(mapOf("scanCode" to "ABC")))
        assertNull(extractClientRequestId(mapOf("clientRequestId" to "   ")))
    }

    @Test
    fun `executeWithSafeRetry retries idempotent calls on transient errors and stops for non-idempotent`() {
        var attempts = 0
        val sleeps = mutableListOf<Long>()
        val result = executeWithSafeRetry(
            isIdempotent = true,
            maxExtraAttempts = 2,
            backoffMs = listOf(100L, 250L),
            sleep = { sleeps.add(it) },
        ) {
            attempts++
            if (attempts == 1) throw IOException("temporary drop")
            if (attempts == 2) throw ErpException("gateway 503", code = 503, retriable = true)
            "ok"
        }
        assertEquals("ok", result)
        assertEquals(3, attempts)
        assertEquals(listOf(100L, 250L), sleeps)

        // Non-idempotent call must NOT be auto-retried
        var nonIdempotentAttempts = 0
        try {
            executeWithSafeRetry(isIdempotent = false, sleep = {}) {
                nonIdempotentAttempts++
                throw IOException("socket reset")
            }
            fail("Expected IOException")
        } catch (_: IOException) {
            assertEquals(1, nonIdempotentAttempts)
        }

        // Business 409 conflict must NOT be auto-retried even when idempotent
        var conflictAttempts = 0
        try {
            executeWithSafeRetry(isIdempotent = true, sleep = {}) {
                conflictAttempts++
                throw ErpException("conflict", code = 409, retriable = false)
            }
            fail("Expected ErpException")
        } catch (e: ErpException) {
            assertEquals(409, e.code)
            assertEquals(1, conflictAttempts)
        }
    }
}

private class InMemorySharedPreferences(
    private val data: MutableMap<String, Any?> = mutableMapOf(),
) : SharedPreferences {
    override fun getAll(): MutableMap<String, *> = data.toMutableMap()
    override fun getString(key: String?, defValue: String?): String? = data[key] as? String ?: defValue
    @Suppress("UNCHECKED_CAST")
    override fun getStringSet(key: String?, defValues: MutableSet<String>?): MutableSet<String>? =
        data[key] as? MutableSet<String> ?: defValues
    override fun getInt(key: String?, defValue: Int): Int = data[key] as? Int ?: defValue
    override fun getLong(key: String?, defValue: Long): Long = data[key] as? Long ?: defValue
    override fun getFloat(key: String?, defValue: Float): Float = data[key] as? Float ?: defValue
    override fun getBoolean(key: String?, defValue: Boolean): Boolean = data[key] as? Boolean ?: defValue
    override fun contains(key: String?): Boolean = data.containsKey(key)
    override fun registerOnSharedPreferenceChangeListener(listener: SharedPreferences.OnSharedPreferenceChangeListener?) {}
    override fun unregisterOnSharedPreferenceChangeListener(listener: SharedPreferences.OnSharedPreferenceChangeListener?) {}
    override fun edit(): SharedPreferences.Editor = object : SharedPreferences.Editor {
        private val pending = mutableMapOf<String, Any?>()
        private val removed = mutableSetOf<String>()
        private var clearAll = false

        override fun putString(key: String?, value: String?) = apply { if (key != null) pending[key] = value }
        override fun putStringSet(key: String?, values: MutableSet<String>?) = apply { if (key != null) pending[key] = values }
        override fun putInt(key: String?, value: Int) = apply { if (key != null) pending[key] = value }
        override fun putLong(key: String?, value: Long) = apply { if (key != null) pending[key] = value }
        override fun putFloat(key: String?, value: Float) = apply { if (key != null) pending[key] = value }
        override fun putBoolean(key: String?, value: Boolean) = apply { if (key != null) pending[key] = value }
        override fun remove(key: String?) = apply { if (key != null) removed.add(key) }
        override fun clear() = apply { clearAll = true }
        override fun commit(): Boolean {
            apply()
            return true
        }
        override fun apply() {
            if (clearAll) data.clear()
            removed.forEach { data.remove(it) }
            data.putAll(pending)
        }
    }
}
