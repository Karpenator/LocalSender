package com.karpenator.localsender.network

import android.content.Context
import android.net.Uri
import android.net.wifi.WifiManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import com.karpenator.localsender.protocol.TransferProtocol
import com.karpenator.localsender.storage.OutgoingUriResolver
import com.karpenator.localsender.storage.ReceivedFileStore
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.DataInputStream
import java.io.EOFException
import java.io.IOException
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong

object LocalSenderEngine {
    const val FILE_PORT = 5000
    const val DISCOVERY_PORT = 5001
    const val SIGNAL_PORT = 5002

    private const val ANNOUNCE_INTERVAL_MS = 5_000L
    private const val PEER_TIMEOUT_MS = 20_000L
    private const val PREFS_NAME = "localsender_prefs"
    private const val KEY_LOCAL_NAME = "local_name"

    data class PeerDevice(
        val ip: String,
        val name: String,
        val pingMs: Long? = null,
        val unreadCount: Int = 0
    )

    data class ChatEntry(
        val sender: String,
        val text: String,
        val isOutgoing: Boolean,
        val timestamp: Long
    )

    data class TransferProgressState(
        val active: Boolean,
        val isSending: Boolean,
        val title: String,
        val progressPercent: Int,
        val speedBytesPerSec: Long
    )

    interface Listener {
        fun onStateChanged()
        fun onChatUpdated(peerIp: String)
        fun onFileReceivedEvent(record: ReceivedFileStore.SavedFileRecord)
        fun onIncomingChatNotification(peerIp: String, senderName: String, text: String)
    }

    private val instanceId = "android-${UUID.randomUUID()}"
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val mainHandler = Handler(Looper.getMainLooper())
    private val httpClient by lazy { PeerSignalClient.createHttpClient() }

    private var appContext: Context? = null
    private var multicastLock: WifiManager.MulticastLock? = null
    private var discoverySocket: DatagramSocket? = null
    private var fileServerSocket: ServerSocket? = null
    private var signalServer: SignalServer? = null

    private var discoveryListenJob: Job? = null
    private var announceJob: Job? = null
    private var reaperJob: Job? = null
    private var fileServerJob: Job? = null

    @Volatile
    private var started = false
    @Volatile
    private var localName: String = defaultDeviceName()

    private val peers = ConcurrentHashMap<String, PeerDevice>()
    private val peerClients = ConcurrentHashMap<String, PeerSignalClient>()
    private val peerLastSeen = ConcurrentHashMap<String, Long>()
    private val chatHistories = ConcurrentHashMap<String, MutableList<ChatEntry>>()
    private val receivedFiles = CopyOnWriteArrayList<ReceivedFileStore.SavedFileRecord>()
    private val logLines = CopyOnWriteArrayList<String>()
    private val listeners = CopyOnWriteArrayList<Listener>()

    private val filesSentCounter = AtomicInteger(0)
    private val filesReceivedCounter = AtomicInteger(0)
    private val totalBytesSentCounter = AtomicLong(0L)

    @Volatile
    var transferState: TransferProgressState = TransferProgressState(
        active = false,
        isSending = true,
        title = "",
        progressPercent = 0,
        speedBytesPerSec = 0L
    )
        private set

    @Volatile
    private var cancelTransferFlag = false
    @Volatile
    private var activeTransferSocket: Socket? = null
    private var activeChatPeerIp: String? = null

    private fun defaultDeviceName(): String {
        val model = Build.MODEL?.trim().orEmpty()
        return TransferProtocol.cleanText(model, "Android Phone", 80)
    }

    @Synchronized
    fun start(context: Context) {
        val ctx = context.applicationContext
        appContext = ctx
        val prefs = ctx.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        localName = TransferProtocol.cleanText(
            prefs.getString(KEY_LOCAL_NAME, null),
            defaultDeviceName(),
            80
        )

        if (started) return
        started = true

        acquireMulticastLock(ctx)
        startFileServer()
        startSignalServer()
        startDiscoveryServer()
        startPeerReaper()

        appendLog("LocalSender запущен. IP: ${getLocalIp()}")
        notifyStateChanged()
    }

