package com.mentra.bluetoothsdk.sgcs

import com.mentra.bluetoothsdk.status.GlassesAppCapabilities
import com.mentra.bluetoothsdk.besbleota.BesUpdateFileLink
import com.mentra.glasses.messages.Codes
import com.mentra.bluetoothsdk.WearState
import com.mentra.bluetoothsdk.WearStore
import com.mentra.glasses.messages.Envelope
import com.mentra.glasses.messages.MessageNode
import com.mentra.glasses.messages.MessageType
import com.mentra.glasses.messages.MessageLink
import com.mentra.glasses.messages.Nodes
import com.mentra.bluetoothsdk.transport.BluetoothFileLink
import com.mentra.bluetoothsdk.transport.GlassesTransport
import com.mentra.bluetoothsdk.transport.TransportWifiLink
import com.mentra.bluetoothsdk.PhotoCompression
import com.mentra.bluetoothsdk.hotspot.GlassesWifiDirect
import android.Manifest
import android.bluetooth.BluetoothA2dp
import android.bluetooth.BluetoothAdapter
import android.bluetooth.BluetoothDevice
import android.bluetooth.BluetoothGatt
import android.bluetooth.BluetoothGattCallback
import android.bluetooth.BluetoothGattCharacteristic
import android.bluetooth.BluetoothGattDescriptor
import android.bluetooth.BluetoothStatusCodes
import android.bluetooth.BluetoothHeadset
import android.bluetooth.BluetoothManager
import android.bluetooth.BluetoothProfile
import android.bluetooth.le.BluetoothLeScanner
import android.bluetooth.le.ScanCallback
import android.bluetooth.le.ScanFilter
import android.bluetooth.le.ScanResult
import android.bluetooth.le.ScanSettings
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.os.Handler
import android.os.HandlerThread
import android.os.Looper
import android.os.SystemClock
import com.mentra.bluetoothsdk.utils.NativeLog as Log
import androidx.core.app.ActivityCompat
import com.mentra.bluetoothsdk.BluetoothSdkDefaults
import com.mentra.bluetoothsdk.BluetoothSdkException
import com.mentra.bluetoothsdk.Bridge
import com.mentra.bluetoothsdk.GlassesHeat
import com.mentra.bluetoothsdk.DeviceManager
import com.mentra.bluetoothsdk.PhotoPreview
import com.mentra.bluetoothsdk.PhotoRequest
import com.mentra.bluetoothsdk.PhotoSize
import com.mentra.bluetoothsdk.PhotoMode
import com.mentra.bluetoothsdk.TouchGesture
import com.mentra.bluetoothsdk.VoiceActivityDetectionStrictness
import com.mentra.bluetoothsdk.ConnectedDeviceMatcher
import com.mentra.bluetoothsdk.DeviceModel
import com.mentra.bluetoothsdk.DeviceStore
import com.mentra.bluetoothsdk.ObservableStore
import com.mentra.bluetoothsdk.incomingGlassesMessageAckId
import com.mentra.bluetoothsdk.wifiResponseEnvelopeIsValid
import com.mentra.bluetoothsdk.debug.BleTraceLogger
import com.mentra.bluetoothsdk.utils.BlePhotoUploadService
import com.mentra.bluetoothsdk.utils.ConnTypes
import com.mentra.bluetoothsdk.utils.DeviceTypes
import com.mentra.bluetoothsdk.utils.IncidentLogBleRelayNaming
import com.mentra.bluetoothsdk.utils.IncidentLogBleUploadService
import com.mentra.bluetoothsdk.utils.BleJsonCompact
import com.mentra.bluetoothsdk.utils.BleWireProtocol
import com.mentra.bluetoothsdk.utils.K900LengthCodec
import com.mentra.bluetoothsdk.utils.K900ProtocolUtils
import com.mentra.bluetoothsdk.utils.MessageChunkReassembler
import com.mentra.bluetoothsdk.utils.MessageChunker
import com.mentra.bluetoothsdk.utils.audio.Lc3Player
import com.mentra.lc3Lib.Lc3Cpp
import java.io.File
import java.io.FileOutputStream
import java.nio.charset.StandardCharsets
import java.security.SecureRandom
import java.text.SimpleDateFormat
import java.util.ArrayList
import java.util.Arrays
import java.util.Date
import java.util.HashMap
import java.util.HashSet
import java.util.Locale
import java.util.Random
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.atomic.AtomicLong
import java.util.function.Consumer
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import kotlin.math.roundToInt
import kotlinx.coroutines.suspendCancellableCoroutine
import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject

