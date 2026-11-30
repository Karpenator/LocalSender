package com.karpenator.localsender.update

import android.content.Context
import android.content.Intent
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.content.pm.Signature
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import androidx.core.content.FileProvider
import com.karpenator.localsender.BuildConfig
import okhttp3.Call
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.IOException
import java.security.MessageDigest
import java.time.Instant
import java.util.Locale
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

object AppUpdater {

    const val GITHUB_REPO = "Karpenator/LocalSender"
    const val RELEASE_PAGE_URL = "https://github.com/$GITHUB_REPO/releases"
    private const val API_BASE_URL = "https://api.github.com/repos/$GITHUB_REPO"
    private const val USER_AGENT = "LocalSender-Android-Updater/1.0"

    data class LocalBuildInfo(
        val version: String,
        val commit: String,
        val builtAt: String
    ) {
        val shortCommit: String
            get() = commit.take(7)

        fun displayLabel(): String {
            return if (shortCommit.isNotBlank()) "$version (сборка $shortCommit)" else version
        }
    }

    data class ReleaseAsset(
        val id: Long,
        val name: String,
        val size: Long,
        val downloadUrl: String,
        val apiUrl: String
    )

    data class RemoteReleaseInfo(
        val tagName: String,
        val title: String,
        val version: String,
        val commit: String,
        val publishedAt: String,
        val htmlUrl: String,
        val notes: String,
        val apkAsset: ReleaseAsset?,
        val manifestAsset: ReleaseAsset?
    ) {
        val shortCommit: String
            get() = commit.take(7)

        fun displayLabel(): String {
            return if (shortCommit.isNotBlank()) "$version (сборка $shortCommit)" else version
        }
    }

    data class UpdateCheckResult(
        val local: LocalBuildInfo,
        val remote: RemoteReleaseInfo,
        val updateAvailable: Boolean,
        val reason: String
    )

    data class DownloadProgress(
        val downloadedBytes: Long,
        val totalBytes: Long,
        val percent: Int,
        val speedBytesPerSec: Long
    )

    private val mainHandler: Handler by lazy { Handler(Looper.getMainLooper()) }
    private val executor = Executors.newSingleThreadExecutor()

    private val httpClient: OkHttpClient = OkHttpClient.Builder()
        .connectTimeout(20, TimeUnit.SECONDS)
        .readTimeout(60, TimeUnit.SECONDS)
        .followRedirects(true)
        .followSslRedirects(true)
        .build()

    @Volatile
    private var activeDownloadCall: Call? = null

    @Volatile
    private var downloadCancelled: Boolean = false

    fun getLocalBuildInfo(): LocalBuildInfo {
        return LocalBuildInfo(
            version = BuildConfig.VERSION_NAME.ifBlank { "1.0.0" },
            commit = normalizeCommit(BuildConfig.GIT_COMMIT),
            builtAt = BuildConfig.BUILD_TIME
        )
    }

    fun normalizeVersion(raw: String?): String {
        if (raw.isNullOrBlank()) return ""
        val trimmed = raw.trim()
        val exactMatch = Regex("""^v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$""", RegexOption.IGNORE_CASE)
            .find(trimmed)
        if (exactMatch != null) {
            return exactMatch.groupValues.getOrNull(1).orEmpty()
        }
        val embeddedMatch = Regex("""v?(\d+\.\d+\.\d+)""", RegexOption.IGNORE_CASE)
            .find(trimmed)
        return embeddedMatch?.groupValues?.getOrNull(1).orEmpty()
    }

    fun compareSemver(versionA: String?, versionB: String?): Int {
        val cleanA = normalizeVersion(versionA)
        val cleanB = normalizeVersion(versionB)
        if (cleanA.isEmpty() && cleanB.isEmpty()) return 0
        if (cleanA.isNotEmpty() && cleanB.isEmpty()) return 1
        if (cleanA.isEmpty() && cleanB.isNotEmpty()) return -1

        val splitA = cleanA.split("-", limit = 2)
        val splitB = cleanB.split("-", limit = 2)
        val partsA = splitA[0].split(".").map { it.toIntOrNull() ?: 0 }
        val partsB = splitB[0].split(".").map { it.toIntOrNull() ?: 0 }

        for (i in 0..2) {
            val a = partsA.getOrElse(i) { 0 }
            val b = partsB.getOrElse(i) { 0 }
            if (a > b) return 1
            if (a < b) return -1
        }

        val preA = splitA.getOrNull(1)
        val preB = splitB.getOrNull(1)
        if (preA == null && preB != null) return 1
        if (preA != null && preB == null) return -1
        if (preA != null && preB != null && preA != preB) {
            return if (preA > preB) 1 else -1
        }
        return 0
    }

