package com.karpenator.localsender.protocol

import java.io.DataInputStream
import java.io.EOFException
import java.io.IOException
import java.io.InputStream
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.nio.charset.CodingErrorAction
import java.util.Locale
import kotlin.math.ln
import kotlin.math.min
import kotlin.math.pow

object TransferProtocol {
    const val MAX_FILENAME_BYTES = 4096
    const val MAX_SAFE_FILENAME_BYTES = 240

    private val RESERVED_WINDOWS_NAMES = Regex(
        "^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\\..*)?$",
        RegexOption.IGNORE_CASE
    )
    private val UNSAFE_CHARS = Regex("[<>:\"\\\\/|?*\\u0000-\\u001f]")
    private val TRAILING_DOTS_OR_SPACES = Regex("[. ]+$")

    data class TransferHeader(
        val filename: String,
        val fileSize: Long
    )

    fun createTransferHeader(filename: String, fileSize: Long): ByteArray {
        require(filename.isNotEmpty()) { "Filename must be a non-empty string" }
        require(fileSize >= 0L) { "File size must be non-negative" }

        val filenameBytes = filename.toByteArray(Charsets.UTF_8)
        if (filenameBytes.isEmpty() || filenameBytes.size > MAX_FILENAME_BYTES) {
            throw IllegalArgumentException("Filename must not exceed $MAX_FILENAME_BYTES bytes")
        }

        val buffer = ByteBuffer.allocate(4 + filenameBytes.size + 8).order(ByteOrder.BIG_ENDIAN)
        buffer.putInt(filenameBytes.size)
        buffer.put(filenameBytes)
        buffer.putLong(fileSize)
        return buffer.array()
    }

    @Throws(IOException::class)
    fun readTransferHeader(input: InputStream): TransferHeader {
        val dataIn = input as? DataInputStream ?: DataInputStream(input)
        val filenameLength = try {
            dataIn.readInt()
        } catch (eof: EOFException) {
            throw IOException("Соединение закрыто до получения заголовка", eof)
        }

        if (filenameLength <= 0 || filenameLength > MAX_FILENAME_BYTES) {
            throw IOException("Некорректная длина имени файла в заголовке: $filenameLength")
        }

        val filenameBytes = ByteArray(filenameLength)
        dataIn.readFully(filenameBytes)

        val decoder = Charsets.UTF_8.newDecoder()
            .onMalformedInput(CodingErrorAction.REPORT)
            .onUnmappableCharacter(CodingErrorAction.REPORT)
        val filename = try {
            decoder.decode(ByteBuffer.wrap(filenameBytes)).toString()
        } catch (e: Exception) {
            throw IOException("Имя файла содержит некорректный UTF-8", e)
        }
        if (filename.isEmpty()) {
            throw IOException("Имя файла не может быть пустым")
        }

        val fileSize = dataIn.readLong()
        if (fileSize < 0L) {
            throw IOException("Некорректный размер файла в заголовке")
        }

        return TransferHeader(filename = filename, fileSize = fileSize)
    }

    fun truncateUtf8(value: String, maxBytes: Int): String {
        if (value.toByteArray(Charsets.UTF_8).size <= maxBytes) return value
        val sb = StringBuilder()
        var usedBytes = 0
        val iterator = value.codePoints().iterator()
        while (iterator.hasNext()) {
            val cp = iterator.nextInt()
            val chStr = String(Character.toChars(cp))
            val chBytes = chStr.toByteArray(Charsets.UTF_8).size
            if (usedBytes + chBytes > maxBytes) break
            sb.append(chStr)
            usedBytes += chBytes
        }
        return sb.toString()
    }

    fun sanitizeFilename(rawFilename: String?): String {
        val raw = rawFilename ?: ""
        val parts = raw.split('/', '\\')
        val safeParts = mutableListOf<String>()

        for (part in parts) {
            if (part.isEmpty() || part == "." || part == "..") continue
            var safe = part
                .replace(UNSAFE_CHARS, "_")
                .replace(TRAILING_DOTS_OR_SPACES, "")
                .trim()
            if (safe.isEmpty() || safe == ".") {
                safe = "file"
            }
            if (RESERVED_WINDOWS_NAMES.matches(safe)) {
                safe = "_$safe"
            }
            safe = truncateUtf8(safe, MAX_SAFE_FILENAME_BYTES)
                .replace(TRAILING_DOTS_OR_SPACES, "")
            safeParts.add(if (safe.isEmpty()) "file" else safe)
        }

        return if (safeParts.isEmpty()) "file" else safeParts.joinToString("/")
    }

    fun normalizeRemoteAddress(rawAddress: String?): String? {
        if (rawAddress.isNullOrBlank()) return null
        var addr = rawAddress.trim()
        if (addr.startsWith("/")) addr = addr.substring(1)
        val zoneIndex = addr.indexOf('%')
        if (zoneIndex > 0) addr = addr.substring(0, zoneIndex)
        if (addr == "::1") return "127.0.0.1"
        if (addr.lowercase(Locale.US).startsWith("::ffff:")) {
            addr = addr.substring(7)
        }
        return if (isValidIpv4(addr)) addr else null
    }

    fun isValidIpv4(ip: String): Boolean {
        val parts = ip.split('.')
        if (parts.size != 4) return false
        for (part in parts) {
            if (part.isEmpty() || part.length > 3) return false
            val value = part.toIntOrNull() ?: return false
            if (value < 0 || value > 255) return false
            if (part.length > 1 && part.startsWith("0")) return false
        }
        return true
    }

    fun cleanText(value: String?, fallback: String, maxLength: Int = 80): String {
        if (value == null) return fallback
        val cleaned = value.replace(Regex("[\\u0000-\\u001f\\u007f]"), "").trim()
        return if (cleaned.isEmpty()) fallback else cleaned.take(maxLength)
    }

    fun formatBytes(bytes: Long): String {
        if (bytes <= 0L) return "0 B"
        val units = arrayOf("B", "KB", "MB", "GB", "TB")
        val index = min(units.size - 1, (ln(bytes.toDouble()) / ln(1024.0)).toInt())
        val scaled = bytes.toDouble() / 1024.0.pow(index.toDouble())
        return if (index == 0) {
            "$bytes B"
        } else {
            String.format(Locale.US, "%.1f %s", scaled, units[index])
        }
    }

    fun formatSpeed(bytesPerSecond: Long): String = "${formatBytes(bytesPerSecond)}/s"
}
