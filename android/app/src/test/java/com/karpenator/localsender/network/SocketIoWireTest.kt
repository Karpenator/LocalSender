package com.karpenator.localsender.network

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.DataInputStream

class SocketIoWireTest {

    @Test
    fun computesOfficialRfc6455WebSocketAcceptHash() {
        val accept = WebSocketFrameIo.computeWebSocketAccept("dGhlIHNhbXBsZSBub25jZQ==")
        assertEquals("s3pPLMBiTxaQ9kYGzzhZRbK+xOo=", accept)
    }

    @Test
    fun decodesAndEncodesSocketIoV4Packets() {
        val getStatusRaw = "4215[\"get-status\"]"
        val pkt = SocketIoPacketCodec.decode(getStatusRaw)
        assertTrue(pkt is SocketIoPacketCodec.DecodedPacket.SocketEvent)
        val event = pkt as SocketIoPacketCodec.DecodedPacket.SocketEvent
        assertEquals("get-status", event.name)
        assertEquals("15", event.ackId)

        val ackText = SocketIoPacketCodec.encodeAck("15", JSONObject().put("name", "Pixel").put("ip", "192.168.1.25"))
        val ackDecoded = SocketIoPacketCodec.decode(ackText)
        assertTrue(ackDecoded is SocketIoPacketCodec.DecodedPacket.SocketAck)
        val ack = ackDecoded as SocketIoPacketCodec.DecodedPacket.SocketAck
        assertEquals(15L, ack.ackId)
        assertEquals("Pixel", ack.args.getJSONObject(0).getString("name"))
    }

    @Test
    fun writesAndReadsWebSocketTextFrames() {
        val out = ByteArrayOutputStream()
        val sample = "42[\"chat-message\",{\"senderName\":\"Phone\",\"text\":\"Привет с Android!\"}]"
        WebSocketFrameIo.writeText(out, sample)

        val frame = WebSocketFrameIo.readMessage(DataInputStream(ByteArrayInputStream(out.toByteArray())))
        assertEquals(0x1, frame?.opcode)
        assertEquals(sample, frame?.payload?.toString(Charsets.UTF_8))
    }
}