    @Synchronized
    fun stop() {
        if (!started) return
        started = false

        cancelActiveTransfer()
        discoveryListenJob?.cancel()
        announceJob?.cancel()
        reaperJob?.cancel()
        fileServerJob?.cancel()

        try { discoverySocket?.close() } catch (_: Exception) {}
        discoverySocket = null

        try { fileServerSocket?.close() } catch (_: Exception) {}
        fileServerSocket = null

        signalServer?.stop()
        signalServer = null

        for (client in peerClients.values) {
            client.close()
        }
        peerClients.clear()
        peers.clear()
        peerLastSeen.clear()

        releaseMulticastLock()
        notifyStateChanged()
    }

    fun isRunning(): Boolean = started

    fun getLocalName(): String = localName

    fun updateLocalName(context: Context, newName: String) {
        val clean = TransferProtocol.cleanText(newName, defaultDeviceName(), 80)
        localName = clean
        context.applicationContext
            .getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            .edit()
            .putString(KEY_LOCAL_NAME, clean)
            .apply()
        signalServer?.broadcastPeerStatus(clean)
        scanNetwork()
        appendLog("Имя устройства изменено на «$clean»")
        notifyStateChanged()
    }

    fun getLocalIp(): String = NetworkUtils.getPrimaryLocalIp()

    fun getPeersSnapshot(): List<PeerDevice> =
        peers.values.sortedBy { it.name.lowercase(Locale.getDefault()) }

    fun getReceivedFilesSnapshot(): List<ReceivedFileStore.SavedFileRecord> =
        receivedFiles.toList()

    fun getLogsText(): String =
        if (logLines.isEmpty()) "Готов к работе в локальной сети." else logLines.joinToString("\n")

    fun clearLogs() {
        logLines.clear()
        notifyStateChanged()
    }

    fun getFilesSentCount(): Int = filesSentCounter.get()
    fun getFilesReceivedCount(): Int = filesReceivedCounter.get()
    fun getTotalBytesSent(): Long = totalBytesSentCounter.get()

    fun addListener(listener: Listener) {
        if (!listeners.contains(listener)) {
            listeners.add(listener)
        }
    }

    fun removeListener(listener: Listener) {
        listeners.remove(listener)
    }

    fun setActiveChatPeer(peerIp: String?) {
        activeChatPeerIp = peerIp
        if (peerIp != null) {
            val existing = peers[peerIp]
            if (existing != null && existing.unreadCount > 0) {
                peers[peerIp] = existing.copy(unreadCount = 0)
                notifyStateChanged()
            }
        }
    }

    fun getChatHistory(peerIp: String): List<ChatEntry> {
        val list = chatHistories[peerIp] ?: return emptyList()
        synchronized(list) {
            return list.toList()
        }
    }

    fun sendChat(peerIp: String, rawText: String): Boolean {
        val safeText = TransferProtocol.cleanText(rawText, "", 4000)
        if (safeText.isEmpty()) return false
        val client = peerClients[peerIp] ?: return false
        val ok = client.sendChatMessage(localName, safeText)
        if (ok) {
            recordChatEntry(peerIp, localName, safeText, isOutgoing = true, timestamp = System.currentTimeMillis())
        }
        return ok
    }

    fun connectByManualIp(rawIp: String): Result<String> {
        val ip = rawIp.trim()
        if (!TransferProtocol.isValidIpv4(ip)) {
            return Result.failure(IllegalArgumentException("Введите корректный IPv4-адрес (например, 192.168.1.10)"))
        }
        if (NetworkUtils.isOwnAddress(ip)) {
            return Result.failure(IllegalArgumentException("Это IP-адрес текущего телефона"))
        }
        peerLastSeen[ip] = System.currentTimeMillis()
        scope.launch(Dispatchers.IO) {
            sendDiscoveryPacket("hello", ip, DISCOVERY_PORT)
        }
        ensurePeerClient(ip, "Device-${ip.substringAfterLast('.')}")
        appendLog("Подключение по IP к $ip…")
        return Result.success(ip)
    }