    fun normalizeCommit(raw: String?): String {
        if (raw.isNullOrBlank()) return ""
        val trimmed = raw.trim().lowercase(Locale.US)
        return if (trimmed.matches(Regex("^[0-9a-f]{7,40}$"))) trimmed else ""
    }

    fun commitsMatch(commitA: String?, commitB: String?): Boolean {
        val a = normalizeCommit(commitA)
        val b = normalizeCommit(commitB)
        if (a.isEmpty() || b.isEmpty()) return false
        return a.startsWith(b) || b.startsWith(a)
    }

    private fun extractCommitFromText(text: String?): String {
        if (text.isNullOrBlank()) return ""
        val patterns = listOf(
            Regex("""@\s*([0-9a-f]{7,40})\b""", RegexOption.IGNORE_CASE),
            Regex("""Коммит[^`\n]*`([0-9a-f]{7,40})`""", RegexOption.IGNORE_CASE),
            Regex("""commit[^`\n]*`([0-9a-f]{7,40})`""", RegexOption.IGNORE_CASE)
        )
        for (regex in patterns) {
            val found = regex.find(text)?.groupValues?.getOrNull(1)
            if (!found.isNullOrBlank()) return found.lowercase(Locale.US)
        }
        return ""
    }

    fun parseReleaseJson(releaseObj: JSONObject, manifestObj: JSONObject? = null): RemoteReleaseInfo {
        val assetsArr = releaseObj.optJSONArray("assets") ?: JSONArray()
        val assets = mutableListOf<ReleaseAsset>()
        for (i in 0 until assetsArr.length()) {
            val item = assetsArr.optJSONObject(i) ?: continue
            assets.add(
                ReleaseAsset(
                    id = item.optLong("id", 0L),
                    name = item.optString("name", ""),
                    size = item.optLong("size", 0L),
                    downloadUrl = item.optString("browser_download_url", ""),
                    apiUrl = item.optString("url", "")
                )
            )
        }

        val apkAsset = assets.firstOrNull { it.name.endsWith(".apk", ignoreCase = true) }
        val manifestAsset = assets.firstOrNull { it.name == "latest-manifest.json" }

        val tagName = releaseObj.optString("tag_name", "")
        val title = releaseObj.optString("name", "").ifBlank { tagName.ifBlank { "Release" } }
        val notes = releaseObj.optString("body", "").trim()

        val versionFromAssets = assets.firstNotNullOfOrNull {
            normalizeVersion(it.name).takeIf { v -> v.isNotEmpty() }
        }.orEmpty()

        val version = normalizeVersion(manifestObj?.optString("version"))
            .ifEmpty { normalizeVersion(tagName) }
            .ifEmpty { versionFromAssets }
            .ifEmpty { normalizeVersion(title) }
            .ifEmpty { "1.0.0" }

        val commit = normalizeCommit(manifestObj?.optString("commit"))
            .ifEmpty { normalizeCommit(manifestObj?.optString("shortCommit")) }
            .ifEmpty { extractCommitFromText(title) }
            .ifEmpty { extractCommitFromText(notes) }
            .ifEmpty { normalizeCommit(releaseObj.optString("target_commitish")) }

        val publishedAt = manifestObj?.optString("builtAt").orEmpty()
            .ifBlank { releaseObj.optString("published_at", "") }
            .ifBlank { releaseObj.optString("created_at", "") }

        val htmlUrl = releaseObj.optString("html_url", "").ifBlank { RELEASE_PAGE_URL }

        return RemoteReleaseInfo(
            tagName = tagName,
            title = title,
            version = version,
            commit = commit,
            publishedAt = publishedAt,
            htmlUrl = htmlUrl,
            notes = notes,
            apkAsset = apkAsset,
            manifestAsset = manifestAsset
        )
    }

