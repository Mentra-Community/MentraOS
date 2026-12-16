package com.mentra.bluetoothsdk.sgcs

import com.mentra.bluetoothsdk.status.GlassesAppCapabilities
import com.mentra.bluetoothsdk.besbleota.BesUpdateFileLink
import com.mentra.glasses.messages.Codes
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
import android.os.Build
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
import com.mentra.bluetoothsdk.utils.PhoneAudioMonitor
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
import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject

/** Mentra Live: JSON and K900 frames on GATT. */
open class MentraLive : MentraLiveBase() {
    override fun sendPhoneHello(reason: String) {
        val hello = JSONObject()
        hello.put("type", "phone_hello")
        hello.put("pairing_protocol", PAIRING_PROTOCOL_VERSION)
        Bridge.log("PAIRFLOW: phone_hello sent ($reason)")
        sendJsonWithoutAck(hello)
    }

    /** Mentra Live's JSON `pair_select` on GATT. */
    override fun sendPairSelect() {
        sendJsonWithoutAck(JSONObject().put("type", "pair_select"))
    }

    override fun startReadinessChecks() {
        startReadinessCheckLoop()
    }

    /** Mentra Live has no message channel. */
    override fun openMessageChannel() {}

    override fun sendAsMessage(
            json: String,
            sessionGeneration: Long,
            bridgeLogging: Boolean,
            onSent: (() -> Unit)?,
    ): Boolean? = null

    override fun newFileChannel(): MentraLiveL2capChannel {
        // The ##…$$ K900 file frame is Mentra Live 1's, frozen in the field: same code
        // path as a GATT FILE_READ notification carrying each frame.
        val frames = K900FileFrameAssembler { frame -> processFilePacketData(frame) }
        return MentraLiveL2capChannel("file", onBytes = frames::add)
    }

    override fun messagesLinkUp(): Boolean = connectionState == ConnTypes.CONNECTED

    override fun closeMessageChannel() {}

    override val ownLinkCarriesAsgMessages: Boolean
        get() = true

    init {
        // Only Mentra Live 2's ASG client speaks the glasses messages over Bluetooth.
        GlassesTransport.shared.setLinks(Nodes.ASG, listOf(TransportWifiLink.shared))
        GlassesTransport.shared.setLinks(Nodes.BES, listOf())
    }

    override fun handleMessageAck(json: JSONObject, type: String): Boolean {
        if ("msg_ack" == type) {
            val messageId = json.optLong("mId", -1)
            if (messageId != -1L) {
                processAckResponse(messageId)
                return true
            }
        }
        val incomingMessageId = if (json.has("mId")) json.optLong("mId") else null
        incomingGlassesMessageAckId(type, incomingMessageId)?.let(::sendAckToGlasses)
        return false
    }

    /**
     * A BES command's body object: the K900 frame's "B" object.
     */
    override fun besBody(json: JSONObject): JSONObject? = json.optJSONObject("B")

    override fun optK900Body(json: JSONObject?): JSONObject? {
        if (json == null || !json.has("B")) {
            return null
        }
        try {
            val b = json.get("B")
            if (b is JSONObject) {
                return b
            }
            if (b is String) {
                return JSONObject(b)
            }
        } catch (e: Exception) {
            Log.e(TAG, "optK900Body parse error", e)
        }
        return null
    }

    override val besReportIsUpdateStatus: Boolean
        get() = true

    override fun sendAsgMessage(json: JSONObject, type: String) {
        sendJson(json, true)
    }

    override fun requestVersionInfo(requestId: String?) {
        try {
            val json = JSONObject()
            json.put("type", "request_version")
            requestId?.let { json.put("request_id", it) }
            // Wake ASG so the version request and its response can finish after idle.
            sendJson(json, true)
            Bridge.log("LIVE: 📱 Requesting version info from glasses")
        } catch (e: JSONException) {
            Log.e(TAG, "📱 Error creating request_version command", e)
        }
    }

    override fun sendTouchGestureDefault(body: JSONObject, sessionGeneration: Long) {
        val command = JSONObject().put("C", "cs_tpdef").put("V", 1).put("B", body.toString())
        val packet = K900ProtocolUtils.packDataToK900(
            command.toString().toByteArray(StandardCharsets.UTF_8),
            K900ProtocolUtils.CMD_TYPE_STRING,
            k900LengthEndian(),
        ) ?: throw BluetoothSdkException("command_send_failed", "Could not encode the touch gesture setting.")
        queueData(packet, sessionGeneration = sessionGeneration)
    }