    fun scanNetwork() {
        scope.launch(Dispatchers.IO) {
            for (bcast in NetworkUtils.getBroadcastAddresses()) {
                sendDiscoveryPacket("hello", bcast, DISCOVERY_PORT)
            }
            val targets = NetworkUtils.getSubnetScanTargets()
            var count = 0
            for (target in targets) {
                if (!isActive) break
                sendDiscoveryPacket("hello", target, DISCOVERY_PORT)
                count++
                if (count % 32 == 0) {
                    delay(8L)
                }
            }
        }
    }

    fun cancelActiveTransfer() {
        cancelTransferFlag = true
        try {
            activeTransferSocket?.close()
        } catch (_: Exception) {
        }
        activeTransferSocket = null
        clearTransferProgress()
        appendLog("Передача отменена")
    }

    fun sendDocumentUris(targetIp: String, uris: List<Uri>, onDone: (Result<Int>) -> Unit = {}) {
        val ctx = appContext ?: return
        if (uris.isEmpty()) return
        scope.launch(Dispatchers.IO) {
            cancelTransferFlag = false
            try {
                val items = OutgoingUriResolver.resolveDocumentUris(ctx, uris)
                var sentCount = 0
                for (item in items) {
                    if (cancelTransferFlag) throw IOException("Отправка отменена пользователем")
                    sendSingleItem(ctx, targetIp, item, reportIndividualProgress = true)
                    sentCount++
                }
                appendLog("Отправлено файлов на $targetIp: $sentCount")
                clearTransferProgressDelayed()
                mainHandler.post { onDone(Result.success(sentCount)) }
            } catch (e: Exception) {
                clearTransferProgress()
                appendLog("Ошибка отправки на $targetIp: ${e.message}")
                mainHandler.post { onDone(Result.failure(e)) }
            }
        }
    }

    fun sendFolderTree(targetIp: String, treeUri: Uri, onDone: (Result<Int>) -> Unit = {}) {
        val ctx = appContext ?: return
        scope.launch(Dispatchers.IO) {
            cancelTransferFlag = false
            try {
                val (folderName, items) = OutgoingUriResolver.resolveFolderTree(ctx, treeUri)
                if (items.isEmpty()) {
                    throw IOException("Выбранная папка пуста")
                }
                val totalFolderBytes = items.sumOf { if (it.knownSize > 0L) it.knownSize else 0L }
                var sentFolderBytes = 0L
                val startMs = System.currentTimeMillis()
                var sentCount = 0

                for (item in items) {
                    if (cancelTransferFlag) throw IOException("Отправка отменена пользователем")
                    val bytes = sendSingleItem(ctx, targetIp, item, reportIndividualProgress = false)
                    sentFolderBytes += bytes
                    sentCount++
                    val elapsedSec = ((System.currentTimeMillis() - startMs).coerceAtLeast(50L)) / 1000.0
                    val speed = (sentFolderBytes / elapsedSec).toLong()
                    val pct = if (totalFolderBytes > 0L) {
                        ((sentFolderBytes * 100L) / totalFolderBytes).toInt().coerceIn(0, 100)
                    } else {
                        ((sentCount * 100) / items.size).coerceIn(0, 100)
                    }
                    updateTransferProgress(
                        isSending = true,
                        title = "Отправка папки «$folderName» ($sentCount/${items.size})",
                        percent = pct,
                        speed = speed
                    )
                }

                appendLog("Папка «$folderName» ($sentCount файлов) отправлена на $targetIp")
                clearTransferProgressDelayed()
                mainHandler.post { onDone(Result.success(sentCount)) }
            } catch (e: Exception) {
                clearTransferProgress()
                appendLog("Ошибка отправки папки: ${e.message}")
                mainHandler.post { onDone(Result.failure(e)) }
            }
        }
    }

