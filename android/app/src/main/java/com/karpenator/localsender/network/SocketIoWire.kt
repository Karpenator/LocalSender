package com.karpenator.localsender.network

import com.karpenator.localsender.protocol.TransferProtocol
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.io.DataInputStream
import java.io.EOFException
import java.io.IOException
import java.io.OutputStream
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.security.MessageDigest
import java.util.Base64
import java.util.Locale
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong

/**
 * Полная реализация протокола Engine.IO v4 + Socket.IO v4 поверх WebSocket (порт 5002),
 * на 100% совместимая с десктопным LocalSender (socket.io / socket.io-client v4.7.x).
 */
object SocketIoPacketCodec {
    sealed class DecodedPacket {
        data class EngineOpen(val sid: String, val pingIntervalMs: Long) : DecodedPacket()
        object EngineClose : DecodedPacket()
        object EnginePing : DecodedPacket()
        object EnginePong : DecodedPacket()
        object SocketConnect : DecodedPacket()
        object SocketDisconnect : DecodedPacket()
        data class SocketEvent(
            val name: String,
            val ackId: String?,
            val args: JSONArray
        ) : DecodedPacket()
        data class SocketAck(
            val ackId: Long,
            val args: JSONArray
        ) : DecodedPacket()
        object Unknown : DecodedPacket()
    }

    fun decode(raw: String): DecodedPacket {
        if (raw.isEmpty()) return DecodedPacket.Unknown
        return when (raw[0]) {
            '0' -> {
                val json = try {
                    JSONObject(raw.substring(1))
                } catch (_: Exception) {
                    JSONObject()
                }
                DecodedPacket.EngineOpen(
                    sid = json.optString("sid", ""),
                    pingIntervalMs = json.optLong("pingInterval", 25_000L)
                )
            }
            '1' -> DecodedPacket.EngineClose
            '2' -> DecodedPacket.EnginePing
            '3' -> DecodedPacket.EnginePong
            '4' -> decodeSocketIoPayload(raw.substring(1))
            else -> DecodedPacket.Unknown
        }
    }

    private fun decodeSocketIoPayload(payload: String): DecodedPacket {
        if (payload.isEmpty()) return DecodedPacket.Unknown
        return when (payload[0]) {
            '0' -> DecodedPacket.SocketConnect
            '1' -> DecodedPacket.SocketDisconnect
            '2' -> {
                val body = payload.substring(1)
                val bracketIdx = body.indexOf('[')
                if (bracketIdx < 0) return DecodedPacket.Unknown
                val ackPrefix = body.substring(0, bracketIdx)
                if (ackPrefix.any { !it.isDigit() }) return DecodedPacket.Unknown
                val arr = try {
                    JSONArray(body.substring(bracketIdx))
                } catch (_: Exception) {
                    return DecodedPacket.Unknown
                }
                val eventName = arr.optString(0, "")
                if (eventName.isEmpty()) return DecodedPacket.Unknown
                val args = JSONArray()
                for (i in 1 until arr.length()) {
                    args.put(arr.get(i))
                }
                DecodedPacket.SocketEvent(
                    name = eventName,
                    ackId = ackPrefix.ifEmpty { null },
                    args = args
                )
            }
            '3' -> {
                val body = payload.substring(1)
                val bracketIdx = body.indexOf('[')
                if (bracketIdx <= 0) return DecodedPacket.Unknown
                val ackId = body.substring(0, bracketIdx).toLongOrNull() ?: return DecodedPacket.Unknown
                val args = try {
                    JSONArray(body.substring(bracketIdx))
                } catch (_: Exception) {
                    return DecodedPacket.Unknown
                }
                DecodedPacket.SocketAck(ackId = ackId, args = args)
            }
            else -> DecodedPacket.Unknown
        }
    }