    fun evaluateUpdate(local: LocalBuildInfo, remote: RemoteReleaseInfo): UpdateCheckResult {
        val localVer = normalizeVersion(local.version).ifEmpty { "0.0.0" }
        val remoteVer = normalizeVersion(remote.version).ifEmpty { localVer }
        val cmp = compareSemver(remoteVer, localVer)

        if (cmp > 0) {
            return UpdateCheckResult(local, remote, updateAvailable = true, reason = "newer-version")
        }
        if (cmp < 0) {
            return UpdateCheckResult(local, remote, updateAvailable = false, reason = "local-newer")
        }

        if (local.commit.isNotEmpty() && remote.commit.isNotEmpty()) {
            if (commitsMatch(local.commit, remote.commit)) {
                return UpdateCheckResult(local, remote, updateAvailable = false, reason = "up-to-date")
            }

            val localEpoch = parseIsoMillis(local.builtAt)
            val remoteEpoch = parseIsoMillis(remote.publishedAt)
            if (localEpoch != null && remoteEpoch != null && localEpoch > remoteEpoch + 60_000L) {
                return UpdateCheckResult(local, remote, updateAvailable = false, reason = "local-newer-commit")
            }

            return UpdateCheckResult(local, remote, updateAvailable = true, reason = "newer-commit")
        }

        return UpdateCheckResult(local, remote, updateAvailable = false, reason = "same-version")
    }

    private fun parseIsoMillis(raw: String?): Long? {
        if (raw.isNullOrBlank()) return null
        return try {
            Instant.parse(raw.trim()).toEpochMilli()
        } catch (_: Exception) {
            null
        }
    }

    private fun buildGithubRequest(url: String, accept: String): Request {
        return Request.Builder()
            .url(url)
            .header("User-Agent", USER_AGENT)
            .header("Accept", accept)
            .build()
    }

    private fun executeJsonObjectRequest(url: String, accept: String = "application/vnd.github+json"): JSONObject {
        val req = buildGithubRequest(url, accept)
        httpClient.newCall(req).execute().use { res ->
            val bodyStr = res.body?.string().orEmpty()
            when (res.code) {
                in 200..299 -> return JSONObject(bodyStr)
                404 -> throw UpdateHttpException(
                    404,
                    "Релиз не найден на GitHub (HTTP 404). Убедитесь, что в репозитории $GITHUB_REPO опубликован релиз и репозиторий открыт (Public)."
                )
                401, 403 -> throw UpdateHttpException(
                    res.code,
                    "Доступ ограничен или превышен лимит запросов GitHub API (HTTP ${res.code}). Попробуйте чуть позже."
                )
                else -> throw UpdateHttpException(res.code, "Ошибка GitHub API (HTTP ${res.code})")
            }
        }
    }

    private fun fetchLatestReleaseSync(): RemoteReleaseInfo {
        val releaseObj = try {
            executeJsonObjectRequest("$API_BASE_URL/releases/latest")
        } catch (err: UpdateHttpException) {
            if (err.code == 404) {
                val listReq = buildGithubRequest("$API_BASE_URL/releases?per_page=1", "application/vnd.github+json")
                httpClient.newCall(listReq).execute().use { res ->
                    if (res.code !in 200..299) throw err
                    val arr = JSONArray(res.body?.string().orEmpty())
                    if (arr.length() == 0) throw err
                    arr.getJSONObject(0)
                }
            } else {
                throw err
            }
        }

        val preliminary = parseReleaseJson(releaseObj, null)
        var manifestObj: JSONObject? = null
        val manifestAsset = preliminary.manifestAsset
        if (manifestAsset != null && manifestAsset.downloadUrl.isNotBlank()) {
            try {
                manifestObj = executeJsonObjectRequest(manifestAsset.downloadUrl, "application/json")
            } catch (_: Exception) {
                // Используем метаданные самого релиза, если манифест отсутствует или недоступен.
            }
        }

        return parseReleaseJson(releaseObj, manifestObj)
    }