    @Throws(IOException::class)
    private fun sendSingleItem(
        ctx: Context,
        targetIp: String,
        item: OutgoingUriResolver.OutgoingItem,
        reportIndividualProgress: Boolean
    ): Long {
        OutgoingUriResolver.openPreparedStream(ctx, item).use { prepared ->
            val fileSize = prepared.exactSize
            val header = TransferProtocol.createTransferHeader(item.headerFilename, fileSize)
            val socket = Socket()
            activeTransferSocket = socket
            try {
                socket.soTimeout = 60_000
                socket.connect(InetSocketAddress(targetIp, FILE_PORT), 8_000)

                val out = socket.getOutputStream()
                out.write(header)

                val buffer = ByteArray(64 * 1024)
                var sentBytes = 0L
                var lastBytes = 0L
                var lastTimeMs = System.currentTimeMillis()
                var currentSpeed = 0L

                if (reportIndividualProgress) {
                    updateTransferProgress(
                        isSending = true,
                        title = "Отправка: ${item.headerFilename}",
                        percent = if (fileSize == 0L) 100 else 0,
                        speed = 0L
                    )
                }

                while (sentBytes < fileSize) {
                    if (cancelTransferFlag) {
                        throw IOException("Отправка отменена пользователем")
                    }
                    val toRead = minOf(buffer.size.toLong(), fileSize - sentBytes).toInt()
                    val n = prepared.inputStream.read(buffer, 0, toRead)
                    if (n < 0) {
                        throw IOException("Прочитано $sentBytes из $fileSize байт")
                    }
                    if (n == 0) continue

                    out.write(buffer, 0, n)
                    sentBytes += n

                    if (reportIndividualProgress) {
                        val now = System.currentTimeMillis()
                        val dtMs = now - lastTimeMs
                        if (dtMs >= 200L || sentBytes == fileSize) {
                            if (dtMs > 0L) {
                                currentSpeed = ((sentBytes - lastBytes) * 1000L) / dtMs
                            }
                            lastBytes = sentBytes
                            lastTimeMs = now
                            val pct = if (fileSize == 0L) 100 else ((sentBytes * 100L) / fileSize).toInt().coerceIn(0, 100)
                            updateTransferProgress(
                                isSending = true,
                                title = "Отправка: ${item.headerFilename}",
                                percent = pct,
                                speed = currentSpeed
                            )
                        }
                    }
                }

                out.flush()
                socket.shutdownOutput()

                // Ждём подтверждения сохранения от получателя (пустой EOF = успех, "LS1 ERROR" = сбой)
                val respBuf = ByteArray(64)
                val respLen = try {
                    socket.getInputStream().read(respBuf)
                } catch (_: EOFException) {
                    -1
                }
                if (respLen > 0) {
                    val respStr = String(respBuf, 0, respLen, Charsets.UTF_8)
                    if (respStr.startsWith("LS1 ERROR")) {
                        throw IOException("Получатель не смог сохранить файл")
                    }
                }

                filesSentCounter.incrementAndGet()
                totalBytesSentCounter.addAndGet(fileSize)
                notifyStateChanged()
                return fileSize
            } finally {
                activeTransferSocket = null
                try { socket.close() } catch (_: Exception) {}
            }
        }
    }

    private fun startFileServer() {
        fileServerJob?.cancel()
        fileServerJob = scope.launch(Dispatchers.IO) {
            val srv = try {
                ServerSocket().apply {
                    reuseAddress = true
                    bind(InetSocketAddress("0.0.0.0", FILE_PORT))
                }
            } catch (e: Exception) {
                appendLog("Ошибка TCP-сервера приёма файлов ($FILE_PORT): ${e.message}")
                return@launch
            }
            fileServerSocket = srv

            while (isActive && !srv.isClosed) {
                val client = try {
                    srv.accept()
                } catch (_: Exception) {
                    if (!srv.isClosed) continue else break
                }
                launch(Dispatchers.IO) {
                    handleIncomingFileConnection(client)
                }
            }
        }
    }

