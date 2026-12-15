package com.telecloud.drive

import android.content.ContentValues
import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Base64

class AppPrefs(context: Context) {
    private val prefs = context.getSharedPreferences("telecloud_prefs", Context.MODE_PRIVATE)

    var serverUrl: String
        get() = prefs.getString("server_url", "") ?: ""
        set(value) = prefs.edit().putString("server_url", value.trim().trimEnd('/')).apply()

    var username: String
        get() = prefs.getString("username", "admin") ?: "admin"
        set(value) = prefs.edit().putString("username", value.trim()).apply()

    var authToken: String
        get() = prefs.getString("auth_token", "") ?: ""
        set(value) = prefs.edit().putString("auth_token", value).apply()

    var wifiOnly: Boolean
        get() = prefs.getBoolean("wifi_only", true)
        set(value) = prefs.edit().putBoolean("wifi_only", value).apply()

    var chargingOnly: Boolean
        get() = prefs.getBoolean("charging_only", false)
        set(value) = prefs.edit().putBoolean("charging_only", value).apply()

    var syncIntervalMinutes: Int
        get() = prefs.getInt("sync_interval_min", 60)
        set(value) = prefs.edit().putInt("sync_interval_min", value).apply()

    var scheduleMode: String
        get() = prefs.getString("schedule_mode", "interval") ?: "interval"
        set(value) = prefs.edit().putString("schedule_mode", value).apply()

    var scheduleHour: Int
        get() = prefs.getInt("schedule_hour", 2)
        set(value) = prefs.edit().putInt("schedule_hour", value.coerceIn(0, 23)).apply()

    var scheduleMinute: Int
        get() = prefs.getInt("schedule_minute", 0)
        set(value) = prefs.edit().putInt("schedule_minute", value.coerceIn(0, 59)).apply()

    var scheduleDaysCsv: String
        get() = prefs.getString("schedule_days_csv", "1") ?: "1" // Calendar.SUNDAY = 1
        set(value) = prefs.edit().putString("schedule_days_csv", value).apply()

    var sortMode: String
        get() = prefs.getString("sort_mode", "name_asc") ?: "name_asc"
        set(value) = prefs.edit().putString("sort_mode", value).apply()

    var gridView: Boolean
        get() = prefs.getBoolean("grid_view", false)
        set(value) = prefs.edit().putBoolean("grid_view", value).apply()

    var biometricEnabled: Boolean
        get() = prefs.getBoolean("biometric_enabled", false)
        set(value) = prefs.edit().putBoolean("biometric_enabled", value).apply()

    var autoLockTimeoutSec: Int
        get() = prefs.getInt("auto_lock_sec", 60)
        set(value) = prefs.edit().putInt("auto_lock_sec", value).apply()

    var lastSyncSummary: String
        get() = prefs.getString("last_sync_summary", "Not run yet") ?: "Not run yet"
        set(value) = prefs.edit().putString("last_sync_summary", value).apply()

    private fun hashPin(pin: String, saltB64: String): ByteArray {
        val md = MessageDigest.getInstance("SHA-256")
        md.update(saltB64.toByteArray(Charsets.UTF_8))
        md.update(":".toByteArray(Charsets.UTF_8))
        md.update(pin.toByteArray(Charsets.UTF_8))
        return md.digest()
    }

    /** Slow salted hash (PBKDF2-HMAC-SHA1 works on every Android version from API 24). */
    private fun hashPinSlow(pin: String, saltB64: String): ByteArray {
        val spec = javax.crypto.spec.PBEKeySpec(pin.toCharArray(), saltB64.toByteArray(Charsets.UTF_8), 100_000, 256)
        return javax.crypto.SecretKeyFactory.getInstance("PBKDF2WithHmacSHA1").generateSecret(spec).encoded
    }

    val pinLength: Int get() = prefs.getInt("pin_len", 0)

    fun hasPin(): Boolean = !(prefs.getString("pin_hash", "") ?: "").isBlank()

    fun setPin(pin: String) {
        val salt = ByteArray(16).also { SecureRandom().nextBytes(it) }
        val saltB64 = Base64.getEncoder().encodeToString(salt)
        val digestB64 = Base64.getEncoder().encodeToString(hashPinSlow(pin, saltB64))
        prefs.edit()
            .putString("pin_salt", saltB64)
            .putString("pin_hash", digestB64)
            .putInt("pin_ver", 2)
            .putInt("pin_len", pin.length)
            .putInt("pin_fail", 0)
            .putLong("pin_locked_until", 0L)
            .apply()
    }

