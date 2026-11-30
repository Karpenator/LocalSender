package com.karpenator.localsender.ui

import android.Manifest
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.graphics.drawable.ColorDrawable
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.view.Gravity
import android.view.LayoutInflater
import android.view.View
import android.view.inputmethod.EditorInfo
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.appcompat.widget.AppCompatButton
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import androidx.core.content.IntentCompat
import com.karpenator.localsender.R
import com.karpenator.localsender.network.LocalSenderEngine
import com.karpenator.localsender.protocol.TransferProtocol
import com.karpenator.localsender.service.TransferForegroundService
import com.karpenator.localsender.storage.ReceivedFileStore
import com.karpenator.localsender.update.AppUpdater
import java.io.File

class MainActivity : AppCompatActivity(), LocalSenderEngine.Listener {

    private lateinit var appVersionText: TextView
    private lateinit var localDeviceSubtitle: TextView
    private lateinit var sharedBanner: LinearLayout
    private lateinit var sharedBannerText: TextView
    private lateinit var activeTransferCard: LinearLayout
    private lateinit var transferTitleText: TextView
    private lateinit var transferProgressBar: ProgressBar
    private lateinit var transferPercentText: TextView
    private lateinit var transferSpeedText: TextView
    private lateinit var statDevicesValue: TextView
    private lateinit var statSentValue: TextView
    private lateinit var statReceivedValue: TextView
    private lateinit var emptyDevicesText: TextView
    private lateinit var devicesContainer: LinearLayout
    private lateinit var emptyReceivedText: TextView
    private lateinit var receivedContainer: LinearLayout
    private lateinit var logTextView: TextView

    private var pendingTargetIp: String? = null
    private val queuedSharedUris = mutableListOf<Uri>()

    private var activeChatDialog: AlertDialog? = null
    private var activeChatPeerIp: String? = null
    private var activeChatMessagesList: LinearLayout? = null
    private var activeChatScrollView: ScrollView? = null
    private var activeUpdateDialog: AlertDialog? = null
    private var pendingInstallApkFile: File? = null