    private fun handleIncomingFileConnection(socket: Socket) {
        val ctx = appContext ?: run {
            try { socket.close() } catch (_: Exception) {}
            return
        }
        val senderIp = TransferProtocol.normalizeRemoteAddress(socket.inetAddress?.hostAddress) ?: "unknown"
        if (senderIp != "unknown" && !NetworkUtils.isOwnAddress(senderIp)) {
            peerLastSeen[senderIp] = System.currentTimeMillis()
            ensurePeerClient(senderIp, null)
        }

        cancelTransferFlag = false
        activeTransferSocket = socket
        var incomingName = ""
        try {
            socket.soTimeout = 60_000
            val dataIn = DataInputStream(BufferedInputStream(socket.getInputStream(), 64 * 1024))
            val header = TransferProtocol.readTransferHeader(dataIn)
            incomingName = header.filename

            updateTransferProgress(
                isSending = false,
                title = "Приём: ${header.filename}",
                percent = if (header.fileSize == 0L) 100 else 0,
                speed = 0L
            )

            val saved = ReceivedFileStore.receiveStreamToDownloads(
                context = ctx,
                rawFilename = header.filename,
                expectedSize = header.fileSize,
                senderIp = senderIp,
                input = dataIn,
                isCancelled = { cancelTransferFlag },
                onProgress = { received, speed ->
                    val pct = if (header.fileSize == 0L) {
                        100
                    } else {
                        ((received * 100L) / header.fileSize).toInt().coerceIn(0, 100)
                    }
                    updateTransferProgress(
                        isSending = false,
                        title = "Приём: ${header.filename}",
                        percent = pct,
                        speed = speed
                    )
                }
            )

            receivedFiles.add(0, saved)
            while (receivedFiles.size > 50) {
                receivedFiles.removeAt(receivedFiles.size - 1)
            }
            filesReceivedCounter.incrementAndGet()
            appendLog("Получен файл «${saved.filename}» (${TransferProtocol.formatBytes(saved.size)})")
            clearTransferProgressDelayed()
            notifyStateChanged()
            mainHandler.post {
                for (l in listeners) {
                    l.onFileReceivedEvent(saved)
                }
            }
        } catch (e: Exception) {
            clearTransferProgress()
            val label = if (incomingName.isNotEmpty()) " «$incomingName»" else ""
            appendLog("Ошибка приёма$label: ${e.message}")
            try {
                socket.getOutputStream().write("LS1 ERROR\n".toByteArray(Charsets.UTF_8))
                socket.getOutputStream().flush()
            } catch (_: Exception) {
            }
        } finally {
            if (activeTransferSocket === socket) {
                activeTransferSocket = null
            }
            try { socket.close() } catch (_: Exception) {}
        }
    }

    private fun startSignalServer() {
        signalServer?.stop()
        val server = SignalServer(
            port = SIGNAL_PORT,
            scope = scope,
            localNameProvider = { localName },
            localIpProvider = { getLocalIp() },
            onPeerSeen = { ip, maybeName ->
                if (!NetworkUtils.isOwnAddress(ip)) {
                    peerLastSeen[ip] = System.currentTimeMillis()
                    ensurePeerClient(ip, maybeName)
                    if (!maybeName.isNullOrBlank()) {
                        upsertPeerName(ip, maybeName)
                    }
                }
            },
            onChatMessage = { sourceIp, senderName, text, timestamp ->
                recordChatEntry(sourceIp, senderName, text, isOutgoing = false, timestamp = timestamp)
                appendLog("Чат от $senderName ($sourceIp): $text")
                mainHandler.post {
                    for (l in listeners) {
                        l.onIncomingChatNotification(sourceIp, senderName, text)
                    }
                }
            },
            onError = { msg -> appendLog(msg) }
        )
        signalServer = server
        server.start()
    }

