package com.karpenator.localsender.storage

import android.Manifest
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.os.StatFs
import android.provider.MediaStore
import android.webkit.MimeTypeMap
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import com.karpenator.localsender.protocol.TransferProtocol
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.io.InputStream
import java.util.Locale

object ReceivedFileStore {
    private const val SAFETY_MARGIN_BYTES = 16L * 1024L * 1024L

    data class SavedFileRecord(
        val filename: String,
        val size: Long,
        val uri: Uri,
        val displayLocation: String,
        val mimeType: String,
        val senderIp: String,
        val receivedAtMs: Long
    )

    fun guessMimeType(filename: String): String {
        val dot = filename.lastIndexOf('.')
        if (dot < 0 || dot == filename.length - 1) return "application/octet-stream"
        val ext = filename.substring(dot + 1).lowercase(Locale.US)
        return MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext) ?: "application/octet-stream"
    }

    @Throws(IOException::class)
    fun ensureFreeSpace(context: Context, requiredBytes: Long) {
        val targetDir = context.filesDir ?: Environment.getDataDirectory()
        val stat = StatFs(targetDir.absolutePath)
        val available = stat.availableBytes
        if (requiredBytes + SAFETY_MARGIN_BYTES > available) {
            throw IOException("Недостаточно свободного места на телефоне")
        }
    }

    @Throws(IOException::class)
    fun receiveStreamToDownloads(
        context: Context,
        rawFilename: String,
        expectedSize: Long,
        senderIp: String,
        input: InputStream,
        isCancelled: () -> Boolean,
        onProgress: (receivedBytes: Long, speedBytesPerSec: Long) -> Unit
    ): SavedFileRecord {
        ensureFreeSpace(context, expectedSize)

        val safeRelPath = TransferProtocol.sanitizeFilename(rawFilename)
        val lastSlash = safeRelPath.lastIndexOf('/')
        val subDir = if (lastSlash > 0) safeRelPath.substring(0, lastSlash) else ""
        val leafName = if (lastSlash >= 0) safeRelPath.substring(lastSlash + 1) else safeRelPath
        val mimeType = guessMimeType(leafName)

        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            saveViaMediaStoreQ(
                context = context,
                safeRelPath = safeRelPath,
                subDir = subDir,
                leafName = leafName,
                mimeType = mimeType,
                expectedSize = expectedSize,
                senderIp = senderIp,
                input = input,
                isCancelled = isCancelled,
                onProgress = onProgress
            )
        } else {
            saveViaLegacyDownloads(
                context = context,
                safeRelPath = safeRelPath,
                subDir = subDir,
                leafName = leafName,
                mimeType = mimeType,
                expectedSize = expectedSize,
                senderIp = senderIp,
                input = input,
                isCancelled = isCancelled,
                onProgress = onProgress
            )
        }
    }

    @androidx.annotation.RequiresApi(Build.VERSION_CODES.Q)
    private fun saveViaMediaStoreQ(
        context: Context,
        safeRelPath: String,
        subDir: String,
        leafName: String,
        mimeType: String,
        expectedSize: Long,
        senderIp: String,
        input: InputStream,
        isCancelled: () -> Boolean,
        onProgress: (Long, Long) -> Unit
    ): SavedFileRecord {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
            throw IOException("MediaStore.Downloads requires Android 10+")
        }
        val resolver = context.contentResolver
        val relativeDownloadsPath = buildString {
            append(Environment.DIRECTORY_DOWNLOADS)
            append("/LocalSender")
            if (subDir.isNotEmpty()) {
                append("/")
                append(subDir)
            }
        }

        val values = ContentValues().apply {
            put(MediaStore.MediaColumns.DISPLAY_NAME, leafName)
            put(MediaStore.MediaColumns.MIME_TYPE, mimeType)
            put(MediaStore.MediaColumns.RELATIVE_PATH, relativeDownloadsPath)
            put(MediaStore.MediaColumns.IS_PENDING, 1)
        }

        val uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
            ?: throw IOException("Не удалось создать файл в папке Загрузки")

        var completed = false
        try {
            val out = resolver.openOutputStream(uri, "w")
                ?: throw IOException("Не удалось открыть поток записи для $leafName")
            out.use { outputStream ->
                pumpExactBytes(input, outputStream, expectedSize, isCancelled, onProgress)
            }

            val publishValues = ContentValues().apply {
                put(MediaStore.MediaColumns.IS_PENDING, 0)
            }
            resolver.update(uri, publishValues, null, null)
            completed = true

            return SavedFileRecord(
                filename = safeRelPath,
                size = expectedSize,
                uri = uri,
                displayLocation = "$relativeDownloadsPath/$leafName",
                mimeType = mimeType,
                senderIp = senderIp,
                receivedAtMs = System.currentTimeMillis()
            )
        } finally {
            if (!completed) {
                try {
                    resolver.delete(uri, null, null)
                } catch (_: Exception) {
                }
            }
        }
    }

    private fun saveViaLegacyDownloads(
        context: Context,
        safeRelPath: String,
        subDir: String,
        leafName: String,
        mimeType: String,
        expectedSize: Long,
        senderIp: String,
        input: InputStream,
        isCancelled: () -> Boolean,
        onProgress: (Long, Long) -> Unit
    ): SavedFileRecord {
        val hasWritePerm = ContextCompat.checkSelfPermission(
            context,
            Manifest.permission.WRITE_EXTERNAL_STORAGE
        ) == PackageManager.PERMISSION_GRANTED

        @Suppress("DEPRECATION")
        val rootDownloads = if (hasWritePerm) {
            File(Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS), "LocalSender")
        } else {
            File(context.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS), "LocalSender")
        }

        val destDir = if (subDir.isNotEmpty()) File(rootDownloads, subDir) else rootDownloads
        if (!destDir.exists() && !destDir.mkdirs()) {
            throw IOException("Не удалось создать папку ${destDir.absolutePath}")
        }

        val partFile = File(destDir, ".localsender-${System.nanoTime()}.part")
        var completed = false
        try {
            FileOutputStream(partFile).use { outputStream ->
                pumpExactBytes(input, outputStream, expectedSize, isCancelled, onProgress)
            }
            val finalFile = uniqueFileInDirectory(destDir, leafName)
            if (!partFile.renameTo(finalFile)) {
                throw IOException("Не удалось сохранить итоговый файл")
            }
            completed = true

            val contentUri = FileProvider.getUriForFile(
                context,
                "${context.packageName}.fileprovider",
                finalFile
            )

            return SavedFileRecord(
                filename = safeRelPath,
                size = expectedSize,
                uri = contentUri,
                displayLocation = finalFile.absolutePath,
                mimeType = mimeType,
                senderIp = senderIp,
                receivedAtMs = System.currentTimeMillis()
            )
        } finally {
            if (!completed && partFile.exists()) {
                partFile.delete()
            }
        }
    }

    private fun uniqueFileInDirectory(dir: File, leafName: String): File {
        var candidate = File(dir, leafName)
        if (!candidate.exists()) return candidate
        val dot = leafName.lastIndexOf('.')
        val stem = if (dot > 0) leafName.substring(0, dot) else leafName
        val ext = if (dot > 0) leafName.substring(dot) else ""
        var suffix = 1
        while (candidate.exists()) {
            candidate = File(dir, "$stem ($suffix)$ext")
            suffix++
        }
        return candidate
    }

    @Throws(IOException::class)
    private fun pumpExactBytes(
        input: InputStream,
        output: java.io.OutputStream,
        expectedSize: Long,
        isCancelled: () -> Boolean,
        onProgress: (Long, Long) -> Unit
    ) {
        if (expectedSize == 0L) {
            output.flush()
            onProgress(0L, 0L)
            return
        }

        val buffer = ByteArray(64 * 1024)
        var received = 0L
        var lastReportedBytes = 0L
        var lastTimeMs = System.currentTimeMillis()
        var currentSpeed = 0L

        while (received < expectedSize) {
            if (isCancelled()) {
                throw IOException("Приём отменён пользователем")
            }
            val toRead = minOf(buffer.size.toLong(), expectedSize - received).toInt()
            val n = input.read(buffer, 0, toRead)
            if (n < 0) {
                throw IOException("Получено $received из $expectedSize байт")
            }
            if (n == 0) continue

            output.write(buffer, 0, n)
            received += n

            val now = System.currentTimeMillis()
            val dtMs = now - lastTimeMs
            if (dtMs >= 200L || received == expectedSize) {
                if (dtMs > 0L) {
                    currentSpeed = ((received - lastReportedBytes) * 1000L) / dtMs
                }
                lastReportedBytes = received
                lastTimeMs = now
                onProgress(received, currentSpeed)
            }
        }

        // Проверяем, что отправитель не передал лишних байтов сверх заголовка
        val extra = input.read()
        if (extra != -1) {
            throw IOException("Отправитель передал больше данных, чем указано в заголовке")
        }
        output.flush()
    }

    fun openFileIntent(context: Context, record: SavedFileRecord): Intent {
        return Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(record.uri, record.mimeType)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
        }
    }
}