    /** Start the heartbeat mechanism */
    override fun startHeartbeat() {
        // Bridge.log("LIVE: 💓 Starting heartbeat mechanism");
        heartbeatCounter = 0
        heartbeatHandler.removeCallbacks(heartbeatRunnable!!) // Remove any existing callbacks
        heartbeatHandler.postDelayed(heartbeatRunnable!!, HEARTBEAT_INTERVAL_MS.toLong())

        // Also start test messages for ACK verification
        // startTestMessages();
    }

    override fun sendUnpair() {
        sendJsonWithoutAck(JSONObject().put("type", "unpair"), true)
    }

    override fun sendPing() {
        sendJsonWithoutAck(JSONObject().put("type", "ping"))
    }

    /**
     * Enable or disable receiving custom GATT audio from the glasses microphone.
     * @param enable True to enable, false to disable.
     */
    override fun sendEnableCustomAudioTxMessage(enable: Boolean) {
        try {
            val cmd = JSONObject()
            cmd.put("C", "enable_custom_audio_tx")
            val enableObj = JSONObject()
            enableObj.put("enable", enable)
            cmd.put("B", enableObj.toString())

            val jsonStr = cmd.toString()
            Bridge.log("LIVE: Sending hrt command: " + jsonStr)
            val packedData =
                    K900ProtocolUtils.packDataToK900(
                            jsonStr.toByteArray(StandardCharsets.UTF_8),
                            K900ProtocolUtils.CMD_TYPE_STRING,
                            k900LengthEndian()
                    )

            queueData(packedData)
        } catch (e: JSONException) {
            Log.e(TAG, "Error creating enable_custom_audio_tx command", e)
        }
    }

    override fun requestBatteryK900() {
        try {
            val cmdObject = JSONObject()
            cmdObject.put("C", "cs_batv") // Video command
            cmdObject.put("V", 1) // Version is always 1
            cmdObject.put("B", "") // Add the body
            val jsonStr = cmdObject.toString()
            Bridge.log("LIVE: Sending hotspot command: " + jsonStr)
            val packedData =
                    K900ProtocolUtils.packDataToK900(
                            jsonStr.toByteArray(StandardCharsets.UTF_8),
                            K900ProtocolUtils.CMD_TYPE_STRING,
                            k900LengthEndian()
                    )
            queueData(packedData)
        } catch (e: JSONException) {
            Log.e(TAG, "Error creating video command", e)
        }
    }

    override fun sendGlassesMediaVolumeGetCommand(): Boolean {
        try {
            val cmdObject = JSONObject()
            cmdObject.put("C", "cs_getvol")
            cmdObject.put("V", 1)
            cmdObject.put("B", "")
            val jsonStr = cmdObject.toString()
            val packedData =
                    K900ProtocolUtils.packDataToK900(
                            jsonStr.toByteArray(StandardCharsets.UTF_8),
                            K900ProtocolUtils.CMD_TYPE_STRING,
                            k900LengthEndian()
                    )
            Bridge.log("LIVE: AUDIO: Sending cs_getvol command: " + jsonStr)
            queueData(packedData, onDequeued = ::startGlassesMediaVolumeTimeoutOnceSent)
            return true
        } catch (e: JSONException) {
            Log.e(TAG, "Error creating cs_getvol", e)
            return false
        }
    }

    override fun sendGlassesMediaVolumeSetCommand(level: Int): Boolean {
        val clamped = Math.max(0, Math.min(15, level))
        try {
            val bData = JSONObject()
            bData.put("vol", clamped)
            val cmdObject = JSONObject()
            cmdObject.put("C", "cs_vol")
            cmdObject.put("V", 1)
            cmdObject.put("B", bData.toString())
            val jsonStr = cmdObject.toString()
            val packedData =
                    K900ProtocolUtils.packDataToK900(
                            jsonStr.toByteArray(StandardCharsets.UTF_8),
                            K900ProtocolUtils.CMD_TYPE_STRING,
                            k900LengthEndian()
                    )
            queueData(packedData, onDequeued = ::startGlassesMediaVolumeTimeoutOnceSent)
            return true
        } catch (e: JSONException) {
            Log.e(TAG, "Error creating cs_vol", e)
            return false
        }
    }

    override fun sendRebootMessage() {
        try {
            val json = JSONObject()
            json.put("type", "reboot")
            sendJson(json)
        } catch (e: JSONException) {
            Log.e(TAG, "Error creating reboot command", e)
        }
    }