    fun encodeEngineOpen(sid: String, pingInterval: Long = 25_000L, pingTimeout: Long = 20_000L): String {
        val obj = JSONObject()
            .put("sid", sid)
            .put("upgrades", JSONArray())
            .put("pingInterval", pingInterval)
            .put("pingTimeout", pingTimeout)
            .put("maxPayload", 32768)
        return "0$obj"
    }

    fun encodeSocketConnectAck(sid: String): String {
        val obj = JSONObject().put("sid", sid)
        return "40$obj"
    }

    fun encodeEvent(eventName: String, ackId: Long? = null, vararg args: Any?): String {
        val arr = JSONArray()
        arr.put(eventName)
        for (arg in args) {
            arr.put(arg)
        }
        val prefix = if (ackId != null) "42$ackId" else "42"
        return "$prefix$arr"
    }

    fun encodeAck(ackId: String, vararg args: Any?): String {
        val arr = JSONArray()
        for (arg in args) {
            arr.put(arg)
        }
        return "43$ackId$arr"
    }
}

/**
 * Низкоуровневое чтение и запись фреймов RFC 6455 WebSocket для серверного сокета.
 */
object WebSocketFrameIo {
    private const val WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
    private const val MAX_FRAME_BYTES = 65_536

    data class Frame(val opcode: Int, val payload: ByteArray)

    fun computeWebSocketAccept(clientKey: String): String {
        val sha1 = MessageDigest.getInstance("SHA-1")
            .digest((clientKey.trim() + WS_GUID).toByteArray(Charsets.UTF_8))
        return Base64.getEncoder().encodeToString(sha1)
    }

    @Throws(IOException::class)
    fun readHttpRequestHeaders(input: BufferedInputStream): Map<String, String>? {
        val buffer = ByteArrayOutputStream()
        var matched = 0
        while (buffer.size() < 8192) {
            val b = input.read()
            if (b < 0) return null
            buffer.write(b)
            matched = when {
                matched == 0 && b == '\r'.code -> 1
                matched == 1 && b == '\n'.code -> 2
                matched == 2 && b == '\r'.code -> 3
                matched == 3 && b == '\n'.code -> 4
                b == '\r'.code -> 1
                else -> 0
            }
            if (matched == 4) break
        }
        if (matched != 4) throw IOException("HTTP header too large or incomplete")

        val headerText = buffer.toString(Charsets.UTF_8.name())
        val lines = headerText.split("\r\n")
        if (lines.isEmpty()) return null
        val map = LinkedHashMap<String, String>()
        map[":request-line"] = lines[0]
        for (i in 1 until lines.size) {
            val line = lines[i]
            val colon = line.indexOf(':')
            if (colon > 0) {
                val key = line.substring(0, colon).trim().lowercase(Locale.US)
                val value = line.substring(colon + 1).trim()
                map[key] = value
            }
        }
        return map
    }

    @Throws(IOException::class)
    fun readMessage(dataIn: DataInputStream): Frame? {
        var messageOpcode = -1
        val accumulator = ByteArrayOutputStream()

        while (true) {
            val b0 = try {
                dataIn.readUnsignedByte()
            } catch (_: EOFException) {
                return null
            }
            val b1 = dataIn.readUnsignedByte()
            val fin = (b0 and 0x80) != 0
            val opcode = b0 and 0x0F
            val masked = (b1 and 0x80) != 0

            val payloadLength: Int = when (val len7 = b1 and 0x7F) {
                126 -> dataIn.readUnsignedShort()
                127 -> {
                    val len64 = dataIn.readLong()
                    if (len64 < 0L || len64 > MAX_FRAME_BYTES.toLong()) {
                        throw IOException("WebSocket frame exceeds limit: $len64")
                    }
                    len64.toInt()
                }
                else -> len7
            }

            if (payloadLength > MAX_FRAME_BYTES || accumulator.size() + payloadLength > MAX_FRAME_BYTES) {
                throw IOException("WebSocket message too large")
            }

            val mask = if (masked) {
                ByteArray(4).also { dataIn.readFully(it) }
            } else {
                null
            }

            val chunk = ByteArray(payloadLength)
            if (payloadLength > 0) {
                dataIn.readFully(chunk)
            }
            if (mask != null) {
                for (i in chunk.indices) {
                    chunk[i] = (chunk[i].toInt() xor mask[i % 4].toInt()).toByte()
                }
            }

            // Control frames (close=0x8, ping=0x9, pong=0xA) can arrive mid-message
            if (opcode >= 0x8) {
                return Frame(opcode, chunk)
            }

            if (opcode != 0x0) {
                messageOpcode = opcode
            }
            accumulator.write(chunk)

            if (fin) {
                return Frame(if (messageOpcode >= 0) messageOpcode else opcode, accumulator.toByteArray())
            }
        }
    }

