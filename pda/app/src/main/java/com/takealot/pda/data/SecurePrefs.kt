package com.takealot.pda.data

import android.content.Context
import android.content.SharedPreferences
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey

/**
 * Creates EncryptedSharedPreferences backed by Android KeyStore (AES256-SIV keys,
 * AES256-GCM values) and performs a one-time migration from legacy plaintext prefs,
 * wiping plaintext keys immediately after migration.
 */
object SecurePrefs {
    private const val MIGRATION_MARKER = "__secure_migrated_v1__"

    fun open(
        context: Context,
        encryptedName: String,
        legacyPlaintextName: String? = null,
    ): SharedPreferences {
        val appContext = context.applicationContext
        val encrypted = createEncryptedPrefs(appContext, encryptedName)
        if (!legacyPlaintextName.isNullOrBlank()) {
            migrateLegacyIfNeeded(appContext, legacyPlaintextName, encrypted)
        }
        return encrypted
    }

    private fun createEncryptedPrefs(context: Context, name: String): SharedPreferences {
        return try {
            buildEncryptedPrefs(context, name)
        } catch (_: Exception) {
            // Some handheld ROMs invalidate Android KeyStore entries after OS/lockscreen reset.
            // Recreate the encrypted file cleanly rather than crash-looping on launch.
            runCatching { context.deleteSharedPreferences(name) }
            buildEncryptedPrefs(context, name)
        }
    }

    private fun buildEncryptedPrefs(context: Context, name: String): SharedPreferences {
        val masterKey = MasterKey.Builder(context)
            .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
            .build()
        return EncryptedSharedPreferences.create(
            context,
            name,
            masterKey,
            EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
            EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM,
        )
    }

    internal fun migrateLegacyPrefs(legacy: SharedPreferences, target: SharedPreferences): Boolean {
        if (target.getBoolean(MIGRATION_MARKER, false)) return false
        val entries = legacy.all
        val editor = target.edit()
        for ((key, value) in entries) {
            if (target.contains(key)) continue
            when (value) {
                is String -> editor.putString(key, value)
                is Int -> editor.putInt(key, value)
                is Long -> editor.putLong(key, value)
                is Float -> editor.putFloat(key, value)
                is Boolean -> editor.putBoolean(key, value)
                is Set<*> -> {
                    @Suppress("UNCHECKED_CAST")
                    editor.putStringSet(key, value as Set<String>)
                }
            }
        }
        editor.putBoolean(MIGRATION_MARKER, true)
        val committed = editor.commit()
        if (committed && entries.isNotEmpty()) {
            legacy.edit().clear().commit()
        }
        return committed
    }

    private fun migrateLegacyIfNeeded(
        context: Context,
        legacyPlaintextName: String,
        target: SharedPreferences,
    ) {
        if (target.getBoolean(MIGRATION_MARKER, false)) return
        val legacy = context.getSharedPreferences(legacyPlaintextName, Context.MODE_PRIVATE)
        if (migrateLegacyPrefs(legacy, target)) {
            runCatching { context.deleteSharedPreferences(legacyPlaintextName) }
        }
    }
}
