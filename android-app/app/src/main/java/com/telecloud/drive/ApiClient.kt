package com.telecloud.drive

import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import java.io.InputStream
import java.io.OutputStream
import java.net.URLEncoder
import java.util.concurrent.TimeUnit

class ApiClient(private val prefs: AppPrefs) {

    private val client = OkHttpClient.Builder()
        .connectTimeout(30, TimeUnit.SECONDS)
        .readTimeout(300, TimeUnit.SECONDS)
        .writeTimeout(300, TimeUnit.SECONDS)
        .build()

    private val jsonMedia = "application/json; charset=utf-8".toMediaType()
    private val binMedia = "application/octet-stream".toMediaType()

    private fun baseUrl(): String {
        val u = prefs.serverUrl.trim().trimEnd('/')
        if (u.isBlank()) throw IllegalStateException("Server URL is not configured")
        return u
    }

    private fun enc(v: String): String = URLEncoder.encode(v, "UTF-8")

    private fun execJson(req: Request): JSONObject {
        client.newCall(req).execute().use { resp ->
            val raw = resp.body?.string() ?: "{}"
            val obj = try { JSONObject(raw) } catch (_: Exception) { JSONObject().put("raw", raw) }
            if (!resp.isSuccessful) {
                throw IllegalStateException(obj.optString("error", "HTTP ${resp.code}"))
            }
            return obj
        }
    }

    private fun authGet(pathAndQuery: String): JSONObject {
        val req = Request.Builder()
            .url("${baseUrl()}$pathAndQuery")
            .header("Authorization", "Bearer ${prefs.authToken}")
            .get()
            .build()
        return execJson(req)
    }

    private fun authPost(pathAndQuery: String, payload: JSONObject = JSONObject()): JSONObject {
        val req = Request.Builder()
            .url("${baseUrl()}$pathAndQuery")
            .header("Authorization", "Bearer ${prefs.authToken}")
            .post(payload.toString().toRequestBody(jsonMedia))
            .build()
        return execJson(req)
    }

    fun login(serverUrl: String, username: String, password: String): String {
        val cleanUrl = serverUrl.trim().trimEnd('/')
        val body = JSONObject()
            .put("username", username.trim())
            .put("password", password)
            .toString()
            .toRequestBody(jsonMedia)
        val req = Request.Builder()
            .url("$cleanUrl/api/auth/login")
            .post(body)
            .build()
        val res = execJson(req)
        val token = res.getString("token")
        prefs.serverUrl = cleanUrl
        prefs.username = username.trim()
        prefs.authToken = token
        return token
    }

    fun getStatus(): ServerStatus {
        val o = authGet("/api/status")
        val tg = o.getJSONObject("tg")
        val me = tg.optJSONObject("me")
        val ch = tg.optJSONObject("channel")
        val vault = o.getJSONObject("vault")
        val stats = o.getJSONObject("stats")
        return ServerStatus(
            username = o.optString("username", "admin"),
            tgHasKeys = tg.optBoolean("hasCredentials", false),
            tgAuthorized = tg.optBoolean("authorized", false),
            tgName = me?.optString("name", "") ?: "",
            tgUsername = me?.optString("username", "") ?: "",
            channelTitle = ch?.optString("title", "TeleCloud Drive") ?: "TeleCloud Drive",
            vaultEnabled = vault.optBoolean("enabled", false),
            vaultUnlocked = vault.optBoolean("unlocked", false),
            encryptionMode = vault.optString("encryptionMode", "vault"),
            fileCount = stats.optInt("files", 0),
            totalBytes = stats.optLong("bytes", 0L),
            webdavUrl = o.optString("webdavUrl", "${baseUrl()}/webdav/")
        )
    }

    private fun parseEntries(arr: JSONArray): List<DriveEntry> =
        (0 until arr.length()).map { i ->
            val o = arr.getJSONObject(i)
            DriveEntry(
                path = o.getString("path"),
                name = o.getString("name"),
                type = o.getString("type"),
                size = o.optLong("size", 0L),
                mime = o.optString("mime", "application/octet-stream"),
                encrypted = o.optBoolean("encrypted", false),
                mtime = o.optLong("mtime", 0L)
            )
        }

    fun list(dirPath: String): List<DriveEntry> {
        val res = authGet("/api/fs/list?path=${enc(dirPath)}")
        return parseEntries(res.getJSONArray("entries"))
    }

    fun search(query: String, dirPath: String = "/"): List<DriveEntry> {
        val res = authGet("/api/fs/search?q=${enc(query)}&path=${enc(dirPath)}")
        return parseEntries(res.getJSONArray("entries"))
    }

    fun mkdir(dirPath: String) {
        authPost("/api/fs/mkdir", JSONObject().put("path", dirPath))
    }

    fun move(from: String, to: String) {
        authPost("/api/fs/move", JSONObject().put("from", from).put("to", to).put("overwrite", true))
    }

    fun delete(path: String) {
        val req = Request.Builder()
            .url("${baseUrl()}/api/fs/item?path=${enc(path)}")
            .header("Authorization", "Bearer ${prefs.authToken}")
            .delete()
            .build()
        execJson(req)
    }

    fun checkExists(dir: String, files: List<Pair<String, Long>>): Map<String, Boolean> {
        val arr = JSONArray()
        files.forEach { (n, s) ->
            arr.put(JSONObject().put("name", n).put("size", s))
        }
        val res = authPost("/api/fs/exists", JSONObject().put("dir", dir).put("files", arr))
        val out = mutableMapOf<String, Boolean>()
        val list = res.getJSONArray("results")
        for (i in 0 until list.length()) {
            val it = list.getJSONObject(i)
            out[it.getString("name")] = it.optBoolean("exists", false)
        }
        return out
    }

