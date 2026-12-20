package com.telecloud.drive

import org.json.JSONArray
import org.json.JSONObject
import java.util.Locale

data class PersonTag(
    val id: String,
    val name: String,
    val unnamed: Boolean = false,
    val box: List<Int>? = null,
    val frameIndex: Int = -1,
    val sampleBox: List<Int>? = null,
    val hasAvatar: Boolean = false,
    val avatarUrl: String = ""
)

data class AppReleaseInfo(
    val version: String,
    val versionCode: Long,
    val apkUrl: String = "",
    val githubApkUrl: String = "",
    val releaseNotes: String = ""
)

data class InviteInfo(
    val enabled: Boolean = true,
    val code: String = ""
)

data class PersonSummary(
    val id: String,
    val name: String,
    val unnamed: Boolean = false,
    val count: Int = 0,
    val avatarUrl: String = "",
    val sampleThumbUrl: String = "",
    val sampleBox: List<Int>? = null,
    val hasAvatar: Boolean = false,
    val files: List<String> = emptyList()
)

data class AiStatus(
    val enabled: Boolean = true,
    val hasKey: Boolean = false,
    val keyMasked: String = "",
    val model: String = "gemini-4-helium",
    val personCount: Int = 0,
    val taggedFilesCount: Int = 0,
    val scanning: Boolean = false,
    val scanDone: Int = 0,
    val scanTotal: Int = 0,
    val scanCurrent: String = "",
    val scanLastError: String = ""
)

data class RenderJob(
    val id: String,
    val status: String,
    val title: String,
    val musicMode: String,
    val targetWorker: String,
    val progressNote: String,
    val resultPath: String = "",
    val error: String = ""
)

data class SearchIndexStatus(
    val indexedCount: Int = 0,
    val running: Boolean = false,
    val done: Int = 0,
    val total: Int = 0
)

data class UploadInitInfo(
    val uploadId: String,
    val chunkSizeHint: Int = 3 * 1024 * 1024,
    val maxParallelChunks: Int = 6
)

data class DriveEntry(
    val path: String,
    val name: String,
    val type: String, // "dir" or "file"
    val size: Long,
    val mime: String,
    val encrypted: Boolean,
    val mtime: Long,
    val hasThumb: Boolean = false,
    val thumbUrl: String = "",
    val people: List<PersonTag> = emptyList(),
    val matchType: String = "",
    val matchSnippet: String = ""
) {
    val isDir: Boolean get() = type == "dir"
    val ext: String get() = name.substringAfterLast('.', "").lowercase(Locale.US)
}

data class SignedUrls(
    val path: String,
    val streamUrl: String,
    val previewUrl: String,
    val downloadUrl: String
)

data class ExportPart(
    val partNumber: Int,
    val fileCount: Int,
    val totalBytes: Long,
    val oversized: Boolean
)

data class ExportPlan(
    val rootPath: String,
    val maxPartBytes: Long,
    val oversizedPolicy: String,
    val totalFiles: Int,
    val totalBytes: Long,
    val partCount: Int,
    val parts: List<ExportPart>
)

data class ServerStatus(
    val username: String,
    val role: String = "user",
    val tgHasKeys: Boolean,
    val tgAuthorized: Boolean,
    val tgName: String,
    val tgUsername: String,
    val tgPhone: String = "",
    val channelTitle: String,
    val vaultEnabled: Boolean,
    val vaultUnlocked: Boolean,
    val encryptionMode: String,
    val fileCount: Int,
    val totalBytes: Long,
    val webdavUrl: String,
    val recoveryKeyEnabled: Boolean = false,
    val totpEnabled: Boolean = false,
    val telegramOtpEnabled: Boolean = false,
    val telegramTarget: String = "",
    val emailOtpEnabled: Boolean = false,
    val emailMasked: String = "",
    val require2faOnUnlock: Boolean = false,
    val enabled2faMethods: List<String> = emptyList()
)

data class UnlockResult(
    val unlocked: Boolean,
    val need2fa: Boolean,
    val methods: List<String>
)

data class ShareLink(
    val token: String,
    val path: String,
    val label: String,
    val isDir: Boolean,
    val allowDownload: Boolean,
    val hasPassword: Boolean,
    val expiresAt: Long?,
    val expired: Boolean,
    val shareUrl: String
)

data class FamilyUser(
    val username: String,
    val role: String,
    val storageMode: String = "own",
    val tgAuthorized: Boolean,
    val fileCount: Int,
    val totalBytes: Long
)