/** The reply accepts the command. Subsequent state changes and files arrive independently. */
private val ASG_COMMANDS = setOf(
    MessageType.TAKE_PHOTO, MessageType.FETCH_PHOTO, MessageType.RELEASE_PHOTOS,
    MessageType.CAMERA_WARM_UP, MessageType.CAMERA_WARM_UP_STOP,
    MessageType.CAMERA_LIGHT_HOLD, MessageType.CAMERA_LIGHT_RELEASE,
    MessageType.START_STREAM, MessageType.STOP_STREAM,
    MessageType.START_VIDEO_RECORDING, MessageType.STOP_VIDEO_RECORDING,
    MessageType.AUTH_TOKEN, MessageType.UPLOAD_INCIDENT_LOGS,
)

/** Mentra Live 2: glasses messages on the message channel. */
open class MentraLive2 : MentraLiveBase() {
    /** Mentra Live 2's phone sends no hello: the BES greets the phone. */
    override fun sendPhoneHello(reason: String) {}

    /** `pair` to the BES, on the message channel: the BES reads no `pair_select` on GATT. */
    override fun sendPairSelect() {
        sendMessage(Nodes.BES, MessageType.PAIR, JSONObject().put("type", MessageType.PAIR))
    }

    override fun startReadinessChecks() {}

    /**
     * A message to Mentra Live 2 from the generic send path (bare JSON). Its type (or a BES
     * command's C) must be a Mentra Live 2 message type: the senders of renamed messages send
     * their new types themselves.
     */
    override fun sendAsMessage(
            json: String,
            sessionGeneration: Long,
            bridgeLogging: Boolean,
            onSent: (() -> Unit)?,
    ): Boolean? {
        if (sessionGeneration != bleSessionGeneration.get()) return false
        val message =
                try {
                    JSONObject(json)
                } catch (_: JSONException) {
                    Log.w(TAG, "Glasses messages: dropped a message that isn't JSON")
                    return false
                }
        if (message.has("C")) {
            Bridge.log("LIVE: K900 command ${message.optString("C")} isn't a Mentra Live 2 message, dropped")
            return false
        }
        val type = message.optString("type", "")
        if (type !in MessageType.ALL) {
            Log.w(TAG, "Glasses messages: $type isn't a Mentra Live 2 message, not sent")
            return false
        }
        if (MessageType.TAKE_PHOTO == type) {
            transportLog("LIVE: PHOTO PIPELINE [4/4] glasses messages — " + summarizeOutgoingMessage(json), bridgeLogging)
        }
        // The commands whose answer someone reads go as requests, each answer to its reader.
        val setting = MENTRA_LIVE_2_SETTINGS[type]
        return when {
            setting != null -> {
                val wire = JSONObject(json).apply { remove("type"); remove("request_id") }
                requestMessage(Nodes.ASG, type, wire, MENTRA_LIVE_2_SETTINGS_TIMEOUT_MS, onSent) {
                    emitSettingsAnswer(setting, message, it)
                }
            }
            type == MessageType.RGB_LED_CONTROL_ON || type == MessageType.RGB_LED_CONTROL_OFF -> {
                val wire = JSONObject(json).apply { remove("type"); remove("requestId") }
                requestMessage(Nodes.ASG, type, wire, onSent = onSent) { emitRgbLedAnswer(message, it) }
            }
            type == MessageType.BES_CRASH_REPORTED ->
                    requestMessage(Nodes.ASG, type, message, onSent = onSent) { emitBesCrashReportedAck(message, it) }
            type in MENTRA_LIVE_2_IMU_COMMANDS ->
                    requestMessage(Nodes.ASG, type, message, onSent = onSent) { handleImuAnswer(type, it) }
            type in ASG_COMMANDS -> {
                // The operation's identity stays in the body. Request correlation lives in the envelope.
                message.remove("type")
                val rejected = deliveryCapture.get()?.rejected
                requestMessage(Nodes.ASG, type, message, onSent = onSent) { answer ->
                    if (!answer.ok) rejected?.invoke(BluetoothSdkException(answer.code ?: Codes.FAILED, answer.message ?: "$type failed"))
                }
            }
            else -> sendMessage(Nodes.ASG, type, message, onSent)
        }
    }

