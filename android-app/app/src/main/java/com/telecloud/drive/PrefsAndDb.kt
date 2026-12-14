package com.telecloud.drive

import android.content.ContentValues
import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper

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

    var lastSyncSummary: String
        get() = prefs.getString("last_sync_summary", "Not run yet") ?: "Not run yet"
        set(value) = prefs.edit().putString("last_sync_summary", value).apply()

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