    fun signUrls(path: String): SignedUrls {
        val o = authPost("/api/fs/sign", JSONObject().put("path", path))
        return SignedUrls(
            path = o.getString("path"),
            streamUrl = o.getString("streamUrl"),
            previewUrl = o.getString("previewUrl"),
            downloadUrl = o.getString("downloadUrl")
        )
    }

    fun uploadChunked(
        targetPath: String,
        size: Long,
        mtime: Long,
        mime: String?,
        input: InputStream,
        onProgress: (Long, Long) -> Unit = { _, _ -> }
    ) {
        val initPayload = JSONObject()
            .put("path", targetPath)
            .put("size", size)
            .put("mtime", mtime)
        if (!mime.isNullOrBlank()) initPayload.put("mime", mime)

        val init = authPost("/api/upload/init", initPayload)
        val uploadId = init.getString("uploadId")

        try {
            if (size > 0L) {
                val chunkSize = 8 * 1024 * 1024
                val buffer = ByteArray(chunkSize)
                var offset = 0L
                while (offset < size) {
                    var filled = 0
                    while (filled < chunkSize) {
                        val r = input.read(buffer, filled, chunkSize - filled)
                        if (r <= 0) break
                        filled += r
                    }
                    if (filled <= 0) break
                    val body = buffer.toRequestBody(binMedia, 0, filled)
                    val req = Request.Builder()
                        .url("${baseUrl()}/api/upload/$uploadId/chunk?offset=$offset")
                        .header("Authorization", "Bearer ${prefs.authToken}")
                        .put(body)
                        .build()
                    execJson(req)
                    offset += filled
                    onProgress(offset, size)
                }
            }
            authPost("/api/upload/$uploadId/complete", JSONObject())
        } catch (e: Exception) {
            try {
                val abortReq = Request.Builder()
                    .url("${baseUrl()}/api/upload/$uploadId")
                    .header("Authorization", "Bearer ${prefs.authToken}")
                    .delete()
                    .build()
                client.newCall(abortReq).execute().close()
            } catch (_: Exception) {}
            throw e
        }
    }

    fun downloadUrlToStream(url: String, output: OutputStream, onProgress: (Long, Long) -> Unit = { _, _ -> }) {
        val req = Request.Builder().url(url).get().build()
        client.newCall(req).execute().use { resp ->
            if (!resp.isSuccessful) throw IllegalStateException("Download failed (HTTP ${resp.code})")
            val body = resp.body ?: throw IllegalStateException("Empty download response")
            val total = body.contentLength()
            val buf = ByteArray(128 * 1024)
            var done = 0L
            body.byteStream().use { input ->
                while (true) {
                    val r = input.read(buf)
                    if (r <= 0) break
                    output.write(buf, 0, r)
                    done += r
                    onProgress(done, total)
                }
            }
        }
    }

    fun exportPlan(rootPath: String, maxPartBytes: Long, oversizedPolicy: String): ExportPlan {
        val res = authPost(
            "/api/export/plan",
            JSONObject()
                .put("rootPath", rootPath)
                .put("maxPartBytes", maxPartBytes)
                .put("oversizedPolicy", oversizedPolicy)
        )
        val arr = res.getJSONArray("parts")
        val parts = (0 until arr.length()).map { i ->
            val p = arr.getJSONObject(i)
            ExportPart(
                partNumber = p.getInt("partNumber"),
                fileCount = p.getInt("fileCount"),
                totalBytes = p.getLong("totalBytes"),
                oversized = p.optBoolean("oversized", false)
            )
        }
        return ExportPlan(
            rootPath = res.getString("rootPath"),
            maxPartBytes = res.getLong("maxPartBytes"),
            oversizedPolicy = res.getString("oversizedPolicy"),
            totalFiles = res.getInt("totalFiles"),
            totalBytes = res.getLong("totalBytes"),
            partCount = res.getInt("partCount"),
            parts = parts
        )
    }

    fun exportDownloadUrl(rootPath: String, maxPartBytes: Long, partNumber: Int, oversizedPolicy: String): String =
        "${baseUrl()}/api/export/download?rootPath=${enc(rootPath)}&maxPartBytes=$maxPartBytes&partNumber=$partNumber&oversizedPolicy=${enc(oversizedPolicy)}&token=${enc(prefs.authToken)}"

    // Vault & Telegram Setup
    fun setupVault(password: String, mode: String) {
        authPost("/api/vault/setup", JSONObject().put("password", password).put("mode", mode))
    }

    fun unlockVault(password: String) {
        authPost("/api/vault/unlock", JSONObject().put("password", password))
    }

    fun lockVault() {
        authPost("/api/vault/lock", JSONObject())
    }

    fun setVaultMode(mode: String) {
        authPost("/api/vault/mode", JSONObject().put("mode", mode))
    }

    fun saveTgKeys(apiId: String, apiHash: String) {
        authPost("/api/tg/credentials", JSONObject().put("apiId", apiId.trim()).put("apiHash", apiHash.trim()))
    }

    fun sendTgCode(phone: String) {
        authPost("/api/tg/phone-start", JSONObject().put("phone", phone.trim()))
    }

    fun verifyTgCode(code: String): Boolean {
        val o = authPost("/api/tg/phone-verify", JSONObject().put("code", code.trim()))
        return o.optBoolean("needPassword", false)
    }

    fun verifyTg2fa(password: String) {
        authPost("/api/tg/2fa", JSONObject().put("password", password))
    }

    fun startTgQr(): JSONObject = authPost("/api/tg/qr-start", JSONObject())
    fun pollTgQr(): JSONObject = authGet("/api/tg/qr-poll")
}