    /**
     * Mentra Live 2: files as the glasses' file records, a header and then its bytes. Never the old
     * frame, never its acks.
     */
    override fun newFileChannel(): MentraLiveL2capChannel {
        lateinit var fileChannel: MentraLiveL2capChannel
        fileChannel =
                MentraLiveL2capChannel(
                        "file",
                        onBytes = { GlassesTransport.shared.incomingFiles.add(GlassesTransport.BLUETOOTH, it) },
                        onOpen = { GlassesTransport.shared.linkChanged() },
                        onClosed = {
                            GlassesTransport.shared.incomingFiles.linkClosed(GlassesTransport.BLUETOOTH)
                            gattLifecycleHandler.post { if (l2capFileChannel === fileChannel) l2capFileChannel = null }
                            GlassesTransport.shared.linkChanged()
                        },
                )
        return fileChannel
    }

    /** Mentra Live 2's file channel, under [bluetoothFileLink]. */
    private val bluetoothFileChannel =
            object : BluetoothFileLink.Channel {
                override fun isUp() = l2capFileChannel?.isOpen == true

                override fun send(bytes: ByteArray) = l2capFileChannel?.send(bytes) == true
            }

    /** Mentra Live 2's files to the glasses over Bluetooth. */
    private val bluetoothFileLink = BluetoothFileLink(GlassesTransport.shared.outgoingFiles, bluetoothFileChannel)

    /** The message channel, while the BES offers it. */
    @Volatile private var messageChannel: MentraLiveL2capChannel? = null

    /** The ASG client session readiness last ran for; null until it speaks on this link. */
    @Volatile private var readyAsgSession: Long? = null

    /** When the message channel opens again after the glasses close it. On the GATT lifecycle thread. */
    private val messageChannelReopen = MessageChannelReopen()

    /**
     * Opens Mentra Live 2's message channel on [L2CAP_MESSAGE_PSM]: GATT is ready, bonded or not.
     * Its messages wait until then; once open, the ASG client's first answer makes it ready.
     */
    override fun openMessageChannel() {
        if (messageChannel != null) return
        val device = connectedDevice ?: return
        lateinit var channel: MentraLiveL2capChannel
        val reader = MessageReader(Envelope.MAX_BYTES, ::processChannelMessage)
        channel =
                MentraLiveL2capChannel(
                        "message",
                        onBytes = { bytes -> if (!reader.add(bytes)) channel.fail() },
                        onOpen = {
                            GlassesTransport.shared.peer(device.address)
                            GlassesTransport.shared.linkChanged()
                            gattLifecycleHandler.post {
                                if (messageChannel !== channel) return@post
                                messageChannelReopen.opened()
                                requestVersionInfoForReadiness()
                                // Files follow their `file` request on the file channel.
                                openL2capFileChannel()
                            }
                        },
                        // The glasses closed it, or it didn't open: GATT may still be up, and then
                        // it opens again by itself.
                        onClosed = {
                            if (messageChannel === channel) messageChannel = null
                            GlassesTransport.shared.linkChanged()
                            gattLifecycleHandler.post { reopenMessageChannelLater() }
                        },
                )
        messageChannel = channel
        channel.open { MentraLiveL2capChannel.AndroidSduSocket(device.createInsecureL2capChannel(L2CAP_MESSAGE_PSM)) }
    }

    // On the GATT lifecycle thread. Channel open and ASG readiness share one request.
    private val versionAsk = MentraLive2AsgAsk<MentraLiveL2capChannel>()

    override fun requestVersionInfoForReadiness() {
        val channel = messageChannel ?: return
        if (channel.isOpen && versionAsk.begin(channel)) askVersion(channel, 1)
    }

    private fun askVersion(channel: MentraLiveL2capChannel, attempt: Int) {
        if (messageChannel !== channel || !channel.isOpen) return
        requestMessage(Nodes.ASG, MessageType.VERSION, JSONObject()) { answer ->
            if (messageChannel !== channel || !channel.isOpen) return@requestMessage
            if (answer.ok) {
                // requestMessage ran readiness first, so its cache reset cannot erase this answer.
                versionAsk.finish(channel)
                processMentraLive2Version(answer.body ?: JSONObject())
            } else {
                gattLifecycleHandler.postDelayed(
                        { askVersion(channel, attempt + 1) },
                        MentraLive2AsgAsk.retryDelayMs(attempt),
                )
            }
        }
    }

    /** On the GATT lifecycle thread: the message channel closed with GATT up; open it again later. */
    private fun reopenMessageChannelLater() {
        if (connectedDevice == null || messageChannel != null) return
        // On this link only: the BES closes the channel just before its restart drops the link.
        val planned = messageChannelReopen.closed()
        Bridge.log("LIVE: L2CAP message: channel closed; opening it again in ${planned.delayMs} ms")
        gattLifecycleHandler.postDelayed({
            if (messageChannelReopen.isDue(planned) && messageChannel == null) openMessageChannel()
        }, planned.delayMs)
    }

