package com.karpenator.localsender.protocol

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.IOException

class TransferProtocolTest {

    @Test
    fun createsAndReadsTransferHeaderIncludingLargeFilesAndUtf8() {
        val header = TransferProtocol.createTransferHeader("Фото/2026/отчёт.pdf", 5_368_709_120L)
        val payload = "hello".toByteArray(Charsets.UTF_8)
        val combined = header + payload

        val input = ByteArrayInputStream(combined)
        val parsed = TransferProtocol.readTransferHeader(input)

        assertEquals("Фото/2026/отчёт.pdf", parsed.filename)
        assertEquals(5_368_709_120L, parsed.fileSize)

        val remaining = input.readBytes().toString(Charsets.UTF_8)
        assertEquals("hello", remaining)
    }

    @Test(expected = IOException::class)
    fun rejectsInvalidUtf8InHeader() {
        val bad = ByteArray(4 + 1 + 8)
        bad[3] = 1
        bad[4] = 0xFF.toByte()
        TransferProtocol.readTransferHeader(ByteArrayInputStream(bad))
    }

    @Test
    fun sanitizesDangerousPathsAndPreservesSubfolders() {
        assertEquals("secret.txt", TransferProtocol.sanitizeFilename("../../secret.txt"))
        assertEquals("secret.txt", TransferProtocol.sanitizeFilename("..\\..\\secret.txt"))
        assertEquals("Folder/sub/file.jpg", TransferProtocol.sanitizeFilename("Folder\\sub\\file.jpg"))
        assertEquals("bad__name__.txt", TransferProtocol.sanitizeFilename("bad:<name>?.txt"))
        assertEquals("_CON.txt", TransferProtocol.sanitizeFilename("CON.txt"))
        assertEquals("file", TransferProtocol.sanitizeFilename("..."))

        val longCyrillic = "я".repeat(500)
        val sanitized = TransferProtocol.sanitizeFilename(longCyrillic)
        assertTrue(sanitized.toByteArray(Charsets.UTF_8).size <= 240)
    }

    @Test
    fun normalizesRemoteAddresses() {
        assertEquals("192.168.1.10", TransferProtocol.normalizeRemoteAddress("::ffff:192.168.1.10"))
        assertEquals("192.168.1.10", TransferProtocol.normalizeRemoteAddress("/192.168.1.10"))
        assertEquals("127.0.0.1", TransferProtocol.normalizeRemoteAddress("::1"))
        assertNull(TransferProtocol.normalizeRemoteAddress("not-an-ip"))
    }
}