    @Throws(IOException::class)
    fun writeFrame(output: OutputStream, opcode: Int, payload: ByteArray) {
        val header = ByteArrayOutputStream(10)
        header.write(0x80 or (opcode and 0x0F))
        val size = payload.size
        when {
            size < 126 -> header.write(size)
            size <= 65_535 -> {
                header.write(126)
                header.write((size ushr 8) and 0xFF)
                header.write(size and 0xFF)
            }
            else -> {
                header.write(127)
                val sizeLong = size.toLong()
                for (shift in 56 downTo 0 step 8) {
                    header.write(((sizeLong ushr shift) and 0xFF).toInt())
                }
            }
        }
        output.write(header.toByteArray())
        if (payload.isNotEmpty()) {
            output.write(payload)
        }
        output.flush()
    }

    @Throws(IOException::class)
    fun writeText(output: OutputStream, text: String) {
        writeFrame(output, 0x1, text.toByteArray(Charsets.UTF_8))
    }
}

/**
 * Сервер Socket.IO v4 на порту 5002 для входящих подключений от ПК и других телефонов.
 */
class SignalServer(
    private val port: Int,
    private val scope: CoroutineScope,
    private val localNameProvider: () -> String,
    private val localIpProvider: () -> String,
    private val onPeerSeen: (ip: String, name: String?) -> Unit,
    private val onChatMessage: (sourceIp: String, senderName: String, text: String, timestamp: Long) -> Unit,
    private val onError: (String) -> Unit
) {
    private var serverSocket: ServerSocket? = null
    private var acceptJob: Job? = null
    private val sessions = ConcurrentHashMap<String, ClientSession>()

    private inner class ClientSession(
        val id: String,
        val socket: Socket,
        val remoteIp: String?,
        private val output: OutputStream
    ) {
        private val writeLock = Any()
        @Volatile
        var lastActivityMs: Long = System.currentTimeMillis()

        fun sendText(text: String) {
            synchronized(writeLock) {
                WebSocketFrameIo.writeText(output, text)
            }
        }

        fun sendControl(opcode: Int, payload: ByteArray = ByteArray(0)) {
            synchronized(writeLock) {
                WebSocketFrameIo.writeFrame(output, opcode, payload)
            }
        }

        fun close() {
            sessions.remove(id)
            try {
                socket.close()
            } catch (_: Exception) {
            }
        }
    }

    fun start() {
        stop()
        acceptJob = scope.launch(Dispatchers.IO) {
            val srv = try {
                ServerSocket().apply {
                    reuseAddress = true
                    bind(InetSocketAddress("0.0.0.0", port))
                }
            } catch (e: Exception) {
                onError("Порт $port занят или недоступен: ${e.message}")
                return@launch
            }
            serverSocket = srv

            while (isActive && !srv.isClosed) {
                val client = try {
                    srv.accept()
                } catch (_: Exception) {
                    if (!srv.isClosed) continue else break
                }
                launch(Dispatchers.IO) {
                    handleClient(client)
                }
            }
        }
    }

    fun broadcastPeerStatus(newName: String) {
        val statusObj = JSONObject().put("name", newName)
        val packet = SocketIoPacketCodec.encodeEvent("peer-status", null, statusObj)
        for (session in sessions.values) {
            try {
                session.sendText(packet)
            } catch (_: Exception) {
                session.close()
            }
        }
    }

    fun stop() {
        acceptJob?.cancel()
        acceptJob = null
        try {
            serverSocket?.close()
        } catch (_: Exception) {
        }
        serverSocket = null
        for (session in sessions.values) {
            session.close()
        }
        sessions.clear()
    }

    private suspend fun handleClient(socket: Socket) {
        socket.soTimeout = 60_000
        val remoteIp = TransferProtocol.normalizeRemoteAddress(socket.inetAddress?.hostAddress)
        val bufferedIn = BufferedInputStream(socket.getInputStream())
        val output = socket.getOutputStream()

        val headers = try {
            WebSocketFrameIo.readHttpRequestHeaders(bufferedIn)
        } catch (_: Exception) {
            try { socket.close() } catch (_: Exception) {}
            return
        }
        if (headers == null) {
            try { socket.close() } catch (_: Exception) {}
            return
        }

        val wsKey = headers["sec-websocket-key"]
        if (wsKey.isNullOrBlank()) {
            try {
                val body = "LocalSender Signal Server\n".toByteArray(Charsets.UTF_8)
                val resp = "HTTP/1.1 200 OK\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${body.size}\r\nConnection: close\r\n\r\n"
                output.write(resp.toByteArray(Charsets.UTF_8))
                output.write(body)
                output.flush()
            } catch (_: Exception) {
            } finally {
                try { socket.close() } catch (_: Exception) {}
            }
            return
        }

        val sessionId = UUID.randomUUID().toString().replace("-", "").take(20)
        val session = ClientSession(sessionId, socket, remoteIp, output)
        sessions[sessionId] = session

        val heartbeatJob = scope.launch(Dispatchers.IO) {
            while (isActive && !socket.isClosed) {
                delay(25_000L)
                if (System.currentTimeMillis() - session.lastActivityMs > 55_000L) {
                    session.close()
                    break
                }
                try {
                    session.sendText("2")
                } catch (_: Exception) {
                    session.close()
                    break
                }
            }
        }

        try {
            val accept = WebSocketFrameIo.computeWebSocketAccept(wsKey)
            val handshake = buildString {
                append("HTTP/1.1 101 Switching Protocols\r\n")
                append("Upgrade: websocket\r\n")
                append("Connection: Upgrade\r\n")
                append("Sec-WebSocket-Accept: $accept\r\n\r\n")
            }
            output.write(handshake.toByteArray(Charsets.UTF_8))
            output.flush()

            if (remoteIp != null) {
                onPeerSeen(remoteIp, null)
            }

            session.sendText(SocketIoPacketCodec.encodeEngineOpen(sessionId))

            val dataIn = DataInputStream(bufferedIn)
            while (!socket.isClosed) {
                val frame = WebSocketFrameIo.readMessage(dataIn) ?: break
                session.lastActivityMs = System.currentTimeMillis()
                when (frame.opcode) {
                    0x8 -> {
                        try { session.sendControl(0x8) } catch (_: Exception) {}
                        break
                    }
                    0x9 -> {
                        session.sendControl(0xA, frame.payload)
                    }
                    0x1 -> {
                        val text = frame.payload.toString(Charsets.UTF_8)
                        handleEnginePacket(session, text)
                    }
                }
            }
        } catch (_: Exception) {
            // Соединение закрыто пиром или по тайм-ауту
        } finally {
            heartbeatJob.cancel()
            session.close()
        }
    }

    private fun handleEnginePacket(session: ClientSession, raw: String) {
        val remoteIp = session.remoteIp
        when (val pkt = SocketIoPacketCodec.decode(raw)) {
            is SocketIoPacketCodec.DecodedPacket.EnginePing -> {
                session.sendText("3")
            }
            is SocketIoPacketCodec.DecodedPacket.EnginePong -> {
                if (remoteIp != null) onPeerSeen(remoteIp, null)
            }
            is SocketIoPacketCodec.DecodedPacket.EngineClose,
            is SocketIoPacketCodec.DecodedPacket.SocketDisconnect -> {
                session.close()
            }
            is SocketIoPacketCodec.DecodedPacket.SocketConnect -> {
                val socketSid = UUID.randomUUID().toString().replace("-", "").take(20)
                session.sendText(SocketIoPacketCodec.encodeSocketConnectAck(socketSid))
            }
            is SocketIoPacketCodec.DecodedPacket.SocketEvent -> {
                if (remoteIp != null) onPeerSeen(remoteIp, null)
                when (pkt.name) {
                    "get-status" -> {
                        if (pkt.ackId != null) {
                            val status = JSONObject()
                                .put("name", localNameProvider())
                                .put("ip", localIpProvider())
                            session.sendText(SocketIoPacketCodec.encodeAck(pkt.ackId, status))
                        }
                    }
                    "ping-check" -> {
                        if (pkt.ackId != null && pkt.args.length() > 0) {
                            session.sendText(SocketIoPacketCodec.encodeAck(pkt.ackId, pkt.args.get(0)))
                        }
                    }
                    "chat-message" -> {
                        val data = pkt.args.optJSONObject(0) ?: return
                        val text = TransferProtocol.cleanText(data.optString("text", ""), "", 4000)
                        if (text.isNotEmpty() && remoteIp != null) {
                            val sender = TransferProtocol.cleanText(
                                data.optString("senderName", ""),
                                "Устройство",
                                80
                            )
                            val ts = data.optLong("timestamp", System.currentTimeMillis())
                            onPeerSeen(remoteIp, sender)
                            onChatMessage(remoteIp, sender, text, ts)
                        }
                    }
                    "peer-status" -> {
                        val data = pkt.args.optJSONObject(0) ?: return
                        val name = TransferProtocol.cleanText(data.optString("name", ""), "", 80)
                        if (name.isNotEmpty() && remoteIp != null) {
                            onPeerSeen(remoteIp, name)
                        }
                    }
                }
            }
            else -> {}
        }
    }
}

