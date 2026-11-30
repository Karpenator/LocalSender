package com.karpenator.localsender.storage

import android.content.Context
import android.net.Uri
import android.provider.OpenableColumns
import androidx.documentfile.provider.DocumentFile
import com.karpenator.localsender.protocol.TransferProtocol
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.IOException
import java.io.InputStream

object OutgoingUriResolver {

    data class OutgoingItem(
        val uri: Uri,
        val headerFilename: String,
        val knownSize: Long
    )

    data class PreparedStream(
        val inputStream: InputStream,
        val exactSize: Long,
        private val tempFile: File?
    ) : AutoCloseable {
        override fun close() {
            try {
                inputStream.close()
            } catch (_: Exception) {
            }
            if (tempFile != null && tempFile.exists()) {
                tempFile.delete()
            }
        }
    }

    fun resolveDocumentUris(context: Context, uris: List<Uri>): List<OutgoingItem> {
        val items = mutableListOf<OutgoingItem>()
        for (uri in uris) {
            val meta = queryUriMeta(context, uri)
            val safeName = TransferProtocol.sanitizeFilename(meta.first)
            items.add(OutgoingItem(uri = uri, headerFilename = safeName, knownSize = meta.second))
        }
        return items
    }

    fun resolveFolderTree(context: Context, treeUri: Uri): Pair<String, List<OutgoingItem>> {
        val rootDoc = DocumentFile.fromTreeUri(context, treeUri)
            ?: throw IOException("Не удалось открыть выбранную папку")
        val folderName = TransferProtocol.sanitizeFilename(rootDoc.name ?: "Folder")
        val collected = mutableListOf<OutgoingItem>()

        fun walk(dir: DocumentFile, prefix: String) {
            for (child in dir.listFiles()) {
                val childName = child.name ?: continue
                val rel = "$prefix/$childName"
                if (child.isDirectory) {
                    walk(child, rel)
                } else if (child.isFile) {
                    val safeRel = TransferProtocol.sanitizeFilename(rel)
                    val len = child.length().let { if (it >= 0L) it else -1L }
                    collected.add(OutgoingItem(uri = child.uri, headerFilename = safeRel, knownSize = len))
                }
            }
        }

        walk(rootDoc, folderName)
        return folderName to collected
    }

    @Throws(IOException::class)
    fun openPreparedStream(context: Context, item: OutgoingItem): PreparedStream {
        val resolver = context.contentResolver
        var exactSize = item.knownSize
        if (exactSize < 0L) {
            try {
                resolver.openAssetFileDescriptor(item.uri, "r")?.use { afd ->
                    if (afd.length >= 0L) {
                        exactSize = afd.length
                    }
                }
            } catch (_: Exception) {
            }
        }

        if (exactSize >= 0L) {
            val stream = resolver.openInputStream(item.uri)
                ?: throw IOException("Не удалось прочитать файл ${item.headerFilename}")
            return PreparedStream(inputStream = stream, exactSize = exactSize, tempFile = null)
        }

        // Если провайдер не сообщает размер заранее, кэшируем во временный файл для точного заголовка
        val temp = File(context.cacheDir, "send-${System.nanoTime()}.tmp")
        try {
            val rawIn = resolver.openInputStream(item.uri)
                ?: throw IOException("Не удалось прочитать файл ${item.headerFilename}")
            rawIn.use { src ->
                FileOutputStream(temp).use { dst ->
                    src.copyTo(dst, 64 * 1024)
                }
            }
            return PreparedStream(
                inputStream = FileInputStream(temp),
                exactSize = temp.length(),
                tempFile = temp
            )
        } catch (e: Exception) {
            if (temp.exists()) temp.delete()
            throw IOException("Не удалось подготовить файл ${item.headerFilename}: ${e.message}", e)
        }
    }

    private fun queryUriMeta(context: Context, uri: Uri): Pair<String, Long> {
        var displayName = uri.lastPathSegment?.substringAfterLast('/') ?: "file"
        var size = -1L
        try {
            context.contentResolver.query(
                uri,
                arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE),
                null,
                null,
                null
            )?.use { cursor ->
                if (cursor.moveToFirst()) {
                    val nameIdx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                    if (nameIdx >= 0 && !cursor.isNull(nameIdx)) {
                        val candidate = cursor.getString(nameIdx)
                        if (!candidate.isNullOrBlank()) displayName = candidate
                    }
                    val sizeIdx = cursor.getColumnIndex(OpenableColumns.SIZE)
                    if (sizeIdx >= 0 && !cursor.isNull(sizeIdx)) {
                        size = cursor.getLong(sizeIdx)
                    }
                }
            }
        } catch (_: Exception) {
        }
        return displayName to size
    }
}