    override fun advertiseFilePayloadCapabilityToBes() {
        if (!peerFilePayloadV2) return
        try {
            val command = JSONObject()
            command.put("C", "cs_file_payload")
            command.put("B", "{\"max\":" + K900ProtocolUtils.FILE_PACK_SIZE + "}")
            val packed =
                    K900ProtocolUtils.packDataToK900(
                            command.toString().toByteArray(StandardCharsets.UTF_8),
                            K900ProtocolUtils.CMD_TYPE_STRING,
                            k900LengthEndian()
                    )
            queueData(packed)
            Bridge.log(
                    "LIVE: 📦 Advertised file payload ceiling " +
                            K900ProtocolUtils.FILE_PACK_SIZE +
                            " to BES"
            )
        } catch (e: JSONException) {
            Log.e(TAG, "Failed to advertise file payload capability", e)
        }
    }

    /**
     * Claim or release RGB LED control authority from BES chipset
     * @param claimControl true to claim control, false to release
     */
    override fun sendRgbLedControlAuthority(claimControl: Boolean) {
        try {
            val bodyData = JSONObject()
            bodyData.put("on", claimControl)

            val command = JSONObject()
            command.put("C", "android_control_led")
            command.put("V", 1)
            command.put("B", bodyData.toString())

            Bridge.log(
                    "LIVE: " +
                            (if (claimControl) "📍 Claiming" else "📍 Releasing") +
                            " RGB LED control authority"
            )
            sendJson(command, false)
            rgbLedAuthorityClaimed = claimControl
        } catch (e: JSONException) {
            Log.e(TAG, "Error building RGB LED authority command", e)
        }
    }

    /**
     * Send BLE MTU config to glasses so they can adjust file packet sizes. The BES2700 chip on the
     * glasses truncates packets to 253 bytes (256 MTU - 3 ATT header) regardless of negotiated MTU.
     * By sending the actual MTU, glasses can use smaller packet sizes that fit within this limit.
     */
    override fun sendBleMtuConfig(mtu: Int) {
        try {
            val json = JSONObject()
            json.put("type", "set_ble_mtu")
            json.put("mtu", mtu)

            sendJson(json)
            Bridge.log("LIVE: 📦 Sent BLE MTU config to glasses: " + mtu)
        } catch (e: JSONException) {
            Log.e(TAG, "Error creating BLE MTU config message", e)
        }
    }

    override val micTuningFields: List<Pair<String, String>>
        get() = MIC_TUNING_FIELDS.map { it to it }

    override fun sendMicTuning(body: JSONObject, serialized: String) {

        val cmdObject = JSONObject()
        cmdObject.put("C", "cs_mictun")
        cmdObject.put("V", 1)
        cmdObject.put("B", body.toString())

        val packedData =
                K900ProtocolUtils.packDataToK900(
                        cmdObject.toString().toByteArray(StandardCharsets.UTF_8),
                        K900ProtocolUtils.CMD_TYPE_STRING,
                        k900LengthEndian()
                )
        if (packedData == null) {
            Bridge.log("LIVE: Failed to pack mic tuning command")
            return
        }
        queueData(packedData)
        lastSentMicTuningBody = serialized

    }

    override val wearIntervalKey: String
        get() = "interval"

    /** [command] with [body] on Mentra Live, request [type] on Mentra Live 2. */
    override fun sendWearCommand(command: String, type: String, body: JSONObject) {
        try {
            val cmdObject = JSONObject()
            cmdObject.put("C", command)
            cmdObject.put("V", 1)
            cmdObject.put("B", body.toString())
            val packedData =
                    K900ProtocolUtils.packDataToK900(
                            cmdObject.toString().toByteArray(StandardCharsets.UTF_8),
                            K900ProtocolUtils.CMD_TYPE_STRING,
                            k900LengthEndian()
                    )
            if (packedData == null) {
                Bridge.log("LIVE: Failed to pack " + command)
                return
            }
            Bridge.log("LIVE: 👓 " + command + " " + body.toString())
            queueData(packedData)
        } catch (e: JSONException) {
            Log.e(TAG, "Error creating " + command, e)
        }
    }

    /** [command] with [body] on Mentra Live, request [type] on Mentra Live 2. */
    override fun sendMicTuningCommand(command: String, type: String, body: JSONObject) {
        try {
            val cmdObject = JSONObject()
            cmdObject.put("C", command)
            cmdObject.put("V", 1)
            cmdObject.put("B", body.toString())
            val packedData =
                    K900ProtocolUtils.packDataToK900(
                            cmdObject.toString().toByteArray(StandardCharsets.UTF_8),
                            K900ProtocolUtils.CMD_TYPE_STRING,
                            k900LengthEndian()
                    )
            if (packedData == null) {
                Bridge.log("LIVE: Failed to pack " + command)
                return
            }
            queueData(packedData)
        } catch (e: JSONException) {
            Log.e(TAG, "Error creating " + command, e)
        }
    }