    /** Whether messages go over Mentra Live 2's message channel now. */
    private fun messageChannelUp(): Boolean = messageChannel?.isOpen == true

    /** One envelope on Mentra Live 2's message channel; false when it is closed or can't take it. */
    private fun sendChannelMessage(payload: ByteArray): Boolean {
        val channel = messageChannel ?: return false
        val bytes = MessageFraming.encode(payload, Envelope.MAX_BYTES) ?: return false
        return channel.send(bytes)
    }

    /** A message from Mentra Live 2's message channel: an envelope, to the glasses messages. */
    private fun processChannelMessage(payload: ByteArray) {
        val envelope =
                try {
                    Envelope.parse(String(payload, StandardCharsets.UTF_8))
                } catch (e: Envelope.Invalid) {
                    Log.w(TAG, "L2CAP message: dropped a message that isn't an envelope (${e.message})")
                    return
                }
        GlassesTransport.shared.receive(envelope, transportBluetoothLink)
    }

    /**
     * Mentra Live 2: the answer to a settings request, as [setting]'s settings_ack for the
     * request's request_id. An ok with no body answers a setting sent with no request_id, which no
     * one waits for.
     */
    private fun emitSettingsAnswer(setting: String, request: JSONObject, answer: MessageNode.Answer) {
        val ack =
                if (answer.ok) JSONObject((answer.body ?: JSONObject()).toString())
                else JSONObject().put("status", "error").put("error_code", answer.code)
                        .put("error_message", answer.message ?: answer.code)
        val requestId = request.optString("request_id")
        if (answer.ok && ack.length() == 0 && requestId.isEmpty()) return
        if (!ack.has("setting")) ack.put("setting", setting)
        if (requestId.isNotEmpty()) ack.put("request_id", requestId)
        emitSettingsAck(ack)
    }

    /** Mentra Live 2: an RGB LED command's answer, as the rgb_led_control_response for its requestId. */
    private fun emitRgbLedAnswer(request: JSONObject, answer: MessageNode.Answer) {
        Bridge.sendRgbLedControlResponse(request.optString("requestId"), answer.ok, answer.code, answer.message)
    }

    /** Mentra Live 2: bes_crash_reported's answer, as the bes_crash_reported_ack the SDK waits for. */
    private fun emitBesCrashReportedAck(request: JSONObject, answer: MessageNode.Answer) {
        val ack = mutableMapOf<String, Any>(
                "incidentKey" to request.optString("incidentKey"),
                "reportId" to request.optString("reportId"),
                "ok" to answer.ok,
        )
        if (!answer.ok) ack["error"] = answer.code ?: Codes.FAILED
        Bridge.log("LIVE: bes_crash_reported_ack incidentKey=${ack["incidentKey"]} ok=${answer.ok} ${answer.code ?: ""}")
        Bridge.sendTypedMessage("bes_crash_reported_ack", ack)
    }

    /** A single sample is the answer. Streaming samples remain independent events. */
    internal fun handleImuAnswer(type: String, answer: MessageNode.Answer) {
        if (!answer.ok) Log.e(TAG, "IMU $type failed: ${answer.code}")
        else if (type == MessageType.IMU_SINGLE) answer.body?.let(::handleSingleImuData)
    }

    /** An event to a node of Mentra Live 2. Delivery follows the acknowledgement. */
    private fun sendMessage(to: String, type: String, body: JSONObject, onSent: (() -> Unit)? = null): Boolean {
        val delivery = TransportDelivery()
        deliveryCapture.get()?.transported = delivery
        GlassesTransport.shared.send(to, type, body) { result ->
            if (!result.acked) Bridge.log("LIVE: glasses messages: $type to $to not delivered: ${result.reason}")
            delivery.finish(result.acked)
        }
        onSent?.invoke()
        return true
    }