    private fun checkPinRaw(pin: String): Boolean {
        val salt = prefs.getString("pin_salt", "") ?: ""
        val stored = prefs.getString("pin_hash", "") ?: ""
        if (salt.isBlank() || stored.isBlank()) return false
        return try {
            val expected = Base64.getDecoder().decode(stored)
            val got = if (prefs.getInt("pin_ver", 1) >= 2) hashPinSlow(pin, salt) else hashPin(pin, salt)
            MessageDigest.isEqual(expected, got)
        } catch (_: Exception) {
            false
        }
    }

    /** Seconds left before another PIN attempt is allowed (0 = not locked). */
    fun pinLockRemainingSec(): Int {
        val left = prefs.getLong("pin_locked_until", 0L) - System.currentTimeMillis()
        return if (left > 0L) ((left + 999L) / 1000L).toInt() else 0
    }

    /**
     * Checks the PIN and enforces a growing lockout: every 5th wrong attempt locks the app lock for
     * 30s, 60s, 120s ... up to 15 min. A correct PIN resets the counter and silently upgrades an
     * old single-round hash to the slow salted hash.
     */
    fun attemptPin(pin: String): Boolean {
        if (pinLockRemainingSec() > 0) return false
        if (checkPinRaw(pin)) {
            if (prefs.getInt("pin_ver", 1) < 2) {
                setPin(pin)
            } else {
                prefs.edit().putInt("pin_fail", 0).putLong("pin_locked_until", 0L).apply()
            }
            return true
        }
        val fails = prefs.getInt("pin_fail", 0) + 1
        val ed = prefs.edit().putInt("pin_fail", fails)
        if (fails % 5 == 0) {
            val step = minOf(fails / 5, 6)
            val lockMs = minOf(30_000L * (1L shl (step - 1)), 15 * 60_000L)
            ed.putLong("pin_locked_until", System.currentTimeMillis() + lockMs)
        }
        ed.apply()
        return false
    }

    fun verifyPin(pin: String): Boolean = checkPinRaw(pin)

    fun clearPin() {
        prefs.edit()
            .remove("pin_salt")
            .remove("pin_hash")
            .remove("pin_ver")
            .remove("pin_len")
            .remove("pin_fail")
            .remove("pin_locked_until")
            .putBoolean("biometric_enabled", false)
            .apply()
    }

    fun getSyncRules(): List<SyncRule> =
        SyncRule.listFromJson(prefs.getString("sync_rules", "") ?: "")

    fun saveSyncRules(rules: List<SyncRule>) {
        prefs.edit().putString("sync_rules", SyncRule.listToJson(rules)).apply()
    }

    fun clearSession() {
        prefs.edit().remove("auth_token").apply()
    }
}

class SyncLedgerDb(context: Context) : SQLiteOpenHelper(context, "telecloud_sync.db", null, 1) {
    override fun onCreate(db: SQLiteDatabase) {
        db.execSQL(
            """
            CREATE TABLE synced_files (
                rule_id TEXT NOT NULL,
                rel_path TEXT NOT NULL,
                size INTEGER NOT NULL,
                last_modified INTEGER NOT NULL,
                uploaded_at INTEGER NOT NULL,
                PRIMARY KEY (rule_id, rel_path)
            )
            """.trimIndent()
        )
    }

    override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) {}

    fun isSynced(ruleId: String, relPath: String, size: Long, lastModified: Long): Boolean {
        val db = readableDatabase
        db.rawQuery(
            "SELECT size, last_modified FROM synced_files WHERE rule_id=? AND rel_path=?",
            arrayOf(ruleId, relPath)
        ).use { c ->
            if (!c.moveToFirst()) return false
            val s = c.getLong(0)
            val m = c.getLong(1)
            return s == size && m == lastModified
        }
    }

    fun markSynced(ruleId: String, relPath: String, size: Long, lastModified: Long) {
        val db = writableDatabase
        val cv = ContentValues().apply {
            put("rule_id", ruleId)
            put("rel_path", relPath)
            put("size", size)
            put("last_modified", lastModified)
            put("uploaded_at", System.currentTimeMillis())
        }
        db.insertWithOnConflict("synced_files", null, cv, SQLiteDatabase.CONFLICT_REPLACE)
    }

    fun countForRule(ruleId: String): Int {
        readableDatabase.rawQuery(
            "SELECT COUNT(*) FROM synced_files WHERE rule_id=?",
            arrayOf(ruleId)
        ).use { c ->
            return if (c.moveToFirst()) c.getInt(0) else 0
        }
    }

    fun clearRule(ruleId: String) {
        writableDatabase.delete("synced_files", "rule_id=?", arrayOf(ruleId))
    }
}