    override val hasMicTuning: Boolean
        get() = peerMicTuning

    override fun setSwitch(glassesSwitch: GlassesSwitch, on: Boolean): Boolean {
        val type =
                when (glassesSwitch) {
                    GlassesSwitch.VOICE_ACTIVITY -> VOICE_ACTIVITY_DETECTION_SWITCH_TYPE
                    GlassesSwitch.LOUDNESS_GATE -> LOUDNESS_GATE_SWITCH_TYPE
                    GlassesSwitch.AUTO_POWER_OFF -> AUTO_POWER_OFF_SWITCH_TYPE
                }
        try {
            val body = JSONObject()
            body.put("type", type)
            body.put("switch", if (on) 1 else 0)

            val cmdObject = JSONObject()
            cmdObject.put("C", "cs_swit")
            cmdObject.put("V", 1)
            cmdObject.put("B", body.toString())
            if (glassesSwitch == GlassesSwitch.AUTO_POWER_OFF) {
                // Wake the MTK like iOS does: the ASG only sees the BES's mirror of this write while
                // it's awake, and a pair marked persist.mentra.wear_detection_off undoes it there.
                cmdObject.put("W", 1)
            }

            val packedData =
                    K900ProtocolUtils.packDataToK900(
                            cmdObject.toString().toByteArray(StandardCharsets.UTF_8),
                            K900ProtocolUtils.CMD_TYPE_STRING,
                            k900LengthEndian()
                    )
            if (packedData == null) {
                Bridge.log("LIVE: Failed to pack cs_swit type=$type")
                return false
            }
            queueData(packedData)
            Bridge.log("LIVE: Queued cs_swit type=$type switch=${if (on) 1 else 0}")
            return true
        } catch (e: JSONException) {
            Log.e(TAG, "Error creating cs_swit type=$type", e)
            return false
        }
    }

    /**
     * Send OTA start command to glasses. Called when user approves an update (onboarding or
     * background mode). Triggers glasses to begin download and installation.
     *
     * When [otaVersionUrl] is non-null it is sent as the `ota_version_url` field so the glasses
     * download from that manifest; asg_client's OtaCommandHandler reads and validates that field
     * (it must be an http(s) URL). A null url omits the field, leaving the glasses to fall back to
     * their default version manifest.
     */
    override fun sendOtaStart(otaVersionUrl: String?) {
        try {
            val json = JSONObject()
            json.put("type", "ota_start")
            if (otaVersionUrl != null) {
                json.put("ota_version_url", otaVersionUrl)
            }
            json.put("timestamp", System.currentTimeMillis())
            sendJson(json, true)
            Bridge.log("LIVE: 📱 Sending ota_start command to glasses")
        } catch (e: JSONException) {
            Log.e(TAG, "📱 Error creating ota_start command", e)
        }
    }

    override fun sendOtaQueryStatus() {
        try {
            val json = JSONObject()
            json.put("type", "ota_query_status")
            json.put("timestamp", System.currentTimeMillis())
            sendJson(json, true)
            Bridge.log("LIVE: 📱 Sending ota_query_status command to glasses")
        } catch (e: JSONException) {
            Log.e(TAG, "📱 Error creating ota_query_status command", e)
        }
    }

    override fun sendWifiAdbStateToPeer(enabled: Boolean, expectedBluetoothMac: String) {
        val generation = bleSessionGeneration.get()
        val identity = wifiAdbPeerIdentity
        if (!wifiAdbPeerMatches(expectedBluetoothMac, identity, generation,
                isConnected && bluetoothGatt != null && txCharacteristic != null)) {
            throw BluetoothSdkException("device_identity_changed", "The selected glasses identity or connection changed.")
        }
        val command = JSONObject().put("type", "set_wifi_adb_state").put("enabled", enabled)
        // Preserve the checked generation through framing and the existing BLE queue fence.
        if (!sendJson(command, true, true, generation)) {
            throw BluetoothSdkException("command_send_failed", "Could not queue Wi-Fi debugging for the selected glasses.")
        }
    }

    override fun sendWifiAdbState(enabled: Boolean) {
        Bridge.log("LIVE: 🔧 Sending Wi-Fi ADB state to glasses - enabled: " + enabled)
        try {
            val command = JSONObject()
            command.put("type", "set_wifi_adb_state")
            command.put("enabled", enabled)
            sendJson(command, true)
            Bridge.log("LIVE: 🔧 ✅ Wi-Fi ADB state command sent successfully")
        } catch (e: JSONException) {
            Log.e(TAG, "🔧 💥 Error creating Wi-Fi ADB state JSON", e)
        }
    }
}