/**
 * Клиент Socket.IO v4 на базе OkHttp WebSocket для подключения к ПК или другому телефону.
 */
class PeerSignalClient(
    val peerIp: String,
    private val port: Int,
    private val okHttpClient: OkHttpClient,
    private val scope: CoroutineScope,
    private val onStatusName: (String) -> Unit,
    private val onPingRtt: (Long) -> Unit,
    private val onDisconnected: () -> Unit
) {
    private val ackCounter = AtomicLong(1L)
    private val pendingAcks = ConcurrentHashMap<Long, (JSONArray) -> Unit>()

    @Volatile
    private var webSocket: WebSocket? = null
    @Volatile
    var isSocketIoConnected: Boolean = false
        private set
    @Volatile
    private var closed = false
    private var pingJob: Job? = null
    private var reconnectJob: Job? = null

    fun connect() {
        if (closed) return
        openWebSocket()
    }

    private fun openWebSocket() {
        if (closed) return
        val request = Request.Builder()
            .url("ws://$peerIp:$port/socket.io/?EIO=4&transport=websocket")
            .build()

        webSocket = okHttpClient.newWebSocket(request, object : WebSocketListener() {
            override fun onMessage(webSocket: WebSocket, text: String) {
                handleIncoming(webSocket, text)
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                handleDrop()
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                handleDrop()
            }
        })
    }

    private fun handleIncoming(ws: WebSocket, raw: String) {
        if (closed) return
        when (val pkt = SocketIoPacketCodec.decode(raw)) {
            is SocketIoPacketCodec.DecodedPacket.EngineOpen -> {
                ws.send("40")
            }
            is SocketIoPacketCodec.DecodedPacket.EnginePing -> {
                ws.send("3")
            }
            is SocketIoPacketCodec.DecodedPacket.SocketConnect -> {
                isSocketIoConnected = true
                requestStatus()
                startPingLoop()
            }
            is SocketIoPacketCodec.DecodedPacket.SocketAck -> {
                pendingAcks.remove(pkt.ackId)?.invoke(pkt.args)
            }
            is SocketIoPacketCodec.DecodedPacket.SocketEvent -> {
                if (pkt.name == "peer-status") {
                    val obj = pkt.args.optJSONObject(0)
                    val name = TransferProtocol.cleanText(obj?.optString("name", ""), "", 80)
                    if (name.isNotEmpty()) {
                        onStatusName(name)
                    }
                }
            }
            is SocketIoPacketCodec.DecodedPacket.EngineClose,
            is SocketIoPacketCodec.DecodedPacket.SocketDisconnect -> {
                handleDrop()
            }
            else -> {}
        }
    }

    private fun requestStatus() {
        emitWithAck("get-status") { args ->
            val obj = args.optJSONObject(0) ?: return@emitWithAck
            val name = TransferProtocol.cleanText(obj.optString("name", ""), "", 80)
            if (name.isNotEmpty()) {
                onStatusName(name)
            }
        }
    }

    private fun startPingLoop() {
        pingJob?.cancel()
        pingJob = scope.launch(Dispatchers.IO) {
            while (isActive && !closed && isSocketIoConnected) {
                val startMs = System.currentTimeMillis()
                emitWithAck("ping-check", startMs) { args ->
                    val echoed = args.optLong(0, -1L)
                    if (echoed > 0L) {
                        val rtt = (System.currentTimeMillis() - echoed).coerceAtLeast(0L)
                        onPingRtt(rtt)
                    }
                }
                delay(4_000L)
            }
        }
    }

    private fun emitWithAck(eventName: String, vararg args: Any?, callback: (JSONArray) -> Unit) {
        val ws = webSocket ?: return
        val id = ackCounter.getAndIncrement()
        pendingAcks[id] = callback
        val sent = ws.send(SocketIoPacketCodec.encodeEvent(eventName, id, *args))
        if (!sent) {
            pendingAcks.remove(id)
        }
    }

    fun sendChatMessage(senderName: String, text: String): Boolean {
        val ws = webSocket ?: return false
        if (!isSocketIoConnected) return false
        val payload = JSONObject()
            .put("senderName", senderName)
            .put("text", text)
            .put("timestamp", System.currentTimeMillis())
        return ws.send(SocketIoPacketCodec.encodeEvent("chat-message", null, payload))
    }

    private fun handleDrop() {
        val wasConnected = isSocketIoConnected
        isSocketIoConnected = false
        pingJob?.cancel()
        pendingAcks.clear()
        if (wasConnected) {
            onDisconnected()
        }
        if (!closed) {
            reconnectJob?.cancel()
            reconnectJob = scope.launch(Dispatchers.IO) {
                delay(3_000L)
                if (!closed && !isSocketIoConnected) {
                    openWebSocket()
                }
            }
        }
    }

    fun close() {
        closed = true
        isSocketIoConnected = false
        pingJob?.cancel()
        reconnectJob?.cancel()
        pendingAcks.clear()
        try {
            webSocket?.close(1000, "closed")
        } catch (_: Exception) {
        }
        webSocket = null
    }

    companion object {
        fun createHttpClient(): OkHttpClient = OkHttpClient.Builder()
            .connectTimeout(5, TimeUnit.SECONDS)
            .readTimeout(0, TimeUnit.MILLISECONDS)
            .pingInterval(20, TimeUnit.SECONDS)
            .build()
    }
}