    private val unknownSourcesLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) {
        val apk = pendingInstallApkFile
        if (apk != null && apk.exists() && AppUpdater.canInstallPackages(this)) {
            pendingInstallApkFile = null
            launchApkInstaller(apk)
        }
    }

    private val pickFilesLauncher = registerForActivityResult(
        ActivityResultContracts.OpenMultipleDocuments()
    ) { uris: List<Uri> ->
        val targetIp = pendingTargetIp ?: return@registerForActivityResult
        if (uris.isEmpty()) return@registerForActivityResult
        sendUrisToPeer(targetIp, uris)
    }

    private val pickFolderLauncher = registerForActivityResult(
        ActivityResultContracts.OpenDocumentTree()
    ) { treeUri: Uri? ->
        val targetIp = pendingTargetIp ?: return@registerForActivityResult
        if (treeUri == null) return@registerForActivityResult
        LocalSenderEngine.sendFolderTree(targetIp, treeUri) { result ->
            result.onSuccess { count ->
                Toast.makeText(this, "Папка отправлена ($count файлов)", Toast.LENGTH_SHORT).show()
            }.onFailure { err ->
                Toast.makeText(this, "Ошибка: ${err.message}", Toast.LENGTH_LONG).show()
            }
        }
    }

    private val permissionsLauncher = registerForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions()
    ) {
        TransferForegroundService.startServiceCompat(this)
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)

        bindViews()
        requestRuntimePermissionsIfNeeded()

        LocalSenderEngine.start(this)
        TransferForegroundService.startServiceCompat(this)

        handleIncomingShareIntent(intent)
        addOnNewIntentListener { newIntent ->
            handleIncomingShareIntent(newIntent)
        }

        renderAll()
    }

    override fun onStart() {
        super.onStart()
        LocalSenderEngine.addListener(this)
        if (!LocalSenderEngine.isRunning()) {
            LocalSenderEngine.start(this)
            TransferForegroundService.startServiceCompat(this)
        }
        renderAll()
    }

    override fun onStop() {
        LocalSenderEngine.removeListener(this)
        super.onStop()
    }

    override fun onDestroy() {
        activeChatDialog?.dismiss()
        activeUpdateDialog?.dismiss()
        LocalSenderEngine.setActiveChatPeer(null)
        super.onDestroy()
    }

    override fun onStateChanged() {
        renderAll()
    }

    override fun onChatUpdated(peerIp: String) {
        if (activeChatDialog?.isShowing == true && activeChatPeerIp == peerIp) {
            renderChatDialogMessages(peerIp)
        }
    }

    override fun onFileReceivedEvent(record: ReceivedFileStore.SavedFileRecord) {
        Toast.makeText(
            this,
            "Получен файл: ${record.filename}",
            Toast.LENGTH_SHORT
        ).show()
    }

    override fun onIncomingChatNotification(peerIp: String, senderName: String, text: String) {
        if (activeChatDialog?.isShowing != true || activeChatPeerIp != peerIp) {
            Toast.makeText(this, "$senderName: $text", Toast.LENGTH_SHORT).show()
        }
    }

    private fun bindViews() {
        appVersionText = findViewById(R.id.appVersionText)
        localDeviceSubtitle = findViewById(R.id.localDeviceSubtitle)
        sharedBanner = findViewById(R.id.sharedBanner)
        sharedBannerText = findViewById(R.id.sharedBannerText)
        activeTransferCard = findViewById(R.id.activeTransferCard)
        transferTitleText = findViewById(R.id.transferTitleText)
        transferProgressBar = findViewById(R.id.transferProgressBar)
        transferPercentText = findViewById(R.id.transferPercentText)
        transferSpeedText = findViewById(R.id.transferSpeedText)
        statDevicesValue = findViewById(R.id.statDevicesValue)
        statSentValue = findViewById(R.id.statSentValue)
        statReceivedValue = findViewById(R.id.statReceivedValue)
        emptyDevicesText = findViewById(R.id.emptyDevicesText)
        devicesContainer = findViewById(R.id.devicesContainer)
        emptyReceivedText = findViewById(R.id.emptyReceivedText)
        receivedContainer = findViewById(R.id.receivedContainer)
        logTextView = findViewById(R.id.logTextView)

        val localBuild = AppUpdater.getLocalBuildInfo()
        appVersionText.text = if (localBuild.shortCommit.isNotBlank()) {
            "v${localBuild.version} · ${localBuild.shortCommit}"
        } else {
            "v${localBuild.version}"
        }

        findViewById<AppCompatButton>(R.id.btnRefresh).setOnClickListener {
            LocalSenderEngine.appendLog("Сканирование локальной сети Wi-Fi…")
            LocalSenderEngine.scanNetwork()
            Toast.makeText(this, "Поиск устройств в сети…", Toast.LENGTH_SHORT).show()
        }

        findViewById<AppCompatButton>(R.id.btnConnectIp).setOnClickListener {
            showConnectByIpDialog()
        }

        findViewById<AppCompatButton>(R.id.btnSettings).setOnClickListener {
            showSettingsDialog()
        }

        findViewById<AppCompatButton>(R.id.btnCheckUpdate).setOnClickListener {
            showUpdateDialog()
        }

        findViewById<AppCompatButton>(R.id.btnClearShared).setOnClickListener {
            queuedSharedUris.clear()
            renderSharedBanner()
        }

        findViewById<AppCompatButton>(R.id.btnCancelTransfer).setOnClickListener {
            LocalSenderEngine.cancelActiveTransfer()
        }

        findViewById<TextView>(R.id.btnClearLogs).setOnClickListener {
            LocalSenderEngine.clearLogs()
        }
    }

    private fun renderAll() {
        val ip = LocalSenderEngine.getLocalIp()
        val name = LocalSenderEngine.getLocalName()
        localDeviceSubtitle.text = "$name · IP: $ip"

        val peers = LocalSenderEngine.getPeersSnapshot()
        statDevicesValue.text = (peers.size + 1).toString()
        statSentValue.text = LocalSenderEngine.getFilesSentCount().toString()
        statReceivedValue.text = LocalSenderEngine.getFilesReceivedCount().toString()

        renderSharedBanner()
        renderTransferProgress()
        renderDevices(peers)
        renderReceivedFiles(LocalSenderEngine.getReceivedFilesSnapshot())
        logTextView.text = LocalSenderEngine.getLogsText()
    }

    private fun renderSharedBanner() {
        if (queuedSharedUris.isEmpty()) {
            sharedBanner.visibility = View.GONE
        } else {
            sharedBanner.visibility = View.VISIBLE
            sharedBannerText.text =
                "Готово к отправке: ${queuedSharedUris.size} файл(ов). Нажмите «Отправить сюда» на устройстве ниже."
        }
    }

    private fun renderTransferProgress() {
        val state = LocalSenderEngine.transferState
        if (!state.active) {
            activeTransferCard.visibility = View.GONE
            return
        }
        activeTransferCard.visibility = View.VISIBLE
        transferTitleText.text = state.title
        transferProgressBar.progress = state.progressPercent
        transferPercentText.text = "${state.progressPercent}%"
        transferSpeedText.text = TransferProtocol.formatSpeed(state.speedBytesPerSec)
    }

    private fun renderDevices(peers: List<LocalSenderEngine.PeerDevice>) {
        devicesContainer.removeAllViews()
        if (peers.isEmpty()) {
            emptyDevicesText.visibility = View.VISIBLE
            return
        }
        emptyDevicesText.visibility = View.GONE

        val inflater = LayoutInflater.from(this)
        val hasSharedQueue = queuedSharedUris.isNotEmpty()

        for (peer in peers) {
            val card = inflater.inflate(R.layout.item_device, devicesContainer, false)
            card.findViewById<TextView>(R.id.deviceInitial).text =
                peer.name.firstOrNull()?.uppercaseChar()?.toString() ?: "?"
            card.findViewById<TextView>(R.id.deviceName).text = peer.name

            val pingStr = if (peer.pingMs != null) "${peer.pingMs} мс" else "в сети"
            card.findViewById<TextView>(R.id.deviceIpAndPing).text = "${peer.ip} · $pingStr"

            val btnFiles = card.findViewById<AppCompatButton>(R.id.btnSendFiles)
            val btnFolder = card.findViewById<AppCompatButton>(R.id.btnSendFolder)
            val btnChat = card.findViewById<AppCompatButton>(R.id.btnOpenChat)

            btnFiles.text = if (hasSharedQueue) "Отправить сюда (${queuedSharedUris.size})" else getString(R.string.btn_send_files)
            btnChat.text = if (peer.unreadCount > 0) "Чат (${peer.unreadCount})" else getString(R.string.btn_chat)

            btnFiles.setOnClickListener {
                if (queuedSharedUris.isNotEmpty()) {
                    val toSend = queuedSharedUris.toList()
                    queuedSharedUris.clear()
                    renderSharedBanner()
                    sendUrisToPeer(peer.ip, toSend)
                } else {
                    pendingTargetIp = peer.ip
                    pickFilesLauncher.launch(arrayOf("*/*"))
                }
            }

            btnFolder.setOnClickListener {
                pendingTargetIp = peer.ip
                pickFolderLauncher.launch(null)
            }

            btnChat.setOnClickListener {
                showChatDialog(peer)
            }

            devicesContainer.addView(card)
        }
    }

    private fun renderReceivedFiles(files: List<ReceivedFileStore.SavedFileRecord>) {
        receivedContainer.removeAllViews()
        if (files.isEmpty()) {
            emptyReceivedText.visibility = View.VISIBLE
            return
        }
        emptyReceivedText.visibility = View.GONE

        val inflater = LayoutInflater.from(this)
        for (item in files.take(15)) {
            val row = inflater.inflate(R.layout.item_received_file, receivedContainer, false)
            row.findViewById<TextView>(R.id.receivedFileName).text = item.filename
            row.findViewById<TextView>(R.id.receivedFileMeta).text =
                "${TransferProtocol.formatBytes(item.size)} · от ${item.senderIp}"

            row.findViewById<AppCompatButton>(R.id.btnOpenReceivedFile).setOnClickListener {
                try {
                    startActivity(ReceivedFileStore.openFileIntent(this, item))
                } catch (_: ActivityNotFoundException) {
                    Toast.makeText(
                        this,
                        "Файл сохранён в ${item.displayLocation}",
                        Toast.LENGTH_LONG
                    ).show()
                } catch (e: Exception) {
                    Toast.makeText(
                        this,
                        "Не удалось открыть файл: ${e.message}",
                        Toast.LENGTH_SHORT
                    ).show()
                }
            }

            receivedContainer.addView(row)
        }
    }

    private fun sendUrisToPeer(targetIp: String, uris: List<Uri>) {
        LocalSenderEngine.sendDocumentUris(targetIp, uris) { result ->
            result.onSuccess { count ->
                Toast.makeText(this, "Отправлено файлов: $count", Toast.LENGTH_SHORT).show()
            }.onFailure { err ->
                Toast.makeText(this, "Ошибка отправки: ${err.message}", Toast.LENGTH_LONG).show()
            }
        }
    }

    private fun handleIncomingShareIntent(incoming: Intent?) {
        if (incoming == null) return
        val action = incoming.action ?: return
        val extracted = mutableListOf<Uri>()

        if (action == Intent.ACTION_SEND) {
            val streamUri = IntentCompat.getParcelableExtra(incoming, Intent.EXTRA_STREAM, Uri::class.java)
            if (streamUri != null) {
                extracted.add(streamUri)
            } else {
                val sharedText = incoming.getStringExtra(Intent.EXTRA_TEXT)
                if (!sharedText.isNullOrBlank()) {
                    createSharedTextUri(sharedText)?.let { extracted.add(it) }
                }
            }
        } else if (action == Intent.ACTION_SEND_MULTIPLE) {
            val list = IntentCompat.getParcelableArrayListExtra(incoming, Intent.EXTRA_STREAM, Uri::class.java)
            if (!list.isNullOrEmpty()) {
                extracted.addAll(list)
            }
        }

        if (extracted.isNotEmpty()) {
            queuedSharedUris.clear()
            queuedSharedUris.addAll(extracted)
            incoming.action = Intent.ACTION_MAIN
            LocalSenderEngine.scanNetwork()
            renderAll()
        }
    }

    private fun createSharedTextUri(text: String): Uri? {
        return try {
            val noteFile = File(cacheDir, "shared-text-${System.currentTimeMillis()}.txt")
            noteFile.writeText(text, Charsets.UTF_8)
            FileProvider.getUriForFile(this, "$packageName.fileprovider", noteFile)
        } catch (_: Exception) {
            null
        }
    }

    private fun showChatDialog(peer: LocalSenderEngine.PeerDevice) {
        activeChatDialog?.dismiss()
        val view = LayoutInflater.from(this).inflate(R.layout.dialog_chat, null)
        view.findViewById<TextView>(R.id.chatDialogTitle).text = "Чат с ${peer.name} (${peer.ip})"
        val messagesList = view.findViewById<LinearLayout>(R.id.chatMessagesList)
        val scrollView = view.findViewById<ScrollView>(R.id.chatScrollView)
        val input = view.findViewById<EditText>(R.id.chatMessageInput)

        val dialog = AlertDialog.Builder(this)
            .setView(view)
            .create()
        dialog.window?.setBackgroundDrawable(ColorDrawable(Color.TRANSPARENT))

        activeChatDialog = dialog
        activeChatPeerIp = peer.ip
        activeChatMessagesList = messagesList
        activeChatScrollView = scrollView
        LocalSenderEngine.setActiveChatPeer(peer.ip)

        renderChatDialogMessages(peer.ip)

        val doSend = {
            val text = input.text?.toString()?.trim().orEmpty()
            if (text.isNotEmpty()) {
                val sent = LocalSenderEngine.sendChat(peer.ip, text)
                if (sent) {
                    input.setText("")
                } else {
                    Toast.makeText(
                        this,
                        "Соединение с чатом ещё устанавливается, попробуйте через пару секунд",
                        Toast.LENGTH_SHORT
                    ).show()
                    LocalSenderEngine.connectByManualIp(peer.ip)
                }
            }
        }

        view.findViewById<AppCompatButton>(R.id.btnSendChatDialog).setOnClickListener {
            doSend()
        }
        input.setOnEditorActionListener { _, actionId, _ ->
            if (actionId == EditorInfo.IME_ACTION_SEND) {
                doSend()
                true
            } else {
                false
            }
        }
        view.findViewById<AppCompatButton>(R.id.btnCloseChatDialog).setOnClickListener {
            dialog.dismiss()
        }
        dialog.setOnDismissListener {
            if (activeChatPeerIp == peer.ip) {
                activeChatPeerIp = null
                activeChatMessagesList = null
                activeChatScrollView = null
                LocalSenderEngine.setActiveChatPeer(null)
            }
        }

        dialog.show()
    }

    private fun renderChatDialogMessages(peerIp: String) {
        val container = activeChatMessagesList ?: return
        val scroll = activeChatScrollView ?: return
        container.removeAllViews()

        val density = resources.displayMetrics.density
        val padH = (12 * density).toInt()
        val padV = (8 * density).toInt()
        val marginB = (8 * density).toInt()

        val history = LocalSenderEngine.getChatHistory(peerIp)
        for (msg in history) {
            val bubble = LinearLayout(this).apply {
                orientation = LinearLayout.VERTICAL
                setPadding(padH, padV, padH, padV)
                setBackgroundResource(
                    if (msg.isOutgoing) R.drawable.bg_chat_outgoing else R.drawable.bg_chat_incoming
                )
                layoutParams = LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.WRAP_CONTENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT
                ).apply {
                    gravity = if (msg.isOutgoing) Gravity.END else Gravity.START
                    bottomMargin = marginB
                }
            }

            val senderTv = TextView(this).apply {
                text = msg.sender
                textSize = 10f
                setTextColor(Color.parseColor("#CCFFFFFF"))
            }
            val bodyTv = TextView(this).apply {
                text = msg.text
                textSize = 14f
                setTextColor(Color.WHITE)
            }
            bubble.addView(senderTv)
            bubble.addView(bodyTv)
            container.addView(bubble)
        }

        scroll.post {
            scroll.fullScroll(View.FOCUS_DOWN)
        }
    }

    private fun showSettingsDialog() {
        val view = LayoutInflater.from(this).inflate(R.layout.dialog_settings, null)
        val nameInput = view.findViewById<EditText>(R.id.settingsNameInput)
        nameInput.setText(LocalSenderEngine.getLocalName())

        val dialog = AlertDialog.Builder(this)
            .setView(view)
            .create()
        dialog.window?.setBackgroundDrawable(ColorDrawable(Color.TRANSPARENT))

        view.findViewById<AppCompatButton>(R.id.btnCancelSettingsDialog).setOnClickListener {
            dialog.dismiss()
        }
        view.findViewById<AppCompatButton>(R.id.btnSaveSettingsDialog).setOnClickListener {
            val newName = nameInput.text?.toString().orEmpty()
            LocalSenderEngine.updateLocalName(this, newName)
            dialog.dismiss()
            Toast.makeText(this, "Настройки сохранены", Toast.LENGTH_SHORT).show()
        }

        dialog.show()
    }

    private fun showUpdateDialog() {
        activeUpdateDialog?.dismiss()
        val view = LayoutInflater.from(this).inflate(R.layout.dialog_update, null)
        val currentVersionTv = view.findViewById<TextView>(R.id.updateCurrentVersionTv)
        val headlineTv = view.findViewById<TextView>(R.id.updateStatusHeadlineTv)
        val detailsTv = view.findViewById<TextView>(R.id.updateStatusDetailsTv)
        val notesScroll = view.findViewById<ScrollView>(R.id.updateNotesScroll)
        val notesTv = view.findViewById<TextView>(R.id.updateNotesTv)
        val progressContainer = view.findViewById<LinearLayout>(R.id.updateProgressContainer)
        val progressBar = view.findViewById<ProgressBar>(R.id.updateDownloadProgressBar)
        val progressMetaTv = view.findViewById<TextView>(R.id.updateProgressMetaTv)
        val btnReleaseBrowser = view.findViewById<AppCompatButton>(R.id.btnOpenReleaseBrowser)
        val btnCloseOrCancel = view.findViewById<AppCompatButton>(R.id.btnCloseOrCancelUpdate)
        val btnAction = view.findViewById<AppCompatButton>(R.id.btnDownloadInstallUpdate)

        val localBuild = AppUpdater.getLocalBuildInfo()
        currentVersionTv.text = "Текущая версия: ${localBuild.displayLabel()}"

        val dialog = AlertDialog.Builder(this)
            .setView(view)
            .create()
        dialog.window?.setBackgroundDrawable(ColorDrawable(Color.TRANSPARENT))
        activeUpdateDialog = dialog

        var currentReleaseUrl = AppUpdater.RELEASE_PAGE_URL
        var latestRemote: AppUpdater.RemoteReleaseInfo? = null
        var isDownloading = false
        var actionMode = "none"

        fun runCheck() {
            headlineTv.setTextColor(ContextCompat.getColor(this, R.color.text_primary))
            headlineTv.text = "Проверка обновлений на GitHub Releases…"
            detailsTv.text = "Запрашиваем данные о последнем релизе…"
            notesScroll.visibility = View.GONE
            progressContainer.visibility = View.GONE
            btnAction.visibility = View.GONE
            actionMode = "none"

            LocalSenderEngine.appendLog("Проверка обновления приложения на GitHub…")

            AppUpdater.checkForUpdate(this) { result ->
                if (isFinishing || isDestroyed || !dialog.isShowing) return@checkForUpdate

                result.onSuccess { check ->
                    val remote = check.remote
                    latestRemote = remote
                    currentReleaseUrl = remote.htmlUrl

                    if (remote.notes.isNotBlank()) {
                        notesTv.text = remote.notes
                        notesScroll.visibility = View.VISIBLE
                    }

                    val apk = remote.apkAsset
                    val apkInfo = if (apk != null) {
                        val sizePart = if (apk.size > 0L) " (${TransferProtocol.formatBytes(apk.size)})" else ""
                        "Файл: ${apk.name}$sizePart"
                    } else {
                        "Файл .apk в релизе не найден"
                    }

                    if (check.updateAvailable) {
                        headlineTv.setTextColor(ContextCompat.getColor(this, R.color.accent_light))
                        headlineTv.text = "Доступно обновление: ${remote.displayLabel()}"
                        detailsTv.text = "${remote.title}\n$apkInfo"
                        if (apk != null) {
                            btnAction.text = "Скачать и установить"
                            btnAction.visibility = View.VISIBLE
                            actionMode = "install"
                        }
                        LocalSenderEngine.appendLog("Найдено обновление: ${remote.displayLabel()}")
                    } else {
                        headlineTv.setTextColor(ContextCompat.getColor(this, R.color.success))
                        headlineTv.text = "У вас установлена актуальная версия"
                        detailsTv.text = "Последний релиз на GitHub: ${remote.displayLabel()}\n$apkInfo"
                        // Актуальная версия: кнопка скачивания/установки не показывается.
                        // Переустановить вручную можно через «Открыть страницу релизов».
                        btnAction.visibility = View.GONE
                        actionMode = "none"
                        LocalSenderEngine.appendLog("Установлена актуальная версия (${remote.displayLabel()})")
                    }
                }.onFailure { err ->
                    headlineTv.setTextColor(ContextCompat.getColor(this, R.color.warning))
                    headlineTv.text = "Не удалось проверить обновление"
                    detailsTv.text = err.message ?: "Ошибка сети при обращении к GitHub"
                    btnAction.text = "Повторить"
                    btnAction.visibility = View.VISIBLE
                    actionMode = "retry"
                    LocalSenderEngine.appendLog("Ошибка проверки обновлений: ${err.message}")
                }
            }
        }

        btnReleaseBrowser.setOnClickListener {
            openReleaseInBrowser(currentReleaseUrl)
        }

        btnCloseOrCancel.setOnClickListener {
            if (isDownloading) {
                AppUpdater.cancelDownload()
            } else {
                dialog.dismiss()
            }
        }

        btnAction.setOnClickListener {
            if (isDownloading) return@setOnClickListener
            if (actionMode == "retry") {
                runCheck()
                return@setOnClickListener
            }
            if (actionMode != "install") return@setOnClickListener
            val targetRemote = latestRemote ?: return@setOnClickListener

            isDownloading = true
            dialog.setCancelable(false)
            btnAction.visibility = View.GONE
            btnCloseOrCancel.text = "Отмена"
            progressContainer.visibility = View.VISIBLE
            progressBar.progress = 0
            progressMetaTv.text = "Подключение к GitHub Releases…"
            headlineTv.setTextColor(ContextCompat.getColor(this, R.color.text_primary))
            headlineTv.text = "Скачивание APK обновления…"
            detailsTv.text = "После загрузки откроется системный установщик Android."

            AppUpdater.downloadApk(
                context = this,
                remote = targetRemote,
                onProgress = { prog ->
                    if (!dialog.isShowing) return@downloadApk
                    progressBar.progress = prog.percent
                    val dlStr = TransferProtocol.formatBytes(prog.downloadedBytes)
                    val totalStr = if (prog.totalBytes > 0L) " / ${TransferProtocol.formatBytes(prog.totalBytes)}" else ""
                    val spdStr = if (prog.speedBytesPerSec > 0L) " · ${TransferProtocol.formatSpeed(prog.speedBytesPerSec)}" else ""
                    progressMetaTv.text = "${prog.percent}% · $dlStr$totalStr$spdStr"
                },
                onComplete = { dlResult ->
                    isDownloading = false
                    dialog.setCancelable(true)
                    btnCloseOrCancel.text = "Закрыть"
                    if (isFinishing || isDestroyed) return@downloadApk

                    dlResult.onSuccess { apkFile ->
                        LocalSenderEngine.appendLog("APK обновления скачан (${TransferProtocol.formatBytes(apkFile.length())})")
                        if (dialog.isShowing) {
                            headlineTv.setTextColor(ContextCompat.getColor(this, R.color.success))
                            headlineTv.text = "Обновление скачано"
                            detailsTv.text = "Подтвердите установку в окне системы Android."
                            dialog.dismiss()
                        }
                        requestInstallOrLaunch(apkFile)
                    }.onFailure { err ->
                        LocalSenderEngine.appendLog("Ошибка скачивания обновления: ${err.message}")
                        if (dialog.isShowing) {
                            headlineTv.setTextColor(ContextCompat.getColor(this, R.color.warning))
                            headlineTv.text = "Загрузка прервана"
                            detailsTv.text = err.message ?: "Не удалось скачать обновление"
                            btnAction.text = "Повторить"
                            btnAction.visibility = View.VISIBLE
                            actionMode = "install"
                        }
                    }
                }
            )
        }

        dialog.setOnDismissListener {
            if (isDownloading) {
                AppUpdater.cancelDownload()
            }
            if (activeUpdateDialog === dialog) {
                activeUpdateDialog = null
            }
        }

        dialog.show()
        runCheck()
    }

    private fun requestInstallOrLaunch(apkFile: File) {
        if (AppUpdater.canInstallPackages(this)) {
            launchApkInstaller(apkFile)
        } else {
            pendingInstallApkFile = apkFile
            Toast.makeText(
                this,
                "Разрешите установку обновлений из этого источника",
                Toast.LENGTH_LONG
            ).show()
            try {
                unknownSourcesLauncher.launch(AppUpdater.buildUnknownSourcesSettingsIntent(this))
            } catch (e: Exception) {
                Toast.makeText(
                    this,
                    "Откройте настройки Android и разрешите установку неизвестных приложений",
                    Toast.LENGTH_LONG
                ).show()
            }
        }
    }

    private fun launchApkInstaller(apkFile: File) {
        val signatureCheck = AppUpdater.checkInstalledSignature(this, apkFile)
        if (signatureCheck == AppUpdater.SignatureCheck.MISMATCH) {
            LocalSenderEngine.appendLog(
                "Обновление отклонено: подпись APK не совпадает с подписью установленного приложения"
            )
            showSignatureMismatchDialog()
            return
        }
        try {
            startActivity(AppUpdater.buildInstallApkIntent(this, apkFile))
        } catch (e: Exception) {
            Toast.makeText(
                this,
                "Не удалось запустить установщик APK: ${e.message}",
                Toast.LENGTH_LONG
            ).show()
        }
    }

    /**
     * Android не позволяет обновить приложение, если новый APK подписан другим ключом
     * (системная ошибка «Приложение не установлено, так как оно конфликтует с другим пакетом»).
     * Объясняем причину и предлагаем безопасный путь: удалить старую версию и установить новую.
     */
    private fun showSignatureMismatchDialog() {
        AlertDialog.Builder(this)
            .setTitle("Несовместимая подпись обновления")
            .setMessage(
                "Android не может обновить приложение: скачанное обновление подписано другим ключом, " +
                    "чем установленная версия (например, на телефоне стоит локальная или debug-сборка).\n\n" +
                    "Чтобы обновиться:\n" +
                    "1. Скачайте APK со страницы релизов (кнопка ниже) в «Загрузки».\n" +
                    "2. Удалите текущий LocalSender.\n" +
                    "3. Установите скачанный APK из «Загрузок».\n\n" +
                    "Файлы в «Загрузки / LocalSender» не пострадают."
            )
            .setPositiveButton("Открыть страницу релизов") { _, _ ->
                openReleaseInBrowser(AppUpdater.RELEASE_PAGE_URL)
            }
            .setNeutralButton("Удалить приложение") { _, _ ->
                try {
                    startActivity(Intent(Intent.ACTION_DELETE, Uri.parse("package:$packageName")))
                } catch (e: Exception) {
                    Toast.makeText(this, "Не удалось открыть удаление приложения", Toast.LENGTH_LONG).show()
                }
            }
            .setNegativeButton("Отмена", null)
            .show()
    }

    private fun openReleaseInBrowser(url: String) {
        try {
            val safeUrl = if (url.startsWith("https://github.com/")) url else AppUpdater.RELEASE_PAGE_URL
            startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(safeUrl)))
        } catch (e: Exception) {
            Toast.makeText(this, "Не удалось открыть браузер", Toast.LENGTH_SHORT).show()
        }
    }

    private fun showConnectByIpDialog() {
        val view = LayoutInflater.from(this).inflate(R.layout.dialog_connect_ip, null)
        val ipInput = view.findViewById<EditText>(R.id.manualIpEditText)

        // Подсказываем префикс текущей Wi-Fi подсети (например "192.168.1.")
        val currentIp = LocalSenderEngine.getLocalIp()
        val parts = currentIp.split('.')
        if (parts.size == 4 && currentIp != "127.0.0.1") {
            val prefix = "${parts[0]}.${parts[1]}.${parts[2]}."
            ipInput.setText(prefix)
            ipInput.setSelection(prefix.length)
        }

        val dialog = AlertDialog.Builder(this)
            .setView(view)
            .create()
        dialog.window?.setBackgroundDrawable(ColorDrawable(Color.TRANSPARENT))

        val submit = {
            val raw = ipInput.text?.toString().orEmpty()
            LocalSenderEngine.connectByManualIp(raw)
                .onSuccess { ip ->
                    dialog.dismiss()
                    Toast.makeText(this, "Запрос подключения отправлен на $ip", Toast.LENGTH_SHORT).show()
                }
                .onFailure { err ->
                    Toast.makeText(this, err.message ?: "Некорректный IP", Toast.LENGTH_SHORT).show()
                }
        }

        view.findViewById<AppCompatButton>(R.id.btnCancelIpDialog).setOnClickListener {
            dialog.dismiss()
        }
        view.findViewById<AppCompatButton>(R.id.btnConfirmIpDialog).setOnClickListener {
            submit()
        }
        ipInput.setOnEditorActionListener { _, actionId, _ ->
            if (actionId == EditorInfo.IME_ACTION_DONE) {
                submit()
                true
            } else {
                false
            }
        }

        dialog.show()
    }

    private fun requestRuntimePermissionsIfNeeded() {
        val needed = mutableListOf<String>()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            if (ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS)
                != PackageManager.PERMISSION_GRANTED
            ) {
                needed.add(Manifest.permission.POST_NOTIFICATIONS)
            }
        }
        if (Build.VERSION.SDK_INT <= Build.VERSION_CODES.P) {
            if (ContextCompat.checkSelfPermission(this, Manifest.permission.WRITE_EXTERNAL_STORAGE)
                != PackageManager.PERMISSION_GRANTED
            ) {
                needed.add(Manifest.permission.WRITE_EXTERNAL_STORAGE)
            }
        }
        if (needed.isNotEmpty()) {
            permissionsLauncher.launch(needed.toTypedArray())
        }
    }
}