    fun checkForUpdate(
        @Suppress("UNUSED_PARAMETER") context: Context,
        callback: (Result<UpdateCheckResult>) -> Unit
    ) {
        val local = getLocalBuildInfo()

        executor.execute {
            val result = runCatching {
                val remote = fetchLatestReleaseSync()
                evaluateUpdate(local, remote)
            }
            mainHandler.post { callback(result) }
        }
    }

    fun cancelDownload() {
        downloadCancelled = true
        activeDownloadCall?.cancel()
    }

    fun downloadApk(
        context: Context,
        remote: RemoteReleaseInfo,
        onProgress: (DownloadProgress) -> Unit,
        onComplete: (Result<File>) -> Unit
    ) {
        val asset = remote.apkAsset
        if (asset == null || asset.downloadUrl.isBlank()) {
            onComplete(Result.failure(IOException("В релизе на GitHub не найден установочный .apk файл")))
            return
        }

        val appContext = context.applicationContext
        downloadCancelled = false

        executor.execute {
            val outcome = runCatching {
                val updatesDir = File(appContext.cacheDir, "updates")
                if (!updatesDir.exists()) updatesDir.mkdirs()

                updatesDir.listFiles()?.forEach { old ->
                    try { old.delete() } catch (_: Exception) {}
                }

                val tempFile = File(updatesDir, "LocalSender-update.apk.part")
                val finalFile = File(updatesDir, "LocalSender-update.apk")

                val req = buildGithubRequest(asset.downloadUrl, "*/*")

                val call = httpClient.newCall(req)
                activeDownloadCall = call

                try {
                    call.execute().use { res ->
                        if (res.code !in 200..299) {
                            throw IOException("Не удалось скачать APK обновления (HTTP ${res.code})")
                        }
                        val body = res.body ?: throw IOException("Пустой ответ сервера при скачивании APK")
                        val totalBytes = body.contentLength().takeIf { it > 0L } ?: asset.size

                        var downloaded = 0L
                        var lastReportTime = System.currentTimeMillis()
                        var lastReportBytes = 0L
                        var speed = 0L

                        FileOutputStream(tempFile).use { out ->
                            val buffer = ByteArray(32 * 1024)
                            val input = body.byteStream()
                            while (true) {
                                if (downloadCancelled) {
                                    throw IOException("Загрузка отменена пользователем")
                                }
                                val read = input.read(buffer)
                                if (read < 0) break
                                if (read == 0) continue
                                out.write(buffer, 0, read)
                                downloaded += read

                                val now = System.currentTimeMillis()
                                val elapsedMs = now - lastReportTime
                                if (elapsedMs >= 200L) {
                                    speed = ((downloaded - lastReportBytes) * 1000L) / elapsedMs
                                    lastReportBytes = downloaded
                                    lastReportTime = now
                                    val pct = if (totalBytes > 0L) {
                                        ((downloaded * 100L) / totalBytes).toInt().coerceIn(0, 100)
                                    } else {
                                        0
                                    }
                                    val snap = DownloadProgress(downloaded, totalBytes, pct, speed)
                                    mainHandler.post { onProgress(snap) }
                                }
                            }
                            out.flush()
                        }

                        if (totalBytes > 0L && downloaded != totalBytes) {
                            tempFile.delete()
                            throw IOException("APK скачан не полностью ($downloaded из $totalBytes байт)")
                        }

                        if (!hasValidZipHeader(tempFile)) {
                            tempFile.delete()
                            throw IOException("Скачанный файл повреждён или не является пакетом APK")
                        }

                        if (finalFile.exists()) finalFile.delete()
                        if (!tempFile.renameTo(finalFile)) {
                            tempFile.copyTo(finalFile, overwrite = true)
                            tempFile.delete()
                        }

                        val doneSnap = DownloadProgress(downloaded, totalBytes.coerceAtLeast(downloaded), 100, speed)
                        mainHandler.post { onProgress(doneSnap) }
                        finalFile
                    }
                } catch (e: Exception) {
                    tempFile.delete()
                    if (downloadCancelled) {
                        throw IOException("Загрузка отменена пользователем")
                    }
                    throw e
                } finally {
                    activeDownloadCall = null
                }
            }

            mainHandler.post { onComplete(outcome) }
        }
    }