    /**
     * A request to a node of Mentra Live 2; [onAnswer] gets its answer on the GATT lifecycle
     * thread. Delivery follows the answer.
     */
    private fun requestMessage(
            to: String,
            type: String,
            body: JSONObject,
            timeoutMs: Long = MessageNode.REQUEST_TIMEOUT_MS,
            onSent: (() -> Unit)? = null,
            onAnswer: (MessageNode.Answer) -> Unit,
    ): Boolean {
        val delivery = TransportDelivery()
        deliveryCapture.get()?.transported = delivery
        val generation = bleSessionGeneration.get()
        val channel = messageChannel
        GlassesTransport.shared.messages.request(to, type, body, timeoutMs = timeoutMs) { answer ->
            val session = GlassesTransport.shared.messages.session(to)
            delivery.finish(answer.ok)
            if (!answer.ok) Bridge.log("LIVE: glasses messages: $type to $to failed: ${answer.code}")
            gattLifecycleHandler.post {
                if (to == Nodes.ASG && answer.ok) {
                    // A replacement channel starts its own discovery. Other commands can still
                    // complete over Wi-Fi while the phone's Bluetooth is off.
                    val sameChannel = channel != null && messageChannel === channel && channel.isOpen
                    if (session != GlassesTransport.shared.messages.session(to) ||
                        (type == MessageType.VERSION && (!sameChannel || generation != bleSessionGeneration.get() || !isConnected))) {
                        onAnswer(MessageNode.Answer(null, Codes.PEER_RESTARTED, "ASG session changed"))
                        return@post
                    }
                    if (sameChannel) noteAsgSession()
                }
                onAnswer(answer)
            }
        }
        onSent?.invoke()
        return true
    }

    /** A request to Mentra Live 2's BES; its ok goes to the BES reader under [type]. */
    private fun besRequest(type: String, body: JSONObject = JSONObject()): Boolean =
            requestMessage(Nodes.BES, type, body) { answer ->
                if (answer.ok) processBesCommand(type, answer.body ?: JSONObject())
            }

    /** Sets one Mentra Live 2 BES switch by name (bodies.set_switch); the ok carries every switch. */
    private fun setLive2Switch(name: String, on: Boolean) {
        besRequest(MessageType.SET_SWITCH, JSONObject().put(name, on))
    }

    /**
     * Mentra Live 2: a message came from the ASG client. Its first session on this link, or a new
     * one (it restarted), runs readiness: Mentra Live 2 is ready once the message channel is up
     * and the ASG client speaks.
     */
    private fun noteAsgSession() {
        if (!messageChannelUp()) return
        val ses = GlassesTransport.shared.messages.session(Nodes.ASG) ?: return
        val previous = readyAsgSession
        if (ses == previous || !isConnected) return
        readyAsgSession = ses
        val sid = live2Sid(ses)
        if (previous != null) {
            Bridge.log("LIVE: 🔁 ASG client restarted (${live2Sid(previous)} -> $sid), re-running readiness")
            Bridge.sendTypedMessage("glasses_session_changed", mapOf("previous_sid" to live2Sid(previous), "sid" to sid))
        }
        Bridge.log("LIVE: 🎉 Mentra Live 2 ASG client session $sid - ready")
        markPairingTiming("asg_session", "audioConnected=$audioConnected queueSize=${sendQueue.size}")
        runGlassesReady(sid, 1)
        DeviceManager.getInstance().asgSessionListeners.forEach { it() }
    }

    /** An event from a node of Mentra Live 2, to the reader of its type. */
    private fun processLiveTwoEvent(event: MessageNode.Event) {
        if (event.from != Nodes.BES) {
            if (event.from == Nodes.ASG) noteAsgSession()
            processJsonMessage(JSONObject(event.body.toString()).put("type", event.type))
            return
        }
        when (event.type) {
            // The BES's pairing messages, read with the ASG client's by the JSON reader.
            MessageType.PAIRING,
            MessageType.PAIRING_MODE_STARTED,
            MessageType.PAIRING_MODE_ENDED,
            MessageType.CLASSIC_LINK ->
                    processJsonMessage(JSONObject(event.body.toString()).put("type", event.type))
            else -> {
                BleTraceLogger.logJson("glasses_to_phone", "sdk_ble_event", event.body, null)
                GlassesLinkDiagnostics.recordInbound()
                lastInboundAt = SystemClock.elapsedRealtime()
                processBesCommand(event.type, event.body)
            }
        }
    }

    /**
     * The message channel, as the glasses transport's Bluetooth link to the ASG client: one frame
     * per channel message, typed as the ASG client's.
     */
    private val transportBluetoothLink =
            object : MessageLink {
                override val name = GlassesTransport.BLUETOOTH

                override fun isUp() = messageChannelUp()

                override fun send(frame: String) = sendChannelMessage(frame.toByteArray(StandardCharsets.UTF_8))
            }

    override fun messagesLinkUp(): Boolean = messageChannelUp()