    private fun startDiscoveryServer() {
        discoveryListenJob?.cancel()
        announceJob?.cancel()

        discoveryListenJob = scope.launch(Dispatchers.IO) {
            val sock = try {
                DatagramSocket(null).apply {
                    reuseAddress = true
                    broadcast = true
                    bind(InetSocketAddress("0.0.0.0", DISCOVERY_PORT))
                }
            } catch (e: Exception) {
                appendLog("Ошибка UDP-обнаружения ($DISCOVERY_PORT): ${e.message}")
                return@launch
            }
            discoverySocket = sock

            scanNetwork()

            val buf = ByteArray(2048)
            while (isActive && !sock.isClosed) {
                val packet = DatagramPacket(buf, buf.size)
                try {
                    sock.receive(packet)
                } catch (_: Exception) {
                    if (!sock.isClosed) continue else break
                }

                val peerIp = TransferProtocol.normalizeRemoteAddress(packet.address?.hostAddress) ?: continue
                if (NetworkUtils.isOwnAddress(peerIp)) continue

                val json = try {
                    JSONObject(String(packet.data, packet.offset, packet.length, Charsets.UTF_8))
                } catch (_: Exception) {
                    continue
                }

                val type = json.optString("type", "")
                if (type != "hello" && type != "hello-reply") continue
                if (json.optString("instanceId", "") == instanceId) continue

                val peerName = TransferProtocol.cleanText(
                    json.optString("name", ""),
                    "Device-${peerIp.substringAfterLast('.')}",
                    80
                )
                peerLastSeen[peerIp] = System.currentTimeMillis()
                ensurePeerClient(peerIp, peerName)

                if (type == "hello") {
                    sendDiscoveryPacket("hello-reply", peerIp, DISCOVERY_PORT)
                }
            }
        }

        announceJob = scope.launch(Dispatchers.IO) {
            while (isActive) {
                delay(ANNOUNCE_INTERVAL_MS)
                for (bcast in NetworkUtils.getBroadcastAddresses()) {
                    sendDiscoveryPacket("hello", bcast, DISCOVERY_PORT)
                }
            }
        }
    }

    private fun sendDiscoveryPacket(type: String, targetIp: String, port: Int) {
        val sock = discoverySocket ?: return
        if (sock.isClosed) return
        try {
            val payload = JSONObject()
                .put("type", type)
                .put("instanceId", instanceId)
                .put("ip", getLocalIp())
                .put("name", localName)
                .toString()
                .toByteArray(Charsets.UTF_8)
            val addr = InetAddress.getByName(targetIp)
            sock.send(DatagramPacket(payload, payload.size, addr, port))
        } catch (_: Exception) {
        }
    }

    private fun ensurePeerClient(ip: String, initialName: String?) {
        if (NetworkUtils.isOwnAddress(ip)) return
        val fallbackName = TransferProtocol.cleanText(initialName, "Device-${ip.substringAfterLast('.')}", 80)

        if (!peers.containsKey(ip) && !initialName.isNullOrBlank()) {
            peers[ip] = PeerDevice(ip = ip, name = fallbackName)
            appendLog("Найдено устройство: $fallbackName ($ip)")
            notifyStateChanged()
        }

        peerClients.computeIfAbsent(ip) {
            PeerSignalClient(
                peerIp = ip,
                port = SIGNAL_PORT,
                okHttpClient = httpClient,
                scope = scope,
                onStatusName = { resolvedName ->
                    peerLastSeen[ip] = System.currentTimeMillis()
                    val wasNew = !peers.containsKey(ip)
                    upsertPeerName(ip, resolvedName)
                    if (wasNew) {
                        appendLog("Подключено устройство: $resolvedName ($ip)")
                    }
                },
                onPingRtt = { rttMs ->
                    peerLastSeen[ip] = System.currentTimeMillis()
                    val existing = peers[ip]
                    if (existing != null) {
                        peers[ip] = existing.copy(pingMs = rttMs)
                        notifyStateChanged()
                    }
                },
                onDisconnected = {
                    // Оставляем повторное подключение до истечения PEER_TIMEOUT_MS
                }
            ).also { client ->
                client.connect()
            }
        }
    }