    private fun hasValidZipHeader(file: File): Boolean {
        if (!file.exists() || file.length() < 4L) return false
        return try {
            FileInputStream(file).use { fis ->
                val magic = ByteArray(4)
                val read = fis.read(magic)
                read == 4 &&
                    magic[0] == 0x50.toByte() &&
                    magic[1] == 0x4B.toByte() &&
                    magic[2] == 0x03.toByte() &&
                    magic[3] == 0x04.toByte()
            }
        } catch (_: Exception) {
            false
        }
    }

    fun canInstallPackages(context: Context): Boolean {
        return context.packageManager.canRequestPackageInstalls()
    }

    /** Результат сверки подписи скачанного APK с подписью установленного приложения. */
    enum class SignatureCheck {
        MATCH,
        MISMATCH,
        UNKNOWN
    }

    /** Чистая логика сравнения множеств отпечатков подписей (тестируется без Android). */
    fun classifySignatureMatch(installed: Set<String>, incoming: Set<String>): SignatureCheck {
        if (installed.isEmpty() || incoming.isEmpty()) return SignatureCheck.UNKNOWN
        return if (installed.intersect(incoming).isNotEmpty()) {
            SignatureCheck.MATCH
        } else {
            SignatureCheck.MISMATCH
        }
    }

    fun sha256Hex(bytes: ByteArray): String {
        val digest = MessageDigest.getInstance("SHA-256").digest(bytes)
        return digest.joinToString("") { byte -> "%02x".format(byte.toInt() and 0xFF) }
    }

    /**
     * Android запрещает обновление при APK, подписанном другим ключом
     * («Приложение не установлено, так как оно конфликтует с другим пакетом»).
     * Сверяем подписи заранее, чтобы показать понятное сообщение вместо системной ошибки.
     */
    @Suppress("DEPRECATION")
    fun checkInstalledSignature(context: Context, apkFile: File): SignatureCheck {
        return try {
            val packageManager = context.packageManager
            val flags = signatureQueryFlags()
            val archiveInfo = packageManager.getPackageArchiveInfo(apkFile.absolutePath, flags)
                ?: return SignatureCheck.UNKNOWN
            val installedInfo = packageManager.getPackageInfo(context.packageName, flags)
            classifySignatureMatch(signatureDigests(installedInfo), signatureDigests(archiveInfo))
        } catch (e: Exception) {
            SignatureCheck.UNKNOWN
        }
    }

    @Suppress("DEPRECATION")
    private fun signatureQueryFlags(): Int {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            PackageManager.GET_SIGNING_CERTIFICATES or PackageManager.GET_SIGNATURES
        } else {
            PackageManager.GET_SIGNATURES
        }
    }

    @Suppress("DEPRECATION")
    private fun signatureDigests(info: PackageInfo): Set<String> {
        val digests = mutableSetOf<String>()
        val collect: (Signature?) -> Unit = { signature ->
            if (signature != null) {
                try {
                    digests.add(sha256Hex(signature.toCharsString().toByteArray(Charsets.UTF_8)))
                } catch (e: Exception) {
                    // Пропускаем некорректную подпись — она не сможет совпасть с другой.
                }
            }
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            info.signingInfo?.apkContentsSigners?.forEach { collect(it) }
        }
        info.signatures?.forEach { collect(it) }
        return digests
    }

    fun buildUnknownSourcesSettingsIntent(context: Context): Intent {
        return Intent(
            Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
            Uri.parse("package:${context.packageName}")
        )
    }

    fun buildInstallApkIntent(context: Context, apkFile: File): Intent {
        val apkUri = FileProvider.getUriForFile(
            context,
            "${context.packageName}.fileprovider",
            apkFile
        )
        return Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(apkUri, "application/vnd.android.package-archive")
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
    }

    class UpdateHttpException(val code: Int, message: String) : IOException(message)
}