    override fun closeMessageChannel() {
        messageChannel?.let { versionAsk.finish(it) }
        messageChannel?.close()
        messageChannel = null
        readyAsgSession = null
        GlassesTransport.shared.linkChanged()
        gattLifecycleHandler.post { messageChannelReopen.reset() }
    }

    override val ownLinkCarriesAsgMessages: Boolean
        get() = false

    init {
        type = DeviceTypes.LIVE_2
        // Mentra Live 2's ASG client speaks the glasses messages; its Bluetooth link is the
        // message channel.
        GlassesTransport.shared.setLinks(Nodes.ASG, listOf(transportBluetoothLink, TransportWifiLink.shared))
        GlassesTransport.shared.setLinks(Nodes.BES, listOf(transportBluetoothLink))
        // Files to the ASG client: the transport orders the links by its file route.
        GlassesTransport.shared.setFileLinks(Nodes.ASG, listOf(TransportWifiLink.shared, bluetoothFileLink))
        // The glasses' events, each to the reader of its type; a type Mentra Live 2 doesn't
        // have is dropped.
        stopGlassesEvents = GlassesTransport.shared.messages.addEventListener { event ->
            if (event.type !in MessageType.ALL) {
                Log.w(TAG, MessageNode.unhandledLine(event.type, event.from, 0))
                return@addEventListener
            }
            gattLifecycleHandler.post { processLiveTwoEvent(event) }
        }
    }

    /** Mentra Live 2's glasses messages correlate and acknowledge on their own: no mId there. */
    override fun handleMessageAck(json: JSONObject, type: String): Boolean = false

    /** Mentra Live 2's BES message carries its fields at the top level. */
    override fun besBody(json: JSONObject): JSONObject? = json

    override fun optK900Body(json: JSONObject?): JSONObject? = json

    override val besReportIsUpdateStatus: Boolean
        get() = false

    internal fun applyWifiAnswer(body: JSONObject): com.mentra.bluetoothsdk.WifiStatusEvent {
        val connected = body.getBoolean("connected")
        val ssid = body.optString("ssid")
        val ip = body.optString("local_ip")
        if (connected) DeviceStore.apply("glasses", "wifiError", "")
        updateWifiStatus(connected, ssid, ip)
        return com.mentra.bluetoothsdk.WifiStatusEvent(connected, ssid, ip)
    }

    internal fun applyHotspotAnswer(body: JSONObject): com.mentra.bluetoothsdk.HotspotStatusEvent {
        val enabled = body.getBoolean("hotspot_enabled")
        val ssid = body.optString("hotspot_ssid")
        val password = body.optString("hotspot_password")
        val ip = body.optString("hotspot_gateway_ip")
        updateHotspotStatus(enabled, ssid, password, ip)
        return com.mentra.bluetoothsdk.HotspotStatusEvent(enabled, ssid, password, ip)
    }

    override fun sendAsgMessage(json: JSONObject, type: String) {
        if (type == MessageType.REPORT_WIFI) {
            requestMessage(Nodes.ASG, type, JSONObject()) { answer ->
                if (answer.ok && answer.body?.has("connected") == true) applyWifiAnswer(answer.body!!)
            }
            return
        }
        sendMessage(Nodes.ASG, type, json.put("type", type))
    }

    override fun requestVersionInfo(requestId: String?) {
        requestMessage(Nodes.ASG, MessageType.VERSION, JSONObject()) { answer ->
            if (answer.ok) processMentraLive2Version(answer.body ?: JSONObject())
        }
    }

    internal suspend fun readVersion(): com.mentra.bluetoothsdk.VersionInfoResult =
        suspendCancellableCoroutine { continuation ->
            requestMessage(Nodes.ASG, MessageType.VERSION, JSONObject()) { answer ->
                if (answer.ok) continuation.resume(processMentraLive2Version(answer.body ?: JSONObject()))
                else continuation.resumeWithException(BluetoothSdkException(
                    answer.code ?: Codes.FAILED, answer.message ?: "The glasses did not report their version",
                ))
            }
        }

    override fun sendTouchGestureDefault(body: JSONObject, sessionGeneration: Long) {
        val wire = JSONObject().put("gesture", body.getString("gesture")).put("enabled", body.getBoolean("enabled"))
        requestMessage(Nodes.BES, MessageType.TOUCH_GESTURE_DEFAULT, wire) { answer ->
            emitSettingsAnswer(MessageType.TOUCH_GESTURE_DEFAULT, body, answer)
        }
    }