    private fun upsertPeerName(ip: String, name: String) {
        val safeName = TransferProtocol.cleanText(name, "Device-${ip.substringAfterLast('.')}", 80)
        val existing = peers[ip]
        peers[ip] = if (existing != null) {
            existing.copy(name = safeName)
        } else {
            PeerDevice(ip = ip, name = safeName)
        }
        notifyStateChanged()
    }

    private fun startPeerReaper() {
        reaperJob?.cancel()
        reaperJob = scope.launch(Dispatchers.IO) {
            while (isActive) {
                delay(5_000L)
                val now = System.currentTimeMillis()
                for ((ip, lastSeen) in peerLastSeen.entries) {
                    if (now - lastSeen > PEER_TIMEOUT_MS) {
                        peerLastSeen.remove(ip)
                        peerClients.remove(ip)?.close()
                        val removed = peers.remove(ip)
                        if (removed != null) {
                            appendLog("Устройство отключилось: ${removed.name} ($ip)")
                            notifyStateChanged()
                        }
                    }
                }
            }
        }
    }

    private fun recordChatEntry(
        peerIp: String,
        sender: String,
        text: String,
        isOutgoing: Boolean,
        timestamp: Long
    ) {
        val list = chatHistories.computeIfAbsent(peerIp) { mutableListOf() }
        synchronized(list) {
            list.add(ChatEntry(sender = sender, text = text, isOutgoing = isOutgoing, timestamp = timestamp))
            while (list.size > 200) {
                list.removeAt(0)
            }
        }
        if (!isOutgoing && activeChatPeerIp != peerIp) {
            val existing = peers[peerIp]
            if (existing != null) {
                peers[peerIp] = existing.copy(unreadCount = existing.unreadCount + 1)
            }
        }
        notifyStateChanged()
        mainHandler.post {
            for (l in listeners) {
                l.onChatUpdated(peerIp)
            }
        }
    }

    private fun updateTransferProgress(isSending: Boolean, title: String, percent: Int, speed: Long) {
        transferState = TransferProgressState(
            active = true,
            isSending = isSending,
            title = title,
            progressPercent = percent.coerceIn(0, 100),
            speedBytesPerSec = speed.coerceAtLeast(0L)
        )
        notifyStateChanged()
    }

    private fun clearTransferProgress() {
        transferState = TransferProgressState(
            active = false,
            isSending = true,
            title = "",
            progressPercent = 0,
            speedBytesPerSec = 0L
        )
        notifyStateChanged()
    }

    private fun clearTransferProgressDelayed() {
        scope.launch {
            delay(1_800L)
            if (activeTransferSocket == null) {
                clearTransferProgress()
            }
        }
    }

    fun appendLog(message: String) {
        val time = SimpleDateFormat("HH:mm:ss", Locale.getDefault()).format(Date())
        logLines.add("[$time] $message")
        while (logLines.size > 100) {
            logLines.removeAt(0)
        }
        notifyStateChanged()
    }

    private fun notifyStateChanged() {
        mainHandler.post {
            for (l in listeners) {
                l.onStateChanged()
            }
        }
    }

    private fun acquireMulticastLock(context: Context) {
        try {
            val wm = context.applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager ?: return
            val lock = wm.createMulticastLock("LocalSenderMulticastLock").apply {
                setReferenceCounted(false)
                acquire()
            }
            multicastLock = lock
        } catch (_: Exception) {
        }
    }

    private fun releaseMulticastLock() {
        try {
            multicastLock?.let {
                if (it.isHeld) it.release()
            }
        } catch (_: Exception) {
        }
        multicastLock = null
    }
}
