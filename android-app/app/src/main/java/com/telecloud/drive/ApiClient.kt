package com.telecloud.drive

import okhttp3.Call
import okhttp3.Dispatcher
import okhttp3.MediaType
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import okio.BufferedSink
import org.json.JSONArray
import org.json.JSONObject
import java.io.InputStream
import java.io.OutputStream
import java.net.URLEncoder
import java.util.concurrent.TimeUnit

class ApiClient(private val prefs: AppPrefs) {

    private val client = OkHttpClient.Builder()
        .protocols(listOf(Protocol.HTTP_1_1))
        .dispatcher(Dispatcher().apply { maxRequests = 24; maxRequestsPerHost = 12 })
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

    private fun execJson(req: Request, onCallCreated: (Call) -> Unit = {}): JSONObject {
        val call = client.newCall(req)
        onCallCreated(call)
        call.execute().use { resp ->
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

    private fun authDelete(pathAndQuery: String): JSONObject {
        val req = Request.Builder()
            .url("${baseUrl()}$pathAndQuery")
            .header("Authorization", "Bearer ${prefs.authToken}")
            .delete()
            .build()
        return execJson(req)
    }

    /**
     * Credentials must never travel over plain http:// on the internet. http:// is only accepted for
     * localhost, home-network (10.x / 172.16-31.x / 192.168.x), Tailscale (100.64-127.x) and *.local hosts.
     */
    fun requireSafeServerUrl(raw: String): String {
        val clean = raw.trim().trimEnd('/')
        val lower = clean.lowercase()
        if (lower.startsWith("https://")) return clean
        if (lower.startsWith("http://")) {
            val host = lower.removePrefix("http://").substringBefore('/').substringBefore(':').removePrefix("[").removeSuffix("]")
            val privateHost = host == "localhost" || host.endsWith(".local") ||
                Regex("^(10\\.|127\\.|192\\.168\\.|172\\.(1[6-9]|2[0-9]|3[01])\\.|100\\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\\.)").containsMatchIn(host)
            if (privateHost) return clean
            throw IllegalArgumentException("Use an https:// server address. Plain http:// is only allowed on your home network.")
        }
        throw IllegalArgumentException("Server address must start with https://")
    }

    fun testHealthUrl(serverUrl: String): String {
        val clean = requireSafeServerUrl(serverUrl)
        val req = Request.Builder().url("$clean/api/health").get().build()
        client.newCall(req).execute().use { resp ->
            val raw = resp.body?.string() ?: "{}"
            if (!resp.isSuccessful) throw IllegalStateException("HTTP ${resp.code}")
            val o = JSONObject(raw)
            return o.optString("version", "ok")
        }
    }

    /** If connected over a slow Tailscale Funnel (.ts.net) URL, checks if the server offers a trusted Direct HTTPS endpoint and verifies reachability. */
    fun probeDirectHttpsUrl(currentUrl: String): String? {
        val clean = currentUrl.trim().trimEnd('/')
        if (!clean.contains(".ts.net", ignoreCase = true)) return null
        return try {
            val req = Request.Builder().url("$clean/api/health").get().build()
            val dhUrl = client.newCall(req).execute().use { resp ->
                if (!resp.isSuccessful) return null
                val o = JSONObject(resp.body?.string() ?: "{}")
                val dh = o.optJSONObject("directHttps") ?: return null
                if (!dh.optBoolean("enabled", false) || !dh.optBoolean("trusted", false)) return null
                dh.optString("url", "").trim().trimEnd('/')
            }
            if (dhUrl.isBlank() || dhUrl.equals(clean, ignoreCase = true)) return null
            testHealthUrl(dhUrl)
            dhUrl
        } catch (_: Exception) {
            null
        }
    }

    fun login(serverUrl: String, username: String, password: String): String {
        val cleanUrl = requireSafeServerUrl(serverUrl)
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

    fun register(serverUrl: String, inviteCode: String, username: String, password: String): Boolean {
        val cleanUrl = requireSafeServerUrl(serverUrl)
        val body = JSONObject()
            .put("inviteCode", inviteCode.trim())
            .put("username", username.trim().lowercase())
            .put("password", password)
            .toString()
            .toRequestBody(jsonMedia)
        val req = Request.Builder()
            .url("$cleanUrl/api/auth/register")
            .post(body)
            .build()
        val res = execJson(req)
        val token = res.getString("token")
        prefs.serverUrl = cleanUrl
        prefs.username = res.optString("username", username.trim().lowercase())
        prefs.authToken = token
        return res.optBoolean("tgAuthorized", false)
    }

    fun getLatestAppRelease(): AppReleaseInfo {
        val req = Request.Builder().url("${baseUrl()}/api/app/latest").get().build()
        val o = execJson(req)
        return AppReleaseInfo(
            version = o.optString("version", "1.0.0"),
            versionCode = o.optLong("versionCode", 0L),
            apkUrl = o.optString("apkUrl", ""),
            githubApkUrl = o.optString("githubApkUrl", ""),
            releaseNotes = o.optString("releaseNotes", "")
        )
    }

    fun getInviteInfo(): InviteInfo {
        val o = authGet("/api/admin/invite")
        return InviteInfo(
            enabled = o.optBoolean("enabled", true),
            code = o.optString("code", "")
        )
    }

    fun updateInviteInfo(enabled: Boolean? = null, regenerate: Boolean = false): InviteInfo {
        val p = JSONObject().put("regenerate", regenerate)
        if (enabled != null) p.put("enabled", enabled)
        val o = authPost("/api/admin/invite", p)
        return InviteInfo(
            enabled = o.optBoolean("enabled", true),
            code = o.optString("code", "")
        )
    }

    fun logoutTelegram() {
        authPost("/api/tg/logout", JSONObject())
    }

    fun getStatus(): ServerStatus {
        val o = authGet("/api/status")
        val tg = o.getJSONObject("tg")
        val me = tg.optJSONObject("me")
        val ch = tg.optJSONObject("channel")
        val vault = o.getJSONObject("vault")
        val rec = vault.optJSONObject("recovery")
        val stats = o.getJSONObject("stats")
        val methodsArr = rec?.optJSONArray("enabled2faMethods")
        val methodsList = if (methodsArr != null) {
            (0 until methodsArr.length()).mapNotNull { methodsArr.optString(it).takeIf { s -> s.isNotBlank() } }
        } else emptyList()
        return ServerStatus(
            username = o.optString("username", "admin"),
            role = o.optString("role", "user"),
            tgHasKeys = tg.optBoolean("hasCredentials", false),
            tgAuthorized = tg.optBoolean("authorized", false),
            tgName = me?.optString("name", "") ?: "",
            tgUsername = me?.optString("username", "") ?: "",
            tgPhone = tg.optString("phone", ""),
            channelTitle = ch?.optString("title", "TeleCloud Drive") ?: "TeleCloud Drive",
            vaultEnabled = vault.optBoolean("enabled", false),
            vaultUnlocked = vault.optBoolean("unlocked", false),
            encryptionMode = vault.optString("encryptionMode", "vault"),
            fileCount = stats.optInt("files", 0),
            totalBytes = stats.optLong("bytes", 0L),
            webdavUrl = o.optString("webdavUrl", "${baseUrl()}/webdav/"),
            recoveryKeyEnabled = rec?.optBoolean("recoveryKeyEnabled", false) ?: false,
            totpEnabled = rec?.optBoolean("totpEnabled", false) ?: false,
            telegramOtpEnabled = rec?.optBoolean("telegramOtpEnabled", false) ?: false,
            telegramTarget = rec?.optString("telegramTarget", "") ?: "",
            emailOtpEnabled = rec?.optBoolean("emailOtpEnabled", false) ?: false,
            emailMasked = rec?.optString("emailMasked", "") ?: "",
            require2faOnUnlock = rec?.optBoolean("require2faOnUnlock", false) ?: false,
            enabled2faMethods = methodsList
        )
    }

    private fun parseBox(arr: JSONArray?): List<Int>? {
        if (arr == null || arr.length() != 4) return null
        val list = (0..3).map { arr.optInt(it, 0) }
        return if (list[2] > list[0] && list[3] > list[1]) list else null
    }

    private fun parseEntries(arr: JSONArray): List<DriveEntry> =
        (0 until arr.length()).map { i ->
            val o = arr.getJSONObject(i)
            val pplArr = o.optJSONArray("people")
            val ppl = if (pplArr != null) {
                (0 until pplArr.length()).mapNotNull { j ->
                    val po = pplArr.optJSONObject(j) ?: return@mapNotNull null
                    PersonTag(
                        id = po.optString("id"),
                        name = po.optString("name"),
                        unnamed = po.optBoolean("unnamed", false),
                        box = parseBox(po.optJSONArray("box")),
                        frameIndex = po.optInt("frameIndex", -1),
                        sampleBox = parseBox(po.optJSONArray("sampleBox")),
                        hasAvatar = po.optBoolean("hasAvatar", false),
                        avatarUrl = po.optString("avatarUrl", "")
                    )
                }
            } else emptyList()
            DriveEntry(
                path = o.getString("path"),
                name = o.getString("name"),
                type = o.getString("type"),
                size = o.optLong("size", 0L),
                mime = o.optString("mime", "application/octet-stream"),
                encrypted = o.optBoolean("encrypted", false),
                mtime = o.optLong("mtime", 0L),
                hasThumb = o.optBoolean("hasThumb", false),
                thumbUrl = o.optString("thumbUrl", ""),
                people = ppl,
                matchType = o.optString("matchType", ""),
                matchSnippet = o.optString("matchSnippet", "")
            )
        }

    fun list(dirPath: String): List<DriveEntry> {
        val res = authGet("/api/fs/list?path=${enc(dirPath)}")
        return parseEntries(res.getJSONArray("entries"))
    }

    fun search(query: String, dirPath: String = "/", aiSearch: Boolean = false): List<DriveEntry> {
        val aiFlag = if (aiSearch) "1" else "0"
        val res = authGet("/api/fs/search?q=${enc(query)}&path=${enc(dirPath)}&deep=1&ai=$aiFlag")
        return parseEntries(res.getJSONArray("entries"))
    }

    fun listFolders(): List<String> {
        val o = authGet("/api/fs/folders")
        val arr = o.optJSONArray("folders") ?: return listOf("/")
        return buildList {
            for (i in 0 until arr.length()) add(arr.getString(i))
        }.ifEmpty { listOf("/") }
    }

    fun mkdir(dirPath: String) {
        authPost("/api/fs/mkdir", JSONObject().put("path", dirPath))
    }

    fun move(from: String, to: String) {
        authPost("/api/fs/move", JSONObject().put("from", from).put("to", to).put("overwrite", true))
    }

    fun delete(path: String) {
        authDelete("/api/fs/item?path=${enc(path)}")
    }

    fun deleteBatch(paths: List<String>) {
        val arr = JSONArray()
        paths.forEach { arr.put(it) }
        authPost("/api/fs/delete-batch", JSONObject().put("paths", arr))
    }

    fun setFileEncrypted(path: String, encrypt: Boolean): String {
        val o = authPost("/api/fs/set-encrypted", JSONObject().put("path", path).put("encrypt", encrypt))
        return o.optString("message", if (encrypt) "Encrypted" else "Decrypted")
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

    // ---------- Resumable Multi-Lane Chunked Upload API ----------
    fun initUploadDetails(targetPath: String, size: Long?, mtime: Long, mime: String?, encrypt: Boolean? = null): UploadInitInfo {
        val initPayload = JSONObject()
            .put("path", targetPath)
            .put("mtime", mtime)
        if (size != null && size >= 0L) initPayload.put("size", size)
        if (!mime.isNullOrBlank()) initPayload.put("mime", mime)
        if (encrypt != null) initPayload.put("encrypt", encrypt)
        val res = authPost("/api/upload/init", initPayload)
        return UploadInitInfo(
            uploadId = res.getString("uploadId"),
            chunkSizeHint = res.optInt("chunkSizeHint", 6 * 1024 * 1024).coerceIn(2 * 1024 * 1024, 16 * 1024 * 1024),
            maxParallelChunks = res.optInt("maxParallelChunks", 3).coerceIn(1, 4)
        )
    }

    fun initUpload(targetPath: String, size: Long?, mtime: Long, mime: String?, encrypt: Boolean? = null): String =
        initUploadDetails(targetPath, size, mtime, mime, encrypt).uploadId

    fun getUploadStatus(uploadId: String): Long {
        val res = authGet("/api/upload/$uploadId/status")
        return res.optLong("received", 0L)
    }

    fun putUploadChunk(
        uploadId: String,
        offset: Long,
        data: ByteArray,
        length: Int,
        onCallCreated: (Call) -> Unit = {},
        onSliceProgress: (Int) -> Unit = {}
    ) {
        val body = object : RequestBody() {
            override fun contentType(): MediaType = binMedia
            override fun contentLength(): Long = length.toLong()
            override fun writeTo(sink: BufferedSink) {
                var sent = 0
                val step = 32 * 1024
                while (sent < length) {
                    val take = minOf(step, length - sent)
                    sink.write(data, sent, take)
                    sent += take
                    onSliceProgress(sent)
                }
            }
        }
        val req = Request.Builder()
            .url("${baseUrl()}/api/upload/$uploadId/chunk?offset=$offset")
            .header("Authorization", "Bearer ${prefs.authToken}")
            .put(body)
            .build()
        execJson(req, onCallCreated)
    }

    fun completeUpload(uploadId: String) {
        authPost("/api/upload/$uploadId/complete", JSONObject())
    }

    fun abortUpload(uploadId: String) {
        try { authDelete("/api/upload/$uploadId") } catch (_: Exception) {}
    }

    fun uploadChunked(
        targetPath: String,
        size: Long,
        mtime: Long,
        mime: String?,
        input: InputStream,
        encrypt: Boolean? = null,
        onProgress: (Long, Long) -> Unit = { _, _ -> }
    ) {
        val uploadId = initUpload(targetPath, size, mtime, mime, encrypt)
        try {
            if (size > 0L) {
                val chunkSize = 4 * 1024 * 1024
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
                    putUploadChunk(uploadId, offset, buffer, filled)
                    offset += filled
                    onProgress(offset, size)
                }
            }
            completeUpload(uploadId)
        } catch (e: Exception) {
            abortUpload(uploadId)
            throw e
        }
    }

    fun downloadUrlToStream(
        url: String,
        output: OutputStream,
        onCallCreated: (Call) -> Unit = {},
        onProgress: (Long, Long) -> Unit = { _, _ -> }
    ) {
        val req = Request.Builder().url(url).get().build()
        val call = client.newCall(req)
        onCallCreated(call)
        call.execute().use { resp ->
            if (!resp.isSuccessful) throw IllegalStateException("Download failed (HTTP ${resp.code})")
            val body = resp.body ?: throw IllegalStateException("Empty download response")
            val total = body.contentLength()
            val buf = ByteArray(64 * 1024)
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

    // ---------- Public Shares ----------
    fun listShares(): List<ShareLink> {
        val arr = authGet("/api/shares").getJSONArray("shares")
        return (0 until arr.length()).map { i -> parseShare(arr.getJSONObject(i)) }
    }

    fun createShare(path: String, allowDownload: Boolean, expiresInHours: Int, password: String): ShareLink {
        val payload = JSONObject()
            .put("path", path)
            .put("allowDownload", allowDownload)
            .put("expiresInHours", expiresInHours)
            .put("password", password)
        return parseShare(authPost("/api/shares", payload).getJSONObject("share"))
    }

    fun revokeShare(token: String) {
        authDelete("/api/shares/${enc(token)}")
    }

    private fun parseShare(o: JSONObject) = ShareLink(
        token = o.getString("token"),
        path = o.getString("path"),
        label = o.optString("label", o.getString("path")),
        isDir = o.optBoolean("isDir", false),
        allowDownload = o.optBoolean("allowDownload", false),
        hasPassword = o.optBoolean("hasPassword", false),
        expiresAt = if (o.isNull("expiresAt")) null else o.optLong("expiresAt"),
        expired = o.optBoolean("expired", false),
        shareUrl = o.getString("shareUrl")
    )

    // ---------- Selective Bulk Export ----------
    fun exportPlan(
        rootPath: String,
        maxPartBytes: Long,
        oversizedPolicy: String,
        categories: List<String> = listOf("all"),
        customExtensions: String = ""
    ): ExportPlan {
        val catArr = JSONArray()
        categories.forEach { catArr.put(it) }
        val res = authPost(
            "/api/export/plan",
            JSONObject()
                .put("rootPath", rootPath)
                .put("maxPartBytes", maxPartBytes)
                .put("oversizedPolicy", oversizedPolicy)
                .put("categories", catArr)
                .put("customExtensions", customExtensions)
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

    fun exportDownloadUrl(
        rootPath: String,
        maxPartBytes: Long,
        partNumber: Int,
        oversizedPolicy: String,
        categories: List<String> = listOf("all"),
        customExtensions: String = ""
    ): String {
        val typesStr = categories.joinToString(",")
        return "${baseUrl()}/api/export/download?rootPath=${enc(rootPath)}&maxPartBytes=$maxPartBytes&partNumber=$partNumber&oversizedPolicy=${enc(oversizedPolicy)}&types=${enc(typesStr)}&exts=${enc(customExtensions)}&u=${enc(prefs.username)}&token=${enc(prefs.authToken)}"
    }

    // ---------- Vault & Recovery ----------
    fun setupVault(password: String, mode: String) {
        authPost("/api/vault/setup", JSONObject().put("password", password).put("mode", mode))
    }

    fun unlockVault(
        password: String,
        twoFactorMethod: String? = null,
        twoFactorCode: String? = null
    ): UnlockResult {
        val payload = JSONObject().put("password", password)
        if (!twoFactorMethod.isNullOrBlank()) payload.put("twoFactorMethod", twoFactorMethod)
        if (!twoFactorCode.isNullOrBlank()) payload.put("twoFactorCode", twoFactorCode.trim())
        val o = authPost("/api/vault/unlock", payload)
        val arr = o.optJSONArray("methods")
        val methods = if (arr != null) (0 until arr.length()).map { arr.getString(it) } else emptyList()
        return UnlockResult(
            unlocked = o.optBoolean("unlocked", false),
            need2fa = o.optBoolean("need2fa", false),
            methods = methods
        )
    }

    fun lockVault() {
        authPost("/api/vault/lock", JSONObject())
    }

    fun setVaultMode(mode: String) {
        authPost("/api/vault/mode", JSONObject().put("mode", mode))
    }

    fun generateVaultRecoveryKey(): String =
        authPost("/api/vault/recovery/key", JSONObject()).getString("recoveryKey")

    fun initVaultTotp(): Triple<String, String, String> {
        val o = authPost("/api/vault/recovery/totp/init", JSONObject())
        return Triple(o.getString("secret"), o.getString("otpauthUrl"), o.optString("qrDataUrl", ""))
    }

    fun confirmVaultTotp(code: String) {
        authPost("/api/vault/recovery/totp/confirm", JSONObject().put("code", code.trim()))
    }

    fun setVaultTelegramOtp(enabled: Boolean, target: String = "") {
        authPost(
            "/api/vault/recovery/telegram",
            JSONObject().put("enabled", enabled).put("target", target.trim())
        )
    }

    fun setVaultEmailOtp(
        enabled: Boolean,
        smtpHost: String = "",
        smtpPort: Int = 465,
        smtpUser: String = "",
        smtpPass: String = "",
        to: String = ""
    ) {
        authPost(
            "/api/vault/recovery/email",
            JSONObject()
                .put("enabled", enabled)
                .put("smtpHost", smtpHost.trim())
                .put("smtpPort", smtpPort)
                .put("smtpUser", smtpUser.trim())
                .put("smtpPass", smtpPass)
                .put("to", to.trim())
        )
    }

    fun setVaultRequire2fa(enabled: Boolean) {
        authPost("/api/vault/recovery/require-2fa", JSONObject().put("enabled", enabled))
    }

    fun disableVaultRecoveryMethod(method: String) {
        authPost("/api/vault/recovery/disable", JSONObject().put("method", method))
    }

    fun sendVaultRecoveryOtp(method: String, purpose: String = "recovery"): String =
        authPost(
            "/api/vault/recovery/send-otp",
            JSONObject().put("method", method).put("purpose", purpose)
        ).optString("sentTo", method)

    fun resetVaultPassphrase(method: String, codeOrKey: String, newPassword: String) {
        authPost(
            "/api/vault/recovery/reset",
            JSONObject()
                .put("method", method)
                .put("code", codeOrKey.trim())
                .put("recoveryKey", codeOrKey.trim())
                .put("newPassword", newPassword)
        )
    }

    // ---------- Admin Family Multi-User Management ----------
    fun listUsers(): List<FamilyUser> {
        val arr = authGet("/api/admin/users").getJSONArray("users")
        return (0 until arr.length()).map { i ->
            val o = arr.getJSONObject(i)
            val st = o.optJSONObject("stats")
            FamilyUser(
                username = o.getString("username"),
                role = o.optString("role", "user"),
                storageMode = o.optString("storageMode", "own"),
                tgAuthorized = o.optBoolean("tgAuthorized", false),
                fileCount = st?.optInt("files", 0) ?: 0,
                totalBytes = st?.optLong("bytes", 0L) ?: 0L
            )
        }
    }

    fun createUser(username: String, password: String, storageMode: String = "own") {
        authPost(
            "/api/admin/users",
            JSONObject()
                .put("username", username.trim())
                .put("password", password)
                .put("storageMode", storageMode)
        )
    }

    fun setUserStorageMode(username: String, storageMode: String) {
        authPost(
            "/api/admin/users/${enc(username)}/storage-mode",
            JSONObject().put("storageMode", storageMode)
        )
    }

    fun getSearchStatus(): SearchIndexStatus {
        val o = authGet("/api/search/status")
        val st = o.optJSONObject("state")
        return SearchIndexStatus(
            indexedCount = o.optInt("indexedCount", 0),
            running = st?.optBoolean("running", false) ?: false,
            done = st?.optInt("done", 0) ?: 0,
            total = st?.optInt("total", 0) ?: 0
        )
    }

    fun startDeepSearchIndex(force: Boolean = false): SearchIndexStatus {
        val o = authPost("/api/search/index", JSONObject().put("force", force))
        val st = o.optJSONObject("state")
        return SearchIndexStatus(
            indexedCount = o.optInt("indexedCount", 0),
            running = st?.optBoolean("running", false) ?: false,
            done = st?.optInt("done", 0) ?: 0,
            total = st?.optInt("total", 0) ?: 0
        )
    }

    fun deleteUser(username: String) {
        authDelete("/api/admin/users/${enc(username)}")
    }

    // ---------- Telegram Setup ----------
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

    // ---------- Thumbnails & Gemini People AI ----------
    fun uploadThumb(targetPath: String, jpegBytes: ByteArray) {
        val body = jpegBytes.toRequestBody("image/jpeg".toMediaType())
        val req = Request.Builder()
            .url("${baseUrl()}/api/fs/thumb?path=${enc(targetPath)}")
            .header("Authorization", "Bearer ${prefs.authToken}")
            .post(body)
            .build()
        execJson(req)
    }

    fun fetchBinaryUrl(url: String): ByteArray? {
        val req = Request.Builder()
            .url(url)
            .header("Authorization", "Bearer ${prefs.authToken}")
            .get()
            .build()
        client.newCall(req).execute().use { resp ->
            if (!resp.isSuccessful) return null
            return resp.body?.bytes()
        }
    }

    fun getAiStatus(): AiStatus = parseAiStatus(authGet("/api/ai/status"))

    fun setAiConfig(apiKey: String?, model: String, enabled: Boolean? = null): AiStatus {
        val payload = JSONObject().put("model", model)
        if (!apiKey.isNullOrBlank()) payload.put("apiKey", apiKey.trim())
        if (enabled != null) payload.put("enabled", enabled)
        return parseAiStatus(authPost("/api/ai/config", payload))
    }

    fun startAiScan(force: Boolean = false): AiStatus =
        parseAiStatus(authPost("/api/ai/scan", JSONObject().put("force", force)))

    private fun parseAiStatus(o: JSONObject): AiStatus {
        val sp = o.optJSONObject("scanProgress")
        return AiStatus(
            enabled = o.optBoolean("enabled", true),
            hasKey = o.optBoolean("hasKey", false),
            keyMasked = o.optString("keyMasked", ""),
            model = o.optString("model", "gemini-4-helium"),
            personCount = o.optInt("personCount", 0),
            taggedFilesCount = o.optInt("taggedFilesCount", 0),
            scanning = sp?.optBoolean("running", false) ?: false,
            scanDone = sp?.optInt("done", 0) ?: 0,
            scanTotal = sp?.optInt("total", 0) ?: 0,
            scanCurrent = sp?.optString("currentPath", "") ?: "",
            scanLastError = sp?.optString("lastError", "") ?: ""
        )
    }

    fun getPeople(personId: String? = null): Pair<List<PersonSummary>, List<DriveEntry>> {
        val q = if (!personId.isNullOrBlank()) "?personId=${enc(personId)}" else ""
        val o = authGet("/api/ai/people$q")
        val arr = o.optJSONArray("people") ?: JSONArray()
        val ppl = (0 until arr.length()).map { i ->
            val p = arr.getJSONObject(i)
            val fa = p.optJSONArray("files")
            val files = if (fa != null) (0 until fa.length()).map { fa.getString(it) } else emptyList()
            PersonSummary(
                id = p.getString("id"),
                name = p.getString("name"),
                unnamed = p.optBoolean("unnamed", false),
                count = p.optInt("count", 0),
                avatarUrl = p.optString("avatarUrl", ""),
                sampleThumbUrl = p.optString("sampleThumbUrl", ""),
                sampleBox = parseBox(p.optJSONArray("sampleBox")),
                hasAvatar = p.optBoolean("hasAvatar", false),
                files = files
            )
        }
        val filesArr = o.optJSONArray("files")
        val entries = if (filesArr != null) parseEntries(filesArr) else emptyList()
        return ppl to entries
    }

    fun getFilePeople(path: String): Pair<String, List<PersonTag>> {
        val o = authGet("/api/ai/file/people?path=${enc(path)}")
        val thumbUrl = o.optString("thumbUrl", "")
        val arr = o.optJSONArray("people") ?: JSONArray()
        val ppl = (0 until arr.length()).mapNotNull { i ->
            val po = arr.optJSONObject(i) ?: return@mapNotNull null
            PersonTag(
                id = po.optString("id"),
                name = po.optString("name"),
                unnamed = po.optBoolean("unnamed", false),
                box = parseBox(po.optJSONArray("box")),
                frameIndex = po.optInt("frameIndex", -1),
                sampleBox = parseBox(po.optJSONArray("sampleBox")),
                hasAvatar = po.optBoolean("hasAvatar", false),
                avatarUrl = po.optString("avatarUrl", "")
            )
        }
        return thumbUrl to ppl
    }

    fun uploadPersonAvatar(personId: String, jpegBytes: ByteArray) {
        val body = jpegBytes.toRequestBody("image/jpeg".toMediaType())
        val req = Request.Builder()
            .url("${baseUrl()}/api/ai/people/${enc(personId)}/avatar")
            .header("Authorization", "Bearer ${prefs.authToken}")
            .post(body)
            .build()
        execJson(req)
    }

    fun startAutoMergePeople(): AiStatus =
        parseAiStatus(authPost("/api/ai/people/automerge", JSONObject()))

    fun scanSingleFile(path: String) {
        authPost("/api/ai/scan", JSONObject().put("path", path))
    }

    fun scanVideoFrames(path: String, frames: List<Pair<String, ByteArray>>): List<PersonTag> {
        val arr = JSONArray()
        for ((mime, bytes) in frames) {
            arr.put(
                JSONObject()
                    .put("mime", mime)
                    .put("dataBase64", android.util.Base64.encodeToString(bytes, android.util.Base64.NO_WRAP))
            )
        }
        val o = authPost("/api/ai/scan-frames", JSONObject().put("path", path).put("frames", arr))
        val pa = o.optJSONArray("people") ?: JSONArray()
        return (0 until pa.length()).mapNotNull { i ->
            val po = pa.optJSONObject(i) ?: return@mapNotNull null
            PersonTag(
                id = po.optString("id"),
                name = po.optString("name"),
                unnamed = po.optBoolean("unnamed", false),
                box = parseBox(po.optJSONArray("box")),
                frameIndex = po.optInt("frameIndex", -1),
                sampleBox = parseBox(po.optJSONArray("sampleBox")),
                hasAvatar = po.optBoolean("hasAvatar", false),
                avatarUrl = po.optString("avatarUrl", "")
            )
        }
    }

    fun deletePerson(personId: String) {
        authDelete("/api/ai/people/${enc(personId)}")
    }

    fun renamePerson(personId: String, name: String) {
        authPost("/api/ai/people/${enc(personId)}/rename", JSONObject().put("name", name.trim()))
    }

    fun mergePeople(sourceId: String, targetId: String) {
        authPost("/api/ai/people/merge", JSONObject().put("sourceId", sourceId).put("targetId", targetId))
    }

    fun reassignFilePerson(path: String, oldPersonId: String, newPersonId: String?, newName: String?, mergeAll: Boolean) {
        val payload = JSONObject()
            .put("path", path)
            .put("oldPersonId", oldPersonId)
            .put("mergeAll", mergeAll)
        if (!newPersonId.isNullOrBlank()) payload.put("newPersonId", newPersonId)
        if (!newName.isNullOrBlank()) payload.put("newName", newName.trim())
        authPost("/api/ai/file/reassign", payload)
    }

    fun untagFilePerson(path: String, personId: String) {
        authPost("/api/ai/file/untag", JSONObject().put("path", path).put("personId", personId))
    }

    fun tagFilePerson(path: String, newName: String? = null, personId: String? = null) {
        val payload = JSONObject().put("path", path)
        if (!newName.isNullOrBlank()) payload.put("newName", newName.trim())
        if (!personId.isNullOrBlank()) payload.put("personId", personId)
        authPost("/api/ai/file/tag", payload)
    }

    fun askFileAi(path: String, question: String): String {
        val res = authPost("/api/ai/file/ask", JSONObject().put("path", path).put("question", question))
        return res.optString("answer", "")
    }

    fun generateLyrics(mood: String, randomMood: Boolean, title: String, theme: String, durationSec: Double): Pair<String, String> {
        val res = authPost(
            "/api/ai/lyrics",
            JSONObject()
                .put("mood", mood)
                .put("randomMood", randomMood)
                .put("title", title)
                .put("theme", theme)
                .put("durationSec", durationSec)
        )
        return res.optString("mood", mood) to res.optString("lyrics", "")
    }

    fun generateAiMusic(mood: String, randomMood: Boolean, lyrics: String, encrypt: Boolean = false): String {
        val res = authPost(
            "/api/ai/music",
            JSONObject()
                .put("mood", mood)
                .put("randomMood", randomMood)
                .put("lyrics", lyrics)
                .put("encrypt", encrypt)
        )
        return res.getString("streamUrl")
    }

    fun listRenderJobs(): List<RenderJob> {
        val arr = authGet("/api/render/jobs").optJSONArray("jobs") ?: JSONArray()
        return (0 until arr.length()).map { i ->
            val o = arr.getJSONObject(i)
            RenderJob(
                id = o.getString("id"),
                status = o.optString("status", "queued"),
                title = o.optString("title", "Highlight"),
                musicMode = o.optString("musicMode", "none"),
                targetWorker = o.optString("targetWorker", "colab"),
                progressNote = o.optString("progressNote", ""),
                resultPath = o.optString("resultPath", ""),
                error = o.optString("error", "")
            )
        }
    }

    fun createRenderJob(
        title: String,
        items: List<String>,
        photoSeconds: Float,
        videoMaxSeconds: Float,
        musicMode: String,
        musicPath: String,
        musicMood: String,
        randomMood: Boolean,
        lyricsMode: String,
        lyricsText: String,
        burnLyricsOverlay: Boolean,
        outputFolder: String,
        encrypt: Boolean,
        targetWorker: String
    ): RenderJob {
        val arr = JSONArray()
        items.forEach { arr.put(it) }
        val payload = JSONObject()
            .put("title", title)
            .put("items", arr)
            .put("photoSeconds", photoSeconds.toDouble())
            .put("videoMaxSeconds", videoMaxSeconds.toDouble())
            .put("musicMode", musicMode)
            .put("musicPath", musicPath)
            .put("musicMood", musicMood)
            .put("randomMood", randomMood)
            .put("lyricsMode", lyricsMode)
            .put("lyricsText", lyricsText)
            .put("burnLyricsOverlay", burnLyricsOverlay)
            .put("outputFolder", outputFolder)
            .put("encrypt", encrypt)
            .put("targetWorker", targetWorker)
        val o = authPost("/api/render/jobs", payload).getJSONObject("job")
        return RenderJob(
            id = o.getString("id"),
            status = o.optString("status", "queued"),
            title = o.optString("title", title),
            musicMode = o.optString("musicMode", musicMode),
            targetWorker = o.optString("targetWorker", targetWorker),
            progressNote = o.optString("progressNote", ""),
            resultPath = o.optString("resultPath", ""),
            error = o.optString("error", "")
        )
    }

    fun deleteRenderJob(id: String) {
        authDelete("/api/render/jobs/${enc(id)}")
    }
}