data class SyncRule(
    val id: String,
    val name: String,
    val treeUri: String,
    val remoteFolder: String,
    val enabled: Boolean = true,
    val includeSubfolders: Boolean = true,
    val syncAllTypes: Boolean = false,
    val syncImages: Boolean = true,
    val syncVideos: Boolean = true,
    val syncDocs: Boolean = true,
    val syncAudio: Boolean = false,
    val syncArchives: Boolean = false,
    val customExtensions: String = "",
    val encryptUploads: Boolean = false
) {
    fun matchesFileName(fileName: String): Boolean {
        if (syncAllTypes) return true
        val ext = fileName.substringAfterLast('.', "").lowercase(Locale.US)
        if (ext.isBlank()) return false
        val customSet = customExtensions
            .split(',', ';', ' ')
            .map { it.trim().trimStart('.').lowercase(Locale.US) }
            .filter { it.isNotBlank() }
            .toSet()
        if (customSet.contains(ext)) return true
        if (syncImages && ext in IMAGE_EXTS) return true
        if (syncVideos && ext in VIDEO_EXTS) return true
        if (syncDocs && ext in DOC_EXTS) return true
        if (syncAudio && ext in AUDIO_EXTS) return true
        if (syncArchives && ext in ARCHIVE_EXTS) return true
        return false
    }

    fun summaryTypes(): String {
        if (syncAllTypes) return "All File Types"
        val list = mutableListOf<String>()
        if (syncImages) list += "Images"
        if (syncVideos) list += "Videos"
        if (syncDocs) list += "Docs"
        if (syncAudio) list += "Audio"
        if (syncArchives) list += "Archives"
        if (customExtensions.isNotBlank()) list += "Custom($customExtensions)"
        return if (list.isEmpty()) "None" else list.joinToString(", ")
    }

    fun toJson(): JSONObject = JSONObject().apply {
        put("id", id)
        put("name", name)
        put("treeUri", treeUri)
        put("remoteFolder", remoteFolder)
        put("enabled", enabled)
        put("includeSubfolders", includeSubfolders)
        put("syncAllTypes", syncAllTypes)
        put("syncImages", syncImages)
        put("syncVideos", syncVideos)
        put("syncDocs", syncDocs)
        put("syncAudio", syncAudio)
        put("syncArchives", syncArchives)
        put("customExtensions", customExtensions)
        put("encryptUploads", encryptUploads)
    }

    companion object {
        val IMAGE_EXTS = setOf("jpg", "jpeg", "png", "webp", "heic", "heif", "gif", "bmp", "dng", "raw", "avif")
        val VIDEO_EXTS = setOf("mp4", "mkv", "mov", "webm", "avi", "3gp", "m4v", "ts")
        val DOC_EXTS = setOf("pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "txt", "csv", "md", "epub", "json")
        val AUDIO_EXTS = setOf("mp3", "m4a", "aac", "flac", "wav", "ogg", "opus")
        val ARCHIVE_EXTS = setOf("zip", "rar", "7z", "tar", "gz", "apk")

        fun fromJson(o: JSONObject) = SyncRule(
            id = o.optString("id"),
            name = o.optString("name", "Folder Sync"),
            treeUri = o.optString("treeUri"),
            remoteFolder = o.optString("remoteFolder", "/PhoneBackup"),
            enabled = o.optBoolean("enabled", true),
            includeSubfolders = o.optBoolean("includeSubfolders", true),
            syncAllTypes = o.optBoolean("syncAllTypes", false),
            syncImages = o.optBoolean("syncImages", true),
            syncVideos = o.optBoolean("syncVideos", true),
            syncDocs = o.optBoolean("syncDocs", true),
            syncAudio = o.optBoolean("syncAudio", false),
            syncArchives = o.optBoolean("syncArchives", false),
            customExtensions = o.optString("customExtensions", ""),
            encryptUploads = o.optBoolean("encryptUploads", false)
        )

        fun listFromJson(raw: String): List<SyncRule> {
            if (raw.isBlank()) return emptyList()
            return try {
                val arr = JSONArray(raw)
                (0 until arr.length()).map { fromJson(arr.getJSONObject(it)) }
            } catch (_: Exception) {
                emptyList()
            }
        }

        fun listToJson(rules: List<SyncRule>): String {
            val arr = JSONArray()
            rules.forEach { arr.put(it.toJson()) }
            return arr.toString()
        }
    }
}

fun formatBytes(bytes: Long): String {
    if (bytes < 1024L) return "$bytes B"
    val units = arrayOf("KB", "MB", "GB", "TB")
    var v = bytes.toDouble()
    var i = -1
    while (v >= 1024.0 && i < units.size - 1) {
        v /= 1024.0
        i++
    }
    return String.format(Locale.US, if (v >= 100) "%.0f %s" else "%.1f %s", v, units[i])
}

fun formatSpeed(bytesPerSec: Long): String {
    if (bytesPerSec <= 0L) return "0 KB/s"
    if (bytesPerSec < 1024L * 1024L) return "${bytesPerSec / 1024L} KB/s"
    return String.format(Locale.US, "%.2f MB/s", bytesPerSec.toDouble() / (1024.0 * 1024.0))
}