    /** Mentra Live 2 has no heartbeat: the BES pushes its battery. */
    override fun startHeartbeat() {}

    override fun sendUnpair() {
        sendMessage(Nodes.BES, MessageType.UNPAIR, JSONObject().put("type", MessageType.UNPAIR))
    }

    /** Mentra Live 2 has no ping: its own traffic answers. */
    override fun sendPing() {}

    override fun sendEnableCustomAudioTxMessage(enable: Boolean) {
        sendMessage(Nodes.BES, MessageType.CUSTOM_AUDIO_TX, JSONObject().put("enable", enable))
    }

    override fun requestBatteryK900() {
        besRequest(MessageType.BATTERY)
    }

    // A Live 2 volume command has its own request timeout, independent of the Live 1 send queue.
    override fun sendGlassesMediaVolumeGetCommand(): Boolean =
        requestMessage(Nodes.BES, MessageType.VOLUME, JSONObject(), timeoutMs = 2_000L) { answer ->
            if (answer.ok) answerGlassesVolume(answer.body?.optInt("volume", -1) ?: -1, -1)
            else failGlassesMediaVolume(answer.code ?: Codes.FAILED)
        }

    override fun sendGlassesMediaVolumeSetCommand(level: Int): Boolean =
        requestMessage(Nodes.BES, MessageType.SET_VOLUME, JSONObject().put("volume", level.coerceIn(0, 15)), timeoutMs = 2_000L) { answer ->
            if (answer.ok) answerGlassesVolumeSet(-1)
            else failGlassesMediaVolume(answer.code ?: Codes.FAILED)
        }

    /** Mentra Live 2: reboot is the update wire's request; the client replies, then reboots. */
    override fun sendRebootMessage() {
        requestMessage(Nodes.ASG, MessageType.REBOOT, JSONObject()) {}
    }

    /** Mentra Live 2's files don't go through the BES's K900 frames. */
    override fun advertiseFilePayloadCapabilityToBes() {}

    /** Mentra Live 2's ASG client drives the LED itself. */
    override fun sendRgbLedControlAuthority(claimControl: Boolean) {}

    /** No Mentra Live 2 node reads set_ble_mtu. */
    override fun sendBleMtuConfig(mtu: Int) {}

    override val micTuningFields: List<Pair<String, String>>
        get() = MENTRA_LIVE_2_MIC_TUNING_FIELDS

    override fun sendMicTuning(body: JSONObject, serialized: String) {
        requestMessage(Nodes.BES, MessageType.SET_MIC_TUNING, body) { answer ->
            if (!answer.ok) return@requestMessage
            val state = answer.body ?: JSONObject()
            processBesCommand(MessageType.SET_MIC_TUNING, state)
            strictnessTuning(state)?.let { besRequest(MessageType.SET_MIC_TUNING, it) }
        }
        lastSentMicTuningBody = serialized
    }

    override val voiceActivityDetectionStrictnessSupported: Boolean
        get() = true

    /**
     * The strictness is set_mic_tuning's open and close levels. A reset goes first: its answer
     * carries this firmware's own levels, which [strictnessTuning] scales.
     */
    override fun sendVoiceActivityDetectionStrictness() {
        lastSentMicTuningBody = null
        sendMicTuningSetting()
    }

    /**
     * The levels to send after a set_mic_tuning answer, or null to leave the glasses as they are:
     * at the default strictness, or while an explicit mic tuning, which owns the levels, is in force.
     */
    internal fun strictnessTuning(answer: JSONObject): JSONObject? {
        val strictness = VoiceActivityDetectionStrictness.fromValue(
            DeviceStore.get("bluetooth", "voice_activity_detection_strictness") as? String ?: "",
        ) ?: BluetoothSdkDefaults.VOICE_ACTIVITY_DETECTION_STRICTNESS
        if (strictness == BluetoothSdkDefaults.VOICE_ACTIVITY_DETECTION_STRICTNESS) return null
        if (answer.optInt("overridden", 0) != 0) return null
        val tuning = DeviceStore.get("bluetooth", "mic_tuning") as? Map<*, *>
        if (tuning != null && micTuningFields.any { tuning[it.first] is Number }) return null
        val defaults = answer.optJSONObject("defaults") ?: return null
        val open = defaults.optInt("open", 0)
        val close = defaults.optInt("close", 0)
        if (open <= 0 || close <= 0) return null
        return JSONObject()
            .put("open", (open * strictness.levelScale).roundToInt())
            .put("close", (close * strictness.levelScale).roundToInt())
    }

    /** A BES without the modes answers unknown_type. */
    override fun sendMicPickupMode(mode: String, onResult: (confirmed: String?, code: String?) -> Unit) {
        requestMessage(Nodes.BES, MessageType.SET_MIC_PICKUP_MODE, JSONObject().put("mode", mode)) { answer ->
            if (answer.ok) {
                val confirmed = answer.body?.optString("mode").orEmpty()
                onResult(confirmed.ifEmpty { null }, if (confirmed.isEmpty()) Codes.FAILED else null)
            } else {
                onResult(null, if (answer.code == Codes.UNKNOWN_TYPE) "unsupported" else answer.code ?: Codes.FAILED)
            }
        }
    }

    override fun restoreMicPickupMode() {
        val mode = DeviceStore.get("bluetooth", "mic_pickup_mode") as? String ?: return
        sendMicPickupMode(mode) { confirmed, code ->
            if (confirmed != mode) Bridge.log("LIVE: mic pickup mode $mode not restored: ${code ?: confirmed}")
        }
    }

    override val wearIntervalKey: String
        get() = "interval_ms"

    /** [command] with [body] on Mentra Live, request [type] on Mentra Live 2. */
    override fun sendWearCommand(command: String, type: String, body: JSONObject) {
        Bridge.log("LIVE: 👓 $type $body")
        when (type) {
            // While the board's wear source isn't valid the BES fails `worn` ("wear status not
            // known yet"): the state is unknown, not an error.
            MessageType.WORN -> requestMessage(Nodes.BES, type, body) { answer ->
                if (answer.ok) processBesCommand(type, answer.body ?: JSONObject())
                else if (answer.code != Codes.UNREACHABLE) WearStore.applyState(WearState.UNKNOWN)
            }
            // The BES answers ok even when it refuses a value ({ms, ok:false}); a failure means
            // an older BES that doesn't know the type, or no answer.
            MessageType.UNWORN_POWER_OFF_TIMEOUT -> requestMessage(Nodes.BES, type, body) { answer ->
                if (answer.ok) {
                    processBesCommand(type, answer.body ?: JSONObject())
                } else {
                    if (answer.code == Codes.UNKNOWN_TYPE) {
                        unwornPowerOffTimeoutTypeUnknown = true
                        WearStore.setTimeoutSupported(false)
                    }
                    Bridge.sendTypedMessage(
                            "unworn_power_off_timeout_result",
                            hashMapOf<String, Any>("ok" to false, "code" to (answer.code ?: Codes.FAILED)),
                    )
                }
            }
            else -> besRequest(type, body)
        }
    }

    /** [command] with [body] on Mentra Live, request [type] on Mentra Live 2. */
    override fun sendMicTuningCommand(command: String, type: String, body: JSONObject) {
        besRequest(type, body)
    }

    /** Every Mentra Live 2 BES has it. */
    override val hasMicTuning: Boolean
        get() = true

    /**
     * Every Mentra Live 2 BES that knows the name has it: older ones refuse the unknown names
     * wear_detection and unworn_power_off, so their wear behavior stays as it was.
     */
    override val hasUnwornPowerOffSwitch: Boolean
        get() = true

    /**
     * The BES that takes unworn_power_off_timeout is the one whose `worn` report carries
     * `confirmed`; older ones refuse the unknown type. Its `worn` report also carries the
     * timeout in use (`timeout_ms`), so it needs no separate read on connect.
     */
    override val hasUnwornPowerOffTimeout: Boolean
        get() = wornReportHasConfirmed && !unwornPowerOffTimeoutTypeUnknown

    override fun setSwitch(glassesSwitch: GlassesSwitch, on: Boolean): Boolean {
        setLive2Switch(glassesSwitch.live2Name, on)
        return true
    }

    override fun sendOtaStart(otaVersionUrl: String?) {
        refuse("ota_start")
    }

    override fun sendOtaQueryStatus() {
        refuse("ota_query_status")
    }

    override fun sendWifiAdbStateToPeer(enabled: Boolean, expectedBluetoothMac: String) {
        refuse("set_wifi_adb_state")
        throw BluetoothSdkException("command_send_failed", "Mentra Live 2 has no Wi-Fi debugging message.")
    }

    override fun sendWifiAdbState(enabled: Boolean) {
        refuse("set_wifi_adb_state")
    }

    /** Mentra Live 2 has no message for Mentra Live's [command]: logged, not sent. */
    private fun refuse(command: String) {
        Bridge.log("LIVE: $command isn't a Mentra Live 2 message, not sent")
    }
}
