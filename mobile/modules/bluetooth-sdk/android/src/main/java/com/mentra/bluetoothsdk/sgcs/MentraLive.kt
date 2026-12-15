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

// Mentra
// old augmentos imports:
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

internal fun hasRequiredMentraLiveCoreCharacteristics(
        hasRxCharacteristic: Boolean,
        hasTxCharacteristic: Boolean,
): Boolean = hasRxCharacteristic && hasTxCharacteristic

internal fun isPendingMentraLivePairingTarget(
        connectedName: String,
        connectedAddress: String,
        pendingName: String,
        pendingAddress: String,
): Boolean {
    if (pendingAddress.isNotEmpty()) {
        return connectedAddress.equals(pendingAddress, ignoreCase = true)
    }
    return pendingName.isNotEmpty() && connectedName == pendingName
}

internal fun shouldRecoverConnectedMentraLivePairingTarget(
        isConnected: Boolean,
        connectedName: String,
        connectedAddress: String,
        pendingName: String,
        pendingAddress: String,
): Boolean =
        isConnected &&
                isPendingMentraLivePairingTarget(
                        connectedName,
                        connectedAddress,
                        pendingName,
                        pendingAddress,
                )

/**
 * Smart Glasses Communicator for Mentra Live (K900) glasses Uses BLE to communicate with the
 * glasses
 *
 * Note: Mentra Live glasses have no display capabilities, only camera and microphone. All
 * display-related methods are stubbed out and will log a message but not actually display anything.
 */
private fun jsonNullableString(json: org.json.JSONObject, key: String): String? {
    if (!json.has(key) || json.isNull(key)) return null
    val value = json.optString(key, "")
    return value.takeIf { it.isNotEmpty() }
}

class MentraLive : SGCManager() {
    private val besOtaHeartbeatGuard = BesOtaHeartbeatGuard()

    companion object {
        internal fun wifiAdbPeerMatches(expected: String, identity: Pair<Long, String>?, generation: Long, connected: Boolean): Boolean =
            connected && expected.matches(Regex("^(?:[0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2}$")) &&
                identity != null && identity.first == generation && identity.second.equals(expected, ignoreCase = true)

        private const val TAG = "Live"

        // Feature Flags
        // BLOCK_AUDIO_DUPLEX: When true, suspends LC3 mic while phone is playing audio via A2DP
        // to avoid overloading the MCU. Set to false to allow simultaneous A2DP + LC3 mic.
        private const val BLOCK_AUDIO_DUPLEX = false

        // LC3 frame size for Mentra Live
        private const val LC3_FRAME_SIZE = 40
        private const val VOICE_ACTIVITY_DETECTION_SWITCH_TYPE = 8
        private const val LOUDNESS_GATE_SWITCH_TYPE = 10
        private const val AUTO_POWER_OFF_SWITCH_TYPE = 11
        // Mentra Live 2: the settings the ASG client answers as requests, by type, each with the
        // setting its settings_ack names.
        private val MENTRA_LIVE_2_SETTINGS =
                mapOf(
                        MessageType.SET_GALLERY_SERVER_ENABLED to "gallery_server",
                        MessageType.SAVE_IN_GALLERY_MODE to "gallery_mode",
                        MessageType.CAMERA_FOV_SETTING to "camera_fov",
                        MessageType.CAMERA_FOV_OVERRIDE to "camera_fov_override",
                        MessageType.CAMERA_FOV_OVERRIDE_RELEASE to "camera_fov_override",
                        MessageType.CAMERA_TUNING_CONFIG to "camera_tuning",
                        MessageType.BUTTON_PHOTO_SETTING to "button_photo",
                        MessageType.BUTTON_VIDEO_RECORDING_SETTING to "button_video_recording",
                        MessageType.BUTTON_MAX_RECORDING_TIME to "button_max_recording_time",
                )
        // Longer than any SDK wait on a setting (an FOV change's is 45 s): the SDK's own wait ends it.
        private const val MENTRA_LIVE_2_SETTINGS_TIMEOUT_MS = 60_000L
        // Mentra Live 2: the IMU commands, which the ASG client answers as requests.
        private val MENTRA_LIVE_2_IMU_COMMANDS =
                setOf(
                        MessageType.IMU_SINGLE,
                        MessageType.IMU_STREAM_START,
                        MessageType.IMU_STREAM_STOP,
                        MessageType.IMU_SUBSCRIBE_GESTURE,
                        MessageType.IMU_UNSUBSCRIBE_GESTURE,
                )
        // Mic tuning field names, matching the BES cs_mictun body.
        private val MIC_TUNING_FIELDS =
                listOf("gain", "open", "close", "attack", "hang", "sp_open", "sp_close", "sp_hold")
        // Each mic tuning setting's name, then its field in Mentra Live 2's set_mic_tuning body.
        private val MENTRA_LIVE_2_MIC_TUNING_FIELDS =
                listOf(
                        "gain" to "gain",
                        "open" to "open",
                        "close" to "close",
                        "attack" to "attack",
                        "hang" to "hangover_frames",
                        "sp_open" to "speaker_open_threshold",
                        "sp_close" to "speaker_close_threshold",
                        "sp_hold" to "speaker_holdoff_frames"
                )
        private const val BES2700_MTU_LIMIT = 509
        private const val A2DP_CONNECT_MAX_ATTEMPTS = 5
        private const val A2DP_CONNECT_RETRY_MS = 800L
        private const val UNPAIR_FLUSH_MS = 400L
        /** Classic profile disconnects this soon after the app's own teardown are the app's. */
        private const val OWN_CLASSIC_TEARDOWN_MS = 10_000L
        /** Classic profiles going down this close together are one disconnect of the whole device. */
        private const val CLASSIC_DISCONNECT_PAIR_MS = 3_000L
        /** How long after the Classic drop the glasses must still be answering over BLE. */
        private const val CLASSIC_DISCONNECT_CONFIRM_MS = 2_000L
        // Longer than the glasses' bounded relay of one report (BES logs, two file transfers,
        // the phone POST), so an unreleased name cannot be reused while its report is in flight.
        internal const val INCIDENT_RELAY_OWNERSHIP_MS = 10 * 60_000L
        // The BES file arrives first and is older than the MTK ring. Hold it this long so the
        // MTK log can be uploaded before it; if the MTK file never arrives, upload it anyway.
        private const val BES_HOLD_MS = 30_000L
        // A link lost mid-transfer leaves the MTK file incomplete with no terminal event, so stop
        // waiting after the glasses' own 120 s limit on that transfer.
        private const val BES_MTK_WAIT_MAX_MS = 150_000L
        // The glasses delete a BES incident once they receive transfer_complete, so the phone
        // owns the only copy afterward. Keep that copy on disk and retry the Cloud POST on this
        // cadence until it is confirmed, surviving a connectivity outage or process death.
        private const val BES_RETRY_MS = 60_000L
        // Durable store for held BES logs whose Cloud upload has not yet been confirmed.
        private const val BES_HELD_DIR = "MentraLive_HeldBes"
        private const val GATT_DISCONNECT_TIMEOUT_MS = 2_000L
        private const val MTU_CALLBACK_TIMEOUT_MS = 3_000L
        private val gattTeardownBarrier = MentraLiveGattTeardownBarrier()

        // L2CAP CoC fast path: new BES2700 firmware registers an LE L2CAP CoC server on this
        // PSM. When the phone opens the channel, the glasses send file packets over it instead
        // of GATT FILE_READ notifications. Phone→glasses traffic stays on GATT.
        private const val L2CAP_FILE_PSM = 0x00C9
        // Mentra Live 2's message channel, opened as soon as GATT is ready: each message is
        // [length u16 LE][envelope] (design_docs/platform/connectivity/glasses-messages), to the
        // BES or through it to the ASG client. On Mentra Live 2 it is the only way messages go:
        // they wait in the glasses messages until it is open. The BES says its largest message
        // in `hello`. Mentra Live keeps GATT, unchanged.
        private const val L2CAP_MESSAGE_PSM = 0x00CB
        private const val FILE_PACKET_LOG_INTERVAL = 32

        // BLE UUIDs - updated to match K900 BES2800 MCU UUIDs for compatibility with both glass
        // types
        // CRITICAL FIX: Swapped TX and RX UUIDs to match actual usage from central device
        // perspective
        // In BLE, characteristic names are from the perspective of the device that owns them:
        // - From peripheral's perspective: TX is for sending, RX is for receiving
        // - From central's perspective: RX is peripheral's TX, TX is peripheral's RX
        private val SERVICE_UUID: UUID = UUID.fromString("00004860-0000-1000-8000-00805f9b34fb")
        // 000070FF-0000-1000-8000-00805f9b34fb
        private val RX_CHAR_UUID: UUID =
                UUID.fromString(
                        "000070FF-0000-1000-8000-00805f9b34fb"
                ) // Central receives on peripheral's TX
        private val TX_CHAR_UUID: UUID =
                UUID.fromString(
                        "000071FF-0000-1000-8000-00805f9b34fb"
                ) // Central transmits on peripheral's RX
        private val CLIENT_CHARACTERISTIC_CONFIG_UUID: UUID =
                UUID.fromString("00002902-0000-1000-8000-00805f9b34fb")

        // BES => PHONE
        private val FILE_READ_UUID: UUID = UUID.fromString("000072FF-0000-1000-8000-00805f9b34fb")
        private val FILE_WRITE_UUID: UUID = UUID.fromString("000073FF-0000-1000-8000-00805f9b34fb")

        private val LC3_READ_UUID: UUID = UUID.fromString("6E400002-B5A3-F393-E0A9-E50E24DCCA9E")
        private val LC3_WRITE_UUID: UUID = UUID.fromString("6E400003-B5A3-F393-E0A9-E50E24DCCA9E")

        // The BES's own update service: the BES update channel, which ends at the BES.
        private val BES_UPDATE_SERVICE_UUID: UUID = UUID.fromString("66666666-6666-6666-6666-666666666666")
        private val BES_UPDATE_CHAR_UUID: UUID = UUID.fromString("77777777-7777-7777-7777-777777777777")
        /** How many times a BES update operation waits out a busy GATT client (an RSSI read) before failing. */
        /** The status a GATT operation finishes with when Android would not start it. */
        private const val GATT_OPERATION_NOT_STARTED = -1

        /**
         * The one wait in reconnecting, for when listening again at once would only repeat a
         * refusal: Android refused the reconnect scan (too many scanners, throttled), or the
         * glasses refused this phone. The owner-rejection streak counts refusals at most once per
         * 2 s and needs them over 45 s, so refusals retried at once would loop without ever
         * standing down.
         */
        private const val RECONNECT_RETRY_MS = 5_000L

        private const val MENTRA_MANUFACTURER_ID = 0xB822
        /** `phone_hello.pairing_protocol`: this SDK speaks ownership transfer v4. */
        private const val PAIRING_PROTOCOL_VERSION = 4

        private fun manufacturerData(result: ScanResult): ByteArray? {
            return result.scanRecord?.getManufacturerSpecificData(MENTRA_MANUFACTURER_ID)
        }

        private fun isPairingDiscoverable(result: ScanResult): Boolean {
            return MentraLivePairingAdvertisementParser.parse(manufacturerData(result))?.pairingMode ==
                    true
        }

        /**
         * Bonded-device and reconnect recovery, when no advertisement is available.
         * Null is not Mentra Live.
         */
        fun modelForName(name: String?): String? = MentraDiscovery.knownNameModel(name)

        /**
         * Model ID wins over the name. A null ID is the no-advertisement recovery in
         * [modelForName], not a scan-response packet: scan classification is [MentraDiscovery].
         */
        fun modelForAdvertisement(modelId: Int?, name: String?): String? {
            if (modelId == null) return modelForName(name)
            return when (modelId) {
                MentraLivePairingAdvertisementParser.MODEL_ID_LIVE -> DeviceTypes.LIVE
                MentraLivePairingAdvertisementParser.MODEL_ID_LIVE_2 -> DeviceTypes.LIVE_2
                else -> null
            }
        }

        private fun advertisesPairingFlag(result: ScanResult): Boolean {
            return MentraLivePairingAdvertisementParser.parse(manufacturerData(result)) != null
        }

        private fun parseSecurePairingTrailer(result: ScanResult): Triple<Boolean, String?, Boolean> {
            val advertisement =
                    MentraLivePairingAdvertisementParser.parse(manufacturerData(result))
                            ?: return Triple(false, null, false)
            result.device?.address?.let { secureTrailerScanMemory.noteSecureTrailer(it) }
            return Triple(advertisement.pairingMode, advertisement.pairingCode, true)
        }

        /**
         * Addresses advertising the secure-pairing trailer in the current scan; survives SGC
         * recreation and clears at each [startScan].
         */
        private val secureTrailerScanMemory = MentraLiveSecureTrailerScanMemory()

        fun isMentraLiveBluetoothName(name: String?): Boolean {
            if (name.isNullOrEmpty()) {
                return false
            }
            return name == "Xy_A" ||
                    name.startsWith("XyBLE_") ||
                    name.startsWith("MENTRA_LIVE_BLE") ||
                    name.startsWith("MENTRA_LIVE_BT") ||
                    name.lowercase().startsWith("mentra_live") ||
                    // Mentra Live 2 (MentraLive2_XXXX): a name older app versions don't list.
                    name.lowercase().startsWith("mentralive2_")
        }

        private fun safeBondedDeviceName(device: BluetoothDevice): String {
            return try {
                device.name ?: ""
            } catch (_: SecurityException) {
                ""
            } catch (_: Exception) {
                ""
            }
        }

        private fun removeBondStandalone(device: BluetoothDevice): Boolean {
            return try {
                val method = device.javaClass.getMethod("removeBond")
                val result = method.invoke(device) as Boolean
                Bridge.log(
                        "LIVE: CTKD: removeBond " +
                                safeBondedDeviceName(device) +
                                " (" +
                                device.address +
                                ") result=" +
                                result
                )
                result
            } catch (e: Exception) {
                Bridge.log("LIVE: CTKD: removeBond error: " + e.message)
                false
            }
        }

        private fun invokeHiddenProfileDisconnectStandalone(
                proxy: BluetoothProfile,
                device: BluetoothDevice,
                proxyClass: Class<*>,
                label: String
        ) {
            try {
                val state = proxy.getConnectionState(device)
                if (state == BluetoothProfile.STATE_CONNECTED ||
                                state == BluetoothProfile.STATE_CONNECTING
                ) {
                    val disconnectMethod =
                            proxyClass.getMethod("disconnect", BluetoothDevice::class.java)
                    val result = disconnectMethod.invoke(proxy, device) as Boolean
                    Bridge.log(
                            "LIVE: Classic: " +
                                    label +
                                    " disconnect " +
                                    device.address +
                                    " result=" +
                                    result
                    )
                }
            } catch (e: Exception) {
                Bridge.log("LIVE: Classic: " + label + " disconnect error: " + e.message)
            }
        }

        private fun requestProfileDisconnectStandalone(
                context: Context,
                adapter: BluetoothAdapter,
                profile: Int,
                device: BluetoothDevice,
                proxyClass: Class<*>,
                label: String
        ) {
            try {
                adapter.getProfileProxy(
                        context,
                        object : BluetoothProfile.ServiceListener {
                            override fun onServiceConnected(
                                    profileType: Int,
                                    proxy: BluetoothProfile
                            ) {
                                if (profileType != profile) {
                                    return
                                }
                                try {
                                    invokeHiddenProfileDisconnectStandalone(
                                            proxy,
                                            device,
                                            proxyClass,
                                            label
                                    )
                                } finally {
                                    try {
                                        adapter.closeProfileProxy(profile, proxy)
                                    } catch (_: Exception) {
                                    }
                                }
                            }

                            override fun onServiceDisconnected(profileType: Int) {}
                        },
                        profile
                )
            } catch (e: Exception) {
                Bridge.log("LIVE: Classic: request " + label + " proxy failed: " + e.message)
            }
        }

        /**
         * Drop A2DP/HFP + removeBond for every bonded Mentra Live unit. Safe when no SGC
         * instance exists — [DeviceManager.forget] often runs after disconnect() nulled sgc
         * (abandonAttempt), which previously skipped MentraLive.forget() entirely and left
         * Classic ACL up so glasses never re-advertised. With [removeBonds] false the bonds stay:
         * glasses that keep former owners' keys (pairing-spec V9) take this phone back with them.
         */
        @JvmStatic
        @JvmOverloads
        fun unbondBondedMentraLiveDevices(
                context: Context?,
                extraAddress: String? = null,
                removeBonds: Boolean = true,
        ) {
            if (context == null) {
                Bridge.log("LIVE: CTKD: unbondBondedMentraLiveDevices — no context")
                return
            }
            val adapter =
                    try {
                        (context.getSystemService(Context.BLUETOOTH_SERVICE) as? BluetoothManager)
                                ?.adapter
                    } catch (e: Exception) {
                        Bridge.log("LIVE: CTKD: unbond — adapter error: " + e.message)
                        null
                    }
            if (adapter == null) {
                Bridge.log("LIVE: CTKD: unbond — BluetoothAdapter unavailable")
                return
            }
            val bonded =
                    try {
                        adapter.bondedDevices?.toList().orEmpty()
                    } catch (e: Exception) {
                        Bridge.log("LIVE: CTKD: unbond — cannot list bonded: " + e.message)
                        emptyList()
                    }
            val extra = extraAddress?.uppercase()
            val targets =
                    bonded.filter {
                        isMentraLiveBluetoothName(safeBondedDeviceName(it)) ||
                                (extra != null && it.address.equals(extra, ignoreCase = true))
                    }
            if (targets.isEmpty()) {
                Bridge.log("LIVE: CTKD: unbond — no bonded Mentra Live devices")
                return
            }
            for (device in targets) {
                Bridge.log(
                        "LIVE: CTKD: tearing down bonded Mentra Live " +
                                safeBondedDeviceName(device) +
                                " (" +
                                device.address +
                                ")"
                )
                requestProfileDisconnectStandalone(
                        context,
                        adapter,
                        BluetoothProfile.A2DP,
                        device,
                        BluetoothA2dp::class.java,
                        "A2DP"
                )
                requestProfileDisconnectStandalone(
                        context,
                        adapter,
                        BluetoothProfile.HEADSET,
                        device,
                        BluetoothHeadset::class.java,
                        "HFP"
                )
                if (removeBonds) removeBondStandalone(device)
            }
            if (!removeBonds) {
                Bridge.log("LIVE: CTKD: bonds kept, the glasses keep former owners' keys")
                return
            }
            Handler(Looper.getMainLooper())
                    .postDelayed({ retryUnbondIfStillPaired(context, extraAddress) }, 700)
        }

        private fun retryUnbondIfStillPaired(context: Context?, extraAddress: String?) {
            if (context == null) {
                return
            }
            val adapter =
                    try {
                        (context.getSystemService(Context.BLUETOOTH_SERVICE) as? BluetoothManager)
                                ?.adapter
                    } catch (_: Exception) {
                        null
                    }
                            ?: return
            val extra = extraAddress?.uppercase()
            val leftover =
                    try {
                        adapter.bondedDevices?.toList().orEmpty()
                    } catch (_: Exception) {
                        emptyList()
                    }
                            .filter {
                                isMentraLiveBluetoothName(safeBondedDeviceName(it)) ||
                                        (extra != null &&
                                                it.address.equals(extra, ignoreCase = true))
                            }
            if (leftover.isEmpty()) {
                Bridge.log("LIVE: CTKD: unbond verify — no Mentra Live bonds remain")
                return
            }
            for (device in leftover) {
                Bridge.log(
                        "LIVE: CTKD: unbond retry still paired " +
                                safeBondedDeviceName(device) +
                                " (" +
                                device.address +
                                ") bondState=" +
                                device.bondState
                )
                removeBondStandalone(device)
            }
        }

        /** The one Mentra Live this phone is bonded with. Null when there is none, several, or no permission to read bonds. */
        fun soleBondedMentraLive(context: Context?): BluetoothDevice? {
            val adapter =
                    (context?.getSystemService(Context.BLUETOOTH_SERVICE) as? BluetoothManager)
                            ?.adapter
                            ?: return null
            return try {
                adapter.bondedDevices
                        ?.filter { isMentraLiveBluetoothName(safeBondedDeviceName(it)) }
                        ?.singleOrNull()
            } catch (e: Exception) {
                Bridge.log("LIVE: Unable to read bonded devices: " + e.message)
                null
            }
        }

        // Keep-alive parameters
        private const val KEEP_ALIVE_INTERVAL_MS = 5000 // 5 seconds
        private const val CONNECTION_TIMEOUT_MS = 30000 // 30 seconds

        // Heartbeat parameters
        private const val HEARTBEAT_INTERVAL_MS = 30000 // 30 seconds
        // Grace period before an unanswered BLE wire v2 handshake is re-armed for retry,
        // and the per-session cap on automatic retries (see sendWireHandshake).
        private const val WIRE_HANDSHAKE_RETRY_GRACE_MS = 5000L
        private const val WIRE_HANDSHAKE_MAX_ATTEMPTS = 3
        private const val BATTERY_REQUEST_EVERY_N_HEARTBEATS = 10 // Every 10 heartbeats (5 minutes)
        private const val RSSI_READ_INTERVAL_MS = 10000L // 10 seconds

        // Micbeat parameters - periodically enable custom audio TX
        private const val MICBEAT_INTERVAL_MS = (1000L * 60) * 30 // micbeat every 30 minutes

        // Device settings
        private const val PREFS_NAME = "MentraLivePrefs"
        private const val PREF_DEVICE_NAME = "LastConnectedDeviceName"

        // A Core token older builds kept in plain SharedPreferences. Deleted, never read.
        private const val LEGACY_AUTH_PREFS_NAME = "augmentos_auth_prefs"
        private const val LEGACY_KEY_CORE_TOKEN = "core_token"

        private const val MAX_BONDING_RETRIES = 3
        private const val BONDING_RETRY_DELAY_MS =
                1500L // Delay before retry to let user see dialog again

        private const val CORE_TOKEN_MAX_RETRIES = 3
        private const val CORE_TOKEN_RETRY_DELAY_MS = 250L

        // Rate limiting - minimum delay between BLE characteristic writes
        private const val MIN_SEND_DELAY_MS = 160L // 160ms minimum delay (increased from 100ms)
        private const val SIGNIFICANT_BLE_TRACE_DELAY_MS = 250L
        private const val SIGNIFICANT_BLE_TRACE_QUEUE_SIZE = 5

        // File transfer management
        private const val FILE_SAVE_DIR = "MentraLive_Images"
        /** Cache folder for photos kept on the phone (`capturePhoto`); the caller moves each file out. */
        private const val LOCAL_PHOTO_DIR = "mentra_local_photos"
        /** Stand-in upload target the glasses are given for a local photo. Never contacted. */
        private const val LOCAL_PHOTO_TARGET = "phone://local-photo"

        // Glasses media volume (K900 cs_getvol / cs_vol, sr_getvol / sr_vol)
        private const val GLASSES_MEDIA_VOLUME_TIMEOUT_MS = 2000

        // Message tracking for reliable delivery
        private const val ACK_TIMEOUT_MS = 2000L // 2 seconds
        private const val MAX_RETRY_ATTEMPTS = 3
        // The service app answers request_version within a second.
        private const val VERSION_INFO_ANSWER_MS = 3000L
        private const val RETRY_DELAY_MS = 1000L // 1 second base delay

        // Periodic test message for ACK testing
        private const val TEST_MESSAGE_INTERVAL_MS = 5000 // 5 seconds

        private const val DEBUG_VIDEO_INTERVAL_MS = 5000 // 5 seconds

        // SOC readiness check parameters
        private const val READINESS_CHECK_INTERVAL_MS = 2500 // every 2.5 seconds

        // LC3 Audio Logging and Saving
        private const val LC3_LOGGING_ENABLED = true
        private const val LC3_SAVING_ENABLED = true
        private const val LC3_LOG_DIR = "lc3_audio_logs"

        /** Convert bytes to hex string for debugging */
        private fun bytesToHex(bytes: ByteArray): String {
            val sb = StringBuilder()
            for (b in bytes) {
                sb.append(String.format("%02X ", b))
            }
            return sb.toString()
        }
    }

    var savedDeviceName = ""

    // Local-only fields (not in parent SGCManager)
    private var buildNumberInt = 0 // Build number as integer for version checks
    private var peerWireProtocolVersion = 0
    private var useBinaryWireProtocol = false
    private var wireHandshakeQueued = false
    private var wireHandshakeAttempts = 0
    // Session generation in which the LAST outgoing v2 handshake was sent. A handshake
    // reply only activates v2 when it answers a handshake from the CURRENT epoch - a
    // stale handshake that survived in flight across an epoch reset must not flip the
    // new session to v2 before it negotiated its own build and capabilities.
    private var wireHandshakeSentGeneration = -1
    // Bumped on every BLE session reset; scheduled handshake-retry callbacks capture it
    // and no-op if the session changed, so a timer from a dead session can't poke a new one.
    private var wireSessionGeneration = 0
    // Negotiated K900 STRING length endianness for the phone<->glasses BLE link. Defaults to
    // legacy big-endian; upgraded to little-endian only when the glasses advertise wire_caps.k900_le
    // (or a v2 binary handshake succeeds, which implies wire-v2 LE).
    private var peerK900Le = false
    private var peerWireCapsBinary = false
    private var peerFilePayloadV2 = false
    // Firmware understands cs_mictun / cs_micst / cs_micrms. Nothing mic-tuning
    // related goes on the wire until this is seen.
    private var peerMicTuning = false
    private var peerWearTuning = false
    // Connect-time dedupe. Three paths push mic tuning when a link comes up
    // (sendUserSettings, the wire_caps advertisement, the engine's settings
    // replay) and the wire_caps parse re-runs on every glasses_ready, so a
    // single connect used to cost two identical cs_mictun and several
    // cs_wearst. The glasses only lose tuning state on BLE disconnect, so an
    // identical body within one link is a no-op and is dropped here. Both
    // reset when the link drops (updateConnectionState -> DISCONNECTED).
    private var lastSentMicTuningBody: String? = null
    private var wearTuningQueriedThisLink = false
    // Tuning generation echoed by the last sr_mictun / sr_micst. An sr_micrms
    // measured before that revision describes a config we already replaced.
    private var micTuningGeneration = 0
    // Last observed glasses process session id (`sid` in glasses_ready / version_info_1).
    // The BES keeps the BLE link alive across asg_client restarts, so transport state
    // cannot signal a restart - a CHANGED (or newly appearing) sid is the restart signal.
    // Null = no sid observed this BLE session (legacy glasses, or none seen yet).
    private var glassesSessionId: String? = null
    // Last `glasses_ready.streamControlVersion`. Survives BluetoothSdkModule remounts
    // so a new MentraBluetoothSdk can seed StreamSessionState without another ready.
    private var streamControlVersion = 0
    // True once a glasses_ready completed on THIS physical BLE session; resets only with
    // the physical connection (never on heartbeat readiness flaps), so a first-seen sid
    // after an upgrade OTA is always detected as a restart.
    private var readinessCompletedThisBleSession = false
    // Readiness exchange the phone is waiting on. Every phone_ready carries it until the
    // matching glasses_ready arrives, so retries and the copies the BES buffers while the
    // glasses boot are one exchange: the glasses reset their transport once for it and answer
    // later copies without resetting. Both exchange fields are scoped to the BLE session.
    private var pendingReadyId: String? = null
    // `sid` of the glasses process whose glasses_ready this BLE session last handled.
    private var readyGlassesSessionId: String? = null
    // Note: appVersion, buildNumber, deviceModel, androidVersion
    // are inherited from SGCManager parent class

    // Version info: Flexible parsing - glasses can send any version_info* message with any fields
    // RN accumulates fields via setGlassesInfo({...state, ...info}) - no chunking/merging needed

    /**
     * The running scan is a reconnect scan: it listens for the saved glasses until they advertise
     * and then connects (see [handleReconnection]).
     */
    private var isReconnecting = false
    // Manual discovery/connect invalidates a pending reconnect scan retry.
    private var reconnectGeneration = 0
    // Pair Glasses discovery is an explicit no-reconnect zone. It ends only when
    // the user selects a scan result (connectById) or the manager is torn down.
    private var manualDiscoveryActive = false
    // State tracking
    private var context: Context? = null
    // private PublishSubject<JSONObject> dataObservable;
    private var bluetoothAdapter: BluetoothAdapter? = null
    private var bluetoothScanner: BluetoothLeScanner? = null
    @Volatile private var bluetoothGatt: BluetoothGatt? = null
    private val gattLifecycleHandler = Handler(Looper.getMainLooper())
    // Owned exclusively by the main looper, including callback validation and mutation.
    private var gattEpoch = 0L
    private var connectionRequestEpoch = 0L
    @Volatile private var gattTeardownToken: Long? = null
    @Volatile private var gattTeardownTimeoutRunnable: Runnable? = null
    private var connectedDevice: BluetoothDevice? = null

    private var txCharacteristic: BluetoothGattCharacteristic? = null
    private var rxCharacteristic: BluetoothGattCharacteristic? = null
    private var lc3ReadCharacteristic: BluetoothGattCharacteristic? = null
    private var lc3WriteCharacteristic: BluetoothGattCharacteristic? = null
    private var besUpdateCharacteristic: BluetoothGattCharacteristic? = null
    /** The open BES update channel, which this link routes its GATT callbacks to. */
    @Volatile private var besUpdateChannel: MentraLiveBesUpdateChannel? = null
    private var handler = Handler(Looper.getMainLooper())
    private val fileProcessingThread =
            HandlerThread("MentraLive-FileProcessing").apply { start() }
    private val fileProcessingHandler = Handler(fileProcessingThread.looper)
    private var scheduler: ScheduledExecutorService? = null
    private var isScanning = false
    // Prevent an old scan timeout from stopping a newer manual scan.
    private var scanGeneration = 0
    private var isConnecting = false
    private var isKilled = false

    /**
     * Ends the pairing-mode pause at its deadline. The pause itself lives in
     * [MentraLivePairingStateStore] so it survives this instance.
     */
    private var pairingPauseEndRunnable: Runnable? = null
    /** `phone_hello` / `pair_select` went out on this GATT session. */
    @Volatile private var phoneHelloSentThisSession = false
    @Volatile private var pairSelectSentThisSession = false
    /** Fails an explicit secure pair if bonding never reaches a terminal state. */
    private var secureBondWaitRunnable: Runnable? = null
    /**
     * glasses_ready arrived during an explicit secure pair but readiness is parked until the
     * glasses report `owner_committed` (and the BLE bond exists). Mirrors iOS
     * `awaitingSecurePairingConfirmation`.
     */
    @Volatile private var awaitingSecurePairingConfirmation = false
    /** The glasses' `pairing_info` reported `owner_committed` on this GATT session. */
    @Volatile private var securePairingConfirmed = false
    /** `secure_pairing_capable` from this GATT session's `pairing_info`; null before one arrives. */
    @Volatile private var sessionPairingInfoSecure: Boolean? = null
    /** `pairing_info` has arrived on this GATT session. CTKD waits for it on an explicit secure pair. */
    private val pairingInfoSeen: Boolean
        get() = sessionPairingInfoSecure != null
    /**
     * glasses_ready arrived during an explicit pair whose target's secure capability is unknown;
     * readiness is parked until `pairing_info` arrives or the unknown-capability wait ends.
     */
    @Volatile private var awaitingPairingInfoForReadiness = false
    /** The unknown-capability wait ran out on this GATT session: the target counts as legacy. */
    @Volatile private var unknownCapabilityWaitExpired = false
    private var unknownCapabilityWaitRunnable: Runnable? = null
    /** Clears `mentra_live_secure_firmware` when a ready session never sends `pairing_info`. */
    private var secureFirmwareRefreshRunnable: Runnable? = null
    /** elapsedRealtime of the last GATT link that was not an explicit pairing attempt. */
    private var lastAutoReconnectLinkAt: Long? = null
    /** elapsedRealtime of the app's last own A2DP/HFP teardown. */
    private var lastOwnClassicTeardownAt: Long? = null
    /** elapsedRealtime when Android started disconnecting each Classic profile. */
    private val classicDisconnectingAt = mutableMapOf<ClassicAudioProfile, Long>()
    private var classicDisconnectCheck: Runnable? = null
    /** elapsedRealtime of the last message from the glasses. */
    private var lastInboundAt = 0L
    /** Hold GATT teardown until the unpair write can leave the phone. */
    private var unpairFlushPending = false
    private var unpairFlushRunnable: Runnable? = null

    // CTKD (Cross-Transport Key Derivation) support for BES devices
    private var isBondingReceiverRegistered = false
    private var bondingReceiver: BroadcastReceiver? = null
    private var bondingRetryCount = 0
    private var classicAudioReceiver: BroadcastReceiver? = null
    private var isClassicAudioReceiverRegistered = false
    private val classicAudioConnectionTracker =
            ClassicAudioConnectionTracker { connected ->
                DeviceStore.apply("glasses", "bluetoothClassicConnected", connected)
            }

    // Pairing timing diagnostics (filter logcat: PAIRING_TIMING)
    private var pairingTimingActive = false
    private var pairingTimingStartMs = 0L
    private var pairingTimingLastMs = 0L

    // A2DP profile connection for already-bonded devices
    private var a2dpProfile: BluetoothA2dp? = null
    private var isA2dpProxyRegistered = false
    private var a2dpConnectAttempts = 0
    private val classicAudioServiceDiscovery =
            ClassicAudioServiceDiscovery(handler, CONNECTION_TIMEOUT_MS.toLong()) {
                Bridge.log("LIVE: Classic: $it")
            }

    private data class OutgoingBleCommandTraceInfo(
            val commandType: String,
            val requestId: String?,
            val appId: String?,
            val messageId: Long?
    )

    private data class BleWriteTrace(
            val sequence: Long,
            val commandType: String,
            val requestId: String?,
            val appId: String?,
            val messageId: Long?,
            val chunkId: String?,
            val chunkIndex: Int?,
            val totalChunks: Int?,
            val payloadBytes: Int?,
            val packedBytes: Int,
            val wakeup: Boolean,
            val chunked: Boolean,
            val queuedAtMs: Long
    )

    /** Where a queued GATT operation goes: the message characteristic, or the BES update channel. */
    /** What a queued GATT operation is: who issued it, and so who gets its completion. */
    private enum class GattTarget { MESSAGE, BES_UPDATE_WRITE, BES_UPDATE_SUBSCRIPTION }

    private data class QueuedBleWrite(
            val data: ByteArray,
            val trace: BleWriteTrace?,
            val target: GattTarget = GattTarget.MESSAGE,
    )

    private val sendQueue = BleSendQueue<QueuedBleWrite>()

    override fun afterQueuedWritesSent(callback: () -> Unit) =
            sendQueue.afterQueuedWritesLeave(callback)
    private val bleWriteTraceSequence = AtomicLong(1)
    /**
     * The one GATT operation Android has outstanding on this link, started by [processSendQueue];
     * its callback finishes it ([finishGattOperation]). Once notification setup is done the send
     * queue owns the link ([gattQueueOpen]): every operation goes through it.
     */
    private var inFlightOperation: QueuedBleWrite? = null
    private var inFlightOperationStartedAtMs = 0L
    private var gattQueueOpen = false
    // Queue for serializing BLE descriptor writes (only one GATT operation at a time)
    private val pendingDescriptorWrites = ConcurrentLinkedQueue<BluetoothGattDescriptor>()
    private var isDescriptorWriteInProgress = false
    private var notificationsEnabled =
            false // Track if enableNotifications was already called this connection
    private val mtuSetupGate = MentraLiveMtuSetupGate()
    private var mtuSetupToken: Long? = null
    private var mtuWatchdogRunnable: Runnable? = null
    private var connectionTimeoutRunnable: Runnable? = null
    private var connectionTimeoutHandler = Handler(Looper.getMainLooper())
    private var processSendQueueRunnable: Runnable? = null
    private var coreTokenRetryCount = 0
    // Current MTU size
    private var currentMtu = 23 // Default BLE MTU

    // Audio microphone state tracking
    private var shouldUseGlassesMic = false // Whether to use glasses microphone for audio input
    private var isMicrophoneEnabled = false // Track current microphone state

    // LC3 Mic suspend/resume state machine for A2DP conflict avoidance
    // When phone plays audio via A2DP while LC3 mic is active, it overloads the MCU
    // So we temporarily suspend the LC3 mic during phone audio playback
    private var micIntentEnabled = false // User/system WANTS mic enabled
    private var micSuspendedForAudio = false // Mic temporarily suspended due to phone audio
    override val isMicSuspendedForAudio: Boolean
        get() = micSuspendedForAudio
    private var phoneAudioMonitor: PhoneAudioMonitor? = null
    private var micOnCount = 0
    private var micOffCount = 0

    private var lastSendTimeMs = 0L // Timestamp of last send

    // Local state tracking (not in parent SGCManager)
    private var isCharging = false // Charging status (batteryLevel is in parent)
    @Volatile private var wifiAdbPeerIdentity: Pair<Long, String>? = null
    private var isConnected = false

    // File transfer management
    private var activeFileTransfers = ConcurrentHashMap<String, FileTransferSession>()

    // BLE photo transfer tracking
    private var blePhotoTransfers: MutableMap<String, BlePhotoTransfer> = ConcurrentHashMap()
    private val lastBleImgNumber = java.util.concurrent.atomic.AtomicLong(0)

    /**
     * A Bluetooth image ID no other transfer of this process has: the clock's milliseconds, or one
     * past the last ID when two requests fall in the same millisecond (a burst, concurrent fetches).
     */
    private fun nextBleImgId(): String {
        val number = lastBleImgNumber.updateAndGet { last -> maxOf(System.currentTimeMillis(), last + 1) }
        return "I" + String.format("%09d", number % 1000000000)
    }

    /** Expected incident log relay files from glasses (B… firmware, L… logcat). */
    private val bleIncidentLogRelays = ConcurrentHashMap<String, BleIncidentLogRelay>()
    private val heldBesLogs = ConcurrentHashMap<String, HeldBesLog>()
    // Files with a resume attempt or retry pending, so a reconnect doesn't start a second one.
    private val resumingBesFiles = ConcurrentHashMap.newKeySet<String>()

    // File packet reassembly buffer for handling fragmented BLE notifications
    // Android BLE stack delivers notifications in MTU-sized chunks (253 bytes with default MTU)
    // iOS CoreBluetooth delivers full packets, so this buffer is only needed on Android
    // Protocol: ## (start) + type + packSize + ... + data + verify + $$ (end)
    private var filePacketBuffer = ByteArray(64 * 1024) // 64KB max buffer
    private var filePacketBufferSize = 0
    private val filePacketBufferLock = Any()
    private var fileReadNotificationCount = 0 // Debug counter for FILE_READ notifications
    private val incomingChunkReassembler = MessageChunkReassembler()

    // L2CAP CoC fast path for incoming file transfers (see L2CAP_FILE_PSM).
    // The channel is read-only; all outgoing messages remain on GATT. When it can't be
    // opened (older firmware, Android < 10), GATT notifications remain the file path.
    private val enableL2capFilePath = true
    private var l2capFileChannel: MentraLiveL2capChannel? = null
    /** Mentra Live 2's message channel, while the BES offers it; null on Mentra Live. */
    @Volatile private var messageChannel: MentraLiveL2capChannel? = null
    /** The ASG client session readiness last ran for; null until it speaks on this link. */
    @Volatile private var readyAsgSession: Long? = null
    /** When the message channel opens again after the glasses close it. On the GATT lifecycle thread. */
    private val messageChannelReopen = MessageChannelReopen()

    private val connectionLock = Any()

    private var glassesMediaVolumeTimeoutRunnable: Runnable? = null
    private val glassesMediaVolumeLock = Any()
    private var pendingGetGlassesVolumeSuccess: Consumer<Map<String, Any>>? = null
    private var pendingGetGlassesVolumeError: Consumer<String>? = null
    private var pendingSetGlassesVolumeSuccess: Consumer<Map<String, Any>>? = null
    private var pendingSetGlassesVolumeError: Consumer<String>? = null

    private class BlePhotoTransfer(
            var bleImgId: String,
            var requestId: String,
            var webhookUrl: String?
    ) {
        /** A deferred photo's preview, of this size. */
        var preview: Boolean = false
        var previewWidth: Int? = null
        var previewHeight: Int? = null
        /** The photo stays on the phone as a file instead of being uploaded. */
        var localFile: Boolean = false
        var authToken: String? = null
        var session: FileTransferSession? = null
        var phoneStartTime: Long = System.currentTimeMillis() // When phone received the request
        var bleTransferStartTime: Long = 0 // When BLE transfer actually started
        var glassesCompressionDurationMs: Long = 0 // How long glasses took to compress
    }

    private enum class BleIncidentLogKind {
        FIRMWARE,
        LOGCAT
    }

    private class BleIncidentLogRelay(
            val fileBaseKey: String,
            val incidentId: String,
            val apiBaseUrl: String,
            val kind: BleIncidentLogKind,
            val tokenOwner: String?
    ) {
        val reservedAtMs: Long = SystemClock.elapsedRealtime()
        var session: FileTransferSession? = null
    }

    /** BES bytes kept on the phone until the MTK log for the same report has been uploaded. */
    private class HeldBesLog(
            val relay: BleIncidentLogRelay,
            val fileName: String,
            val bytes: ByteArray,
    ) {
        val savedAtMs: Long = SystemClock.elapsedRealtime()
        @Volatile var uploadStarted: Boolean = false
        var flush: Runnable? = null
    }

    // Inner class to track incoming file transfers
    internal class FileTransferSession(var fileName: String, var fileSize: Int, flags: Int = 0) {
        private val dynamicPayload = (flags and 0x0002) != 0
        // NOTE: fileSize may be "fake" (inflated) due to BES firmware workaround
        var actualPackSize =
                0 // Actual pack size from first received packet (for BES lie detection)
        var totalPackets: Int
        var expectedNextPacket = 0
        var receivedPackets = ConcurrentHashMap<Int, ByteArray>()
        var startTime: Long = System.currentTimeMillis()
        var isComplete = false
        var isAnnounced = false

        companion object {
            // BES2700 firmware hardcodes FILE_PACK_SIZE=400 when calculating totalPack.
            // We "lie" about fileSize to make BES expect correct packet count.
            // This constant must match the one in asg_client's FileTransferSession.
            private const val BES_HARDCODED_PACK_SIZE = 400
        }

        init {
            // Initialize with max expected packets - will be recalculated on first packet
            totalPackets =
                    (fileSize + K900ProtocolUtils.FILE_PACK_SIZE - 1) /
                            K900ProtocolUtils.FILE_PACK_SIZE
        }

        /**
         * Recalculate total packets based on actual pack size from received packet. Called when
         * first packet is received to handle variable pack sizes.
         *
         * Dynamic-payload headers carry the true byte count. Only legacy small packs use
         * the inflated-size workaround (multiples of BES_HARDCODED_PACK_SIZE).
         */
        fun recalculateTotalPackets(actualPackSize: Int) {
            if (actualPackSize <= 0 || actualPackSize > K900ProtocolUtils.FILE_PACK_SIZE) {
                return
            }

            this.actualPackSize = actualPackSize

            // Detect BES lie: if fileSize is exact multiple of 400, glasses used the lie strategy
            val isBesLie =
                    !dynamicPayload && (fileSize % BES_HARDCODED_PACK_SIZE == 0) &&
                            (actualPackSize < BES_HARDCODED_PACK_SIZE)

            val newTotalPackets: Int
            if (isBesLie) {
                // BES lie detected: totalPackets = fileSize / 400
                newTotalPackets = fileSize / BES_HARDCODED_PACK_SIZE
                Log.i(
                        "FileTransferSession",
                        "📦 BES Lie detected! fakeFileSize=" +
                                fileSize +
                                ", totalPackets=" +
                                newTotalPackets +
                                ", actualPackSize=" +
                                actualPackSize
                )
            } else {
                // Normal case: calculate based on actual pack size
                newTotalPackets = (fileSize + actualPackSize - 1) / actualPackSize
            }

            if (newTotalPackets != totalPackets) {
                Log.i(
                        "FileTransferSession",
                        "📦 Recalculating totalPackets: " +
                                totalPackets +
                                " -> " +
                                newTotalPackets +
                                " (packSize=" +
                                actualPackSize +
                                ", fileSize=" +
                                fileSize +
                                ")"
                )
                totalPackets = newTotalPackets
            }
        }

        fun addPacket(index: Int, data: ByteArray): Boolean {
            // The first packet seen can be the file's short last one (the ones before it lost on a
            // link still settling after a reconnect): a larger packet gives the real pack size.
            if (actualPackSize in 1 until data.size) recalculateTotalPackets(data.size)
            if (dynamicPayload && (index < 0 || index >= totalPackets || actualPackSize <= 0 ||
                            data.size != minOf(actualPackSize, fileSize - index * actualPackSize))) {
                return false
            }
            if (index >= 0 && index < totalPackets && !receivedPackets.containsKey(index)) {
                receivedPackets[index] = data

                // Update expected next packet if this was the one we were waiting for
                while (receivedPackets.containsKey(expectedNextPacket)) {
                    expectedNextPacket++
                }

                // Check if complete
                isComplete = (receivedPackets.size == totalPackets)
                return true
            }
            return false
        }

        // Check if this is the final packet (highest index we expect)
        fun isFinalPacket(index: Int): Boolean {
            return index == (totalPackets - 1)
        }

        // Check if we should trigger completion check (either complete or final packet received)
        fun shouldCheckCompletion(receivedIndex: Int): Boolean {
            return isComplete || isFinalPacket(receivedIndex)
        }

        // Get list of missing packet indices
        fun getMissingPackets(): MutableList<Int> {
            val missing = ArrayList<Int>()
            for (i in 0 until totalPackets) {
                if (!receivedPackets.containsKey(i)) {
                    missing.add(i)
                }
            }
            return missing
        }

        /**
         * Assemble file from received packets. NOTE: We calculate actual file size from received
         * data, NOT from header fileSize, because fileSize may be "fake" (inflated) due to BES
         * firmware workaround.
         */
        fun assembleFile(): ByteArray? {
            if (!isComplete) {
                return null
            }

            // Calculate actual file size by summing all received packet sizes
            var actualFileSize = 0
            for (i in 0 until totalPackets) {
                val packet = receivedPackets[i]
                if (packet != null) {
                    actualFileSize += packet.size
                }
            }

            Log.i(
                    "FileTransferSession",
                    "📦 Assembling file: headerFileSize=" +
                            fileSize +
                            ", actualFileSize=" +
                            actualFileSize +
                            ", totalPackets=" +
                            totalPackets
            )

            val fileData = ByteArray(actualFileSize)
            var offset = 0

            for (i in 0 until totalPackets) {
                val packet = receivedPackets[i]
                if (packet != null) {
                    System.arraycopy(packet, 0, fileData, offset, packet.size)
                    offset += packet.size
                }
            }

            return fileData
        }
    }

    // Note: WiFi state (wifiConnected, wifiSsid, wifiLocalIp) and hotspot state
    // (isHotspotEnabled, hotspotSsid, hotspotPassword, hotspotGatewayIp)
    // are inherited from SGCManager parent class

    // Heartbeat tracking
    private var heartbeatHandler = Handler(Looper.getMainLooper())
    private var heartbeatRunnable: Runnable? = null
    private var heartbeatCounter = 0
    private var glassesReady = false

    // RSSI tracking
    private var rssiReadHandler = Handler(Looper.getMainLooper())
    private var rssiReadRunnable: Runnable? = null
    @Volatile private var rssiReadInProgress = false

    // BES OTA progress tracking - only send to UI on 5% increments
    private var lastBesOtaProgress = -1

    // Cached OTA session context from last ota_status — used to fill in session fields for sr_adota
    private var cachedOtaSessionId: String? = null
    private var cachedOtaTotalSteps = 0
    private var cachedOtaCurrentStep = 0
    /**
     * Step type sequence (e.g. ["apk","bes"]) from last ota_status; used to compute BES weight in
     * sr_adota.
     */
    private var cachedOtaStepSequence: JSONArray? = null
    private var rgbLedAuthorityClaimed = false // Track if we've claimed RGB LED control from BES

    // Audio Pairing: Track readiness separately for BLE and audio (matches iOS implementation)
    private var glassesReadyReceived = false
    private var audioConnected = false
    // CTKD/A2DP must wait until GATT notifications are armed; starting Classic while the
    // BLE link is still discovering services commonly yields GATT status 19 on Samsung.
    private var ctkdInitiatedThisGattSession = false

    // Micbeat tracking - periodically enable custom audio TX
    private var micBeatHandler = Handler(Looper.getMainLooper())
    private var micBeatRunnable: Runnable? = null
    private var micBeatCount = 0

    // Message tracking for reliable delivery
    private val pendingMessages = ConcurrentHashMap<Long, PendingMessage>()

    // Callers waiting until a message was delivered (its msg_ack) or given up on, by mId, and the
    // outcomes of recently finished messages, for a caller that registers after its message
    // finished. Guarded by deliveryLock.
    private val deliveryLock = Any()
    private val deliveryWaiters = HashMap<Long, MutableList<(Boolean) -> Unit>>()
    private val recentDeliveries =
            object : LinkedHashMap<Long, Boolean>() {
                override fun removeEldestEntry(eldest: MutableMap.MutableEntry<Long, Boolean>) = size > 64
            }

    // The message tracked for an ACK while sendForDelivery runs its send on this thread.
    private class DeliveryCapture {
        var messageId: Long? = null
        /** A glasses message: delivered once its node acknowledged it. */
        var transported: TransportDelivery? = null
    }

    /** A message on the glasses transport, until the ASG client acknowledges it or it gives up. */
    private class TransportDelivery {
        private var outcome: Boolean? = null
        private val waiters = mutableListOf<(Boolean) -> Unit>()

        fun finish(acked: Boolean) {
            val ready = synchronized(this) {
                outcome = acked
                waiters.toList().also { waiters.clear() }
            }
            ready.forEach { it(acked) }
        }

        fun whenDone(delivered: (Boolean) -> Unit) {
            val known = synchronized(this) { outcome ?: null.also { waiters += delivered } }
            known?.let(delivered)
        }
    }
    private val deliveryCapture = ThreadLocal<DeliveryCapture?>()

    /**
     * Runs [send], then [delivered] with true once the glasses acknowledged the message it sent
     * (`msg_ack` for its mId), or false once it was given up on: no ACK after the retries, the BLE
     * session ended, or nothing was sent. Glasses too old to ACK run it with true at once.
     */
    override fun sendForDelivery(send: () -> Unit, delivered: (Boolean) -> Unit) {
        val capture = DeliveryCapture()
        deliveryCapture.set(capture)
        try {
            send()
        } finally {
            deliveryCapture.remove()
        }
        capture.transported?.let { return it.whenDone(delivered) }
        val messageId = capture.messageId ?: return delivered(buildNumberInt < 5)
        val outcome =
                synchronized(deliveryLock) {
                    recentDeliveries[messageId]
                            ?: run {
                                deliveryWaiters.getOrPut(messageId) { mutableListOf() } += delivered
                                null
                            }
                }
        outcome?.let(delivered)
    }

    /** The message left ACK tracking: acknowledged ([delivered]) or given up on. */
    private fun finishDelivery(messageId: Long, delivered: Boolean) {
        val waiters =
                synchronized(deliveryLock) {
                    recentDeliveries[messageId] = delivered
                    deliveryWaiters.remove(messageId)
                }
        waiters?.forEach { it(delivered) }
    }
    private val messageIdCounter = AtomicLong(1)
    private val bleSessionGeneration = AtomicLong(0)

    // Esoteric message ID generation
    private val secureRandom = SecureRandom()
    private val deviceId = System.currentTimeMillis() xor Random().nextLong()

    private var lc3SequenceNumber: Byte = 0
    private var lc3DecoderPtr = 0L
    private var lc3AudioPlayer: Lc3Player? = null
    // Audio playback control - allows monitoring glasses microphone through phone speakers
    // Set to true to enable playback, false to disable. Independent of microphone state.
    private var audioPlaybackEnabled = false
    // Rolling recording control - saves last 20 seconds of audio as M4A file every 20 seconds
    // Set to true to enable rolling recording, false to disable.
    private var rollingRecordingEnabled = false

    private var testMessageHandler = Handler(Looper.getMainLooper())
    private var testMessageRunnable: Runnable? = null
    private var testMessageCounter = 0

    // Pending message data structure
    private class PendingMessage(
            val messageData: String,
            val timestamp: Long,
            val retryCount: Int,
            val retryRunnable: Runnable,
            val sessionGeneration: Long,
            /** A retry is the same message: it wakes the glasses as the first send did. */
            val wakeup: Boolean,
    )

    private var lc3AudioFileStream: FileOutputStream? = null
    private var currentLc3FileName: String? = null
    private var totalLc3PacketsReceived = 0
    private var totalLc3BytesReceived = 0
    private var firstLc3PacketTime = 0L
    private var lastLc3PacketTime = 0L
    private val lc3TimestampFormat = SimpleDateFormat("yyyy-MM-dd_HH-mm-ss", Locale.US)
    private val lc3PacketTimestampFormat = SimpleDateFormat("HH:mm:ss.SSS", Locale.US)

    init {
        this.type = DeviceTypes.LIVE
        this.hasMic = true
        this.context = Bridge.getContext()
        registerWireTestReceiver()
        forgetLegacyCoreToken()
        GlassesWifiDirect.sender = { json ->
            if (connectionState == ConnTypes.CONNECTED) {
                sendJson(json, true)
                true
            } else {
                false
            }
        }

        // Initialize bluetooth adapter
        val bluetoothManager =
                context!!.getSystemService(Context.BLUETOOTH_SERVICE) as BluetoothManager?
        if (bluetoothManager != null) {
            bluetoothAdapter = bluetoothManager.adapter
        }

        // Initialize connection state
        DeviceStore.apply("glasses", "connectionState", ConnTypes.DISCONNECTED)

        // Initialize CTKD bonding receiver
        initializeBondingReceiver()
        initializeClassicAudioReceiver()
        registerClassicAudioReceiver()

        // Initialize the send queue processor
        processSendQueueRunnable = Runnable {
            processSendQueue()
            // Don't reschedule here - let processSendQueue and onCharacteristicWrite handle
            // scheduling
        }

        // Initialize heartbeat runnable
        heartbeatRunnable =
                object : Runnable {
                    override fun run() {
                        sendHeartbeat()
                        // Schedule next heartbeat
                        heartbeatHandler.postDelayed(this, HEARTBEAT_INTERVAL_MS.toLong())
                    }
                }

        rssiReadRunnable =
                object : Runnable {
                    override fun run() {
                        requestSignalStrength()
                        rssiReadHandler.postDelayed(this, RSSI_READ_INTERVAL_MS)
                    }
                }

        // Initialize test message runnable for ACK testing
        // testMessageRunnable = new Runnable() {
        //     @Override
        //     public void run() {
        //         sendTestMessage();
        //         // Schedule next test message
        //         testMessageHandler.postDelayed(this, TEST_MESSAGE_INTERVAL_MS);
        //     }
        // };

        // Initialize scheduler for keep-alive and reconnection
        scheduler = Executors.newScheduledThreadPool(1)

        // Setup LC3 player for audio monitoring
        // Initialize with frame size matching MentraLive LC3_FRAME_SIZE
        lc3AudioPlayer = Lc3Player(context, LC3_FRAME_SIZE)
        lc3AudioPlayer!!.init()

        // Enable rolling recording if configured
        if (rollingRecordingEnabled) {
            lc3AudioPlayer!!.enableRollingRecording(true)
            Bridge.log("LIVE: 🎙️ Rolling audio recording enabled (saves 20-sec files)")
        }

        // Start playback only if audioPlaybackEnabled is true
        if (audioPlaybackEnabled) {
            lc3AudioPlayer!!.startPlay()
            Bridge.log(
                    "LIVE: 🔊 LC3 audio player started (frame size: " + LC3_FRAME_SIZE + " bytes)"
            )
        } else {
            Bridge.log(
                    "LIVE: 🔊 LC3 audio player initialized but playback disabled (frame size: " +
                            LC3_FRAME_SIZE +
                            " bytes)"
            )
        }

        // setup LC3 decoder for PCM conversion
        if (lc3DecoderPtr == 0L) {
            lc3DecoderPtr = Lc3Cpp.initDecoder()
            Bridge.log("LIVE: Initialized LC3 decoder for PCM conversion: " + lc3DecoderPtr)
        }

        // Initialize phone audio monitor for LC3 mic suspend/resume (if enabled)
        // This detects when phone is playing audio and temporarily suspends LC3 mic
        // to avoid overloading the MCU when both A2DP output and LC3 mic input are active
        if (BLOCK_AUDIO_DUPLEX) {
            phoneAudioMonitor = PhoneAudioMonitor.getInstance(context!!)
            phoneAudioMonitor!!.startMonitoring(
                    object : PhoneAudioMonitor.Listener {
                        override fun onPhoneAudioStateChanged(isPlaying: Boolean) {
                            handlePhoneAudioStateChanged(isPlaying)
                        }
                    }
            )
            Bridge.log(
                    "LIVE: 🎵 Phone audio monitor started for LC3 mic suspend/resume (BLOCK_AUDIO_DUPLEX=true)"
            )
        } else {
            Bridge.log("LIVE: 🎵 Phone audio monitor disabled (BLOCK_AUDIO_DUPLEX=false)")
        }

        restorePairingState()
    }

    override fun cleanup() {
        Bridge.log("LIVE: Cleaning up MentraLiveSGC")
        destroy()
    }

    /**
     * Compute the weighted overall OTA percentage for a BES progress event arriving via sr_adota.
     * Mirrors the weight table in OtaSessionManager.computeOverallPercent() / computeStepWeights().
     *
     * Weight assignments: [apk, mtk, bes] → bes base=50, weight=50 [apk, bes] → bes base=20,
     * weight=80 [mtk, bes] → bes base=40, weight=60 [bes] → bes base=0, weight=100
     *
     * Falls back to raw besProgress when step sequence is unavailable.
     */
    private fun computeBesOverallPercent(
            besProgress: Int,
            totalSteps: Int,
            stepSequence: JSONArray?
    ): Int {
        if (stepSequence == null || stepSequence.length() == 0) {
            return besProgress // no context, fall back to raw
        }
        var hasApk = false
        var hasMtk = false
        for (i in 0 until stepSequence.length()) {
            val t = stepSequence.optString(i, "")
            if ("apk" == t) hasApk = true else if ("mtk" == t) hasMtk = true
        }
        val base: Int
        val weight: Int
        if (hasApk && hasMtk) {
            base = 50
            weight = 50
        } else if (hasApk) {
            base = 20
            weight = 80
        } else if (hasMtk) {
            base = 40
            weight = 60
        } else {
            base = 0
            weight = 100
        }
        return Math.min(100, base + besProgress * weight / 100)
    }

    internal fun updateConnectionState(state: String) {
        if (state == ConnTypes.DISCONNECTED) {
            wifiAdbPeerIdentity = null
            // The ASG client's capabilities belong to these glasses while any link still reaches
            // them: Bluetooth dropping alone leaves Wi-Fi, and its photos, working.
            if (GlassesTransport.shared.routes(Nodes.ASG).none { it != GlassesTransport.BLUETOOTH }) {
                DeviceStore.apply("glasses", "hotspotOtaVersion", 0)
                DeviceStore.remove("glasses", "deferredPhotosVersion")
            }
            GlassesWifiDirect.onGlassesDisconnected()
        }
        val isEqual = state == connectionState
        if (isEqual) {
            if (state == ConnTypes.DISCONNECTED) {
                resetWireNegotiationState()
                resetPendingAckState()
                resetReadinessExchange()
                // Queued writes are session-bound: transmitting them into the NEXT session
                // (e.g. a stale handshake whose reply activates v2 before the new session
                // negotiated) is the bug class this clear removes. Higher layers re-send
                // what still matters via their own ACK/retry tracking.
                sendQueue.clear()
            }
            return
        }

        if (state == ConnTypes.DISCONNECTED) {
            // Device identity is session-bound. Clear it on disconnect so a previous pair's
            // identifiers can never be associated with the next connection. Connect must NOT
            // clear them: DeviceManager.disconnect already wipes them before any new connection,
            // and clearing on CONNECTED would wipe still-valid identity mid-session when a
            // same-link glasses_ready (e.g. ASG restart) re-publishes CONNECTED.
            DeviceStore.apply("glasses", "serialNumber", "")
            DeviceStore.apply("glasses", "bluetoothMacAddress", "")
            DeviceStore.apply("glasses", "wifiMacAddress", "")
        }

        // Actually update the connection state!
        DeviceStore.apply("glasses", "connectionState", state)

        if (state == ConnTypes.CONNECTED) {
            // A session that reached ready means the glasses still admit this phone. An explicit
            // pair already cleared a rejection in DeviceManager.handleDeviceReady.
            MentraLivePairingStateStore.update("session_ready") {
                it.onSessionReady(explicitAttempt = false)
            }
            sessionConnected = true
            publishConnected()
            // A ready report parked for the owner commit or for pairing_info must not be
            // promoted by this path.
            if (glassesReadyReceived &&
                            !awaitingSecurePairingConfirmation &&
                            !awaitingPairingInfoForReadiness
            ) {
                DeviceStore.apply("glasses", "fullyBooted", true)
            }
            // Drop cached version fields from the previous BLE session so the next version_info
            // repopulates RN. Otherwise a stale build (e.g. 38) can remain while ASG is still 36,
            // and the phone-side OTA manifest check will compare against the wrong build.
            DeviceStore.apply("glasses", "buildNumber", "")
            DeviceStore.apply("glasses", "appVersion", "")
            // packageName must clear with buildNumber: the OTA guard treats an absent package as
            // "stock, predates the field", so a retained .thirdparty value from a previous session
            // would permanently block OTA for the next (possibly pre-field, possibly restored
            // stock) glasses. Both arrive together in version_info_1, so clearing them together
            // keeps "have a build ⇒ have this session's identity" true.
            DeviceStore.apply("glasses", "packageName", "")
            DeviceStore.apply("glasses", "besFirmwareVersion", "")
            DeviceStore.apply("glasses", "mtkFirmwareVersion", "")
            // Modern ASG builds omit ota_version_url entirely (the phone owns manifest
            // selection), and the chunked parser only writes present fields — clear it here so
            // a URL reported by a previous build cannot leak into this session.
            DeviceStore.apply("glasses", "otaVersionUrl", "")
            Bridge.log("LIVE: Cleared cached version_info fields for fresh session")
        }

        if (state == ConnTypes.DISCONNECTED) {
            DeviceStore.apply("glasses", "fullyBooted", false)
            sessionConnected = false
            publishConnected()
            DeviceStore.apply("glasses", "signalStrength", -1)
            DeviceStore.apply("glasses", "signalStrengthUpdatedAt", 0L)
            resetWireNegotiationState()
            resetPendingAckState()
            resetReadinessExchange()
            // The glasses reset mic and wear tuning on BLE disconnect, so the
            // next link must be allowed to send them again.
            lastSentMicTuningBody = null
            wearTuningQueriedThisLink = false
            sendQueue.clear() // see the disconnect reset above: stale writes die with the session

            // Drop OTA caches when fully disconnected — avoids leaking session/step state
            // from a previous pairing into the next one.
            resetOtaCache()
        }
    }

    /**
     * Drops cached OTA session context. Called on disconnect and when a new session id arrives —
     * without this, stale fields from a previous session would leak into sr_adota progress messages
     * (wrong totalSteps, wrong stepSequence, stale lastBesOtaProgress that swallows the first few
     * percent of the new install).
     */
    private fun resetOtaCache() {
        cachedOtaSessionId = null
        cachedOtaTotalSteps = 0
        cachedOtaCurrentStep = 0
        cachedOtaStepSequence = null
        lastBesOtaProgress = -1
        // The bounded UART-ownership lease is transport state, not session-cache state. Keep it
        // through a BLE reconnect so heartbeats cannot resume while BES still owns the UART.
    }

    private fun updateBesOtaHeartbeatGuard(stepType: String, phase: String, status: String) {
        besOtaHeartbeatGuard.observeOtaStatus(
            stepType,
            phase,
            status,
            SystemClock.elapsedRealtime(),
        )
    }

    protected fun setFontSizes() {
        // LARGE_FONT = 3;
        // MEDIUM_FONT = 2;
        // SMALL_FONT = 1;
    }

    /** Starts BLE scanning for Mentra Live glasses */
    private fun startScan() {
        if (postGattLifecycle { startScan() }) return
        // A pause or rejection still scans: the callback never auto-connects then, and the
        // saved glasses' advertisement is what ends a pause early.
        if (bluetoothAdapter == null || isScanning) {
            return
        }

        bluetoothScanner = bluetoothAdapter!!.bluetoothLeScanner
        if (bluetoothScanner == null) {
            // Bluetooth is off; DeviceManager reconnects when it comes back on.
            Log.e(TAG, "BLE scanner not available")
            isReconnecting = false
            return
        }

        // Configure scan settings
        // Refused glasses may stay with another phone for days: watch them at low power.
        val watchingRefused = MentraLivePairingStateStore.isRejected && !isExplicitPairingAttempt()
        val settings =
                ScanSettings.Builder()
                        .setScanMode(
                                if (watchingRefused) ScanSettings.SCAN_MODE_LOW_POWER
                                else ScanSettings.SCAN_MODE_LOW_LATENCY
                        )
                        .build()

        // Set up filters for both standard "Xy_A" and K900 "XyBLE_" device names
        val filters = ArrayList<ScanFilter>()

        // Standard glasses filter
        val standardFilter =
                ScanFilter.Builder()
                        .setDeviceName("Xy_A") // Name for standard glasses BLE peripheral
                        .build()
        // filters.add(standardFilter);

        // K900/Mentra Live glasses filter
        val k900Filter =
                ScanFilter.Builder()
                        .setDeviceName("XyBLE_") // Name for K900/Mentra Live glasses
                        .build()
        // filters.add(k900Filter);

        // A reconnect scan listens only for the saved glasses. Filtered by address, Android keeps
        // it running with the screen off and offloads the matching to the controller.
        val reconnectAddress = if (isReconnecting) reconnectScanAddress() else null
        if (reconnectAddress != null) {
            filters.add(ScanFilter.Builder().setDeviceAddress(reconnectAddress).build())
        }

        // Start scanning
        try {
            // A reconnect scan has no timeout: it runs until the saved glasses advertise.
            val scanTimeout = 60000L

            if (isReconnecting) {
                Bridge.log(
                        "LIVE: 🔌 Reconnect scan listening for the saved glasses until they advertise (" +
                                (reconnectAddress ?: "by name: $savedDeviceName") +
                                ")"
                )
            } else {
                Bridge.log(
                        "LIVE: Starting BLE scan for Mentra Live glasses (timeout: " +
                                scanTimeout +
                                "ms)"
                )
            }

            val generation = ++scanGeneration
            // A unit rolled back to old firmware must not keep counting as secure.
            secureTrailerScanMemory.onScanStart()
            isScanning = true
            scanCallback = createScanCallback(generation)
            bluetoothScanner!!.startScan(filters, settings, scanCallback)
            if (isReconnecting) return

            // Set a timeout to stop scanning
            handler.postDelayed(
                    object : Runnable {
                        override fun run() {
                            if (generation != scanGeneration) {
                                return
                            }
                            if (isScanning) {
                                stopScan()
                                emitStopScanEvent()
                                startPairingWatchScan()
                            }
                        }
                    },
                    scanTimeout
            )
        } catch (e: Exception) {
            Log.e(TAG, "Error starting BLE scan", e)
            isScanning = false
            if (isReconnecting) retryReconnectLater("Reconnect scan failed to start: ${e.message}")
        }
    }

    /** Stops BLE scanning */
    override fun stopScan() {
        if (postGattLifecycle { stopScan() }) return
        manualDiscoveryActive = false
        if (bluetoothAdapter == null || bluetoothScanner == null || !isScanning) {
            return
        }

        try {
            scanGeneration++
            bluetoothScanner!!.stopScan(scanCallback)
            isScanning = false
            DeviceStore.apply("bluetooth", "searching", false)
            Bridge.log("LIVE: BLE scan stopped")

            // Post event only if we haven't been destroyed
            // if (smartGlassesDevice != null) {
            // EventBus.getDefault().post(new
            // GlassesBluetoothSearchStopEvent(smartGlassesDevice.deviceModelName));
            // }
        } catch (e: Exception) {
            Log.e(TAG, "Error stopping BLE scan", e)
            // Ensure isScanning is false even if stop failed
            isScanning = false
        }
    }

    private fun emitStopScanEvent() {
        val body = HashMap<String, Any>()
        body["deviceModel"] = DeviceTypes.LIVE
        Bridge.sendTypedMessage("compatible_glasses_search_stop", body)
    }

    /**
     * A selected pairing target can stop advertising once its GATT link comes up, before
     * readiness promotes it to the default device. Re-emit only that explicit pending target;
     * an established owner's connected glasses have no pending name/address and stay hidden.
     */
    private fun emitConnectedPendingDeviceForPairingScan() {
        if (!manualDiscoveryActive || isReconnecting) return
        val device = connectedDevice ?: bluetoothGatt?.device ?: return
        val name = safeBondedDeviceName(device)
        if (!isMentraLiveBluetoothName(name)) return

        val pendingName = DeviceStore.get("bluetooth", "pending_device_name") as? String ?: ""
        val pendingAddress =
                DeviceStore.get("bluetooth", "pending_device_address") as? String ?: ""
        val pendingSecurePairingCapable =
                DeviceStore.get("bluetooth", "pending_device_secure_pairing_capable") as? Boolean
        val address = device.address ?: ""
        if (
                !shouldRecoverConnectedMentraLivePairingTarget(
                        isConnected,
                        name,
                        address,
                        pendingName,
                        pendingAddress,
                )
        ) {
            return
        }

        Bridge.log(
                "LIVE: Pairing scan: recovering connected pending target $name ($address)"
        )
        val recoveredModel = modelForName(name) ?: return
        Bridge.sendDiscoveredDevice(
                recoveredModel,
                name,
                address,
                pairingMode = true,
                pairingCode = null,
                securePairingCapable = pendingSecurePairingCapable,
        )
    }

    var seenDevices: MutableSet<String> = HashSet()

    /** BLE Scan callback */
    private var scanCallback: ScanCallback? = null

    private fun createScanCallback(generation: Int): ScanCallback =
            object : ScanCallback() {
                override fun onScanResult(callbackType: Int, result: ScanResult) {
                    if (postGattLifecycle { onScanResult(callbackType, result) }) return
                    if (!isScanning || generation != scanGeneration) return
                    // Check if the object has been destroyed to prevent NPE
                    if (context == null || isKilled) {
                        Bridge.log("LIVE: Ignoring scan result - object destroyed or killed")
                        return
                    }

                    val device = result.device
                    if (device == null) {
                        return
                    }

                    var deviceName: String? = null
                    try {
                        deviceName = device.name
                    } catch (e: SecurityException) {
                        Bridge.log("LIVE: Missing permission to read BLE device name: " + e.message)
                    }
                    if (deviceName == null && result.scanRecord != null) {
                        deviceName = result.scanRecord!!.deviceName
                    }
                    if (deviceName == null) {
                        return
                    }

                    val deviceAddress = device.address

                    // String device = deviceName + deviceAddress;
                    // if (!seenDevices.contains(device)) {
                    //     seenDevices.add(device);
                    //     Bridge.log("LIVE: Found BLE device: " + deviceName + " (" + deviceAddress
                    // + ")");
                    // }

                    // Check if this device matches the saved device name
                    // SharedPreferences prefs = context.getSharedPreferences(PREFS_NAME,
                    // Context.MODE_PRIVATE);
                    // String savedDeviceName = prefs.getString(PREF_DEVICE_NAME, null);

                    // Manufacturer data decides the product. A name-only packet is incomplete:
                    // the model ID is in the scan response and may arrive on the next callback.
                    val discovery =
                            MentraDiscovery.classify(
                                    deviceName,
                                    manufacturerData(result),
                                    result.scanRecord?.getManufacturerSpecificData(MENTRA_MANUFACTURER_ID) !=
                                            null,
                            )
                    when (discovery.kind) {
                        MentraDiscoveryKind.INCOMPLETE, MentraDiscoveryKind.MALFORMED -> return
                        MentraDiscoveryKind.UNSUPPORTED -> {
                            Bridge.log(
                                    "LIVE: $deviceName advertises unsupported model ID ${discovery.modelId}"
                            )
                            Bridge.sendDiscoveredDevice(
                                    DeviceTypes.UNSUPPORTED,
                                    deviceName,
                                    deviceAddress,
                                    result.rssi,
                                    pairingMode = false,
                            )
                            return
                        }
                        MentraDiscoveryKind.SUPPORTED, MentraDiscoveryKind.LEGACY -> Unit
                    }

                    // Post the discovered device to the event bus ONLY
                    // Don't automatically connect - wait for explicit connect request from UI
                    if (discovery.kind == MentraDiscoveryKind.SUPPORTED ||
                                    discovery.kind == MentraDiscoveryKind.LEGACY
                    ) {
                        // Only the connect scan connects. A discovery-only pairing scan must not
                        // auto-connect just because savedDeviceName still matches (spoof risk).
                        val isSavedGlasses =
                                ConnectedDeviceMatcher.sameSavedName(
                                        DeviceModel.MENTRA_LIVE,
                                        savedDeviceName,
                                        deviceName,
                                )
                        val isNamedConnectTarget =
                                isReconnecting &&
                                        (isSavedGlasses || deviceAddress == reconnectScanAddress())
                        if (MentraLiveOwnerLossPolicy.shouldIgnoreNotPairable(
                                        savedGlasses = isSavedGlasses,
                                        reconnectScan = isReconnecting,
                                        secureTrailer = advertisesPairingFlag(result),
                                        pairingDiscoverable = isPairingDiscoverable(result),
                                )
                        ) {
                            // Only glasses that can pair now are listed; a closed window drops them.
                            // The saved glasses fall through so the pause watch scan can see
                            // the pairing flag clear and reconnect.
                            val listedModel = discovery.model ?: return
                            Bridge.removeDiscoveredDevice(listedModel, deviceName)
                            return
                        }
                        val model = discovery.model ?: return
                        val glassType = if (deviceName == "Xy_A") "Standard" else model
                        val (pairingMode, pairingCode, secureCapable) = parseSecurePairingTrailer(result)
                        Bridge.log(
                                "LIVE: Found compatible " +
                                        glassType +
                                        " glasses device: " +
                                        deviceName +
                                        if (secureCapable) " (pairingMode=$pairingMode)"
                                        else " (legacy firmware, pairable)"
                        )
                        // Field firmware has no pairing flag. Treat it as pairable so the new
                        // Mentra App can still find old glasses.
                        if (secureCapable && !pairingMode) {
                            Bridge.removeDiscoveredDevice(model, deviceName)
                        } else {
                            Bridge.sendDiscoveredDevice(
                                    model,
                                    deviceName,
                                    deviceAddress,
                                    result.rssi,
                                    pairingMode = true,
                                    pairingCode = pairingCode,
                                    securePairingCapable = secureCapable,
                            )
                        }

                        if (ConnectedDeviceMatcher.sameSavedName(
                                        DeviceModel.MENTRA_LIVE,
                                        savedDeviceName,
                                        deviceName,
                                )
                        ) {
                            observeSavedGlassesAdvertisement(result)
                        }

                        if (isNamedConnectTarget && automaticConnectBlocked()) {
                            return
                        }

                        // The connect scan found its target: GATT-connect.
                        // A pairing-mode advert of the saved glasses already paused automatic
                        // connects above (observeSavedGlassesAdvertisement).

                        if (isNamedConnectTarget) {
                            Bridge.log(
                                    "LIVE: 🔌 🎯 Found target device, connecting: " +
                                            deviceName +
                                            " " +
                                            deviceAddress +
                                            (if (isReconnecting) " (reconnect)" else " (connectById)")
                            )
                            synchronized(connectionLock) {
                                if (automaticConnectBlocked() || isConnected || isConnecting) {
                                    return
                                }
                                isConnecting = true
                            }
                            stopScan()
                            emitStopScanEvent()
                            isReconnecting = false
                            // The model ID decides the product; firmware without one is Mentra Live.
                            noteGlassesModel(
                                    if (discovery.kind == MentraDiscoveryKind.SUPPORTED) model else DeviceTypes.LIVE
                            )
                            connectToDevice(device)
                        }
                    }
                }

                override fun onScanFailed(errorCode: Int) {
                    if (postGattLifecycle { onScanFailed(errorCode) }) return
                    if (generation != scanGeneration || !isScanning) return
                    Log.e(TAG, "BLE scan failed with error: " + errorCode)
                    isScanning = false
                    if (isReconnecting && !isKilled) retryReconnectLater("Reconnect scan failed with error $errorCode")
                }
            }

    /**
     * device.getName() requires BLUETOOTH_CONNECT on Android 12+ and throws SecurityException when
     * not granted. Auto-reconnect paths fire before permissions are requested in some flows
     * (MENTRA-OS-21Y).
     */
    private fun safeDeviceName(device: BluetoothDevice?): String {
        if (device == null) return ""
        try {
            val name = device.name
            return if (name != null) name else ""
        } catch (e: SecurityException) {
            return ""
        } catch (e: Exception) {
            return ""
        }
    }

    /** Return true when work was handed to the single process-wide lifecycle queue. */
    private fun postGattLifecycle(work: () -> Unit): Boolean {
        if (Looper.myLooper() == gattLifecycleHandler.looper) return false
        gattLifecycleHandler.post { work() }
        return true
    }

    /** Safely close GATT, waiting for Android to finish a requested disconnect when possible. */
    private fun closeGattQuietly(disconnect: Boolean) {
        check(Looper.myLooper() == gattLifecycleHandler.looper)
        val gatt = bluetoothGatt
        if (gatt == null) {
            return
        }
        cancelMtuWatchdog()
        if (disconnect) {
            beginGattTeardown(gatt)
            return
        }
        bluetoothGatt = null
        releaseGattSession()
        try {
            gatt.close()
        } catch (e: Exception) {
            Log.w(TAG, "🔌 closeGattQuietly: close threw " + e)
        }
    }

    /**
     * Release the GATT session's operation queue and side channels on every teardown, including
     * missing disconnect callbacks. The next session's queue opens only once its setup is done.
     */
    private fun releaseGattSession() {
        gattQueueOpen = false
        inFlightOperation = null
        inFlightOperationStartedAtMs = 0L
        besUpdateChannel?.onLinkLost()
        besUpdateChannel = null
        closeL2capChannels()
        fileProcessingHandler.removeCallbacksAndMessages(null)
        clearFilePacketBuffer()
        closeLc3Logging()
        lc3AudioPlayer?.stopPlay()
    }

    private fun beginGattTeardown(gatt: BluetoothGatt) {
        check(Looper.myLooper() == gattLifecycleHandler.looper)
        if (gatt !== bluetoothGatt || gattTeardownToken != null) {
            return
        }
        val token = gattTeardownBarrier.beginTeardown()
        gattTeardownToken = token
        // Teardown owns session invalidation, including the timeout/replacement paths that do
        // not receive the normal remote-disconnect cleanup callback.
        cancelMtuWatchdog()
        isConnected = false
        isConnecting = false
        connectedDevice = null
        glassesReady = false
        glassesSessionId = null
        streamControlVersion = 0
        readinessCompletedThisBleSession = false
        glassesReadyReceived = false
        resetSecurePairingConfirmation()
        ctkdInitiatedThisGattSession = false
        classicAudioServiceDiscovery.cancel()
        audioConnected = false
        notificationsEnabled = false
        currentMtu = 23
        pendingDescriptorWrites.clear()
        isDescriptorWriteInProgress = false
        txCharacteristic = null
        rxCharacteristic = null
        lc3ReadCharacteristic = null
        lc3WriteCharacteristic = null
        besUpdateCharacteristic = null
        handler.removeCallbacks(processSendQueueRunnable!!)
        stopReadinessCheckLoop()
        stopHeartbeat()
        stopSignalStrengthPolling()
        stopMicBeat()
        releaseGattSession()
        updateConnectionState(ConnTypes.DISCONNECTED)
        val timeout =
                Runnable {
                    Bridge.log(
                            "LIVE: 🔌 GATT disconnect callback timed out after ${GATT_DISCONNECT_TIMEOUT_MS}ms; closing transport"
                    )
                    completeGattTeardown(gatt, token, "timeout")
                }
        gattTeardownTimeoutRunnable = timeout
        gattLifecycleHandler.postDelayed(timeout, GATT_DISCONNECT_TIMEOUT_MS)
        try {
            Bridge.log("LIVE: 🔌 Waiting for GATT disconnected callback before close")
            gatt.disconnect()
        } catch (e: Exception) {
            Log.w(TAG, "🔌 GATT disconnect threw " + e)
            completeGattTeardown(gatt, token, "disconnect_exception")
        }
    }

    private fun completeGattTeardown(gatt: BluetoothGatt, token: Long, reason: String) {
        check(Looper.myLooper() == gattLifecycleHandler.looper)
        if (gattTeardownToken != token) {
            return
        }
        gattTeardownTimeoutRunnable?.let { gattLifecycleHandler.removeCallbacks(it) }
        gattTeardownTimeoutRunnable = null
        gattTeardownToken = null
        if (gatt === bluetoothGatt) {
            bluetoothGatt = null
        }
        try {
            gatt.close()
        } catch (e: Exception) {
            Log.w(TAG, "🔌 GATT close after $reason threw " + e)
        }
        Bridge.log("LIVE: 🔌 GATT teardown complete ($reason)")
        gattTeardownBarrier.completeTeardown(token)
    }

    private fun cancelMtuWatchdog() {
        mtuWatchdogRunnable?.let { gattLifecycleHandler.removeCallbacks(it) }
        mtuWatchdogRunnable = null
        mtuSetupToken = null
        mtuSetupGate.cancel()
    }

    /**
     * Reject callbacks delivered by a GATT object from an earlier connection attempt. Without
     * this identity check, a late disconnect can tear down the active connection and clear its
     * session-bound send state.
     */
    private fun isCurrentGattCallback(gatt: BluetoothGatt): Boolean {
        if (gatt === bluetoothGatt) {
            return true
        }

        Log.w(TAG, "🔌 Ignoring callback from stale BluetoothGatt")
        Bridge.log("LIVE: 🔌 Ignoring callback from stale BluetoothGatt session")
        try {
            gatt.close()
        } catch (e: Exception) {
            Log.w(TAG, "🔌 Failed to close stale BluetoothGatt: " + e)
        }
        return false
    }

    /** Ignore all non-disconnect work once this GATT is stale or tearing down. */
    private fun isActiveGattCallback(gatt: BluetoothGatt): Boolean {
        return isCurrentGattCallback(gatt) && gattTeardownToken == null
    }

    private fun beginPairingTiming(reason: String) {
        pairingTimingStartMs = SystemClock.elapsedRealtime()
        pairingTimingLastMs = pairingTimingStartMs
        pairingTimingActive = true
        Bridge.log("LIVE: PAIRING_TIMING begin reason=$reason sinceStartMs=0 deltaMs=0")
    }

    private fun markPairingTiming(checkpoint: String, detail: String = "") {
        if (!pairingTimingActive) {
            return
        }
        val now = SystemClock.elapsedRealtime()
        val sinceStart = now - pairingTimingStartMs
        val delta = now - pairingTimingLastMs
        pairingTimingLastMs = now
        val extra = if (detail.isEmpty()) "" else " $detail"
        Bridge.log(
                "LIVE: PAIRING_TIMING checkpoint=$checkpoint sinceStartMs=$sinceStart deltaMs=$delta$extra"
        )
    }

    private fun endPairingTiming(checkpoint: String, detail: String = "") {
        markPairingTiming(checkpoint, detail)
        pairingTimingActive = false
    }

    /** Connect to a specific BLE device */
    private fun connectToDevice(device: BluetoothDevice?) {
        if (postGattLifecycle { connectToDevice(device) }) return
        if (device == null) {
            return
        }
        if (isKilled || automaticConnectBlocked()) {
            Bridge.log(
                    "LIVE: connectToDevice blocked — pairing state ${MentraLivePairingStateStore.describe()}"
            )
            isConnecting = false
            return
        }
        val requestEpoch = ++connectionRequestEpoch
        // Never replace a still-open GATT. Its disconnect/close must finish first.
        bluetoothGatt?.let { beginGattTeardown(it) }
        gattTeardownBarrier.runWhenIdle {
            if (requestEpoch == connectionRequestEpoch && !isKilled && !automaticConnectBlocked()) {
                connectToDeviceWhenIdle(device)
            }
        }
    }

    private fun connectToDeviceWhenIdle(device: BluetoothDevice) {
        check(Looper.myLooper() == gattLifecycleHandler.looper)
        check(bluetoothGatt == null)
        val epoch = ++gattEpoch
        currentMtu = 23
        val gattCallback = createGattCallback(epoch)

        beginPairingTiming(
                "connectToDevice addr=${device.address} name=${safeDeviceName(device)}"
        )

        // Cancel any previous connection timeouts
        if (connectionTimeoutRunnable != null) {
            connectionTimeoutHandler.removeCallbacks(connectionTimeoutRunnable!!)
        }

        // Set connection timeout
        connectionTimeoutRunnable = Runnable {
            if (epoch == gattEpoch && isConnecting && !isConnected) {
                Bridge.log(
                        "LIVE: 🔌 ⏰ Connection timeout after ${CONNECTION_TIMEOUT_MS}ms - closing GATT, listening for the glasses again"
                )
                isConnecting = false

                closeGattQuietly(true)
                handleReconnection()
            }
        }

        connectionTimeoutHandler.postDelayed(
                connectionTimeoutRunnable!!,
                CONNECTION_TIMEOUT_MS.toLong()
        )

        // Update connection state
        isConnecting = true
        updateConnectionState(ConnTypes.CONNECTING)
        Log.i(
                TAG,
                "🔌 🔗 ATTEMPTING CONNECTION to device: " +
                        device.address +
                        " (" +
                        safeDeviceName(device) +
                        ")"
        )
        Bridge.log("LIVE: 🔌 🔗 Connecting to device: " + device.address)

        // Connect to the device
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                bluetoothGatt =
                        device.connectGatt(
                                context,
                                false,
                                gattCallback,
                                BluetoothDevice.TRANSPORT_LE
                        )
                Log.d(TAG, "🔌 GATT connection initiated with TRANSPORT_LE (Android M+)")
            } else {
                bluetoothGatt = device.connectGatt(context, false, gattCallback)
                Log.d(TAG, "🔌 GATT connection initiated (legacy Android)")
            }
        } catch (e: Exception) {
            Log.e(TAG, "🔌 ❌ ERROR connecting to GATT server - Exception: " + e.message, e)
            isConnecting = false
            bluetoothGatt = null
            connectionTimeoutRunnable?.let { connectionTimeoutHandler.removeCallbacks(it) }
            connectionTimeoutRunnable = null
            retryReconnectLater("connectGatt threw ${e.message}")
        }
    }

    /**
     * Try to reconnect to the last known device by starting a scan and looking for the saved name
     */
    // private void reconnectToLastKnownDevice() {
    // SharedPreferences prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
    // String lastDeviceName = prefs.getString(PREF_DEVICE_NAME, null);

    // if (lastDeviceName != null && bluetoothAdapter != null) {
    //     Bridge.log("LIVE: Attempting to reconnect to last known device by name: " +
    // lastDeviceName);

    //     // We can't directly connect by name, we need to scan to find the device first
    //     Bridge.log("LIVE: Starting scan to find device with name: " + lastDeviceName);
    //     startScan();

    //     // The scan callback will automatically connect when it finds a device with this name
    // } else {
    //     // No last device to connect to, start scanning
    //     Bridge.log("LIVE: No last known device name, starting scan");
    //     startScan();
    // }
    // }

    /**
     * Automatic connection attempts wait while the glasses run a pairing window for another
     * phone or after they rejected this phone. An explicit pair (scan screen, Pair Again) is
     * never blocked.
     */
    private fun automaticConnectBlocked(): Boolean =
            !MentraLivePairingStateStore.allowsAutomaticReconnect && !isExplicitPairingAttempt()

    /** Carry out what a pairing-state input decided. */
    private fun applyPairingTransition(transition: MentraLivePairingTransition) {
        when (transition.effect) {
            MentraLivePairingEffect.NONE -> Unit
            MentraLivePairingEffect.PAUSE -> enterPairingPause()
            MentraLivePairingEffect.RESUME -> resumeAfterPairingPause()
            MentraLivePairingEffect.REJECT -> stopAfterPairingRejected()
        }
    }

    /**
     * The glasses opened a pairing window. Leave the link without forgetting the saved glasses
     * or any bond, make no automatic connection until the window ends, and keep a passive scan
     * so a cleared pairing flag can end the pause early.
     */
    private fun enterPairingPause() {
        if (postGattLifecycle { enterPairingPause() }) return
        if (isKilled) return
        leaveGlassesLink()
        // The automatic connect that ran into the window is over: Home must offer Connect
        // glasses, not keep the connect spinner until the watch scan's first stop.
        DeviceStore.apply("bluetooth", "searching", false)
        armPairingPauseTimer()
        startPairingWatchScan()
    }

    /** Pause over (`pairing_mode_ended`, flag cleared, or deadline): reconnect right away. */
    private fun resumeAfterPairingPause() {
        if (postGattLifecycle { resumeAfterPairingPause() }) return
        cancelPairingPauseTimer()
        if (isKilled || isConnected || isConnecting) return
        if (isScanning && !isReconnecting && !manualDiscoveryActive) {
            stopScan()
            emitStopScanEvent()
        }
        handleReconnection()
    }

    /**
     * The glasses belong to another phone. Stop every automatic attempt but keep the saved
     * glasses and bonds; only an explicit pair or a forget clears this (see
     * [MentraLivePairingStateStore]).
     */
    private fun stopAfterPairingRejected() {
        if (postGattLifecycle { stopAfterPairingRejected() }) return
        cancelPairingPauseTimer()
        if (isKilled) return
        if (isExplicitPairingAttempt()) return
        leaveGlassesLink()
        // Glasses that keep former owners' keys (pairing-spec V9) take this phone back with the
        // bond it has, with no pairing request. Older ones deleted this phone's keys: a bond kept
        // there would make the first Pair Again connect with them, get refused and fail; removed
        // now, Pair Again bonds afresh.
        if (MentraLiveOwnerLossPolicy.removesBondWhenGlassesLetGo(savedGlassesKeepFormerOwnerKeys())) {
            forgetRejectedBond()
        }
        // No connect attempts, but keep reading the saved glasses' advertisement: their pairing
        // window is when Home can offer to take them back.
        startPairingWatchScan()
    }

    private fun forgetRejectedBond() {
        val address = DeviceStore.get("bluetooth", "device_address") as? String ?: return
        if (!BluetoothAdapter.checkBluetoothAddress(address)) return
        val device = bluetoothAdapter?.getRemoteDevice(address) ?: return
        try {
            if (device.bondState == BluetoothDevice.BOND_BONDED) removeBondStandalone(device)
        } catch (e: SecurityException) {
            Bridge.log("LIVE: CTKD: removing the rejected bond was refused: " + e.message)
        }
    }

    /** Drop the link and every pending automatic attempt. Bonds and saved identity stay. */
    private fun leaveGlassesLink() {
        connectionRequestEpoch++
        // Invalidate a reconnect scan retry already on the handler.
        reconnectGeneration++
        isReconnecting = false
        isConnecting = false
        cancelSecureBondWait()
        if (connectionTimeoutRunnable != null) {
            connectionTimeoutHandler.removeCallbacks(connectionTimeoutRunnable!!)
            connectionTimeoutRunnable = null
        }
        if (isScanning && !manualDiscoveryActive) {
            stopScan()
            emitStopScanEvent()
        }
        // Drop A2DP/HFP (keep the Classic bond) so the glasses can serve the new phone.
        // Capture the device first: GATT teardown nulls connectedDevice.
        val leavingDevice = connectedDevice
        val hadLink = bluetoothGatt != null || isConnected
        if (leavingDevice != null) disconnectClassicProfiles(leavingDevice)
        audioConnected = false
        if (hadLink) {
            // beginGattTeardown resets the session state and publishes DISCONNECTED.
            closeGattQuietly(true)
            updateConnectionState(ConnTypes.DISCONNECTED)
        }
    }

    private fun armPairingPauseTimer() {
        cancelPairingPauseTimer()
        val remaining = MentraLivePairingStateStore.remainingPauseMs()
        if (remaining <= 0L) return
        val end = Runnable {
            pairingPauseEndRunnable = null
            applyPairingTransition(
                    MentraLivePairingStateStore.update("pause_deadline") {
                        it.onTick(System.currentTimeMillis())
                    }
            )
        }
        pairingPauseEndRunnable = end
        handler.postDelayed(end, remaining + 50L)
    }

    private fun cancelPairingPauseTimer() {
        pairingPauseEndRunnable?.let { handler.removeCallbacks(it) }
        pairingPauseEndRunnable = null
    }

    /**
     * Observation-only scan during a pause: the scan callback never connects while paused, it
     * only reads the saved glasses' advertisement. Restarted when the default scan times out.
     */
    private fun startPairingWatchScan() {
        if (isKilled) return
        if (!MentraLivePairingStateStore.isPaused && !MentraLivePairingStateStore.isRejected) return
        try {
            if (!isScanning) startScan()
        } catch (e: SecurityException) {
            Bridge.log("LIVE: pairing watch scan blocked — ${e.message}")
        }
    }

    /** The saved glasses' secure trailer feeds the pause and takeover checks. */
    private fun observeSavedGlassesAdvertisement(result: ScanResult) {
        val advertisement =
                MentraLivePairingAdvertisementParser.parse(manufacturerData(result)) ?: return
        applyPairingTransition(
                MentraLivePairingStateStore.update("advertisement") {
                    it.onAdvertisement(
                            advertisement.pairingMode,
                            advertisement.ownerChanged,
                            advertisement.pairingGeneration,
                            System.currentTimeMillis(),
                            isExplicitPairingAttempt(),
                    )
                }
        )
    }

    /**
     * Pairing-protocol messages for this GATT session: `phone_hello` so v4 glasses send window
     * events to this phone, and `pair_select` only when the user chose these glasses.
     */
    private fun sendPairingSessionMessages(reason: String) {
        if (isKilled || !isConnected) return
        // The scan's trailer is a hint for speaking the protocol at all; pair_select below uses
        // only the selected target's capability.
        val secure = isSecurePairingTarget() || isSavedGlassesSecureFirmware() ||
                pairingInfoSeen || secureTrailerScanMemory.contains(connectedDevice?.address)
        if (!secure) return
        // Mentra Live 2's phone sends no hello: the BES greets the phone.
        if (!phoneHelloSentThisSession && !isMentraLive2()) {
            phoneHelloSentThisSession = true
            val hello = JSONObject()
            hello.put("type", "phone_hello")
            hello.put("pairing_protocol", PAIRING_PROTOCOL_VERSION)
            Bridge.log("PAIRFLOW: phone_hello sent ($reason)")
            sendJsonWithoutAck(hello)
        }
        if (!pairSelectSentThisSession &&
                        MentraLiveOwnerLossPolicy.shouldSendPairSelect(
                                isExplicitPairingAttempt(),
                                isSecurePairingTarget(),
                        )
        ) {
            pairSelectSentThisSession = true
            val select = JSONObject()
            select.put("type", "pair_select")
            Bridge.log("PAIRFLOW: pair_select sent ($reason)")
            if (isMentraLive2()) sendMessage(Nodes.BES, MessageType.PAIR, select.put("type", MessageType.PAIR))
            else sendJsonWithoutAck(select)
        }
    }

    /** The selected scan row's secure capability; null when the row did not know it. */
    private fun selectedTargetSecureCapability(): Boolean? =
            DeviceStore.get("bluetooth", "pending_device_secure_pairing_capable") as? Boolean

    /**
     * The explicit pairing target runs secure-pairing firmware. Only the selected scan row's
     * capability counts, never an address seen in an earlier scan; when the row did not know it,
     * this session's `pairing_info` decides.
     */
    private fun isSecurePairingTarget(): Boolean =
            MentraLivePairingReadinessPolicy.isSecurePairingTarget(
                    selectedTargetSecureCapability(),
                    sessionPairingInfoSecure,
            )

    /** When glasses_ready may report this session ready (see [MentraLivePairingReadinessPolicy]). */
    private fun pairingReadiness(device: BluetoothDevice?): MentraLivePairingReadinessPolicy.Readiness =
            MentraLivePairingReadinessPolicy.readiness(
                    explicitPairing = isExplicitPairingAttempt(),
                    selectedCapability = selectedTargetSecureCapability(),
                    sessionPairingInfoSecure = sessionPairingInfoSecure,
                    unknownCapabilityWaitExpired = unknownCapabilityWaitExpired,
                    bondState = device?.bondState,
                    ownerCommitted = securePairingConfirmed,
            )

    /** The user is pairing glasses from the scan screen rather than reconnecting a saved owner. */
    private fun isExplicitPairingAttempt(): Boolean {
        val pendingName = DeviceStore.get("bluetooth", "pending_device_name") as? String ?: ""
        val pendingAddress = DeviceStore.get("bluetooth", "pending_device_address") as? String ?: ""
        return manualDiscoveryActive || pendingName.isNotEmpty() || pendingAddress.isNotEmpty()
    }

    /**
     * The saved glasses run secure-pairing firmware, learned from their last `pairing_info`.
     * Legacy firmware never rejects a non-owner on purpose, so its failures are not owner loss.
     */
    private fun isSavedGlassesSecureFirmware(): Boolean =
            DeviceStore.get("bluetooth", "mentra_live_secure_firmware") as? Boolean == true

    /** `pairing_info.former_owner_keys`: the saved glasses keep this phone's keys once it loses them. */
    private fun savedGlassesKeepFormerOwnerKeys(): Boolean =
            DeviceStore.get("bluetooth", "mentra_live_former_owner_keys") as? Boolean == true

    private fun rememberFormerOwnerKeys(kept: Boolean) {
        if (savedGlassesKeepFormerOwnerKeys() == kept) return
        DeviceStore.apply("bluetooth", "mentra_live_former_owner_keys", kept)
        Bridge.saveSetting("mentra_live_former_owner_keys", kept)
    }

    /** Remember what the connected glasses reported so later rejections can be read correctly. */
    private fun rememberSecureFirmware(secure: Boolean) {
        if (DeviceStore.get("bluetooth", "mentra_live_secure_firmware") as? Boolean == secure) return
        DeviceStore.apply("bluetooth", "mentra_live_secure_firmware", secure)
        Bridge.saveSetting("mentra_live_secure_firmware", secure)
        // Older firmware, newly known or rolled back to: the app starts its audio.
        if (!secure) connectedDevice?.let { prepareClassicAudio(it) }
    }

    /**
     * One authentication rejection (HCI 0x05/0x0F or a bond the glasses dropped). The machine
     * ignores it during a pause, while the glasses advertise pairing mode, and on legacy
     * firmware; it rejects after the `OWNER_CHANGED` verification fails or the streak fills.
     * @return true when this phone is now rejected
     */
    private fun recordAuthRejection(reason: String): Boolean {
        val transition =
                MentraLivePairingStateStore.update("auth_rejection:$reason") {
                    it.onAuthRejection(
                            isSavedGlassesSecureFirmware(),
                            isExplicitPairingAttempt(),
                            System.currentTimeMillis(),
                    )
                }
        Bridge.log("LIVE: Auth rejection ($reason) — ${transition.note}")
        applyPairingTransition(transition)
        return transition.effect == MentraLivePairingEffect.REJECT
    }

    /** Restore the pairing record once per process and act on it. */
    private fun restorePairingState() {
        val transition = MentraLivePairingStateStore.ensureRestored(savedDeviceName) ?: run {
            // Paused or refused: the watch scan reads the saved glasses' advertisement.
            armPairingPauseTimer()
            startPairingWatchScan()
            return
        }
        applyPairingTransition(transition)
    }

    /**
     * Get the saved glasses back without a gap: keep a reconnect scan running until they
     * advertise, and connect the moment they do. No timer, no attempt count: the glasses can come
     * back at any moment (power on, back in range, BES reset), and whatever moment it is, the
     * scan hears it. Filtered by address, Android keeps the scan going with the screen off and
     * manages its duty cycle; a found advertisement leads to a direct connect, which takes
     * tens of milliseconds. The scan also reads the advertisement's pairing flags, so the
     * check after a pairing window needs nothing of its own.
     */
    private fun handleReconnection() {
        if (postGattLifecycle { handleReconnection() }) return
        val step =
                MentraLiveReconnectPolicy.step(
                        killed = isKilled,
                        discoveryActive = manualDiscoveryActive,
                        // An explicit pair (scan list, Pair Again) still connects while automatic ones wait.
                        automaticConnectBlocked = automaticConnectBlocked(),
                        connected = isConnected,
                        // A GATT connect ends in the link or in a callback that comes back here.
                        gattConnectPending = isConnecting,
                        connectScanRunning = isScanning && isReconnecting,
                        hasTarget = reconnectScanAddress() != null || savedDeviceName.isNotEmpty(),
                )
        when (step) {
            MentraLiveReconnectStep.STAND_DOWN -> {
                Bridge.log(
                        "LIVE: 🔌 RECONNECT ABORTED - killed=$isKilled discovery=$manualDiscoveryActive pairing state ${MentraLivePairingStateStore.describe()}"
                )
                if (!isKilled && !manualDiscoveryActive) startPairingWatchScan()
            }
            // Readiness, not this, publishes CONNECTED.
            MentraLiveReconnectStep.CONNECTED -> Unit
            MentraLiveReconnectStep.PENDING -> updateConnectionState(ConnTypes.CONNECTING)
            MentraLiveReconnectStep.NO_TARGET -> {
                Bridge.log("LIVE: 🔌 No saved glasses to reconnect to")
                updateConnectionState(ConnTypes.DISCONNECTED)
            }
            MentraLiveReconnectStep.LISTEN -> {
                // A pairing watch scan only observes; the connect scan replaces it.
                if (isScanning) stopScan()
                // RN home UI keys off core.searching for "connecting"; auto-reconnect does not set that.
                updateConnectionState(ConnTypes.CONNECTING)
                isReconnecting = true
                startScan()
            }
        }
    }

    /** The saved glasses' address for a reconnect scan's filter, or null to match by name. */
    private fun reconnectScanAddress(): String? {
        val address = selectedConnectionAddress()?.uppercase()
                ?: findBondedDeviceByName(savedDeviceName)?.address
        return address?.takeIf { BluetoothAdapter.checkBluetoothAddress(it) }
    }

    /** Listen for the glasses again after [RECONNECT_RETRY_MS]: see there for the two cases. */
    private fun retryReconnectLater(reason: String) {
        isReconnecting = false
        Bridge.log("LIVE: 🔌 $reason - listening for the glasses again in ${RECONNECT_RETRY_MS}ms")
        val generation = reconnectGeneration
        handler.postDelayed(
                { if (generation == reconnectGeneration) handleReconnection() },
                RECONNECT_RETRY_MS
        )
    }

    private fun phyLabel(phy: Int): String {
        return when (phy) {
            BluetoothDevice.PHY_LE_1M -> "1M"
            BluetoothDevice.PHY_LE_2M -> "2M"
            BluetoothDevice.PHY_LE_CODED -> "coded"
            else -> "unknown($phy)"
        }
    }

    /** GATT callback for BLE operations */
    private fun createGattCallback(epoch: Long): BluetoothGattCallback =
            object : SerializedGattCallback({ work ->
                // Always enqueue, even for an inline platform callback during connectGatt().
                // This lets connectGatt return and install the identity before validation.
                gattLifecycleHandler.post { work() }
            }, { gatt -> epoch == gattEpoch && isCurrentGattCallback(gatt) }) {
                override fun handleConnectionStateChange(
                        gatt: BluetoothGatt,
                        status: Int,
                        newState: Int
                ) {
                    if (!isCurrentGattCallback(gatt)) {
                        return
                    }
                    val teardownToken = gattTeardownToken
                    if (teardownToken != null) {
                        if (
                                newState == BluetoothProfile.STATE_DISCONNECTED ||
                                        status != BluetoothGatt.GATT_SUCCESS
                        ) {
                            completeGattTeardown(gatt, teardownToken, "disconnected_callback")
                        }
                        // Once teardown starts, a queued successful CONNECTED callback belongs to
                        // the closing transport. It must not resurrect application connection
                        // state while the disconnect callback is still pending.
                        return
                    }

                    // Cancel the connection timeout
                    if (connectionTimeoutRunnable != null) {
                        connectionTimeoutHandler.removeCallbacks(connectionTimeoutRunnable!!)
                        connectionTimeoutRunnable = null
                    }

                    if (status == BluetoothGatt.GATT_SUCCESS) {
                        if (newState == BluetoothProfile.STATE_CONNECTED) {
                            Bridge.log(
                                    "LIVE: 🔌 🔗 BLE GATT link connected - validating services/characteristics..."
                            )
                            markPairingTiming("gatt_connected")
                            lastAutoReconnectLinkAt =
                                    if (isExplicitPairingAttempt()) null
                                    else SystemClock.elapsedRealtime()
                            isConnecting = false
                            isConnected = true
                            connectedDevice = gatt.device
                            classicAudioConnectionTracker.setTarget(gatt.device.address)
                            refreshClassicAudioConnectionState(gatt.device)
                            emitConnectedPendingDeviceForPairingScan()

                            DeviceStore.apply("glasses", "bluetoothName", connectedDevice!!.name)
                            // Persist MAC so reconnection can use direct GATT instead of scanning
                            if (connectedDevice!!.address != null) {
                                DeviceStore.apply(
                                        "bluetooth",
                                        "device_address",
                                        connectedDevice!!.address
                                )
                            }

                            // Save the connected device name for future reconnections
                            // no longer needed as we now save it immediately in connectToDevice()
                            // if (connectedDevice != null && connectedDevice.getName() != null) {
                            //     SharedPreferences prefs =
                            // context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
                            //     prefs.edit().putString(PREF_DEVICE_NAME,
                            // connectedDevice.getName()).apply();
                            //     Log.i(TAG, "🔌 💾 Saved device name for future reconnection: " +
                            // connectedDevice.getName());
                            //     Bridge.log("LIVE: Saved device name for future reconnection: " +
                            // connectedDevice.getName());
                            // }

                            // Register early so we don't miss bond broadcasts, but defer
                            // createBond / A2DP until BLE GATT setup finishes (see
                            // maybeInitiateCtkdAudioAfterBleReady).
                            registerBondingReceiver()
                            bondingRetryCount = 0
                            ctkdInitiatedThisGattSession = false
                            classicAudioServiceDiscovery.cancel()
                            // A new GATT link has not heard the glasses' owner commit yet.
                            resetSecurePairingConfirmation()
                            Bridge.log(
                                    "LIVE: CTKD: BLE GATT up - deferring Classic/A2DP until notifications ready"
                            )
                            markPairingTiming(
                                    "ctkd_deferred",
                                    "bondState=${connectedDevice!!.bondState}"
                            )

                            // Discover services
                            gatt.discoverServices()

                            GlassesLinkDiagnostics.onSessionStart()

                            isReconnecting = false
                        } else if (newState == BluetoothProfile.STATE_DISCONNECTED) {
                            Log.w(
                                    TAG,
                                    "🔌 ⚠️ DISCONNECTED from GATT server - Initiating reconnection sequence"
                            )
                            Bridge.log(
                                    "LIVE: 🔌 ⚠️ Disconnected from GATT server - Will attempt reconnection"
                            )
                            Bridge.log(
                                    "LIVE: " +
                                            GlassesLinkDiagnostics.summary(
                                                    "gatt_disconnected",
                                                    status
                                            )
                            )
                            endPairingTiming(
                                    "gatt_disconnected",
                                    "queueSize=${sendQueue.size}"
                            )
                            isConnected = false
                            isConnecting = false

                            connectedDevice = null
                            glassesReady = false // Reset ready state on disconnect
                            glassesSessionId = null // Fresh BLE session starts with no sid known
                            streamControlVersion = 0
                            readinessCompletedThisBleSession = false

                            // Reset audio pairing flags
                            glassesReadyReceived = false
                            resetSecurePairingConfirmation()
                            ctkdInitiatedThisGattSession = false
                            classicAudioServiceDiscovery.cancel()
                            audioConnected = false

                            notificationsEnabled = false

                            // Notify frontend and backend of disconnection
                            updateConnectionState(ConnTypes.DISCONNECTED)

                            handler.removeCallbacks(processSendQueueRunnable!!)

                            // Stop the readiness check loop
                            stopReadinessCheckLoop()

                            // Stop heartbeat mechanism
                            stopHeartbeat()

                            // Stop RSSI polling
                            stopSignalStrengthPolling()

                            // Stop micbeat mechanism
                            stopMicBeat()

                            // Clean up GATT resources
                            closeGattQuietly(false)

                            // Attempt reconnection if not killed
                            if (!isKilled) {
                                Log.i(TAG, "🔌 🔄 Starting automatic reconnection procedure...")
                                handleReconnection()
                            }

                        }
                    } else {
                        // Connection error
                        Log.e(TAG, "🔌 ❌ GATT connection error: status=" + status)
                        Bridge.log(
                                "LIVE: 🔌 ❌ GATT connection error (status=" +
                                        status +
                                        ") - Will retry reconnection"
                        )
                        Bridge.log(
                                "LIVE: " + GlassesLinkDiagnostics.summary("gatt_error", status)
                        )
                        endPairingTiming(
                                "gatt_error",
                                "status=$status queueSize=${sendQueue.size}"
                        )
                        isConnected = false
                        isConnecting = false
                        glassesReady = false
                        glassesSessionId = null
                        streamControlVersion = 0
                        readinessCompletedThisBleSession = false
                        glassesReadyReceived = false
                        resetSecurePairingConfirmation()
                        audioConnected = false
                        ctkdInitiatedThisGattSession = false
                        classicAudioServiceDiscovery.cancel()

                        notificationsEnabled = false

                        // Notify frontend and backend of disconnection
                        updateConnectionState(ConnTypes.DISCONNECTED)

                        // Stop heartbeat mechanism
                        stopHeartbeat()

                        // Stop RSSI polling
                        stopSignalStrengthPolling()

                        // Stop micbeat mechanism
                        stopMicBeat()

                        // Close the L2CAP channels (if open)
                        closeL2capChannels()
                        fileProcessingHandler.removeCallbacksAndMessages(null)
                        clearFilePacketBuffer()

                        // Clean up resources
                        closeGattQuietly(false)

                        if (MentraLiveOwnerLossPolicy.isStaleBondDuringPairing(
                                        status,
                                        isExplicitPairingAttempt(),
                                        gatt.device.bondState == BluetoothDevice.BOND_BONDED,
                                )
                        ) {
                            removeBond(gatt.device)
                        }

                        // Secure glasses reject a non-owner at connect time with HCI
                        // Authentication Failure. One rejection can also be a glasses reboot or
                        // a stale bond, so the pairing state machine decides: one failed
                        // OWNER_CHANGED verification, or a repeating streak. GATT 8 (timeout),
                        // 19 (remote terminated) and the window's 0x14 refusal never count.
                        if (MentraLiveOwnerLossPolicy.isOwnerRejectionOnGattError(
                                        status,
                                        isExplicitPairingAttempt(),
                                        isSavedGlassesSecureFirmware(),
                                )
                        ) {
                            if (recordAuthRejection("gatt_auth_status_$status")) return
                            if (!isKilled) retryReconnectLater("The glasses refused this phone (status $status)")
                            return
                        } else {
                            MentraLivePairingStateStore.update("connect_failed_$status") {
                                it.onConnectAttemptFailed()
                            }
                        }

                        // Attempt reconnection if not killed
                        if (!isKilled) {
                            Log.i(TAG, "🔌 🔄 Retrying after GATT error...")
                            handleReconnection()
                        }
                    }
                }

                override fun handlePhyUpdate(
                        gatt: BluetoothGatt,
                        txPhy: Int,
                        rxPhy: Int,
                        status: Int
                ) {
                    Bridge.log(
                            "LIVE: PHY update tx=" +
                                    phyLabel(txPhy) +
                                    ", rx=" +
                                    phyLabel(rxPhy) +
                                    ", status=" +
                                    status
                    )
                }

                override fun handlePhyRead(
                        gatt: BluetoothGatt,
                        txPhy: Int,
                        rxPhy: Int,
                        status: Int
                ) {
                    Bridge.log(
                            "LIVE: PHY read tx=" +
                                    phyLabel(txPhy) +
                                    ", rx=" +
                                    phyLabel(rxPhy) +
                                    ", status=" +
                                    status
                    )
                }

                override fun handleServicesDiscovered(gatt: BluetoothGatt, status: Int) {
                    if (!isActiveGattCallback(gatt)) {
                        return
                    }
                    if (status == BluetoothGatt.GATT_SUCCESS) {
                        Bridge.log("LIVE: GATT services discovered")

                        // Find our service and characteristics
                        val service = gatt.getService(SERVICE_UUID)
                        if (service != null) {
                            txCharacteristic = service.getCharacteristic(TX_CHAR_UUID)
                            rxCharacteristic = service.getCharacteristic(RX_CHAR_UUID)

                            // LC3 audio is optional. Older firmware can still run the core session
                            // and receive an OTA without these characteristics.
                            lc3ReadCharacteristic = service.getCharacteristic(LC3_READ_UUID)
                            lc3WriteCharacteristic = service.getCharacteristic(LC3_WRITE_UUID)
                            // Optional: Mentra Live 2's BES offers its update service on this link.
                            besUpdateCharacteristic =
                                    gatt.getService(BES_UPDATE_SERVICE_UUID)
                                            ?.getCharacteristic(BES_UPDATE_CHAR_UUID)

                            // Match iOS: only the core transport pair is required for readiness.
                            val hasRequiredCharacteristics =
                                    hasRequiredMentraLiveCoreCharacteristics(
                                            hasRxCharacteristic = rxCharacteristic != null,
                                            hasTxCharacteristic = txCharacteristic != null,
                                    )
                            val hasLc3AudioCharacteristics =
                                    lc3ReadCharacteristic != null && lc3WriteCharacteristic != null

                            if (hasRequiredCharacteristics) {
                                if (!hasLc3AudioCharacteristics) {
                                    Bridge.log(
                                            "LIVE: ⚠️ LC3 audio characteristics unavailable - continuing with core BLE transport"
                                    )
                                }
                                // BLE connection established, but we still need to wait for glasses
                                // SOC
                                Bridge.log(
                                        "LIVE: 🔌 ✅ BLE reconnection fully ready (Core TX/RX verified, LC3 audio available: " +
                                                hasLc3AudioCharacteristics +
                                                ")"
                                )
                                markPairingTiming("ble_chars_ready")
                                Bridge.log("LIVE: 🔄 Waiting for glasses SOC to become ready...")

                                // Don't set connected=true here - wait for SOC to be ready
                                // (fullyBooted=true)
                                // DeviceStore handles connected state based on fullyBooted

                                // Keep the state as CONNECTING until the glasses SOC responds
                                // connectionEvent(SmartGlassesConnectionState.CONNECTING);

                                // Request MTU first, then enable notifications from onMtuChanged,
                                // then start data flow after all descriptors are written.
                                // This ensures no concurrent GATT operations on older Android BLE
                                // stacks.
                                if (checkPermission()) {
                                    val mtuToken = mtuSetupGate.begin()
                                    mtuSetupToken = mtuToken
                                    val mtuRequested =
                                            try {
                                                gatt.requestMtu(512)
                                            } catch (e: SecurityException) {
                                                Bridge.log(
                                                        "LIVE: ⚠️ MTU request denied; continuing with notification setup"
                                                )
                                                false
                                            }
                                    Bridge.log(
                                            "LIVE: 🔄 Requested MTU size 512, success: " +
                                                    mtuRequested
                                    )
                                    if (!mtuRequested) {
                                        // MTU request failed to even start, enable notifications
                                        // directly
                                        completeMtuSetup(
                                                gatt,
                                                mtuToken,
                                                "request_not_started"
                                        )
                                    } else {
                                        startMtuWatchdog(gatt, mtuToken)
                                    }
                                    // Otherwise, enableNotifications() will be called from
                                    // onMtuChanged
                                } else {
                                    enableNotificationsAfterMtu(gatt, "permission_fallback")
                                }

                                // NOTE: Send queue and readiness loop are started AFTER descriptor
                                // writes complete (in writeNextDescriptor when queue is empty) to
                                // avoid writeCharacteristic conflicting with writeDescriptor on
                                // older Android BLE stacks that don't support concurrent GATT ops.
                            } else {
                                Log.e(TAG, "Required BLE characteristics not found")
                                if (rxCharacteristic == null) {
                                    Log.e(TAG, "RX characteristic (peripheral's TX) not found")
                                }
                                if (txCharacteristic == null) {
                                    Log.e(TAG, "TX characteristic (peripheral's RX) not found")
                                }
                                gatt.disconnect()
                            }
                        } else {
                            Log.e(TAG, "Required BLE service not found: " + SERVICE_UUID)
                            gatt.disconnect()
                        }
                    } else {
                        Log.e(TAG, "Service discovery failed with status: " + status)
                        gatt.disconnect()
                    }
                }

                override fun handleCharacteristicRead(
                        gatt: BluetoothGatt,
                        characteristic: BluetoothGattCharacteristic,
                        status: Int
                ) {
                    if (!isActiveGattCallback(gatt)) {
                        return
                    }
                    if (status == BluetoothGatt.GATT_SUCCESS) {
                        Bridge.log("LIVE: Characteristic read successful")
                        // Process the read data if needed
                    } else {
                        Log.e(TAG, "Characteristic read failed with status: " + status)
                    }
                }

                override fun handleReadRemoteRssi(gatt: BluetoothGatt, rssi: Int, status: Int) {
                    if (!isActiveGattCallback(gatt)) {
                        return
                    }
                    rssiReadInProgress = false
                    // A BES update operation may have waited for this read.
                    handler.post(processSendQueueRunnable!!)
                    if (status == BluetoothGatt.GATT_SUCCESS) {
                        if (isConnected && bluetoothGatt != null && gatt === bluetoothGatt) {
                            updateSignalStrength(rssi)
                        }
                    } else {
                        Log.e(TAG, "RSSI read failed with status: " + status)
                    }
                }

                override fun handleCharacteristicWrite(
                        gatt: BluetoothGatt,
                        characteristic: BluetoothGattCharacteristic,
                        status: Int
                ) {
                    if (!isActiveGattCallback(gatt)) {
                        return
                    }
                    finishGattOperation(status)
                }

                override fun handleCharacteristicChanged(
                        gatt: BluetoothGatt,
                        characteristic: BluetoothGattCharacteristic,
                        data: ByteArray
                ) {
                    if (!isActiveGattCallback(gatt)) {
                        return
                    }

                    // Get thread ID for tracking thread issues
                    val threadId = Thread.currentThread().id
                    val uuid = characteristic.uuid

                    if (data.isEmpty()) {
                        return
                    }

                    if (uuid == BES_UPDATE_CHAR_UUID) {
                        besUpdateChannel?.onNotification(data)
                        return
                    }

                    // FILE_READ characteristic (72FF) needs special handling for packet reassembly
                    // Android BLE fragments notifications larger than MTU into multiple callbacks
                    val isFileReadCharacteristic = uuid == FILE_READ_UUID
                    if (isFileReadCharacteristic) {
                        fileReadNotificationCount++
                        Bridge.log(
                                "LIVE: 📁 FILE_READ #" +
                                        fileReadNotificationCount +
                                        " (" +
                                        data.size +
                                        " bytes), currentMtu=" +
                                        currentMtu
                        )
                        processFilePacketData(data)
                        return // File data handled separately with reassembly buffer
                    }

                    val isRxCharacteristic = uuid == RX_CHAR_UUID
                    val isTxCharacteristic = uuid == TX_CHAR_UUID
                    val isLc3ReadCharacteristic = uuid == LC3_READ_UUID
                    val isLc3WriteCharacteristic = uuid == LC3_WRITE_UUID

                    if (isRxCharacteristic) {
                        Bridge.log("LIVE: Received data on RX characteristic")
                    } else if (isTxCharacteristic) {
                        Bridge.log("LIVE: Received data on TX characteristic")
                    } else if (isLc3ReadCharacteristic) {
                        // Bridge.log("LIVE: Received data on LC3_READ characteristic");
                        processLc3AudioPacket(data)
                        return // LC3 audio handled separately
                    } else if (isLc3WriteCharacteristic) {
                        Bridge.log("LIVE: Received data on LC3_WRITE characteristic")
                    } else {
                        Log.w(TAG, "Received data on unknown characteristic: " + uuid)
                    }

                    // Process command/JSON data on RX/TX characteristics
                    processReceivedData(data, data.size)
                }

                override fun handleDescriptorWrite(
                        gatt: BluetoothGatt,
                        descriptor: BluetoothGattDescriptor,
                        status: Int
                ) {
                    if (!isActiveGattCallback(gatt)) {
                        return
                    }
                    // Notification setup writes its descriptors before the send queue opens;
                    // after that, a descriptor write is one of the queue's operations.
                    if (gattQueueOpen) {
                        finishGattOperation(status)
                        return
                    }
                    val threadId = Thread.currentThread().id

                    if (status == BluetoothGatt.GATT_SUCCESS) {
                        Log.e(
                                TAG,
                                "Thread-" +
                                        threadId +
                                        ": ✅ Descriptor write successful for " +
                                        descriptor.characteristic.uuid
                        )
                    } else {
                        Log.e(
                                TAG,
                                "Thread-" +
                                        threadId +
                                        ": ℹ️ Descriptor write failed with status: " +
                                        status +
                                        " for " +
                                        descriptor.characteristic.uuid
                        )
                    }

                    // Process next queued descriptor write (serialized to avoid BLE stack
                    // contention)
                    writeNextDescriptor()
                }

                override fun handleMtuChanged(gatt: BluetoothGatt, mtu: Int, status: Int) {
                    handler.post {
                        if (!isActiveGattCallback(gatt)) {
                            return@post
                        }
                        if (status == BluetoothGatt.GATT_SUCCESS) {
                            Bridge.log(
                                    "LIVE: 🔵 MTU negotiation successful - changed to " +
                                            mtu +
                                            " bytes"
                            )
                            val effectivePayload = mtu - 3
                            Bridge.log(
                                    "LIVE:    Effective payload size: " +
                                            effectivePayload +
                                            " bytes"
                            )

                            currentMtu = mtu

                            if (mtu >= 64) {
                                Bridge.log(
                                        "LIVE: ✅ MTU size is sufficient for LC3 audio data packets"
                                )
                            } else {
                                Log.w(
                                        TAG,
                                        "⚠️ MTU size may be too small for LC3 audio data packets"
                                )
                                Bridge.log(
                                        "LIVE: 📊 Effective MTU payload: " +
                                                effectivePayload +
                                                " bytes"
                                )
                            }
                        } else {
                            Log.e(TAG, "❌ MTU change failed with status: " + status)
                            Log.w(
                                    TAG,
                                    "   Will continue with default MTU (23 bytes, 20 byte payload)"
                            )
                        }

                        mtuSetupToken?.let { completeMtuSetup(gatt, it, "callback") }
                    }
                }
            }

    private fun startMtuWatchdog(gatt: BluetoothGatt, token: Long) {
        mtuWatchdogRunnable?.let { gattLifecycleHandler.removeCallbacks(it) }
        val watchdog =
                Runnable {
                    handler.post {
                        if (!isActiveGattCallback(gatt)) {
                            return@post
                        }
                        Bridge.log(
                                "LIVE: ⚠️ MTU callback timed out after ${MTU_CALLBACK_TIMEOUT_MS}ms; continuing with notification setup"
                        )
                        completeMtuSetup(gatt, token, "watchdog")
                    }
                }
        mtuWatchdogRunnable = watchdog
        gattLifecycleHandler.postDelayed(watchdog, MTU_CALLBACK_TIMEOUT_MS)
    }

    private fun completeMtuSetup(gatt: BluetoothGatt, token: Long, reason: String) {
        if (!mtuSetupGate.complete(token)) {
            return
        }
        mtuWatchdogRunnable?.let { gattLifecycleHandler.removeCallbacks(it) }
        mtuWatchdogRunnable = null
        mtuSetupToken = null
        enableNotificationsAfterMtu(gatt, reason)
    }

    private fun enableNotificationsAfterMtu(gatt: BluetoothGatt, reason: String) {
        if (!isActiveGattCallback(gatt) || notificationsEnabled) {
            return
        }
        notificationsEnabled = true
        Bridge.log("LIVE: 🔔 Continuing GATT setup after MTU ($reason)")
        enableNotifications()
    }

    /**
     * Write the next queued descriptor, or mark the queue as idle. Must be called after each
     * onDescriptorWrite callback to serialize BLE GATT operations. On older Android devices,
     * issuing multiple writeDescriptor() calls without waiting for onDescriptorWrite() causes the
     * subsequent writes to silently fail.
     */
    private fun writeNextDescriptor() {
        val gatt = bluetoothGatt ?: return
        if (!isActiveGattCallback(gatt)) return
        val epoch = gattEpoch
        val continueSetup = Runnable {
            if (epoch == gattEpoch && isActiveGattCallback(gatt)) writeNextDescriptor()
        }
        val next = pendingDescriptorWrites.poll()
        if (next == null) {
            isDescriptorWriteInProgress = false
            val threadId = Thread.currentThread().id
            Log.e(TAG, "Thread-" + threadId + ": ✅ All descriptor writes completed")
            Bridge.log("LIVE: All BLE notification descriptors written successfully")

            // Now that all GATT setup operations are complete, start data flow
            Bridge.log("LIVE: Starting send queue and readiness check loop")
            gattQueueOpen = true
            startSignalStrengthPolling()
            handler.post(processSendQueueRunnable!!)
            openMessageChannel()
            sendPairingSessionMessages("gatt_ready")
            if (!isMentraLive2()) startReadinessCheckLoop()
            // Classic/A2DP after BLE is armed — avoids GATT 19 when dual-mode stacks
            // collide during service discovery / descriptor writes.
            maybeInitiateCtkdAudioAfterBleReady()
            return
        }

        if (bluetoothGatt == null) {
            isDescriptorWriteInProgress = false
            return
        }

        try {
            val writeSuccess = bluetoothGatt!!.writeDescriptor(next)
            val threadId = Thread.currentThread().id
            val uuid = next.characteristic.uuid
            Log.e(
                    TAG,
                    "Thread-" + threadId + ": 📱 Write descriptor for " + uuid + ": " + writeSuccess
            )

            if (!writeSuccess) {
                // If writeDescriptor returns false, onDescriptorWrite won't be called,
                // so we need to continue the queue ourselves
                Log.e(
                        TAG,
                        "Thread-" +
                                threadId +
                                ": ⚠️ writeDescriptor returned false for " +
                                uuid +
                                ", continuing queue"
                )
                handler.postDelayed(continueSetup, 50L)
            }
        } catch (e: Exception) {
            val threadId = Thread.currentThread().id
            Log.e(TAG, "Thread-" + threadId + ": ⚠️ Error writing descriptor: " + e.message)
            handler.postDelayed(continueSetup, 50L)
        }
    }

    /**
     * Enable notifications for all characteristics to ensure we catch data from any endpoint.
     * Descriptor writes are queued and serialized to work reliably on older Android BLE stacks that
     * don't support concurrent GATT operations.
     */
    private fun enableNotifications() {
        val threadId = Thread.currentThread().id
        Log.e(TAG, "Thread-" + threadId + ": 🔵 enableNotifications() called")

        if (bluetoothGatt == null) {
            Log.e(
                    TAG,
                    "Thread-" + threadId + ": ❌ Cannot enable notifications - bluetoothGatt is null"
            )
            return
        }

        if (!hasPermissions()) {
            Log.e(
                    TAG,
                    "Thread-" + threadId + ": ❌ Cannot enable notifications - missing permissions"
            )
            return
        }

        // Find our service
        val service = bluetoothGatt!!.getService(SERVICE_UUID)
        if (service == null) {
            Log.e(TAG, "Thread-" + threadId + ": ❌ Service not found: " + SERVICE_UUID)
            return
        }

        // Get all characteristics
        val characteristics = service.characteristics
        Bridge.log(
                "LIVE: Thread-" +
                        threadId +
                        ": Found " +
                        characteristics.size +
                        " characteristics in service " +
                        SERVICE_UUID
        )

        var notificationSuccess = false

        // Clear any stale queued writes
        pendingDescriptorWrites.clear()
        isDescriptorWriteInProgress = false

        // Enable notifications for each characteristic
        for (characteristic in characteristics) {
            val uuid = characteristic.uuid

            // Log if this is one of the file transfer characteristics
            if (uuid == FILE_READ_UUID) {
                Log.e(TAG, "Thread-" + threadId + ": 📁 Found FILE_READ characteristic (72FF)!")
            } else if (uuid == FILE_WRITE_UUID) {
                Log.e(TAG, "Thread-" + threadId + ": 📁 Found FILE_WRITE characteristic (73FF)!")
            }

            val properties = characteristic.properties
            val hasNotify = (properties and BluetoothGattCharacteristic.PROPERTY_NOTIFY) != 0
            val hasIndicate = (properties and BluetoothGattCharacteristic.PROPERTY_INDICATE) != 0
            val hasRead = (properties and BluetoothGattCharacteristic.PROPERTY_READ) != 0
            val hasWrite = (properties and BluetoothGattCharacteristic.PROPERTY_WRITE) != 0
            val hasWriteNoResponse =
                    (properties and BluetoothGattCharacteristic.PROPERTY_WRITE_NO_RESPONSE) != 0

            Bridge.log(
                    "LIVE: Thread-" +
                            threadId +
                            ": Characteristic " +
                            uuid +
                            " properties: " +
                            (if (hasNotify) "NOTIFY " else "") +
                            (if (hasIndicate) "INDICATE " else "") +
                            (if (hasRead) "READ " else "") +
                            (if (hasWrite) "WRITE " else "") +
                            (if (hasWriteNoResponse) "WRITE_NO_RESPONSE " else "")
            )

            // Store references to our main characteristics
            if (uuid == RX_CHAR_UUID) {
                rxCharacteristic = characteristic
                Log.e(TAG, "Thread-" + threadId + ": ✅ Found and stored RX characteristic")
            } else if (uuid == TX_CHAR_UUID) {
                txCharacteristic = characteristic
                Log.e(TAG, "Thread-" + threadId + ": ✅ Found and stored TX characteristic")
            } else if (uuid == LC3_READ_UUID) {
                lc3ReadCharacteristic = characteristic
                Log.e(TAG, "Thread-" + threadId + ": ✅ Found and stored LC3_READ characteristic")
            } else if (uuid == LC3_WRITE_UUID) {
                lc3WriteCharacteristic = characteristic
                Log.e(TAG, "Thread-" + threadId + ": ✅ Found and stored LC3_WRITE characteristic")
            }

            // Enable notifications for any characteristic that supports it
            if (hasNotify || hasIndicate) {
                try {
                    // Enable local notifications (this is synchronous and can be done for all at
                    // once)
                    val success =
                            bluetoothGatt!!.setCharacteristicNotification(characteristic, true)
                    Log.e(
                            TAG,
                            "Thread-" +
                                    threadId +
                                    ": 📱 Set local notification for " +
                                    uuid +
                                    ": " +
                                    success
                    )
                    notificationSuccess = notificationSuccess || success

                    // Queue the remote descriptor write (must be serialized on older Android BLE
                    // stacks)
                    val descriptor = characteristic.getDescriptor(CLIENT_CHARACTERISTIC_CONFIG_UUID)

                    if (descriptor != null) {
                        val value: ByteArray
                        if (hasNotify) {
                            value = BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE
                        } else {
                            value = BluetoothGattDescriptor.ENABLE_INDICATION_VALUE
                        }
                        descriptor.value = value
                        pendingDescriptorWrites.add(descriptor)
                    } else {
                        Log.e(
                                TAG,
                                "Thread-" +
                                        threadId +
                                        ": ⚠️ No notification descriptor found for " +
                                        uuid
                        )
                    }
                } catch (e: Exception) {
                    Log.e(
                            TAG,
                            "Thread-" +
                                    threadId +
                                    ": ❌ Exception enabling notifications for " +
                                    uuid +
                                    ": " +
                                    e.message
                    )
                }
            }
        }

        // Log notification status
        if (notificationSuccess) {
            Bridge.log(
                    "LIVE: Thread-" +
                            threadId +
                            ": Local notification registration SUCCESS for at least one characteristic"
            )
            Log.e(
                    TAG,
                    "Thread-" +
                            threadId +
                            ": 🔔 Ready to receive data via onCharacteristicChanged()"
            )
        } else {
            Log.e(
                    TAG,
                    "Thread-" +
                            threadId +
                            ": ❌ Failed to enable notifications on any characteristic"
            )
        }

        // Kick off the serialized descriptor write queue
        if (!pendingDescriptorWrites.isEmpty()) {
            isDescriptorWriteInProgress = true
            val queueSize = pendingDescriptorWrites.size
            Bridge.log(
                    "LIVE: Queued " +
                            queueSize +
                            " descriptor writes, starting serialized write sequence"
            )
            writeNextDescriptor()
        } else {
            // No descriptors to write, start data flow immediately
            Bridge.log(
                    "LIVE: No descriptor writes needed, starting send queue and readiness check loop"
            )
            gattQueueOpen = true
            startSignalStrengthPolling()
            handler.post(processSendQueueRunnable!!)
            if (!isMentraLive2()) startReadinessCheckLoop()
        }
    }

    /** Process the send queue with rate limiting */
    private fun processSendQueue() {
        if (!gattQueueOpen || !isConnected || bluetoothGatt == null || txCharacteristic == null) {
            return
        }
        // One GATT operation at a time: its callback finishes it and runs the queue again.
        if (inFlightOperation != null) {
            return
        }

        // Take the next operation of this BLE session. A retry can race disconnect teardown and
        // land after sendQueue.clear(); the generation check is the deterministic backstop.
        // RSSI reads don't go through this queue, and one in flight leaves the GATT client busy
        // for a BES update operation, which then waits for its callback; messages don't wait.
        val currentGeneration = bleSessionGeneration.get()
        val queuedWrite =
                sendQueue.poll(
                        currentGeneration,
                        onStale = { stale ->
                            Bridge.log(
                                    "LIVE: Dropping stale queued write from BLE session " +
                                            stale.sessionGeneration +
                                            " (current: " +
                                            currentGeneration +
                                            ")"
                            )
                        },
                        mayStart = { it.target == GattTarget.MESSAGE || !rssiReadInProgress },
                ) ?: return
        val currentTimeMs = System.currentTimeMillis()
        val timeSinceLastSendMs = currentTimeMs - lastSendTimeMs

        if (queuedWrite.payload.target == GattTarget.MESSAGE) {
            // Messages are paced; the BES update channel is not.
            if (timeSinceLastSendMs < MIN_SEND_DELAY_MS) {
                sendQueue.addFirst(queuedWrite)
                val remainingDelayMs = MIN_SEND_DELAY_MS - timeSinceLastSendMs
                Bridge.log(
                        "LIVE: Rate limiting: Waiting " + remainingDelayMs + "ms before next BLE send"
                )
                logBleWriteTrace(
                        "rate_limited",
                        queuedWrite.payload.trace,
                        mapOf(
                                "remainingDelayMs" to remainingDelayMs,
                                "timeSinceLastSendMs" to timeSinceLastSendMs,
                                "queueSize" to sendQueue.size
                        )
                )
                handler.postDelayed(processSendQueueRunnable!!, remainingDelayMs)
                return
            }
            lastSendTimeMs = currentTimeMs
            Bridge.log(
                    "LIVE: 📤 Sending queued data - Queue size: " +
                            sendQueue.size +
                            ", Time since last send: " +
                            timeSinceLastSendMs +
                            "ms"
            )
            logBleWriteTrace(
                    "dequeued",
                    queuedWrite.payload.trace,
                    mapOf(
                            "queueDelayMs" to
                                    (queuedWrite.payload.trace?.let { currentTimeMs - it.queuedAtMs }),
                            "timeSinceLastSendMs" to timeSinceLastSendMs,
                            "queueSizeAfterPoll" to sendQueue.size
                    )
            )
        }
        startGattOperation(queuedWrite.payload)
        // Reply timers start now that the bytes went out, not while they waited in line.
        queuedWrite.leftQueue()
    }

    /**
     * Starts [op] on Android's GATT client, on the characteristic of whoever issued it. Started,
     * it is the link's one outstanding operation until its callback; not started, it finishes
     * at once as failed.
     */
    @Suppress("DEPRECATION")
    private fun startGattOperation(op: QueuedBleWrite) {
        val gatt = bluetoothGatt ?: return
        val started =
                try {
                    when (op.target) {
                        GattTarget.MESSAGE -> {
                            val characteristic = txCharacteristic
                            characteristic != null &&
                                    run {
                                        characteristic.value = op.data
                                        gatt.writeCharacteristic(characteristic)
                                    }
                        }
                        GattTarget.BES_UPDATE_WRITE -> {
                            val characteristic = besUpdateCharacteristic
                            val mode = BluetoothGattCharacteristic.WRITE_TYPE_DEFAULT
                            characteristic != null &&
                                    if (Build.VERSION.SDK_INT >= 33) {
                                        gatt.writeCharacteristic(characteristic, op.data, mode) ==
                                                BluetoothStatusCodes.SUCCESS
                                    } else {
                                        characteristic.writeType = mode
                                        characteristic.value = op.data
                                        gatt.writeCharacteristic(characteristic)
                                    }
                        }
                        GattTarget.BES_UPDATE_SUBSCRIPTION -> {
                            val characteristic = besUpdateCharacteristic
                            val enable = !op.data.contentEquals(BluetoothGattDescriptor.DISABLE_NOTIFICATION_VALUE)
                            val descriptor = characteristic?.getDescriptor(CLIENT_CHARACTERISTIC_CONFIG_UUID)
                            descriptor != null &&
                                    gatt.setCharacteristicNotification(characteristic, enable) &&
                                    if (Build.VERSION.SDK_INT >= 33) {
                                        gatt.writeDescriptor(descriptor, op.data) == BluetoothStatusCodes.SUCCESS
                                    } else {
                                        descriptor.value = op.data
                                        gatt.writeDescriptor(descriptor)
                                    }
                        }
                    }
                } catch (e: SecurityException) {
                    Log.e(TAG, "GATT operation denied: ${op.target}", e)
                    false
                }
        if (op.target == GattTarget.MESSAGE) {
            logBleWriteTrace(
                    "write_call",
                    op.trace,
                    mapOf(
                            "writeAccepted" to started,
                            "currentMtu" to currentMtu,
                            "queueSize" to sendQueue.size
                    )
            )
        }
        inFlightOperation = op
        inFlightOperationStartedAtMs = System.currentTimeMillis()
        if (!started) {
            Log.e(TAG, "Android would not start a GATT operation: ${op.target}")
            finishGattOperation(GATT_OPERATION_NOT_STARTED)
        }
    }

    /** The link's outstanding GATT operation finished: its completion goes to whoever issued it. */
    private fun finishGattOperation(status: Int) {
        val op = inFlightOperation ?: return
        val startedAtMs = inFlightOperationStartedAtMs
        inFlightOperation = null
        inFlightOperationStartedAtMs = 0L
        when (op.target) {
            GattTarget.MESSAGE -> {
                if (status == GATT_OPERATION_NOT_STARTED) {
                    reportDeliveryFailed(op.trace?.commandType ?: "unknown", op.trace?.messageId, "not_written")
                    handler.post(processSendQueueRunnable!!)
                } else {
                    onMessageWritten(op, status, startedAtMs)
                }
                return
            }
            GattTarget.BES_UPDATE_WRITE -> besUpdateChannel?.onWritten(status)
            GattTarget.BES_UPDATE_SUBSCRIPTION -> besUpdateChannel?.onSubscribed(status)
        }
        handler.post(processSendQueueRunnable!!)
    }

    /** A message write finished: trace it and run the queue again once pacing allows. */
    private fun onMessageWritten(write: QueuedBleWrite, status: Int, startedAtMs: Long) {
        val trace = write.trace
        val callbackAtMs = System.currentTimeMillis()
        val callbackDelayMs = callbackAtMs - startedAtMs

        if (status == BluetoothGatt.GATT_SUCCESS) {
            // Bridge.log("LIVE: Characteristic write successful");

            // Calculate time since last send to enforce rate limiting
            val currentTimeMs = callbackAtMs
            val timeSinceLastSendMs = currentTimeMs - lastSendTimeMs
            val nextProcessDelayMs: Long

            if (timeSinceLastSendMs < MIN_SEND_DELAY_MS) {
                // Not enough time has elapsed, enforce minimum delay
                nextProcessDelayMs = MIN_SEND_DELAY_MS - timeSinceLastSendMs
                // Bridge.log("LIVE: Rate limiting: Next queue processing in " +
                // nextProcessDelayMs + "ms");
            } else {
                // Enough time has already passed
                nextProcessDelayMs = 0
            }

            // Schedule the next queue processing with appropriate delay
            logBleWriteTrace(
                    "write_callback",
                    trace,
                    mapOf(
                            "status" to status,
                            "success" to true,
                            "callbackDelayMs" to callbackDelayMs,
                            "timeSinceLastSendMs" to timeSinceLastSendMs,
                            "nextProcessDelayMs" to nextProcessDelayMs,
                            "queueSize" to sendQueue.size
                    )
            )
            handler.postDelayed(processSendQueueRunnable!!, nextProcessDelayMs)
        } else {
            Log.e(TAG, "Characteristic write failed with status: " + status)
            logBleWriteTrace(
                    "write_callback",
                    trace,
                    mapOf(
                            "status" to status,
                            "success" to false,
                            "callbackDelayMs" to callbackDelayMs,
                            "retryDelayMs" to 500L,
                            "queueSize" to sendQueue.size
                    )
            )
            // If write fails, try again with a longer delay
            handler.postDelayed(processSendQueueRunnable!!, 500L)
        }
    }

    /**
     * Open the BES update channel: the BES's own update service on this link. One at a time; it
     * blocks, so call it off this link's threads.
     */
    /** This Bluetooth session reached ready, and hasn't ended since. */
    @Volatile private var sessionConnected = false

    /**
     * The glasses are connected while this Bluetooth session is ready, or while the glasses
     * transport reaches them over any link, as Wi-Fi does after Bluetooth dropped.
     */
    private fun publishConnected() {
        if (isKilled) return
        DeviceStore.apply("glasses", "connected", sessionConnected || GlassesTransport.shared.reachable())
    }

    /** Whether the BES update channel can open now: glasses connected that offer it. */
    internal fun besUpdateAvailable(): Boolean = isConnected && bluetoothGatt != null && besUpdateCharacteristic != null

    internal fun openBesUpdateChannel(): BesUpdateChannel {
        check(isConnected && bluetoothGatt != null) { "No Mentra Live glasses are connected" }
        checkNotNull(besUpdateCharacteristic) { "These glasses do not offer the BES update service (6666/7777)" }
        val channel =
                synchronized(connectionLock) {
                    check(besUpdateChannel == null) { "The BES update channel is already open" }
                    MentraLiveBesUpdateChannel(besUpdateGatt, maxWriteSize = currentMtu - 3).also {
                        besUpdateChannel = it
                    }
                }
        bluetoothGatt?.requestConnectionPriority(BluetoothGatt.CONNECTION_PRIORITY_HIGH)
        try {
            channel.open()
        } catch (failure: Throwable) {
            channel.close()
            throw failure
        }
        Bridge.log("LIVE: BES update channel open, max write ${channel.maxWriteSize}")
        return channel
    }

    private val besUpdateGatt =
            object : BesUpdateGatt {
                override fun queueWrite(frame: ByteArray) =
                        queueData(frame, target = GattTarget.BES_UPDATE_WRITE)

                override fun queueSubscription(enable: Boolean) =
                        queueData(
                                if (enable) BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE
                                else BluetoothGattDescriptor.DISABLE_NOTIFICATION_VALUE,
                                target = GattTarget.BES_UPDATE_SUBSCRIPTION,
                        )

                override fun release(channel: MentraLiveBesUpdateChannel) {
                    synchronized(connectionLock) {
                        if (besUpdateChannel !== channel) return
                        besUpdateChannel = null
                    }
                    if (channel.isConnected) {
                        bluetoothGatt?.requestConnectionPriority(BluetoothGatt.CONNECTION_PRIORITY_BALANCED)
                    }
                    Bridge.log("LIVE: BES update channel closed")
                }
            }

    /**
     * Queue data to be sent. [onDequeued] runs once the write leaves the queue (sent, or dropped
     * with its session): a command waiting for a reply starts its timer there.
     */
    private fun queueData(
            data: ByteArray?,
            trace: BleWriteTrace? = null,
            sessionGeneration: Long = bleSessionGeneration.get(),
            onDequeued: (() -> Unit)? = null,
            target: GattTarget = GattTarget.MESSAGE,
    ) {
        if (data != null) {
            val queuedTrace =
                    trace?.copy(
                            queuedAtMs =
                                    if (trace.queuedAtMs > 0L)
                                            trace.queuedAtMs
                                    else System.currentTimeMillis()
                    )
            sendQueue.add(
                    BleSendQueue.Entry(
                            QueuedBleWrite(data, queuedTrace, target),
                            sessionGeneration,
                            onDequeued,
                    )
            )
            logBleChunkTrace(
                    "queued",
                    queuedTrace,
                    mapOf("queueSizeAfterAdd" to sendQueue.size)
            )
            // Bridge.log("LIVE: 📋 Added " + data.length + " to send queue - New queue size: " +
            // sendQueue.size());

            // Log all outgoing bytes for testing
            val hexBytes = StringBuilder()
            for (b in data) {
                hexBytes.append(String.format("%02X ", b))
            }
            // Bridge.log("LIVE: 🔍 Outgoing bytes: " + hexBytes.toString().trim());

            // Trigger queue processing if not already running
            handler.removeCallbacks(processSendQueueRunnable!!)
            handler.post(processSendQueueRunnable!!)
        }
    }

    /**
     * Generate an esoteric message ID using timestamp, device ID, and random values
     * @return A unique, unpredictable message ID
     */
    private fun generateEsotericMessageId(): Long {
        val timestamp = System.currentTimeMillis()
        val randomComponent = secureRandom.nextLong()
        val counter = messageIdCounter.getAndIncrement()

        // Combine timestamp, device ID, random value, and counter in a non-obvious way
        var messageId = timestamp xor deviceId xor randomComponent xor (counter shl 32)

        // Ensure it's positive (clear the sign bit)
        messageId = Math.abs(messageId)

        return messageId
    }

    /** Send a JSON object to the glasses with message ID and ACK tracking. */
    private fun sendJson(json: JSONObject?, wakeup: Boolean) {
        sendJson(json, wakeup, true)
    }

    private fun sendJson(
            json: JSONObject?, wakeRequested: Boolean, bridgeLogging: Boolean,
            sessionGeneration: Long = bleSessionGeneration.get(),
    ): Boolean {
        if (json != null) {
            // Mentra Live 2: a glasses message, with no mId and no wake flag.
            if (isMentraLive2()) return sendOnMentraLive2(json.toString(), sessionGeneration, bridgeLogging) ?: false
            val wakeup = wakeRequested && GlassesWakeRule.wakes(json)
            try {
                if (buildNumberInt < 5) {
                    val jsonStr = json.toString()
                    // Bridge.log("LIVE: 📤 Sending JSON with esoteric message ID: " + jsonStr);
                    if ("take_photo" == json.optString("type", "")) {
                        Bridge.log(
                                "LIVE: PHOTO PIPELINE [4/4] sendJson(build<5) -> sendDataToGlasses — " +
                                        summarizeOutgoingMessage(jsonStr)
                        )
                    }
                    BleTraceLogger.logJson(
                            "phone_to_glasses",
                            "sdk_ble_command",
                            json,
                            jsonStr.length
                    )
                    return sendDataToGlasses(jsonStr, wakeup, sessionGeneration, bridgeLogging)
                } else {
                    // Add esoteric message ID to the JSON
                    val messageId = generateEsotericMessageId()
                    json.put("mId", messageId)

                    val jsonStr = json.toString()
                    // Bridge.log("LIVE: 📤 Sending JSON with esoteric message ID " + messageId + ":
                    // " + jsonStr);

                    // Check if this message will be chunked to determine timeout
                    var ackTimeout = ACK_TIMEOUT_MS
                    try {
                        // Create a test C-wrapped version to check size
                        val testWrapper = JSONObject()
                        testWrapper.put("C", jsonStr)
                        if (wakeup) {
                            testWrapper.put("W", 1)
                        }
                        val testWrappedJson = testWrapper.toString()

                        if (MessageChunker.needsChunking(testWrappedJson)) {
                            // Calculate dynamic timeout for chunked message
                            val estimatedChunks = Math.ceil(jsonStr.length / 300.0).toInt()
                            ackTimeout = ACK_TIMEOUT_MS + (estimatedChunks * 50L) + 2000L
                            transportLog(
                                    "LIVE: Message will be chunked into ~" +
                                            estimatedChunks +
                                            " chunks, using dynamic timeout: " +
                                            ackTimeout +
                                            "ms",
                                    bridgeLogging,
                            )
                        }
                    } catch (e: JSONException) {
                        // If we can't determine, use default timeout
                        Log.w(
                                TAG,
                                "Could not determine if message needs chunking, using default timeout"
                        )
                    }

                    // Track the message for ACK with appropriate timeout
                    trackMessageForAck(
                            messageId,
                            jsonStr,
                            ackTimeout,
                            sessionGeneration,
                            wakeup,
                            bridgeLogging,
                    )

                    // Send the data
                    if ("take_photo" == json.optString("type", "")) {
                        Bridge.log(
                                "LIVE: PHOTO PIPELINE [4/4] sendJson -> sendDataToGlasses (mId=" +
                                        messageId +
                                        ", ackTimeoutMs=" +
                                        ackTimeout +
                                        ") — " +
                                        summarizeOutgoingMessage(jsonStr)
                        )
                    }
                    BleTraceLogger.logJson(
                            "phone_to_glasses",
                            "sdk_ble_command",
                            json,
                            jsonStr.length
                    )
                    val accepted =
                            sendDataToGlasses(jsonStr, wakeup, sessionGeneration, bridgeLogging) {
                                handler.postDelayed(
                                        { checkMessageAck(messageId, sessionGeneration) },
                                        ackTimeout
                                )
                            }
                    if (!accepted && pendingMessages.remove(messageId) != null) {
                        finishDelivery(messageId, false)
                    }
                    return accepted
                }
            } catch (e: JSONException) {
                Log.e(TAG, "Error adding message ID to JSON", e)
            }
        } else {
            Bridge.log("LIVE: Cannot send JSON to ASG, JSON is null")
        }
        return false
    }

    /** Sends with wakeup as GlassesWakeRule decides for the message. */
    private fun sendJson(json: JSONObject?) {
        sendJson(json, true)
    }

    fun sendJson(jsonOriginal: Map<String, Any>, wakeUp: Boolean) {}

    override fun sortMicRanking(list: MutableList<String>): MutableList<String> {
        return list
    }

    /** Track a message for ACK response with custom timeout */
    private fun trackMessageForAck(
            messageId: Long,
            messageData: String,
            timeoutMs: Long,
            sessionGeneration: Long,
            wakeup: Boolean,
            bridgeLogging: Boolean = true,
    ) {
        if (!isConnected || sessionGeneration != bleSessionGeneration.get()) {
            transportLog(
                    "LIVE: Not connected, skipping ACK tracking for message " + messageId,
                    bridgeLogging,
            )
            return
        }

        // Skip ACK tracking for glasses with build number < 5 (older firmware)
        if (buildNumberInt < 5) {
            transportLog(
                    "LIVE: Glasses build number (" +
                            buildNumberInt +
                            ") < 5, skipping ACK tracking for message " +
                            messageId,
                    bridgeLogging,
            )
            return
        }

        // Create retry runnable
        val retryRunnable = Runnable { retryMessage(messageId, sessionGeneration) }

        // Create pending message
        val pendingMessage =
                PendingMessage(
                        messageData,
                        System.currentTimeMillis(),
                        0,
                        retryRunnable,
                        sessionGeneration,
                        wakeup,
                )
        deliveryCapture.get()?.messageId = messageId
        pendingMessages[messageId] = pendingMessage
        // The ACK timeout starts when the message's last write leaves the send queue (sendJson).

        transportLog(
                "LIVE: 📋 Tracking message " + messageId + " for ACK (timeout: " + timeoutMs + "ms)",
                bridgeLogging,
        )
    }

    private fun transportLog(message: String, bridgeLogging: Boolean) {
        if (bridgeLogging) {
            Bridge.log(message)
        } else {
            Log.d(TAG, message)
        }
    }

    /**
     * Ends the current BLE send session before clearing its ACK state. Scheduled callbacks capture
     * the old generation, and queued retries retain it, so a retry racing this clear cannot become
     * valid in the next session.
     */
    private fun resetPendingAckState() {
        val nextGeneration = bleSessionGeneration.incrementAndGet()
        val pendingCount = pendingMessages.size
        pendingMessages.keys.toList().forEach { id ->
            if (pendingMessages.remove(id) != null) finishDelivery(id, false)
        }
        if (pendingCount > 0) {
            Bridge.log(
                    "LIVE: Cleared $pendingCount pending ACK message(s); BLE session is now $nextGeneration"
            )
        }
    }

    /** Check if a message has been acknowledged */
    private fun checkMessageAck(messageId: Long, sessionGeneration: Long) {
        val pendingMessage = pendingMessages[messageId]
        if (pendingMessage != null &&
                        pendingMessage.sessionGeneration == sessionGeneration &&
                        sessionGeneration == bleSessionGeneration.get()
        ) {
            Log.w(
                    TAG,
                    "⏰ ACK timeout for message " +
                            messageId +
                            " (attempt " +
                            pendingMessage.retryCount +
                            ")"
            )

            if (pendingMessage.retryCount < MAX_RETRY_ATTEMPTS) {
                // Retry the message
                Bridge.log(
                        "LIVE: 🔄 Retrying message " +
                                messageId +
                                " (attempt " +
                                (pendingMessage.retryCount + 1) +
                                "/" +
                                MAX_RETRY_ATTEMPTS +
                                ")"
                )
                retryMessage(messageId, sessionGeneration)
            } else {
                if (pendingMessages.remove(messageId, pendingMessage)) finishDelivery(messageId, false)
                reportDeliveryFailed(commandTypeOf(pendingMessage.messageData), messageId, "no_ack")
            }
        } else if (pendingMessage != null && pendingMessage.sessionGeneration == sessionGeneration) {
            if (pendingMessages.remove(messageId, pendingMessage)) finishDelivery(messageId, false)
        }
    }

    /** Retry a message */
    private fun retryMessage(messageId: Long, sessionGeneration: Long) {
        val pendingMessage = pendingMessages[messageId]
        if (pendingMessage == null) {
            Log.w(TAG, "Message " + messageId + " no longer tracked for retry")
            return
        }
        if (pendingMessage.sessionGeneration != sessionGeneration ||
                        sessionGeneration != bleSessionGeneration.get()
        ) {
            if (pendingMessages.remove(messageId, pendingMessage)) finishDelivery(messageId, false)
            Bridge.log("LIVE: Dropping stale ACK retry for message $messageId")
            return
        }

        if (pendingMessage.retryCount >= MAX_RETRY_ATTEMPTS) {
            if (pendingMessages.remove(messageId, pendingMessage)) finishDelivery(messageId, false)
            reportDeliveryFailed(commandTypeOf(pendingMessage.messageData), messageId, "no_ack")
            return
        }

        // Create new pending message with incremented retry count
        val retryMessage =
                PendingMessage(
                        pendingMessage.messageData,
                        System.currentTimeMillis(),
                        pendingMessage.retryCount + 1,
                        pendingMessage.retryRunnable,
                        sessionGeneration,
                        pendingMessage.wakeup,
                )

        // Replace only the entry inspected above. An ACK or disconnect may have removed it.
        if (!pendingMessages.replace(messageId, pendingMessage, retryMessage)) {
            return
        }
        if (sessionGeneration != bleSessionGeneration.get()) {
            if (pendingMessages.remove(messageId, retryMessage)) finishDelivery(messageId, false)
            return
        }

        // Send the message again
        Bridge.log(
                "LIVE: 📤 Retrying message " +
                        messageId +
                        " (attempt " +
                        retryMessage.retryCount +
                        ")"
        )
        // Schedule the next ACK check once the retry has left the send queue
        sendDataToGlasses(
                pendingMessage.messageData,
                pendingMessage.wakeup,
                sessionGeneration,
        ) {
            handler.postDelayed({ checkMessageAck(messageId, sessionGeneration) }, ACK_TIMEOUT_MS)
        }
    }

    /** The BLE session whose version_info has arrived; stops [requestVersionInfoUntilAnswered]. */
    @Volatile private var versionInfoAnsweredSession = -1L

    /**
     * Asks for version_info until it arrives. Until then the phone can't know whether the service
     * app ACKs messages, so this request has no ACK to retry on: its answer is the ACK.
     */
    private fun requestVersionInfoUntilAnswered(sessionGeneration: Long, attempt: Int) {
        if (attempt > 0) {
            // Only this session's answer stops it: a build cached from the previous connection
            // says nothing about whether this request arrived.
            if (sessionGeneration != bleSessionGeneration.get() || !isConnected) return
            if (versionInfoAnsweredSession == sessionGeneration) return
        }
        if (attempt > MAX_RETRY_ATTEMPTS) {
            reportDeliveryFailed("request_version", null, "no_version_info")
            return
        }
        requestVersionInfo()
        handler.postDelayed(
                { requestVersionInfoUntilAnswered(sessionGeneration, attempt + 1) },
                VERSION_INFO_ANSWER_MS,
        )
    }

    private fun commandTypeOf(messageData: String): String =
            try {
                JSONObject(messageData).optString("type", "unknown")
            } catch (e: JSONException) {
                "unknown"
            }

    /** A message that never reached the glasses: the SDK's listeners hear it, not only the log. */
    private fun reportDeliveryFailed(commandType: String, messageId: Long?, reason: String) {
        Bridge.log("LIVE: ❌ $commandType" + (messageId?.let { " (mId $it)" } ?: "") + " not delivered: $reason")
        val body = HashMap<String, Any>()
        body["commandType"] = commandType
        body["reason"] = reason
        messageId?.let { body["mId"] = it }
        Bridge.sendTypedMessage("message_delivery_failed", body)
    }

    /** Process ACK response from glasses */
    private fun processAckResponse(messageId: Long) {
        val pendingMessage = pendingMessages.remove(messageId)
        if (pendingMessage != null) {
            finishDelivery(messageId, true)
            Bridge.log(
                    "LIVE: ✅ Received ACK for message " +
                            messageId +
                            " (attempts: " +
                            pendingMessage.retryCount +
                            ")"
            )
        } else {
            Log.w(TAG, "⚠️ Received ACK for untracked message " + messageId)
        }
    }

    /**
     * Process file packet data with reassembly buffer for fragmented BLE notifications. Android BLE
     * delivers notifications larger than MTU in multiple onCharacteristicChanged callbacks. This
     * method buffers fragments until a complete K900 file packet is received.
     *
     * K900 file packet format: ## (2) + type (1) + packSize (2) + packIndex (2) + fileSize (4) +
     * fileName (16) + flags (2) + data (packSize) + verify (1) + $$ (2)
     */
    private fun processFilePacketData(data: ByteArray?) {
        if (data == null || data.isEmpty()) {
            return
        }

        synchronized(filePacketBufferLock) {
            // Check for buffer overflow
            if (filePacketBufferSize + data.size > filePacketBuffer.size) {
                Log.e(TAG, "File packet buffer overflow, clearing buffer")
                filePacketBufferSize = 0
                return
            }

            // Append new data to buffer
            System.arraycopy(data, 0, filePacketBuffer, filePacketBufferSize, data.size)
            filePacketBufferSize += data.size

            // Try to extract complete packets from buffer
            extractCompleteFilePackets()
        }
    }

    /**
     * Extract and process complete file packets from the reassembly buffer. Must be called within
     * synchronized(filePacketBufferLock) block.
     */
    private fun extractCompleteFilePackets() {
        var pos = 0
        var iterations = 0
        val MAX_ITERATIONS = 100

        while (pos < filePacketBufferSize && iterations++ < MAX_ITERATIONS) {
            // Find start marker ## (0x23 0x23)
            var startPos = -1
            for (i in pos until filePacketBufferSize - 1) {
                if (filePacketBuffer[i] == 0x23.toByte() && filePacketBuffer[i + 1] == 0x23.toByte()
                ) {
                    startPos = i
                    break
                }
            }

            if (startPos < 0) {
                // No start marker found, clear buffer
                Bridge.log(
                        "LIVE: 📦 No start marker found in " +
                                filePacketBufferSize +
                                " bytes, clearing buffer"
                )
                filePacketBufferSize = 0
                return
            }

            // Skip any garbage before start marker
            if (startPos > pos) {
                Bridge.log(
                        "LIVE: 📦 Skipping " +
                                (startPos - pos) +
                                " bytes of garbage before start marker"
                )
                pos = startPos
            }

            // Need at least 5 bytes to read type and packSize: ## (2) + type (1) + packSize (2)
            if (filePacketBufferSize - pos < 5) {
                break
            }

            // Read packSize from header (bytes 3-4, big-endian)
            val packSizeOffset = pos + 3 // Skip ## and type
            val packSize =
                    ((filePacketBuffer[packSizeOffset].toInt() and 0xFF) shl 8) or
                            (filePacketBuffer[packSizeOffset + 1].toInt() and 0xFF)

            // Validate packSize
            if (packSize < 0 || packSize > K900ProtocolUtils.FILE_PACK_SIZE) {
                Log.w(TAG, "Invalid packSize $packSize, skipping start marker")
                pos = startPos + 1
                continue
            }

            // Calculate expected total packet size
            // ## (2) + type (1) + packSize (2) + packIndex (2) + fileSize (4) + fileName (16) +
            // flags (2) + data (packSize) + verify (1) + $$ (2)
            val expectedPacketSize = 2 + 1 + 2 + 2 + 4 + 16 + 2 + packSize + 1 + 2

            // Check if we have the complete packet
            val availableBytes = filePacketBufferSize - pos
            if (availableBytes < expectedPacketSize) {
                break
            }

            // Verify end marker $$ at expected position
            val endMarkerPos = pos + expectedPacketSize - 2
            val endByte1 = filePacketBuffer[endMarkerPos]
            val endByte2 = filePacketBuffer[endMarkerPos + 1]

            if (endByte1 != 0x24.toByte() || endByte2 != 0x24.toByte()) {
                // End marker not found - could be corrupted packet or wrong packSize interpretation
                Log.w(
                        TAG,
                        "End marker $$ not found at pos " +
                                endMarkerPos +
                                " (found 0x" +
                                String.format("%02X%02X", endByte1, endByte2) +
                                "), packSize=" +
                                packSize +
                                ", expectedPacketSize=" +
                                expectedPacketSize +
                                ", bufferSize=" +
                                filePacketBufferSize +
                                ", skipping start marker"
                )
                pos = startPos + 1
                continue
            }

            // Extract complete packet
            val completePacket = ByteArray(expectedPacketSize)
            System.arraycopy(filePacketBuffer, pos, completePacket, 0, expectedPacketSize)

            // Process the complete packet
            val packetInfo = K900ProtocolUtils.extractFilePacket(completePacket)
            if (packetInfo != null && packetInfo.isValid) {
                enqueueFilePacket(packetInfo)
            } else {
                Log.e(TAG, "Failed to extract/validate reassembled file packet")
            }

            pos += expectedPacketSize
        }

        // Remove processed data from buffer
        if (pos > 0 && pos < filePacketBufferSize) {
            val remaining = filePacketBufferSize - pos
            System.arraycopy(filePacketBuffer, pos, filePacketBuffer, 0, remaining)
            filePacketBufferSize = remaining
        } else if (pos >= filePacketBufferSize) {
            filePacketBufferSize = 0
        }

        if (iterations >= MAX_ITERATIONS) {
            Log.e(TAG, "extractCompleteFilePackets: max iterations reached, clearing buffer")
            filePacketBufferSize = 0
        }
    }

    /** Clear the file packet reassembly buffer (call on disconnect) */
    private fun clearFilePacketBuffer() {
        synchronized(filePacketBufferLock) { filePacketBufferSize = 0 }
    }

    /**
     * Open the L2CAP CoC fast path for incoming file transfers (PSM 0x00C9).
     *
     * New BES2700 firmware registers an LE L2CAP CoC server; when the phone opens the channel,
     * the glasses send K900 file packets over it instead of GATT FILE_READ notifications.
     * Complete frames from the channel are fed into processFilePacketData — the exact same entry
     * point used by GATT FILE_READ notifications — so downstream reassembly (FileTransferSession,
     * transfer_complete) is unchanged. On any failure to open we stay on GATT notifications.
     */
    private fun openL2capFileChannel() {
        if (!enableL2capFilePath) {
            return
        }
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
            // createInsecureL2capChannel requires API 29
            Bridge.log("LIVE: L2CAP: unavailable, staying on GATT (requires Android 10+)")
            return
        }
        if (l2capFileChannel != null) {
            // Already open (or connecting) for this connection — e.g. repeated glasses_ready
            return
        }
        val device = connectedDevice
        if (device == null) {
            Log.w(TAG, "L2CAP: no connected device, staying on GATT")
            return
        }
        val channel =
                if (isMentraLive2()) {
                    // Mentra Live 2: raw file bytes, each file announced by a `file` request
                    // (BluetoothFileLink). Never the old frame, never its acks.
                    lateinit var fileChannel: MentraLiveL2capChannel
                    fileChannel =
                            MentraLiveL2capChannel(
                                    "file",
                                    onBytes = bluetoothFileLink.receiver::add,
                                    onOpen = { GlassesTransport.shared.linkChanged() },
                                    onClosed = {
                                        bluetoothFileLink.receiver.channelClosed()
                                        gattLifecycleHandler.post { if (l2capFileChannel === fileChannel) l2capFileChannel = null }
                                        GlassesTransport.shared.linkChanged()
                                    },
                            )
                    // Files from the glasses arrive here; the ASG client takes none over Bluetooth yet, so
                    // the phone sends it files over Wi-Fi only.
                    GlassesTransport.shared.setFileLinks(Nodes.ASG, listOf(TransportWifiLink.shared))
                    fileChannel
                } else {
                    // The ##…$$ K900 file frame is Mentra Live 1's, frozen in the field: same code
                    // path as a GATT FILE_READ notification carrying each frame.
                    val frames = K900FileFrameAssembler { frame -> processFilePacketData(frame) }
                    MentraLiveL2capChannel("file", onBytes = frames::add)
                }
        l2capFileChannel = channel
        channel.open { MentraLiveL2capChannel.AndroidSduSocket(device.createInsecureL2capChannel(L2CAP_FILE_PSM)) }
    }

    /** Mentra Live 2's file channel, under [bluetoothFileLink]. */
    private val bluetoothFileChannel =
            object : BluetoothFileLink.Channel {
                override fun isUp() = isMentraLive2() && l2capFileChannel?.isOpen == true

                override fun send(bytes: ByteArray) = l2capFileChannel?.send(bytes) == true
            }

    /** Mentra Live 2's files over Bluetooth, both ways; a received one goes where the old frame's did. */
    private val bluetoothFileLink =
            BluetoothFileLink(GlassesTransport.shared.messages, GlassesTransport.shared.clock, bluetoothFileChannel) { _, name, data ->
                handler.post { handleBluetoothFile(name, data) }
            }

    /** A whole, checked file from Mentra Live 2: to its photo, incident relay or the received files. */
    private fun handleBluetoothFile(fileName: String, data: ByteArray) {
        val id = fileName.substringBeforeLast('.')
        val relay = bleIncidentLogRelays[id]
        val photo = blePhotoTransfers.remove(id)
        when {
            relay != null -> uploadBleIncidentLogPayload(relay, fileName, data)
            photo != null -> processAndUploadBlePhoto(photo, data)
            else -> saveReceivedFile(fileName, data, 0)
        }
    }

    /**
     * Opens Mentra Live 2's message channel on [L2CAP_MESSAGE_PSM]: GATT is ready, bonded or not.
     * Its messages wait until then; once open, the ASG client's first answer makes it ready.
     */
    private fun openMessageChannel() {
        if (!isMentraLive2() || messageChannel != null) return
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
            // Mentra Live 2's messages go only over the message channel: nothing goes on GATT.
            Bridge.log("LIVE: Mentra Live 2 needs Android 10 or later for its message channel; no messages can reach it")
            return
        }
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
                                if (messageChannel === channel) messageChannelReopen.opened()
                                // Files follow their `file` request on the file channel.
                                openL2capFileChannel()
                            }
                            requestVersionInfoUntilAnswered(bleSessionGeneration.get(), 0)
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

    /** On the GATT lifecycle thread: the message channel closed with GATT up; open it again later. */
    private fun reopenMessageChannelLater() {
        if (connectedDevice == null || messageChannel != null) return
        val delayMs = messageChannelReopen.closed()
        Bridge.log("LIVE: L2CAP message: channel closed; opening it again in $delayMs ms")
        gattLifecycleHandler.postDelayed({
            if (connectedDevice != null && messageChannel == null) openMessageChannel()
        }, delayMs)
    }

    /** Whether messages go over Mentra Live 2's message channel now. */
    private fun messageChannelUp(): Boolean = messageChannel?.isOpen == true

    // Debug burst for routines (dev and debuggable builds only): sends `count` wire_test messages
    // of `size` bytes, `gap_ms` apart, on the normal message path. The ASG logs each one it gets
    // ("WIRETEST rx", WireTestCommandHandler), so a routine can count what arrived. Only adb's
    // shell holds DUMP, so no other app can send it.
    //   adb shell am broadcast -a com.mentra.DEBUG_WIRE_TEST -p com.mentra.mentra.dev \
    //     --ei count 30 --ei size 1500 --ei gap_ms 0 --es run burst1 [--ez after_reconnect true]
    // With after_reconnect, the burst waits for the link to drop and leaves the moment it is back, as
    // an app's start-up traffic does right after a connect.
    //   adb logcat -s WireTest
    private val wireTestExecutor = java.util.concurrent.Executors.newSingleThreadExecutor()
    private var wireTestReceiver: BroadcastReceiver? = null

    private fun registerWireTestReceiver() {
        val ctx = context ?: return
        val debuggable = (ctx.applicationInfo.flags and android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE) != 0
        if (!debuggable && !ctx.packageName.endsWith(".dev")) return
        val receiver =
                object : BroadcastReceiver() {
                    override fun onReceive(c: Context?, intent: Intent?) {
                        intent ?: return
                        val count = intent.getIntExtra("count", 1).coerceIn(1, 1000)
                        val size = intent.getIntExtra("size", 1500).coerceIn(64, 2031)
                        val gapMs = intent.getIntExtra("gap_ms", 0).coerceIn(0, 60_000).toLong()
                        val run = intent.getStringExtra("run") ?: "r${SystemClock.elapsedRealtime() % 100000}"
                        val afterReconnect = intent.getBooleanExtra("after_reconnect", false)
                        wireTestExecutor.execute {
                            if (!afterReconnect || awaitWireTestReconnect(run)) sendWireTestBurst(run, count, size, gapMs)
                        }
                    }
                }
        val filter = IntentFilter("com.mentra.DEBUG_WIRE_TEST")
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            ctx.registerReceiver(receiver, filter, android.Manifest.permission.DUMP, null, Context.RECEIVER_EXPORTED)
        } else {
            ctx.registerReceiver(receiver, filter, android.Manifest.permission.DUMP, null)
        }
        wireTestReceiver = receiver
    }

    /** This instance stops taking the debug burst: a reconnect builds a new MentraLive with its own receiver. */
    private fun unregisterWireTestReceiver() {
        wireTestReceiver?.let { receiver -> runCatching { context?.unregisterReceiver(receiver) } }
        wireTestReceiver = null
        wireTestExecutor.shutdownNow()
    }

    /** Whether messages can go now: Mentra Live 2's message channel, or Mentra Live's connection. */
    private fun wireTestLinkUp(): Boolean =
            if (isMentraLive2()) messageChannelUp() else connectionState == ConnTypes.CONNECTED

    /** With after_reconnect, wait for the link to drop and come back, so the burst leaves the moment it does. */
    private fun awaitWireTestReconnect(run: String): Boolean {
        Log.i("WireTest", "WIRETEST armed run=$run")
        try {
            val dropBy = SystemClock.elapsedRealtime() + 90_000
            while (wireTestLinkUp()) {
                if (SystemClock.elapsedRealtime() > dropBy) {
                    Log.i("WireTest", "WIRETEST tx_done run=$run count=0 sent=0 error=link_never_dropped")
                    return false
                }
                Thread.sleep(20)
            }
            val down = SystemClock.elapsedRealtime()
            while (!wireTestLinkUp()) {
                if (SystemClock.elapsedRealtime() - down > 120_000) {
                    Log.i("WireTest", "WIRETEST tx_done run=$run count=0 sent=0 error=link_never_back")
                    return false
                }
                Thread.sleep(20)
            }
            Log.i("WireTest", "WIRETEST link_back run=$run down_ms=${SystemClock.elapsedRealtime() - down}")
            return true
        } catch (_: InterruptedException) {
            return false // destroy() stopped this instance's burst
        }
    }

    private fun sendWireTestBurst(run: String, count: Int, size: Int, gapMs: Long) {
        var sent = 0
        for (seq in 0 until count) {
            val json = buildWireTest(run, seq, size)
            val ok = sendJson(json, false, false)
            if (ok) sent++
            Log.i("WireTest", "WIRETEST tx run=$run seq=$seq len=${json.toString().length} ok=$ok")
            if (Thread.currentThread().isInterrupted) return
            if (gapMs > 0) {
                try {
                    Thread.sleep(gapMs)
                } catch (_: InterruptedException) {
                    return // destroy() stopped this instance's burst
                }
            }
        }
        Log.i("WireTest", "WIRETEST tx_done run=$run count=$count sent=$sent")
    }

    /** A wire_test message of [size] bytes once serialized; `crc` is the CRC32 of `pad`. */
    private fun buildWireTest(run: String, seq: Int, size: Int): JSONObject {
        val head = "{\"type\":\"wire_test\",\"run\":\"$run\",\"seq\":$seq,\"crc\":\""
        val padLen = maxOf(0, size - head.length - 8 - "\",\"pad\":\"\"}".length)
        val pad = StringBuilder(padLen)
        for (i in 0 until padLen) pad.append(('a'.code + ((seq + i) % 26)).toChar())
        val crc = java.util.zip.CRC32()
        crc.update(pad.toString().toByteArray(StandardCharsets.UTF_8))
        return JSONObject(head + String.format(java.util.Locale.ROOT, "%08x", crc.value) + "\",\"pad\":\"" + pad + "\"}")
    }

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
     * Mentra Live 2: the glasses connected now, or else the ones paired, which Wi-Fi alone may
     * still reach while Bluetooth is down.
     */
    private fun isMentraLive2(): Boolean = glassesModel() == DeviceTypes.LIVE_2

    /**
     * The glasses' product: the model ID their advertisement carried when this phone connected,
     * saved with the device as the glasses' deviceModel, which the saved wearable keeps.
     */
    private fun glassesModel(): String? =
            listOf(
                            DeviceStore.store.get("glasses", "deviceModel"),
                            DeviceStore.store.get("bluetooth", "pending_wearable"),
                            DeviceStore.store.get("bluetooth", "default_wearable"),
                    )
                    .firstOrNull { DeviceTypes.isMentraLive(it as? String) } as? String

    /** The connect scan found the glasses advertising [model]: they are that product from now on. */
    private fun noteGlassesModel(model: String) {
        if (DeviceStore.store.get("glasses", "deviceModel") != model) DeviceStore.apply("glasses", "deviceModel", model)
    }

    /**
     * A message to Mentra Live 2 from the generic send path (bare JSON); null when this isn't
     * Mentra Live 2. Its type (or a BES command's C) must be a Mentra Live 2 message type: the
     * senders of renamed messages send their new types themselves.
     */
    private fun sendOnMentraLive2(
            json: String,
            sessionGeneration: Long,
            bridgeLogging: Boolean,
            onSent: (() -> Unit)? = null,
    ): Boolean? {
        if (!isMentraLive2()) return null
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
            setting != null ->
                    requestMessage(Nodes.ASG, type, message, MENTRA_LIVE_2_SETTINGS_TIMEOUT_MS, onSent) {
                        emitSettingsAnswer(setting, message, it)
                    }
            type == MessageType.RGB_LED_CONTROL_ON || type == MessageType.RGB_LED_CONTROL_OFF ->
                    requestMessage(Nodes.ASG, type, message, onSent = onSent) { emitRgbLedAnswer(message, it) }
            type == MessageType.BES_CRASH_REPORTED ->
                    requestMessage(Nodes.ASG, type, message, onSent = onSent) { emitBesCrashReportedAck(message, it) }
            type in MENTRA_LIVE_2_IMU_COMMANDS ->
                    requestMessage(Nodes.ASG, type, message, onSent = onSent) { logImuAnswer(type, it) }
            else -> sendMessage(Nodes.ASG, type, message, onSent)
        }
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
        Bridge.sendRgbLedControlResponse(request.optString("requestId"), answer.ok, answer.code)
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

    /** Mentra Live 2: an IMU command's answer; the readings come as their own events. */
    private fun logImuAnswer(type: String, answer: MessageNode.Answer) {
        if (answer.ok) Bridge.log("LIVE: IMU $type acknowledged: ${answer.body ?: ""}")
        else Log.e(TAG, "IMU error: ${answer.message ?: answer.code}")
    }

    /** True, logged, on Mentra Live 2, which has no message for Mentra Live's [command]. */
    private fun noMentraLive2Message(command: String): Boolean {
        if (!isMentraLive2()) return false
        Bridge.log("LIVE: $command isn't a Mentra Live 2 message, not sent")
        return true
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
        GlassesTransport.shared.messages.request(to, type, body, timeoutMs = timeoutMs) { answer ->
            delivery.finish(answer.code != Codes.UNREACHABLE)
            if (!answer.ok) Bridge.log("LIVE: glasses messages: $type to $to failed: ${answer.code} ${answer.message ?: ""}")
            gattLifecycleHandler.post {
                if (to == Nodes.ASG && answer.ok) noteAsgSession()
                onAnswer(answer)
            }
        }
        onSent?.invoke()
        return true
    }

    /** A request to Mentra Live 2's BES; its ok goes to the BES reader under [type]. */
    private fun besRequest(type: String, body: JSONObject = JSONObject(), onSent: (() -> Unit)? = null): Boolean =
            requestMessage(Nodes.BES, type, body, onSent = onSent) { answer ->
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
        markPairingTiming("glasses_ready", "audioConnected=$audioConnected queueSize=${sendQueue.size}")
        runGlassesReady(sid, 1)
    }

    /** A session as payloads name it (sid): eight hex digits, as the ASG client writes its own. */
    private fun live2Sid(ses: Long): String = "%08x".format(ses)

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

    init {
        // Mentra Live 2's ASG client speaks the glasses messages; its Bluetooth link is the
        // message channel. Mentra Live keeps its own path.
        GlassesTransport.shared.ownLinkReady = {
            !isMentraLive2() && glassesReady && connectionState == ConnTypes.CONNECTED
        }
        // The glasses count as connected while any link reaches them, Wi-Fi alone included.
        GlassesTransport.shared.setReachabilityListener { publishConnected() }
        GlassesTransport.shared.setLinks(Nodes.ASG, listOf(transportBluetoothLink, TransportWifiLink.shared))
        GlassesTransport.shared.setLinks(Nodes.BES, listOf(transportBluetoothLink))
        // Files to the ASG client go over Wi-Fi; the BES firmware over the BES update channel.
        GlassesTransport.shared.setFileLinks(Nodes.ASG, listOf(TransportWifiLink.shared))
        GlassesTransport.shared.setFileLinks(
                Nodes.BES,
                listOf(BesUpdateFileLink(this) { context ?: Bridge.getContext() }),
        )
        // The glasses' events, each to the reader of its type; a type Mentra Live 2 doesn't
        // have is dropped.
        GlassesTransport.shared.messages.addEventListener { event ->
            if (event.type !in MessageType.ALL) {
                Log.w(TAG, MessageNode.unhandledLine(event.type, event.from, 0))
                return@addEventListener
            }
            gattLifecycleHandler.post { processLiveTwoEvent(event) }
        }
    }

    /** Close the L2CAP channels if open (call on disconnect). */
    private fun closeL2capChannels() {
        l2capFileChannel?.close()
        l2capFileChannel = null
        messageChannel?.close()
        messageChannel = null
        readyAsgSession = null
        GlassesTransport.shared.linkChanged()
        gattLifecycleHandler.post { messageChannelReopen.reset() }
    }

    /** Process data received from the glasses */
    private fun processReceivedData(data: ByteArray?, size: Int) {
        // Bridge.log("LIVE: Processing received data: " + bytesToHex(data));

        // Check if we have enough data
        if (data == null || size < 1) {
            Log.w(TAG, "Received empty or invalid data packet")
            return
        }

        // Log the first few bytes to help with debugging
        val hexData = StringBuilder()
        for (i in 0 until Math.min(size, 16)) {
            hexData.append(String.format("%02X ", data[i]))
        }
        // Bridge.log("LIVE: Processing data packet, first " + Math.min(size, 16) + " bytes: " +
        // hexData.toString());

        // Get thread ID for consistent logging
        val threadId = Thread.currentThread().id

        // First check if this looks like a K900 protocol formatted message (starts with ##)
        if (size >= 7 && data[0] == 0x23.toByte() && data[1] == 0x23.toByte()) {
            Bridge.log(
                    "LIVE: Thread-" + threadId + ": 🔍 DETECTED K900 PROTOCOL FORMAT (## prefix)"
            )

            // Check the command type byte
            val cmdType = data[2]

            // Check if this is a file transfer packet
            if (cmdType == K900ProtocolUtils.CMD_TYPE_PHOTO ||
                            cmdType == K900ProtocolUtils.CMD_TYPE_VIDEO ||
                            cmdType == K900ProtocolUtils.CMD_TYPE_AUDIO ||
                            cmdType == K900ProtocolUtils.CMD_TYPE_DATA
            ) {

                Bridge.log(
                        "LIVE: Thread-" +
                                threadId +
                                ": 📦 DETECTED FILE TRANSFER PACKET (type: 0x" +
                                String.format("%02X", cmdType) +
                                ")"
                )

                // Debug: Log the raw data
                val hexDump = StringBuilder()
                for (i in 0 until Math.min(data.size, 64)) {
                    hexDump.append(String.format("%02X ", data[i]))
                }
                // Bridge.log("LIVE: Thread-" + threadId + ": 📦 Raw file packet data length=" +
                // data.length +
                //       ", first 64 bytes: " + hexDump.toString());

                // The data IS the file packet - it starts with ## and contains the full file packet
                // structure
                val packetInfo = K900ProtocolUtils.extractFilePacket(data)
                if (packetInfo != null && packetInfo.isValid) {
                    enqueueFilePacket(packetInfo)
                } else {
                    Log.e(TAG, "Thread-" + threadId + ": Failed to extract or validate file packet")
                    // BES chip handles ACKs automatically
                }

                return // Exit after processing file packet
            }

            if (cmdType == K900ProtocolUtils.CMD_TYPE_BINARY_MSG) {
                processBinaryWireFrame(data)
                return
            }

            // Learn the glasses' K900 length endianness from the frame we just received so future
            // outbound frames match. Guards against a peer that never advertises wire_caps.
            K900LengthCodec.detectLength(data)?.let { detected ->
                peerK900Le = detected.endian == K900LengthCodec.Endian.LE
            }

            // Otherwise it's a normal JSON message
            val json = K900ProtocolUtils.processReceivedBytesToJson(data)
            if (json != null) {
                val expanded = expandCompactWireJson(json)
                if (expanded == null) {
                    Log.w(TAG, "Thread-$threadId: Rejected unsupported compact wire form")
                    return
                }
                processJsonMessage(expanded)
            } else {
                Log.w(TAG, "Thread-" + threadId + ": Failed to parse K900 protocol data")
            }

            return // Exit after processing K900 protocol format
        }

        // Check the first byte to determine the packet type for non-protocol formatted data
        val commandByte = data[0]
        // Bridge.log("LIVE: Command byte: 0x" + String.format("%02X", commandByte) + " (" +
        // (int)(commandByte & 0xFF) + ")");

        // NOTE: LC3 audio (0xA0) is now processed exclusively via the dedicated LC3_READ
        // characteristic
        // This prevents duplicate audio processing and follows the proper BLE characteristic
        // separation

        // Process non-audio data based on command byte
        when (commandByte) {
            '{'.code.toByte() -> { // Likely a JSON message (starts with '{')
                try {
                    val jsonStr = String(data, 0, size, StandardCharsets.UTF_8)
                    if (jsonStr.startsWith("{") && jsonStr.endsWith("}")) {
                        val json = JSONObject(jsonStr)
                        processJsonMessage(json)
                    } else {
                        Log.w(TAG, "Received data that starts with '{' but is not valid JSON")
                    }
                } catch (e: JSONException) {
                    Log.e(TAG, "Error parsing received JSON data", e)
                }
            }
            else -> {
                // Unknown packet type (LC3 audio 0xA0 is handled via dedicated characteristic)
                // Log.w(TAG, "Received unknown packet type: " + String.format("0x%02X",
                // commandByte));
                if (size > 10) {
                    // Bridge.log("LIVE: First 10 bytes: " + bytesToHex(Arrays.copyOfRange(data, 0,
                    // 10)));
                } else {
                    Bridge.log("LIVE: Data: " + bytesToHex(data))
                }
            }
        }
    }

    /** Process a JSON message */
    private fun processJsonMessage(json: JSONObject) {
        // Demoted from INFO (Bridge.log) to DEBUG: per-type handlers below already log
        // the messages that matter, and full payloads can leak PII (wifi SSID, bt_mac,
        // OTA URLs) into the persisted file logger when they arrive every ~50ms during OTA.
        // Re-enable on a debugging device via: adb shell setprop log.tag.MentraLive DEBUG
        if (Log.isLoggable(TAG, Log.DEBUG)) {
            Log.d(TAG, "LIVE: Got some JSON from glasses: " + json.toString())
        }
        BleTraceLogger.logJson("glasses_to_phone", "sdk_ble_event", json, null)
        GlassesLinkDiagnostics.recordInbound()
        lastInboundAt = SystemClock.elapsedRealtime()

        if (MessageChunker.isChunkedMessage(json)) {
            processChunkedJsonMessage(json)
            return
        }

        // Check if this is an ACK response
        val type = json.optString("type", "")
        // Mentra Live 2's glasses messages correlate and acknowledge on their own: no mId there.
        if ("msg_ack" == type && !isMentraLive2()) {
            val messageId = json.optLong("mId", -1)
            if (messageId != -1L) {
                processAckResponse(messageId)
                return
            }
        }

        val incomingMessageId = if (json.has("mId")) json.optLong("mId") else null
        if (!isMentraLive2()) incomingGlassesMessageAckId(type, incomingMessageId)?.let(::sendAckToGlasses)

        // Check if this is a K900 command format (has "C" field instead of "type")
        if (json.has("C")) {
            processK900JsonMessage(json)
            return
        }

        when (type) {
            // The glasses send this every few seconds while their hotspot is up, so iPhones keep
            // running hotspot downloads in the background. Android needs nothing from it.
            "hotspot_keepalive" -> return
            "file_announce" -> handleFileTransferAnnouncement(json)
            "transfer_timeout" -> handleTransferTimeout(json)
            "transfer_failed" -> handleTransferFailed(json)
            "ble_photo_ready" -> processBlePhotoReady(json)
            "photo_status" ->
                    try {
                        Bridge.sendPhotoStatus(jsonObjectToMap(json))
                    } catch (e: JSONException) {
                        Log.e(TAG, "Error converting photo status to Map", e)
                    }
            "camera_status" ->
                    try {
                        Bridge.sendCameraStatus(jsonObjectToMap(json))
                    } catch (e: JSONException) {
                        Log.e(TAG, "Error converting camera status to Map", e)
                    }
            "stream_status" -> {
                // Process streaming status update from ASG client
                Bridge.log("LIVE: Received stream status update from glasses: " + json.toString())

                // Check if this is an error status
                val status = json.optString("status", "")
                if ("error" == status) {
                    val errorDetails = json.optString("errorDetails", "")
                    Log.e(TAG, "🚨🚨🚨 RTMP STREAM ERROR DETECTED 🚨🚨🚨")
                    Log.e(TAG, "📄 Error details: " + errorDetails)
                    Log.e(TAG, "⏱️ Timestamp: " + System.currentTimeMillis())

                    // Check if it's the timeout error we're investigating
                    if (errorDetails.contains("Stream timed out") ||
                                    errorDetails.contains("no keep-alive")
                    ) {
                        Log.e(TAG, "🔍 RTMP TIMEOUT ERROR - Dumping diagnostic info:")
                        Log.e(TAG, "💓 Last heartbeat counter: " + heartbeatCounter)
                        Log.e(TAG, "⏱️ Current timestamp: " + System.currentTimeMillis())

                        // Dump thread states for debugging
                        dumpThreadStates()

                        // Log BLE connection state
                        Log.e(TAG, "🔌 BLE Connection state:")
                        Log.e(TAG, "   - isConnected: " + isConnected)
                        Log.e(
                                TAG,
                                "   - bluetoothGatt: " +
                                        (if (bluetoothGatt != null) "NOT NULL" else "NULL")
                        )
                        Log.e(
                                TAG,
                                "   - txCharacteristic: " +
                                        (if (txCharacteristic != null) "NOT NULL" else "NULL")
                        )
                        Log.e(
                                TAG,
                                "   - rxCharacteristic: " +
                                        (if (rxCharacteristic != null) "NOT NULL" else "NULL")
                        )
                        Log.e(TAG, "   - connectionState: " + connectionState)
                        Log.e(TAG, "   - glassesReady: " + glassesReady)
                    }
                }

                // Forward to websocket system via Bridge (matches iOS emitRtmpStreamStatus)
                try {
                    Bridge.sendStreamStatus(jsonObjectToMap(json))
                } catch (e: JSONException) {
                    Log.e(TAG, "Error converting RTMP status to Map", e)
                }
            }
            "video_recording_status" -> emitVideoRecordingStatus(json)
            "media_success", "media_error" -> {
                try {
                    Bridge.sendMediaUploadEvent(type, jsonObjectToMap(json))
                } catch (e: JSONException) {
                    Log.e(TAG, "Error converting media upload event to Map", e)
                }
            }
            "voice_activity_detection_status" ->
                    handleVoiceActivityDetectionStatus(
                            json.optBoolean(
                                    "voiceActivityDetectionEnabled",
                                    BluetoothSdkDefaults.VOICE_ACTIVITY_DETECTION_ENABLED
                            )
                    )
            "speaking_status" -> handleSpeakingStatus(json.optBoolean("speaking", false))
            "battery_status" -> {
                // Percent only. battery_status derives from hm_batv, which carries no charge
                // bit — older glasses fabricate `charging` from a voltage threshold (>3.9V)
                // that reads "charging" for most of a discharging pack's range. Charging
                // state comes exclusively from the PMU charg bit in the sr_hrt heartbeat.
                val percent = json.optInt("percent", batteryLevel)
                updateBatteryStatus(percent, isCharging)
            }
            "glasses_heat" -> {
                // Sent on every change: "hot" stops and refuses camera work until the glasses cool.
                val heat = GlassesHeat.fromValue(json.optString("state", "ok"))
                Bridge.log("LIVE: Glasses heat ${heat.value} (SoC ${json.optDouble("cpuC")} °C)")
                DeviceStore.apply("glasses", "heat", heat.value)
            }
            "stream_controller_probe" -> {
                val values = mapOf("protocolVersion" to json.opt("protocolVersion"),
                    "controllerId" to json.opt("controllerId"), "streamId" to json.opt("streamId"),
                    "probeId" to json.opt("probeId"))
                com.mentra.bluetoothsdk.streaming.StreamControllerProbe.response(values)?.let {
                    // BES buffers non-waking commands when MTK enters standby, even while
                    // its streaming CPU lease is held. The current probe needs a live reply.
                    sendJson(JSONObject(it), true)
                }
            }
            "pong" ->
                    // Process heartbeat pong response
                    Bridge.log("LIVE: Received pong response - connection healthy")
            "entering_pairing_mode", MessageType.PAIRING_MODE_STARTED -> {
                val ownerRetained = json.optBoolean("owner_retained", false)
                val windowMs =
                        json.optLong("window_ms", MentraLiveOwnerLossPolicy.DEFAULT_PAIRING_WINDOW_MS)
                val windowId = if (json.has("window_id")) json.optInt("window_id") else null
                val transition =
                        MentraLivePairingStateStore.update("entering_pairing_mode") {
                            it.onEnteringPairingMode(
                                    windowMs = windowMs,
                                    windowId = windowId,
                                    ownerRetained = ownerRetained,
                                    explicitAttempt = isExplicitPairingAttempt(),
                                    deviceId = savedDeviceName,
                                    nowMs = System.currentTimeMillis(),
                            )
                        }
                Bridge.log(
                        "PAIRFLOW: entering_pairing_mode window_id=${windowId ?: ""} " +
                                "window_ms=$windowMs owner_retained=$ownerRetained " +
                                "effect=${transition.effect} (${transition.note})"
                )
                val body = HashMap<String, Any>()
                body["window_ms"] = windowMs
                if (windowId != null) body["window_id"] = windowId
                body["reason"] = json.optString("reason", "user_gesture")
                body["owner_retained"] = ownerRetained
                Bridge.sendTypedMessage("entering_pairing_mode", body)
                applyPairingTransition(transition)
            }
            MessageType.PAIRING_MODE_ENDED -> {
                val reason = jsonNullableString(json, "reason")
                val windowId = if (json.has("window_id")) json.optInt("window_id") else null
                val transition =
                        MentraLivePairingStateStore.update("pairing_mode_ended") {
                            it.onPairingModeEnded(reason, windowId)
                        }
                Bridge.log(
                        "PAIRFLOW: pairing_mode_ended reason=${reason ?: ""} window_id=${windowId ?: ""} " +
                                "effect=${transition.effect} (${transition.note})"
                )
                val body = HashMap<String, Any>()
                body["reason"] = reason ?: ""
                if (windowId != null) body["window_id"] = windowId
                Bridge.sendTypedMessage("pairing_mode_ended", body)
                applyPairingTransition(transition)
            }
            "pairing_info", MessageType.PAIRING -> {
                // Legacy firmware that omits this field is not secure-capable.
                val secureCapable = json.optBoolean("secure_pairing_capable", false)
                rememberSecureFirmware(secureCapable)
                rememberFormerOwnerKeys(json.optBoolean("former_owner_keys", false))
                cancelSecureFirmwareRefresh()
                // Decides the capability of a pairing target the scan row did not know.
                sessionPairingInfoSecure = secureCapable
                // Ownership is the separate owner_committed bit, set after the BLE bond.
                val ownerCommitted = json.optBoolean("owner_committed", false)
                if (MentraLiveOwnerLossPolicy.pairingInfoShowsOpenWindow(
                                explicitPairing = isExplicitPairingAttempt(),
                                securePairingCapable = secureCapable,
                                ownershipTransfer = json.optBoolean("ownership_transfer", false),
                                ownerCommitted = ownerCommitted,
                        )
                ) {
                    // A reconnect that joined an open window (it was not connected when the
                    // window opened, so no entering_pairing_mode reached it): pause as for that
                    // notice. The glasses keep this phone's keys, so this is never owner loss.
                    val transition =
                            MentraLivePairingStateStore.update("pairing_info_window_open") {
                                it.onEnteringPairingMode(
                                        windowMs = null,
                                        windowId = null,
                                        ownerRetained = true,
                                        explicitAttempt = false,
                                        deviceId = savedDeviceName,
                                        nowMs = System.currentTimeMillis(),
                                )
                            }
                    Bridge.log(
                            "PAIRFLOW: pairing_info shows an open window on an automatic link " +
                                    "effect=${transition.effect} (${transition.note})"
                    )
                    applyPairingTransition(transition)
                    return
                }
                if (MentraLiveOwnerLossPolicy.pairingInfoConfirmsOwner(ownerCommitted)) {
                    securePairingConfirmed = true
                    if (awaitingSecurePairingConfirmation) {
                        Bridge.log("LIVE: pairing_info owner_committed — finishing parked readiness")
                        completeSecurePairingReadiness("pairing_info_owner_committed")
                    }
                }
                if (secureCapable) sendPairingSessionMessages("pairing_info")
                if (awaitingPairingInfoForReadiness) {
                    Bridge.log(
                            "LIVE: pairing_info secure_pairing_capable=$secureCapable for a " +
                                    "pairing target of unknown capability"
                    )
                    resolveUnknownCapabilityReadiness("pairing_info")
                }
                maybeInitiateCtkdAudioAfterBleReady()
                connectedDevice?.let { prepareClassicAudio(it) }
                Bridge.sendPairingInfo(
                        json.optBoolean("had_previous_bond", false),
                        jsonNullableString(json, "pairing_code"),
                        json.optBoolean("classic_bond_ready", false),
                        secureCapable,
                        json.optInt("protocol_version", 1),
                        json.optBoolean("ownership_transfer", false),
                        ownerCommitted,
                        json.optBoolean("auto_audio", false),
                )
            }
            MessageType.CLASSIC_LINK -> {
                // Android attaches Classic audio from the bond, so audioSetup stays
                // not_applicable here; the report only matters to iOS.
                val link = MentraLiveClassicLink.parse(json)
                Log.d(TAG, "LIVE: classic_link a2dp=${link.a2dp} hfp=${link.hfp}")
            }
            "imu_response",
            "imu_stream_response",
            "imu_gesture_response",
            "imu_gesture_subscribed",
            "imu_ack",
            "imu_error" ->
                    // Handle IMU-related responses
                    handleImuResponse(json)
            "wifi_status", MessageType.WIFI -> {
                // Process WiFi status information
                val wifiConnectedStatus = json.optBoolean("connected", false)
                val ssid = json.optString("ssid", "")
                val localIp = json.optString("local_ip", "")

                // Provisioning failure reason (e.g. connect_timeout). Sticky: routine
                // error-less status updates (link-state debounce, request_wifi_status)
                // must not clear a failure nothing recovered from — only a newer error
                // or a successful connection overwrites it.
                val wifiError = json.optString("error", "")
                if (wifiError.isNotEmpty()) {
                    Bridge.log("LIVE: 🌐 WiFi provisioning error from glasses: $wifiError")
                    DeviceStore.apply("glasses", "wifiError", wifiError)
                } else if (wifiConnectedStatus) {
                    DeviceStore.apply("glasses", "wifiError", "")
                }

                updateWifiStatus(
                        wifiConnectedStatus,
                        ssid,
                        localIp,
                        wifiError.takeIf { it.isNotEmpty() }
                )
            }
            "wifi_forget_result" -> {
                if (!wifiResponseEnvelopeIsValid(json.keys().asSequence().associateWith { json.get(it) }, allowLegacy = true)) return
                Bridge.sendWifiForgetResult(
                        requestId = json.optString("requestId", ""),
                        sid = json.optString("sid", ""),
                        ssid = json.optString("ssid", ""),
                        protocolVersion = json.optInt("protocol_version", 0),
                        outcome = json.optString("outcome", ""),
                        legacyDispatched =
                                if (json.has("dispatched")) json.optBoolean("dispatched") else null,
                        connected =
                                if (json.has("connected")) json.optBoolean("connected") else null,
                        currentSsid = json.optString("current_ssid", ""),
                        localIp = json.optString("local_ip", ""),
                        error = json.optString("error", "").ifEmpty { null },
                )
            }
            "saved_wifi_networks" -> {
                if (!wifiResponseEnvelopeIsValid(json.keys().asSequence().associateWith { json.get(it) }, allowLegacy = false)) return
                val networks = mutableListOf<String>()
                val networkArray = json.optJSONArray("networks") ?: return
                if (networkArray != null) {
                    for (i in 0 until networkArray.length()) {
                        val network = networkArray.opt(i) as? String ?: return
                        network.takeIf { it.trim().isNotEmpty() }?.let {
                            networks.add(it)
                        }
                    }
                }
                Bridge.sendSavedWifiNetworks(
                        requestId = json.optString("requestId", ""),
                        sid = json.optString("sid", ""),
                        protocolVersion = json.optInt("protocol_version", 0),
                        outcome = json.optString("outcome", ""),
                        networks = networks,
                        error = json.optString("error", "").ifEmpty { null },
                )
            }
            "wifi_direct_status" -> GlassesWifiDirect.onGlassesStatus(json)
            "hotspot_status_update", MessageType.HOTSPOT -> {
                // Process hotspot status information (same pattern as "wifi_status")
                val hotspotEnabled = json.optBoolean("hotspot_enabled", false)
                val hotspotSsid = json.optString("hotspot_ssid", "")
                val hotspotPassword = json.optString("hotspot_password", "")
                val hotspotGatewayIp = json.optString("hotspot_gateway_ip", "")

                updateHotspotStatus(hotspotEnabled, hotspotSsid, hotspotPassword, hotspotGatewayIp)
            }
            "hotspot_error" -> {
                // Process hotspot error
                val errorMessage = json.optString("error_message", "Unknown hotspot error")
                val timestamp = json.optLong("timestamp", System.currentTimeMillis())

                handleHotspotError(errorMessage, timestamp)
            }
            "photo_response" -> {
                // Process photo response (success or failure)
                val requestId = json.optString("requestId", "")
                val appId = json.optString("appId", "")
                val photoState = json.optString("state", "")
                val photoSuccess = "success" == photoState || json.optBoolean("success", false)

                try {
                    Bridge.sendPhotoResponse(jsonObjectToMap(json))
                } catch (e: JSONException) {
                    Log.e(TAG, "Error converting photo response to Map", e)
                }

                if (!photoSuccess) {
                    // Handle failed photo response
                    val errorMsg =
                            json.optString("errorMessage", json.optString("error", "Unknown error"))
                    Bridge.log(
                            "LIVE: Photo request failed - requestId: " +
                                    requestId +
                                    ", appId: " +
                                    appId +
                                    ", error: " +
                                    errorMsg
                    )
                } else {
                    // Handle successful photo (in future implementation)
                    Bridge.log("LIVE: Photo request succeeded - requestId: " + requestId)
                }
            }
            "ble_photo_complete" -> {
                // Process BLE photo transfer completion
                val bleRequestId = json.optString("requestId", "")
                val bleBleImgId = json.optString("bleImgId", "")
                val bleSuccess = json.optBoolean("success", false)

                Bridge.log(
                        "LIVE: BLE photo transfer complete - requestId: " +
                                bleRequestId +
                                ", bleImgId: " +
                                bleBleImgId +
                                ", success: " +
                                bleSuccess
                )

                // Send completion notification back to glasses
                if (bleSuccess) {
                    sendBleTransferComplete(bleRequestId, bleBleImgId, true)
                } else {
                    Log.e(TAG, "BLE photo transfer failed for requestId: " + bleRequestId)
                }
            }
            "wifi_scan_result" -> {
                // Process WiFi scan results
                val networks: MutableList<Map<String, Any>> = ArrayList()

                if (json.has("networks_neo")) {
                    try {
                        val networksNeoArray = json.getJSONArray("networks_neo")

                        for (i in 0 until networksNeoArray.length()) {
                            val networkInfo = networksNeoArray.getJSONObject(i)

                            // Convert JSONObject to Map
                            val networkMap = HashMap<String, Any>()
                            val keys = networkInfo.keys()
                            while (keys.hasNext()) {
                                val key = keys.next()
                                networkMap[key] = networkInfo.get(key)
                            }
                            networks.add(networkMap)
                        }

                        Bridge.log(
                                "Received enhanced WiFi scan results: " +
                                        networks.size +
                                        " networks with security info"
                        )
                    } catch (e: JSONException) {
                        Log.e(TAG, "Error parsing networks_neo", e)
                    }
                }

                val scanComplete =
                        json.optBoolean("scan_complete", json.optBoolean("scanComplete", false))
                val scanId = json.optString("scanId", "").ifEmpty { null }
                Bridge.updateWifiScanResults(networks, scanComplete, scanId)
            }
            "token_status" -> {
                // Process coreToken acknowledgment
                val success = json.optBoolean("success", false)
                Bridge.log(
                        "LIVE: Received token status from ASG client: " +
                                (if (success) "SUCCESS" else "FAILED")
                )
            }
            "ota_start_ack" -> {
                // Glasses acknowledged receipt of ota_start — phone can cancel its retry timer
                Bridge.log("LIVE: 📱 Received ota_start_ack from glasses")
                Bridge.sendOtaStartAck()
            }
            "ota_status" -> {
                val osSessionId = json.optString("sid", json.optString("session_id", ""))
                val osTotalSteps = json.optInt("ts", json.optInt("total_steps", 0))
                val osCurrentStep = json.optInt("cs", json.optInt("current_step", 0))
                val osStepType = json.optString("st", json.optString("step_type", "apk"))
                val osPhase = json.optString("phase", "download")
                val osStepPercent = json.optInt("sp", json.optInt("step_percent", 0))
                val osOverallPercent = json.optInt("op", json.optInt("overall_percent", 0))
                val osStatus = json.optString("status", "idle")
                val osErrorMessage: String? =
                        json.optString("err", json.optString("error_message", null))

                // If the glasses started a new session, drop any leftover state from the
                // old one before caching the new values. Without this, lastBesOtaProgress
                // would stay at e.g. 95 from the previous session and cause us to silently
                // skip the first few percent of the new BES install.
                if (!osSessionId.isEmpty() &&
                                cachedOtaSessionId != null &&
                                cachedOtaSessionId != osSessionId
                ) {
                    resetOtaCache()
                }

                cachedOtaSessionId = osSessionId
                cachedOtaTotalSteps = osTotalSteps
                cachedOtaCurrentStep = osCurrentStep
                var osStepSequence = json.optJSONArray("sq")
                if (osStepSequence == null) osStepSequence = json.optJSONArray("step_sequence")
                if (osStepSequence != null && osStepSequence.length() > 0) {
                    cachedOtaStepSequence = osStepSequence
                }
                updateBesOtaHeartbeatGuard(osStepType, osPhase, osStatus)

                Bridge.log(
                        "LIVE: 📱 OTA status - step " +
                                osCurrentStep +
                                "/" +
                                osTotalSteps +
                                " " +
                                osPhase +
                                " " +
                                osStatus +
                                " " +
                                osOverallPercent +
                                "%"
                )

                val glassesTimeMs = json.optLong("glasses_time_ms", 0)
                Bridge.sendOtaStatus(
                        osSessionId,
                        osTotalSteps,
                        osCurrentStep,
                        osStepType,
                        osPhase,
                        osStepPercent,
                        osOverallPercent,
                        osStatus,
                        osErrorMessage,
                        if (glassesTimeMs > 0) glassesTimeMs else null,
                        if (json.has("bytes_downloaded")) json.optLong("bytes_downloaded", 0) else null
                )
            }
            "bes_crash_detected", "bes_crash_reported_ack" ->
                    try {
                        Bridge.log(
                                "LIVE: $type incidentKey=${json.optString("incidentKey")} " +
                                        "state=${json.optString("state")} ok=${json.opt("ok")}"
                        )
                        Bridge.sendTypedMessage(type, jsonObjectToMap(json))
                    } catch (e: JSONException) {
                        Log.e(TAG, "Error converting $type to Map", e)
                    }
            "ota_progress" -> {
                // Legacy glasses firmware: map to unified ota_status so JS has a single path
                // (Mantle / progress UI).
                run {
                    val legacyStage = json.optString("stage", "download")
                    val legacyStatus = json.optString("status", "PROGRESS")
                    val legacyProgress = json.optInt("progress", 0)
                    val currentUpdate = json.optString("current_update", "apk")
                    var err: String? = json.optString("error_message", null)
                    if (err != null && err.isEmpty()) {
                        err = null
                    }
                    val legacyPhase = if ("install" == legacyStage) "install" else "download"
                    val unified: String
                    if ("FAILED" == legacyStatus) {
                        unified = "failed"
                    } else if ("FINISHED" == legacyStatus) {
                        unified = "complete"
                    } else {
                        unified = "in_progress"
                    }
                    updateBesOtaHeartbeatGuard(currentUpdate, legacyPhase, unified)
                    Bridge.log(
                            "LIVE: 📱 Legacy ota_progress → ota_status: " +
                                    legacyStage +
                                    " " +
                                    legacyStatus +
                                    " " +
                                    legacyProgress +
                                    "%"
                    )
                    Bridge.sendOtaStatus(
                            "",
                            1,
                            1,
                            currentUpdate,
                            legacyPhase,
                            legacyProgress,
                            legacyProgress,
                            unified,
                            err
                    )
                }
            }
            "button_press", MessageType.BUTTON -> {
                // Process button press event
                val buttonId = json.optString("buttonId", "unknown")
                val pressType = json.optString("pressType", "short")

                Bridge.log(
                        "LIVE: Received button press - buttonId: " +
                                buttonId +
                                ", pressType: " +
                                pressType
                )

                Bridge.sendButtonPressEvent(buttonId, pressType)
            }
            "gallery_status" -> {
                // Process gallery status response
                val photoCount = json.optInt("photos", 0)
                val videoCount = json.optInt("videos", 0)
                val totalCount = json.optInt("total", 0)
                val totalSize = json.optLong("total_size", 0)
                val hasContent = json.optBoolean("has_content", false)
                val cameraBusyValue = json.opt("camera_busy")
                var cameraBusy = json.optBoolean("cameraBusy", false)
                var cameraBusyReason: String? = json.optString("cameraBusyReason", null)
                if (cameraBusyValue is Boolean) {
                    cameraBusy = cameraBusy || cameraBusyValue
                } else if (cameraBusyValue is String) {
                    val busyReason = cameraBusyValue.trim()
                    if (!busyReason.isEmpty() && !"false".equals(busyReason, ignoreCase = true)) {
                        cameraBusy = true
                        cameraBusyReason = busyReason
                    }
                }

                Bridge.log(
                        "LIVE: 📸 Received gallery status: " +
                                photoCount +
                                " photos, " +
                                videoCount +
                                " videos, total size: " +
                                totalSize +
                                " bytes"
                )

                // Send gallery status to React Native frontend (matches iOS pattern)
                Bridge.sendGalleryStatus(
                        photoCount,
                        videoCount,
                        totalCount,
                        totalSize,
                        hasContent,
                        cameraBusy,
                        cameraBusyReason
                )
            }
            "settings_ack" -> emitSettingsAck(json)

            // case "touch_event":
            //     // Process touch event from glasses (swipes, taps, long press)
            //     String gestureName = json.optString("gesture_name", "unknown");
            //     long touchTimestamp = json.optLong("timestamp", System.currentTimeMillis());
            //     String touchDeviceModel = json.optString("device_model", getDeviceModel());

            //     Log.d(TAG, "👆 Received touch event - Gesture: " + gestureName);

            //     // Send touch event to React Native
            //     // Bridge.sendTouchEvent(touchDeviceModel, gestureName, touchTimestamp);
            //     break;

            "sr_tpevt" -> {
                // K900 touchpad event - convert to touch_event for frontend
                try {
                    val bodyObj = json.optJSONObject("B")
                    if (bodyObj != null) {
                        val gestureType = bodyObj.optInt("type", -1)
                        val gestureName = mapK900GestureType(gestureType)

                        if (gestureName != null) {
                            Bridge.log(
                                    "LIVE: 👆 K900 touchpad event - Type: " +
                                            gestureType +
                                            " -> " +
                                            gestureName
                            )
                            Bridge.sendTouchEvent(
                                    deviceModel,
                                    gestureName,
                                    System.currentTimeMillis()
                            )
                        } else {
                            Log.d(TAG, "Unknown K900 gesture type: " + gestureType)
                        }
                    }
                } catch (e: Exception) {
                    Log.e(TAG, "Error parsing sr_tpevt", e)
                }
            }
            "swipe_volume_status", MessageType.SWIPE_VOLUME -> {
                // Process swipe volume control status from glasses
                val swipeVolumeEnabled = json.optBoolean("enabled", false)
                val swipeTimestamp = json.optLong("timestamp", System.currentTimeMillis())

                Log.d(TAG, "🔊 Received swipe volume status - Enabled: " + swipeVolumeEnabled)

                // Send swipe volume status to React Native
                Bridge.sendSwipeVolumeStatus(swipeVolumeEnabled, swipeTimestamp)
            }
            "switch_status" -> {
                // Process switch status report from glasses
                val switchType =
                        if (json.has("switch_type")) json.optInt("switch_type", -1)
                        else json.optInt("switchType", -1)
                val switchValue =
                        if (json.has("switch_value")) json.optInt("switch_value", -1)
                        else json.optInt("switchValue", -1)
                val switchTimestamp = json.optLong("timestamp", System.currentTimeMillis())

                Log.d(
                        TAG,
                        "🔘 Received switch status - Type: " +
                                switchType +
                                ", Value: " +
                                switchValue
                )

                handleSwitchStatus(switchType, switchValue, switchTimestamp)
            }
            "rgb_led_control_response" -> {
                // Settles the sendRgbLedControl request this reply echoes (matches iOS).
                val requestId = json.optString("requestId", "")
                val success =
                        json.optString("state", "") == "success" ||
                                json.optBoolean("success", false)
                val error =
                        json.optString("errorCode", "").ifEmpty { json.optString("error", "") }
                Bridge.sendRgbLedControlResponse(requestId, success, error.ifEmpty { null })
            }
            "sensor_data" -> {
                // Process sensor data
                // ...
            }
            "glasses_ready" -> {
                // Glasses SOC has booted and is ready for communication
                if (!isConnected) {
                    Bridge.log("LIVE: Ignoring stale glasses_ready without a link")
                    return
                }
                val sid = json.optString("sid", "").takeIf { it.isNotEmpty() }
                val readyId = json.optString("readyId", "").takeIf { it.isNotEmpty() }
                if (readyId != null && isRepeatedGlassesReady(readyId, sid)) {
                    Bridge.log(
                            "LIVE: Ignoring repeated glasses_ready for readiness exchange $readyId - " +
                                    "the glasses did not reset for it"
                    )
                    return
                }
                if (readyId != null && readyId == pendingReadyId) {
                    pendingReadyId = null
                }
                readyGlassesSessionId = sid
                Bridge.log("LIVE: 🎉 Received glasses_ready message - SOC is booted and ready!")
                markPairingTiming(
                        "glasses_ready",
                        "audioConnected=$audioConnected queueSize=${sendQueue.size}"
                )

                // glasses_ready is a REMOTE wire-session reset: the glasses ran
                // onTransportReset() before sending it, so their side is back on legacy
                // framing regardless of what this side negotiated earlier. Start a fresh
                // wire epoch (clears v2-active state that would otherwise gate the
                // handshake off), then negotiate from the caps this message advertises.
                resetWireNegotiationState()
                parsePeerWireCaps(json)
                maybeSendWireHandshake()
                // Record the session id BEFORE marking ready: an unsolicited glasses_ready
                // already runs this full remote-reset flow, so recording (not re-triggering)
                // is correct here; version_info detection covers the restart case.
                runGlassesReady(sid, json.optInt("streamControlVersion", 0))
            }

            // Removed: version_info_1 and version_info_2 cases
            // Now handled by flexible parsing in default case below

            // Mentra Live's oldest service apps answered request_version with one version_info, in
            // the format below, before the chunks.
            "version_info" -> {
                // Process version information from ASG client (legacy single-message format)
                Bridge.log("LIVE: Received version info from ASG client")
                versionInfoAnsweredSession = bleSessionGeneration.get()

                // Extract version information
                val appVersionLegacy = json.optString("app_version", "")
                val buildNumberLegacy = json.optString("build_number", "")
                val deviceModelLegacy = json.optString("device_model", "")
                val androidVersionLegacy = json.optString("android_version", "")
                val otaVersionUrlLegacy: String? = json.optString("ota_version_url", null)
                val firmwareVersionLegacy = json.optString("firmware_version", "")
                val btMacAddressLegacy = json.optString("bt_mac_address", "")
                val serialNumberLegacy = json.optString("serial_number", "")

                // Update parent SGCManager fields
                DeviceStore.apply("glasses", "appVersion", appVersionLegacy)
                DeviceStore.apply("glasses", "buildNumber", buildNumberLegacy)
                DeviceStore.apply("glasses", "deviceModel", deviceModelLegacy)
                DeviceStore.apply("glasses", "androidVersion", androidVersionLegacy)
                DeviceStore.apply(
                        "glasses",
                        "otaVersionUrl",
                        if (otaVersionUrlLegacy != null) otaVersionUrlLegacy else ""
                )
                DeviceStore.apply("glasses", "firmwareVersion", firmwareVersionLegacy)
                // A service app this old keeps no photos for the phone to fetch.
                DeviceStore.apply("glasses", "deferredPhotosVersion", 0)
                btMacAddressLegacy.trim().takeIf { it.isNotEmpty() }?.let {
                    wifiAdbPeerIdentity = bleSessionGeneration.get() to it
                    DeviceStore.apply("glasses", "bluetoothMacAddress", it)
                }
                serialNumberLegacy.trim().takeIf { it.isNotEmpty() }?.let {
                    DeviceStore.apply("glasses", "serialNumber", it)
                }

                val versionInfoLegacy = HashMap<String, Any>()
                versionInfoLegacy["version_info_type"] = "version_info"
                versionInfoLegacy["appVersion"] = appVersionLegacy
                versionInfoLegacy["buildNumber"] = buildNumberLegacy
                versionInfoLegacy["deviceModel"] = deviceModelLegacy
                versionInfoLegacy["androidVersion"] = androidVersionLegacy
                versionInfoLegacy["otaVersionUrl"] =
                        if (otaVersionUrlLegacy != null) otaVersionUrlLegacy else ""
                versionInfoLegacy["firmwareVersion"] = firmwareVersionLegacy
                Bridge.sendVersionInfo(versionInfoLegacy)

                // Parse build number as integer for version checks (local field)
                try {
                    buildNumberInt = Integer.parseInt(buildNumberLegacy)
                    Bridge.log("LIVE: Parsed build number as integer: " + buildNumberInt)
                } catch (e: NumberFormatException) {
                    buildNumberInt = 0
                    Log.e(TAG, "Failed to parse build number as integer: " + buildNumberLegacy)
                }
                parsePeerWireCaps(json)
                maybeSendWireHandshake()
            }
            "ota_download_progress" -> {
                // Process OTA download progress from ASG client
                Bridge.log(
                        "LIVE: 📥 Received OTA download progress from ASG client: " +
                                json.toString()
                )

                // Extract download progress information
                val downloadStatus = json.optString("status", "")
                val downloadProgress = json.optInt("progress", 0)
                val bytesDownloaded = json.optLong("bytes_downloaded", 0)
                val totalBytes = json.optLong("total_bytes", 0)
                val downloadErrorMessage: String? = json.optString("error_message", null)
                val downloadTimestamp = json.optLong("timestamp", System.currentTimeMillis())

                Bridge.log(
                        "LIVE: 📥 OTA Download Progress - Status: " +
                                downloadStatus +
                                ", Progress: " +
                                downloadProgress +
                                "%" +
                                ", Bytes: " +
                                bytesDownloaded +
                                "/" +
                                totalBytes +
                                (if (downloadErrorMessage != null)
                                        ", Error: " + downloadErrorMessage
                                else "")
                )

                // Emit EventBus event for AugmentosService on main thread
                try {
                    // DownloadProgressEvent.DownloadStatus downloadEventStatus;
                    // final DownloadProgressEvent event;
                    when (downloadStatus) {
                        "STARTED" -> {
                            // downloadEventStatus = DownloadProgressEvent.DownloadStatus.STARTED;
                            // event = new DownloadProgressEvent(downloadEventStatus, totalBytes);
                        }
                        "PROGRESS" -> {
                            // downloadEventStatus = DownloadProgressEvent.DownloadStatus.PROGRESS;
                            // event = new DownloadProgressEvent(downloadEventStatus,
                            // downloadProgress, bytesDownloaded, totalBytes);
                        }
                        "FINISHED" -> {
                            // downloadEventStatus = DownloadProgressEvent.DownloadStatus.FINISHED;
                            // event = new DownloadProgressEvent(downloadEventStatus, totalBytes,
                            // true);
                        }
                        "FAILED" -> {
                            // downloadEventStatus = DownloadProgressEvent.DownloadStatus.FAILED;
                            // event = new DownloadProgressEvent(downloadEventStatus,
                            // downloadErrorMessage);
                        }
                        else -> {
                            Log.w(TAG, "Unknown download status: " + downloadStatus)
                            return
                        }
                    }

                    // Post event on main thread to ensure proper delivery
                    handler.post {
                        // Bridge.log("LIVE: 📡 Posting download progress event on main thread: " +
                        // downloadEventStatus);
                        // EventBus.getDefault().post(event);
                        // Bridge.
                    }
                } catch (e: Exception) {
                    Log.e(TAG, "Error creating download progress event", e)
                }

                // Forward to data observable for cloud communication
                // if (dataObservable != null) {
                // dataObservable.onNext(json);
                // }
            }
            "ota_installation_progress" -> {
                // Process OTA installation progress from ASG client
                Bridge.log(
                        "LIVE: 🔧 Received OTA installation progress from ASG client: " +
                                json.toString()
                )

                // Extract installation progress information
                val installationStatus = json.optString("status", "")
                val apkPath = json.optString("apk_path", "")
                val installationErrorMessage: String? = json.optString("error_message", null)
                val installationTimestamp = json.optLong("timestamp", System.currentTimeMillis())

                Bridge.log(
                        "LIVE: 🔧 OTA Installation Progress - Status: " +
                                installationStatus +
                                ", APK: " +
                                apkPath +
                                (if (installationErrorMessage != null)
                                        ", Error: " + installationErrorMessage
                                else "")
                )

                // Emit EventBus event for AugmentosService on main thread
                try {
                    // InstallationProgressEvent.InstallationStatus installationEventStatus;
                    // final InstallationProgressEvent event;
                    when (installationStatus) {
                        "STARTED" -> {
                            // installationEventStatus =
                            // InstallationProgressEvent.InstallationStatus.STARTED;
                            // event = new InstallationProgressEvent(installationEventStatus,
                            // apkPath);
                        }
                        "FINISHED" -> {
                            // installationEventStatus =
                            // InstallationProgressEvent.InstallationStatus.FINISHED;
                            // event = new InstallationProgressEvent(installationEventStatus,
                            // apkPath);
                        }
                        "FAILED" -> {
                            // installationEventStatus =
                            // InstallationProgressEvent.InstallationStatus.FAILED;
                            // event = new InstallationProgressEvent(installationEventStatus,
                            // apkPath, installationErrorMessage);
                        }
                        else -> {
                            // Log.w(TAG, "Unknown installation status: " + installationStatus);
                            return
                        }
                    }

                    // Post event on main thread to ensure proper delivery
                    handler.post {
                        // Bridge.log("LIVE: 📡 Posting installation progress event on main thread:
                        // " + installationEventStatus);
                        // EventBus.getDefault().post(event);
                    }
                } catch (e: Exception) {
                    Log.e(TAG, "Error creating installation progress event", e)
                }

                // Forward to data observable for cloud communication
                // if (dataObservable != null) {
                // dataObservable.onNext(json);
                // }
            }
            "mtk_update_complete" -> {
                // Process MTK firmware update complete notification from ASG client
                Bridge.log("LIVE: 🔄 Received MTK update complete from ASG client")

                val updateMessage =
                        json.optString("message", "MTK firmware updated. Please restart glasses.")
                val updateTimestamp = json.optLong("timestamp", System.currentTimeMillis())

                Bridge.log("LIVE: 🔄 MTK Update Message: " + updateMessage)

                // Send to React Native via Bridge on main thread
                handler.post { Bridge.sendMtkUpdateComplete(updateMessage) }
            }
            else -> {
                // Flexible version_info parsing - handle any version_info* message
                if (type.startsWith("version_info")) {
                    processVersionInfo(type, json)
                } else {
                    Log.d(TAG, "📦 Unknown message type: " + type)
                }
            }
        }
    }

    /** Mentra Live 2's answer to `version` for [requestId]: its versions, or a refusal. */
    private fun emitMentraLive2VersionAnswer(answer: MessageNode.Answer, requestId: String?) {
        if (answer.ok) return processMentraLive2Version(answer.body ?: JSONObject(), requestId)
        // A refused version request fails its waiter now, rather than at its timeout.
        if (requestId == null) return
        Bridge.sendTypedMessage(
            "version_info_failed",
            mapOf("request_id" to requestId, "code" to (answer.code ?: ""), "message" to (answer.message ?: "")),
        )
    }

    /**
     * Mentra Live 2's answer to `version`: `asg` (the ASG client's build), `bes` and `system`, as
     * one version_info for [requestId]. Every Mentra Live 2 ASG client takes the Wi-Fi forget and
     * saved-networks protocol (version 1), under its session.
     */
    // Every Mentra Live 2 ASG client has these capabilities: Live 2 starts at PVT, with no older clients.
    private fun processMentraLive2Version(json: JSONObject, requestId: String?) {
        versionInfoAnsweredSession = bleSessionGeneration.get()
        val fields = HashMap<String, Any>()
        fields["version_info_type"] = "version_info"
        requestId?.let { fields["request_id"] = it }
        GlassesTransport.shared.messages.session(Nodes.ASG)?.let { fields["sid"] = live2Sid(it) }
        fields["wifi_forget_result_version"] = 1
        fields["saved_wifi_networks_version"] = 1
        fields["deferred_photos"] = 2
        fields["wifi_direct_version"] = 1
        fields["hotspot_ota_version"] = 1
        json.optString("asg").takeIf { it.isNotEmpty() }?.let {
            fields["build_number"] = it
            DeviceStore.apply("glasses", "buildNumber", it)
            buildNumberInt = it.toIntOrNull() ?: 0
        }
        // The BES version the glasses proved, or "" until they have: never an earlier one.
        val bes = json.optString("bes")
        fields["bes_fw_version"] = bes
        DeviceStore.apply("glasses", "besFirmwareVersion", bes)
        // The SoC's system version: the field every K900 update check reads (OtaUpdateCheckService).
        json.optString("system").takeIf { it.isNotEmpty() }?.let {
            fields["mtk_fw_version"] = it
            DeviceStore.apply("glasses", "mtkFirmwareVersion", it)
            // Device info's "Firmware version" row.
            DeviceStore.apply("glasses", "firmwareVersion", it)
        }
        applyAppCapabilities(fields)
        Bridge.log("LIVE: Mentra Live 2 versions: $json")
        Bridge.sendVersionInfo(fields, "version_info")
    }

    /** What the glasses' service app supports, from the version_info that speaks for it. */
    private fun applyAppCapabilities(fields: Map<String, Any?>) {
        GlassesAppCapabilities.from(fields)?.let {
            DeviceStore.apply("glasses", "deferredPhotosVersion", it.deferredPhotos)
            GlassesWifiDirect.version = it.wifiDirect
            DeviceStore.apply("glasses", "hotspotOtaVersion", it.hotspotOta)
        }
    }

    /**
     * A version_info message of the glasses' service app: Mentra Live's version_info_1 and _3
     * chunks, or Mentra Live 2's one version_info, the ok of request_version.
     */
    private fun processVersionInfo(type: String, json: JSONObject) {
            Bridge.log("LIVE: Received " + type)
            versionInfoAnsweredSession = bleSessionGeneration.get()

            // Extract all fields from JSON (except "type")
            val fields = HashMap<String, Any>()
            fields["version_info_type"] = type
            val keys = json.keys()
            while (keys.hasNext()) {
                val key = keys.next()
                if (key != "type") {
                    val v = json.opt(key)
                    if (v != null) {
                        fields[key] = v
                    }
                }
            }

            // Update DeviceStore for any fields we recognize
            (fields["package_name"] as? String)?.trim()?.takeIf { it.isNotEmpty() }?.let {
                DeviceStore.apply("glasses", "packageName", it)
            }
            if (fields.containsKey("app_version")) {
                DeviceStore.apply("glasses", "appVersion", fields["app_version"] as String)
            }
            if (fields.containsKey("build_number")) {
                val buildNum = fields["build_number"] as String
                DeviceStore.apply("glasses", "buildNumber", buildNum)
                // Parse build number as integer for version checks
                try {
                    val buildNumInt = Integer.parseInt(buildNum)
                    buildNumberInt = buildNumInt
                    Bridge.log("LIVE: Parsed build number as integer: " + buildNumInt)
                } catch (e: NumberFormatException) {
                    buildNumberInt = 0
                    Log.e(TAG, "Failed to parse build number as integer: " + buildNum)
                }
            }
            if (fields.containsKey("device_model")) {
                val deviceModel = fields["device_model"] as String
                DeviceStore.apply("glasses", "deviceModel", deviceModel)
                // Determine LC3 audio support: base K900 doesn't support LC3, variants do
                val supportsLC3Audio = "K900" != deviceModel
                Bridge.log(
                        "LIVE: 📱 LC3 audio support: " +
                                supportsLC3Audio +
                                " (device: " +
                                deviceModel +
                                ")"
                )
            }
            if (fields.containsKey("android_version")) {
                DeviceStore.apply(
                        "glasses",
                        "androidVersion",
                        fields["android_version"] as String
                )
            }
            if (fields.containsKey("ota_version_url")) {
                DeviceStore.apply(
                        "glasses",
                        "otaVersionUrl",
                        fields["ota_version_url"] as String
                )
            }
            if (fields.containsKey("firmware_version")) {
                DeviceStore.apply(
                        "glasses",
                        "firmwareVersion",
                        fields["firmware_version"] as String
                )
            }
            if (fields.containsKey("bes_fw_version")) {
                DeviceStore.apply(
                        "glasses",
                        "besFirmwareVersion",
                        fields["bes_fw_version"] as String
                )
            }
            if (fields.containsKey("mtk_fw_version")) {
                DeviceStore.apply(
                        "glasses",
                        "mtkFirmwareVersion",
                        fields["mtk_fw_version"] as String
                )
            }
            (fields["bt_mac_address"] as? String)?.trim()?.takeIf { it.isNotEmpty() }?.let {
                wifiAdbPeerIdentity = bleSessionGeneration.get() to it
                DeviceStore.apply("glasses", "bluetoothMacAddress", it)
            }
            (fields["wifi_mac_address"] as? String)?.trim()?.takeIf { it.isNotEmpty() }?.let {
                DeviceStore.apply("glasses", "wifiMacAddress", it)
            }
            (fields["serial_number"] as? String)?.trim()?.takeIf { it.isNotEmpty() }?.let {
                DeviceStore.apply("glasses", "serialNumber", it)
            }
            if (fields.containsKey("system_time_ms")) {
                val v = fields["system_time_ms"]
                if (v is Number) {
                    DeviceStore.apply("glasses", "systemTimeMs", v.toLong())
                }
            }
            applyAppCapabilities(fields)

            // Negotiate wire caps from ANY version_info chunk, not only the one
            // carrying build_number: the glasses put wire_caps in version_info_3
            // (firmware chunk) while build_number travels in version_info_1, so
            // gating negotiation on build_number silently discards the caps.
            // parsePeerWireCaps no-ops without a wire_caps key and
            // maybeSendWireHandshake gates on caps + build + not-yet-queued, so
            // running them per chunk is safe.
            parsePeerWireCaps(json)
            maybeSendWireHandshake()
            handleGlassesSessionId(json)

            Bridge.log("LIVE: Processed version_info fields and sent to RN")
            Bridge.sendVersionInfo(fields, type)
    }

    private fun emitSettingsAck(json: JSONObject) {
        try {
            val body = jsonObjectToMap(json)
            if (body.containsKey("request_id") && !body.containsKey("requestId")) {
                body["requestId"] = body["request_id"]!!
            }
            if (body.containsKey("roi_position") && !body.containsKey("roiPosition")) {
                body["roiPosition"] = body["roi_position"]!!
            }
            if (body.containsKey("error_code") && !body.containsKey("errorCode")) {
                body["errorCode"] = body["error_code"]!!
            }
            if (body.containsKey("error_message") && !body.containsKey("errorMessage")) {
                body["errorMessage"] = body["error_message"]!!
            }
            if (body.containsKey("hardware_applied") && !body.containsKey("hardwareApplied")) {
                body["hardwareApplied"] = body["hardware_applied"]!!
            }
            body.remove("request_id")
            body.remove("roi_position")
            body.remove("error_code")
            body.remove("error_message")
            body.remove("hardware_applied")
            if (!body.containsKey("timestamp")) {
                body["timestamp"] = System.currentTimeMillis()
            }
            Bridge.sendSettingsAck(body)
        } catch (e: JSONException) {
            Log.e(TAG, "Error converting settings_ack to Map", e)
        }
    }

    private fun emitVideoRecordingStatus(json: JSONObject) {
        try {
            val body = jsonObjectToMap(json)
            if (body.containsKey("request_id") && !body.containsKey("requestId")) {
                body["requestId"] = body["request_id"]!!
            }
            if (body.containsKey("error_details") && !body.containsKey("details")) {
                body["details"] = body["error_details"]!!
            }
            body.remove("request_id")
            body.remove("error_details")
            if (!body.containsKey("timestamp")) {
                body["timestamp"] = System.currentTimeMillis()
            }
            Bridge.sendVideoRecordingStatus(body)
        } catch (e: JSONException) {
            Log.e(TAG, "Error converting video_recording_status to Map", e)
        }
    }

    @Throws(JSONException::class)
    private fun jsonObjectToMap(json: JSONObject): MutableMap<String, Any> {
        val map = HashMap<String, Any>()
        val keys = json.keys()
        while (keys.hasNext()) {
            val key = keys.next()
            val value = json.get(key)
            if (value === JSONObject.NULL) {
                continue
            }
            map[key] = jsonValueToBridgeValue(value)
        }
        return map
    }

    @Throws(JSONException::class)
    private fun jsonValueToBridgeValue(value: Any): Any {
        if (value is JSONObject) {
            return jsonObjectToMap(value)
        }
        if (value is JSONArray) {
            val array = value
            val list = ArrayList<Any>()
            for (i in 0 until array.length()) {
                val item = array.get(i)
                if (item !== JSONObject.NULL) {
                    list.add(jsonValueToBridgeValue(item))
                }
            }
            return list
        }
        return value
    }

    private fun processChunkedJsonMessage(json: JSONObject) {
        try {
            val chunkInfo = MessageChunker.getChunkInfo(json)
            if (chunkInfo == null) {
                Log.w(TAG, "LIVE: Received malformed chunked message: " + json)
                return
            }
            if (chunkInfo.chunkId == null ||
                            chunkInfo.chunkId.isEmpty() ||
                            chunkInfo.totalChunks <= 0 ||
                            chunkInfo.chunkIndex < 0 ||
                            chunkInfo.chunkIndex >= chunkInfo.totalChunks ||
                            chunkInfo.data == null
            ) {
                Log.w(TAG, "LIVE: Received invalid chunk metadata: " + json)
                return
            }

            val reassembled =
                    incomingChunkReassembler.addChunk(
                            chunkInfo.chunkId,
                            chunkInfo.chunkIndex,
                            chunkInfo.totalChunks,
                            chunkInfo.data
                    )
            if (reassembled == null) {
                return
            }

            val reassembledJson = JSONObject(reassembled)
            processJsonMessage(reassembledJson)
        } catch (e: Exception) {
            Log.e(TAG, "Error processing chunked JSON message", e)
        }
    }
    /** Process K900 command format JSON messages (messages with "C" field) */
    /** Process BLE photo ready notification from glasses */
    private fun processBlePhotoReady(json: JSONObject) {
        try {
            val bleImgId = json.optString("bleImgId", "")
            val requestId = json.optString("requestId", "")
            val compressionDurationMs = json.optLong("compressionDurationMs", 0)
            if (json.optBoolean("deferred", false) && bleImgId.isNotEmpty() && requestId.isNotEmpty()) {
                // A deferred photo's preview or full photo: the glasses name the file, and a
                // restart or reconnect since the request doesn't matter. Duplicate ready messages
                // must not erase packets already received.
                blePhotoTransfers.getOrPut(bleImgId) {
                    BlePhotoTransfer(bleImgId, requestId, null).apply {
                        preview = json.optBoolean("preview", false)
                        localFile = !preview
                        previewWidth = json.optInt("width", 0).takeIf { it > 0 }
                        previewHeight = json.optInt("height", 0).takeIf { it > 0 }
                    }
                }
            }

            Bridge.log(
                    "LIVE: 📸 BLE photo ready notification: bleImgId=" +
                            bleImgId +
                            ", requestId=" +
                            requestId
            )

            // Update the transfer with glasses compression duration
            val transfer = blePhotoTransfers[bleImgId]
            if (transfer != null) {
                transfer.glassesCompressionDurationMs = compressionDurationMs
                transfer.bleTransferStartTime =
                        System.currentTimeMillis() // BLE transfer starts now
                Bridge.log("LIVE: ⏱️ Glasses compression took: " + compressionDurationMs + "ms")
            } else {
                Log.w(TAG, "Received ble_photo_ready for unknown transfer: " + bleImgId)
            }
        } catch (e: Exception) {
            Log.e(TAG, "Error processing ble_photo_ready", e)
        }
    }

    /** Handle transfer timeout notification from glasses */
    private fun handleTransferTimeout(json: JSONObject) {
        try {
            val fileName = json.optString("fileName", "")

            Log.e(TAG, "⏰ Transfer timeout notification received for: " + fileName)

            if (!fileName.isEmpty()) {
                // Clean up any active transfer for this file
                val session = activeFileTransfers.remove(fileName)
                if (session != null) {
                    Bridge.log("LIVE: 🧹 Cleaned up timed out transfer session for: " + fileName)
                    Bridge.log(
                            "LIVE: 📊 Transfer stats - Received: " +
                                    session.receivedPackets.size +
                                    "/" +
                                    session.totalPackets +
                                    " packets"
                    )
                }

                // Clean up any BLE photo transfer
                var bleImgId = fileName
                val dotIndex = bleImgId.lastIndexOf('.')
                if (dotIndex > 0) {
                    bleImgId = bleImgId.substring(0, dotIndex)
                }
                val photoTransfer = blePhotoTransfers.remove(bleImgId)
                if (photoTransfer != null) {
                    Bridge.log("LIVE: 🧹 Cleaned up timed out BLE photo transfer for: " + bleImgId)
                    Bridge.sendPhotoError(
                            photoTransfer.requestId,
                            "TRANSFER_TIMEOUT",
                            "Transfer timed out for: " + fileName
                    )
                }

                // Reset stale session on incident log relay so a retry starts fresh.
                // Keep the relay entry itself — glasses will retry after receiving
                // transfer_complete:false.
                val incidentRelay = bleIncidentLogRelays[bleImgId]
                if (incidentRelay != null) {
                    incidentRelay.session = null
                    Bridge.log(
                            "LIVE: 🧹 Reset timed out BLE incident log relay session for: " +
                                    bleImgId
                    )
                }
            }
        } catch (e: Exception) {
            Log.e(TAG, "⏰ Error processing transfer timeout notification", e)
        }
    }

    /**
     * Handle transfer failed notification from glasses Matches iOS MentraLive.swift
     * handleTransferFailed pattern
     */
    private fun handleTransferFailed(json: JSONObject) {
        try {
            val fileName = json.optString("fileName", "")
            val reason = json.optString("reason", "unknown")
            val requestId = json.optString("requestId", "")

            if (fileName.isEmpty()) {
                Log.e(TAG, "❌ Transfer failed notification missing fileName: " + json.toString())
                Bridge.sendPhotoError(
                        requestId,
                        "FILE_NAME_MISSING",
                        "Transfer failed notification missing fileName"
                )
                return
            }

            var bleImgId = fileName
            val dotIndex = bleImgId.lastIndexOf('.')
            if (dotIndex > 0) {
                bleImgId = bleImgId.substring(0, dotIndex)
            }
            var photoTransfer = blePhotoTransfers[bleImgId]
            var effectiveRequestId = requestId
            if (effectiveRequestId.isEmpty() && photoTransfer != null) {
                effectiveRequestId = photoTransfer.requestId
            }

            Log.e(TAG, "❌ Transfer failed for: " + fileName + " (reason: " + reason + ")")
            Bridge.sendPhotoError(
                    effectiveRequestId,
                    "TRANSFER_FAILED",
                    "Transfer failed for: " + fileName + " (reason: " + reason + ")"
            )

            // Clean up any active transfer for this file
            val session = activeFileTransfers.remove(fileName)
            if (session != null) {
                Bridge.log(
                        "LIVE: 📊 Transfer stats - Received: " +
                                session.receivedPackets.size +
                                "/" +
                                session.totalPackets +
                                " packets"
                )
            }

            // Clean up any BLE photo transfer
            photoTransfer = blePhotoTransfers.remove(bleImgId)
            if (photoTransfer != null) {
                Bridge.log(
                        "LIVE: 🧹 Cleaned up failed BLE photo transfer for: " +
                                bleImgId +
                                " (requestId: " +
                                photoTransfer.requestId +
                                ")"
                )
            }

            if (bleIncidentLogRelays.remove(bleImgId) != null) {
                Bridge.log("LIVE: 🧹 Cleaned up failed BLE incident log relay for: " + bleImgId)
            }
        } catch (e: Exception) {
            Log.e(TAG, "❌ Error processing transfer failed notification", e)
        }
    }

    /** Handle file transfer announcement from glasses */
    private fun handleFileTransferAnnouncement(json: JSONObject) {
        try {
            // Extract data directly from JSON (same format as version_info)
            val fileName = json.optString("fileName", "")
            val totalPackets = json.optInt("totalPackets", 0)
            val fileSize = json.optInt("fileSize", 0)

            Bridge.log(
                    "LIVE: 📢 File transfer announcement: " +
                            fileName +
                            ", " +
                            totalPackets +
                            " packets, " +
                            fileSize +
                            " bytes"
            )

            if (fileName.isEmpty() || totalPackets <= 0) {
                Log.w(TAG, "📢 Invalid file transfer announcement")
                return
            }

            // Create announced file transfer session
            val session = FileTransferSession(fileName, fileSize)
            // Override calculated packet count with announced count for accuracy
            session.totalPackets = totalPackets
            activeFileTransfers[fileName] = session

            Bridge.log("LIVE: 📢 Prepared to receive " + totalPackets + " packets for " + fileName)
        } catch (e: Exception) {
            Log.e(TAG, "📢 Error processing file transfer announcement", e)
        }
    }

    /**
     * The glasses' Android is ready, with process session [sid]: Mentra Live's glasses_ready, or a
     * new session of Mentra Live 2's ASG client.
     */
    private fun runGlassesReady(sid: String?, streamControl: Int) {
        glassesSessionId = sid
        streamControlVersion = streamControl
        Bridge.sendTypedMessage(
                "wifi_protocol_session_ready",
                mapOf("sid" to (glassesSessionId ?: "")),
        )
        readinessCompletedThisBleSession = true
        Bridge.sendTypedMessage("stream_control_ready", mapOf(
            "sid" to (sid ?: ""),
            "streamControlVersion" to streamControlVersion,
        ))

        // Set the ready flag to stop any future readiness checks
        glassesReady = true
        glassesReadyReceived = true
        // Deferred photos still waited for are asked again: a restart loses what was queued.
        Bridge.sendTypedMessage("glasses_ready", emptyMap<String, Any>())
        armSecureFirmwareRefresh()
        // Match iOS MentraLive.handleGlassesReady: BLE/SOC ready is enough for
        // fullyBooted + CONNECTED. CTKD Classic bonding continues in the background
        // for SCO/A2DP and must not gate the pairing success UI (~9s on some phones).

        // Stop the readiness check loop since we got confirmation
        stopReadinessCheckLoop()
        advertiseFilePayloadCapabilityToBes()

        // Try to open the L2CAP CoC fast path for file transfers. No-op when the
        // firmware doesn't support it — GATT notifications remain the default path.
        try {
            openL2capFileChannel()
        } catch (t: Throwable) {
            Bridge.log("LIVE: ⚠️ glasses_ready: openL2capFileChannel threw: " + t)
        }

        // Send BLE MTU config to glasses so they can adjust file packet sizes.
    // Use the minimum of negotiated MTU and BES2700's datapath limit (509).
        val effectiveMtu = Math.min(currentMtu, BES2700_MTU_LIMIT)
        Bridge.log(
                "LIVE: 📦 Sending BLE MTU config: negotiated=" +
                        currentMtu +
                        ", BES2700 limit=" +
                        BES2700_MTU_LIMIT +
                        ", effective=" +
                        effectiveMtu
        )
        try {
            sendBleMtuConfig(effectiveMtu)
        } catch (t: Throwable) {
            Bridge.log("LIVE: ⚠️ glasses_ready: sendBleMtuConfig threw: " + t)
        }

        // Now we can perform all SOC-dependent initialization
        Bridge.log("LIVE: 🔄 Requesting battery and WiFi status from glasses")
        try {
            requestBatteryStatus()
        } catch (t: Throwable) {
            Bridge.log("LIVE: ⚠️ glasses_ready: requestBatteryStatus threw: " + t)
        }
        try {
            requestWifiStatus()
        } catch (t: Throwable) {
            Bridge.log("LIVE: ⚠️ glasses_ready: requestWifiStatus threw: " + t)
        }

        // Request version info from ASG client
        Bridge.log("LIVE: 🔄 Requesting version info from ASG client")
        try {
            // Wi-Fi Direct is unknown, not unsupported, until the answer says.
            GlassesWifiDirect.version = null
            requestVersionInfoUntilAnswered(bleSessionGeneration.get(), 0)
        } catch (t: Throwable) {
            Bridge.log("LIVE: ⚠️ glasses_ready: request_version threw: " + t)
        }

        Bridge.log("LIVE: 🔄 Sending coreToken to ASG client")
        try {
            sendCoreTokenToAsgClient()
        } catch (t: Throwable) {
            Bridge.log("LIVE: ⚠️ glasses_ready: sendCoreTokenToAsgClient threw: " + t)
        }

        // Finish any BES log upload that was acknowledged to the glasses but not yet
        // confirmed by Cloud before a previous process ended.
        try {
            resumePersistedBesUploads()
        } catch (t: Throwable) {
            Bridge.log("LIVE: ⚠️ glasses_ready: resumePersistedBesUploads threw: " + t)
        }

        // Send stored user email for crash reporting
        try {
            sendStoredUserEmailToAsgClient()
        } catch (t: Throwable) {
            Bridge.log("LIVE: ⚠️ glasses_ready: sendStoredUserEmailToAsgClient threw: " + t)
        }

        // startDebugVideoCommandLoop();

        // Start the heartbeat mechanism now that glasses are ready
        try {
            startHeartbeat()
        } catch (t: Throwable) {
            Bridge.log("LIVE: ⚠️ glasses_ready: startHeartbeat threw: " + t)
        }

        // Start the micbeat mechanism now that glasses are ready
        // startMicBeat();

        // Send user settings to glasses
        try {
            sendUserSettings()
        } catch (t: Throwable) {
            Bridge.log("LIVE: ⚠️ glasses_ready: sendUserSettings threw: " + t)
        }

        // Claim RGB LED control authority
        // DISABLED: MentraLive is not supposed to send this command
        // sendRgbLedControlAuthority(true);

        // Initialize LC3 audio logging now that glasses are ready
        try {
            initializeLc3Logging()
            Bridge.log("LIVE: ✅ LC3 audio logging initialized for device")
        } catch (t: Throwable) {
            Bridge.log("LIVE: ⚠️ glasses_ready: initializeLc3Logging threw: " + t)
        }

        // Restore mic state if it was enabled before reconnect
        try {
            if (micIntentEnabled) {
                if (BLOCK_AUDIO_DUPLEX &&
                                phoneAudioMonitor != null &&
                                phoneAudioMonitor!!.isPlaying()
                ) {
                    micSuspendedForAudio = true
                    Bridge.log(
                            "LIVE: 🎤 Restoring mic intent after reconnect, but phone audio is playing - suspending"
                    )
                } else {
                    micSuspendedForAudio = false
                    Bridge.log("LIVE: 🎤 Restoring mic state after reconnect")
                    startMicBeat()
                }
            }
        } catch (t: Throwable) {
            Bridge.log("LIVE: ⚠️ glasses_ready: mic restore threw: " + t)
        }

        // Pairing UI / DeviceManager.handleDeviceReady gate on fullyBooted, and
        // handleDeviceReady promotes the pairing target to the default device.
        // Classic CTKD is not awaited, but secure glasses own a phone only once the
        // BLE bond exists; the BOND_BONDED handler finishes readiness. A target whose
        // capability the scan row did not know first waits, bounded, for pairing_info.
        when (pairingReadiness(connectedDevice)) {
            MentraLivePairingReadinessPolicy.Readiness.AWAIT_PAIRING_INFO -> {
                Bridge.log(
                        "LIVE: glasses_ready for a pairing target of unknown capability — " +
                                "waiting up to " +
                                "${MentraLivePairingReadinessPolicy.UNKNOWN_CAPABILITY_PAIRING_INFO_WAIT_MS}ms " +
                                "for pairing_info"
                )
                markPairingTiming("waiting_pairing_info", "queueSize=${sendQueue.size}")
                awaitingPairingInfoForReadiness = true
                armUnknownCapabilityPairingInfoWait()
                return
            }
            MentraLivePairingReadinessPolicy.Readiness.AWAIT_OWNER_COMMIT -> {
                Bridge.log(
                        "LIVE: glasses_ready before BLE bond / owner commit — waiting " +
                                "(bond=${connectedDevice?.bondState} ownerCommitted=$securePairingConfirmed)"
                )
                markPairingTiming(
                        "waiting_ble_bond",
                        "queueSize=${sendQueue.size} ownerCommitted=$securePairingConfirmed"
                )
                awaitingSecurePairingConfirmation = true
                armSecureBondWait()
                return
            }
            MentraLivePairingReadinessPolicy.Readiness.READY -> Unit
        }
        awaitingSecurePairingConfirmation = false
        awaitingPairingInfoForReadiness = false
        cancelUnknownCapabilityPairingInfoWait()
        endPairingTiming(
                "fully_connected",
                "via=glasses_ready audioConnected=$audioConnected queueSize=${sendQueue.size}"
        )
        DeviceStore.apply("glasses", "fullyBooted", true)
        updateConnectionState(ConnTypes.CONNECTED)
        if (!audioConnected) {
            Bridge.log(
                    "LIVE: Audio: CTKD Classic bonding still in progress (pairing not gated)"
            )
            markPairingTiming(
                    "waiting_ctkd_bond",
                    "queueSize=${sendQueue.size}"
            )
        }
    }

    private fun processK900JsonMessage(json: JSONObject) = processBesCommand(json.optString("C", ""), json)

    /** The BES heartbeat: SOC readiness, then the battery level and charging bit. */
    private fun handleHeartbeat(batteryPercentage: Int, ready: Int, charg: Int) {
        if (ready == 0) {
            Bridge.log("LIVE: K900 SOC not ready (ready=0)")
            DeviceStore.apply("glasses", "fullyBooted", false)
            Bridge.sendTypedMessage("glasses_not_ready", HashMap<String, Any>())
            if (batteryPercentage > 0 && batteryPercentage <= 20) {
                Bridge.log("LIVE: K900 battery percentage: " + batteryPercentage)
                Bridge.sendPairFailureEvent("errors:pairingBatteryTooLow")
                return
            }
            return
        }
        if (ready == 1) {
            Bridge.log("LIVE: K900 SOC ready")
            markPairingTiming(
                    "soc_ready",
                    "glassesReady=$glassesReady queueSize=${sendQueue.size}"
            )
            // Only send phone_ready if we haven't already established connection
            // This prevents re-initialization on every heartbeat after initial
            // connection
            // The glassesReady flag is reset on disconnect/reconnect, so this won't
            // prevent proper reconnection
            if (!glassesReady) {
                sendPhoneReady("SOC ready")
            } else {
                Bridge.log(
                        "LIVE: ✅ Glasses already marked as ready, skipping phone_ready"
                )
            }
        }
        if (batteryPercentage != -1 && charg != -1)
                updateBatteryStatus(batteryPercentage, charg == 1)
    }

    private fun handleTouchGesture(gestureType: Int) {
        val gestureName = mapK900GestureType(gestureType)
        if (gestureName == null) {
            Log.d(TAG, "Unknown K900 gesture type: " + gestureType)
            return
        }
        Bridge.log("LIVE: 👆 K900 touchpad event - Type: " + gestureType + " -> " + gestureName)
        Bridge.sendTouchEvent(deviceModel, gestureName, System.currentTimeMillis())
    }

    /** The BES battery reading. Percent only: charging comes from the heartbeat's PMU bit. */
    private fun handleBatteryVoltage(voltageMillivolts: Int, batteryPercentage: Int) {
        Bridge.log(
                "LIVE: 🔋 K900 Battery Status - Voltage: " +
                        voltageMillivolts / 1000.0 +
                        "V (" +
                        voltageMillivolts +
                        "mV), Level: " +
                        batteryPercentage +
                        "%"
        )
        // Inferring charging from voltage (>4.0V) reads "not charging" for most of a
        // genuinely-charging pack's range.
        updateBatteryStatus(batteryPercentage, isCharging)
    }

    /**
     * A BES command: Mentra Live's K900 `{"C": command, …}` frame, or a Mentra Live 2 BES message
     * of type [command] whose body is [json].
     */
    private fun processBesCommand(command: String, json: JSONObject) {
        // Bridge.log("LIVE: Processing K900 command: " + command);

        when (command) {
            "sr_tpdef" -> {
                val body = when (val value = if (isMentraLive2()) json else json.opt("B")) {
                    is JSONObject -> value
                    is String -> runCatching { JSONObject(value) }.getOrNull()
                    else -> null
                }
                if (body != null && body.optString("setting") == "touch_gesture_default") emitSettingsAck(body)
            }
            // Mentra Live 2's BES greets the phone on the message channel.
            MessageType.HELLO -> {
                val firmware = json.optString("firmware_version")
                // The glasses' version answer is the BES version's one source (processMentraLive2Version).
                Bridge.log("LIVE: Mentra Live 2 BES hello: protocol ${json.optInt("protocol_version")}, firmware $firmware")
            }
            "sr_hrt" -> {
                try {
                    val bodyObj = besBody(json)
                    if (bodyObj != null) {
                        handleHeartbeat(bodyObj.optInt("pt", -1), bodyObj.optInt("ready", 0), bodyObj.optInt("charg", -1))
                    }
                } catch (e: Exception) {
                    Log.e(TAG, "Error parsing sr_hrt response", e)
                }
            }
            MessageType.BATTERY -> {
                val percent = json.optInt("battery_percent", -1)
                Bridge.log("LIVE: 🔋 Mentra Live 2 battery: ${json.optInt("voltage_mv", 0)} mV, $percent%")
                if (percent != -1) updateBatteryStatus(percent, json.opt("charging").let { it == true || it == 1 })
            }
            "sr_batv" -> {
                // K900 battery voltage response
                try {
                    val bodyObj = besBody(json)
                    if (bodyObj != null) {
                        handleBatteryVoltage(bodyObj.optInt("vt", 0), bodyObj.optInt("pt", 0))
                    }
                } catch (e: Exception) {
                    Log.e(TAG, "Error parsing sr_batv response", e)
                }
            }
            "sr_getvol" -> handleSrGetvol(json)
            MessageType.VOLUME -> answerGlassesVolume(json.optInt("volume", -1), json.optInt("S", -1))
            "sr_vol", MessageType.SET_VOLUME -> handleSrVol(json)
            "sr_vad", MessageType.VOICE_ACTIVITY -> {
                try {
                    val bodyObj = optK900Body(json)
                    if (bodyObj != null) {
                        val on = bodyObj.optInt("on", -1)
                        if (on == 0 || on == 1) {
                            handleSpeakingStatus(on == 1)
                        }
                    }
                } catch (e: Exception) {
                    Log.e(TAG, "Error parsing sr_vad response", e)
                }
            }
            MessageType.SET_SWITCH -> {
                // Every switch by name: the phone follows voice activity and auto power-off.
                if (json.opt("voice_activity") is Boolean) handleVoiceActivityDetectionStatus(json.getBoolean("voice_activity"))
                if (json.opt("auto_power_off") is Boolean) {
                    Bridge.log("LIVE: 🔋 auto power-off is ${if (json.getBoolean("auto_power_off")) "on" else "off"}")
                }
            }
            "sr_swit" -> {
                try {
                    val bodyObj = optK900Body(json)
                    if (bodyObj != null) {
                        val type = bodyObj.optInt("type", -1)
                        val value = bodyObj.optInt("switch", -1)
                        // K900 replies carry result in "S"; 0 is RC_SUCCESS.
                        val resultCode = json.optInt("S", -1)
                        handleSwitchStatus(type, value, System.currentTimeMillis(), resultCode)
                    }
                } catch (e: Exception) {
                    Log.e(TAG, "Error parsing sr_swit response", e)
                }
            }
            MessageType.SET_MIC_TUNING, MessageType.MIC_TUNING -> sendMicTuningState(
                    MENTRA_LIVE_2_MIC_TUNING_FIELDS.filter { json.has(it.second) }
                            .associate { it.first to json.optInt(it.second, 0) },
                    json.optInt("generation", 0),
                    json.optInt("overridden", 0) != 0
            )
            "sr_mictun", "sr_micst" -> {
                try {
                    val bodyObj = optK900Body(json)
                    if (bodyObj != null) {
                        handleMicTuningState(bodyObj)
                    }
                } catch (e: Exception) {
                    Log.e(TAG, "Error parsing mic tuning state", e)
                }
            }
            MessageType.SET_WEAR_TUNING, MessageType.WEAR_TUNING ->
                    sendWearTuningState(json, json.optInt("interval_ms", 0), json.optInt("generation", 0), json.optInt("S", 0) == 0)
            "sr_weartun" -> {
                try {
                    val bodyObj = optK900Body(json)
                    if (bodyObj != null) {
                        handleWearTuningState(json, bodyObj)
                    }
                } catch (e: Exception) {
                    Log.e(TAG, "Error parsing wear tuning state", e)
                }
            }
            "sr_wrst", MessageType.WORN -> {
                try {
                    val bodyObj = optK900Body(json)
                    if (bodyObj != null) {
                        val extras = HashMap<String, Any>()
                        if (bodyObj.has("elapsed_ms")) extras["elapsedMs"] = bodyObj.optInt("elapsed_ms")
                        if (bodyObj.has("timeout_ms")) extras["timeoutMs"] = bodyObj.optInt("timeout_ms")
                        if (bodyObj.has("enabled")) extras["enabled"] = bodyObj.optInt("enabled") != 0
                        if (bodyObj.has("armed")) extras["armed"] = bodyObj.optInt("armed") != 0
                        if (bodyObj.has("inhibited")) extras["inhibited"] = bodyObj.optInt("inhibited") != 0
                        Bridge.sendWearState(bodyObj.optInt("on", 0) != 0, extras)
                    }
                } catch (e: Exception) {
                    Log.e(TAG, "Error parsing sr_wrst response", e)
                }
            }
            MessageType.MIC_LEVEL -> sendMicLevel(
                    json.optInt("rms", 0),
                    jsonFlagOn(json, "gate_open"),
                    jsonFlagOn(json, "speaker_elevated"),
                    json.optInt("generation", 0)
            )
            "sr_micrms" -> {
                try {
                    val bodyObj = optK900Body(json)
                    if (bodyObj != null) {
                        sendMicLevel(
                                bodyObj.optInt("rms", 0),
                                bodyObj.optInt("gate", 0) != 0,
                                bodyObj.optInt("sp", 0) != 0,
                                bodyObj.optInt("gen", 0)
                        )
                    }
                } catch (e: Exception) {
                    Log.e(TAG, "Error parsing sr_micrms response", e)
                }
            }
            "sr_shut", MessageType.SHUTTING_DOWN -> {
                Bridge.log("LIVE: K900 shutdown command received - glasses shutting down")
                // Notify the system that glasses are intentionally disconnected
                updateConnectionState(ConnTypes.DISCONNECTED)
                glassesReady = false
                glassesReadyReceived = false
                resetSecurePairingConfirmation()
                glassesSessionId = null
                streamControlVersion = 0
                readinessCompletedThisBleSession = false
            }
            "sr_adota" -> {
                // BES chip OTA progress — K900 path (serial busy during BES flash). Emit ota_status
                // only.
                try {
                    val bodyObj = besBody(json)
                    if (bodyObj != null) {
                        val type = bodyObj.optString("type", "")
                        val rawProgress = bodyObj.optInt("progress", 0)

                        // Round to nearest 5% for cleaner UI updates
                        var progress = ((rawProgress + 2) / 5) * 5
                        if (progress > 100) progress = 100

                        val mapping =
                            mapBesOtaProgress(
                                type,
                                rawProgress,
                                bodyObj.optString("message", "BES update failed"),
                            )
                        val besOtaStatus = mapping.status
                        val besOtaProgressVal = mapping.progress
                        val besOtaErrorMessage = mapping.errorMessage

                        if ("FINISHED" == besOtaStatus || "FAILED" == besOtaStatus) {
                            besOtaHeartbeatGuard.clear()
                        } else {
                            // Refresh before progress de-duplication: raw progress proves the BES
                            // transfer is active even when the rounded UI value is unchanged.
                            besOtaHeartbeatGuard.refresh(SystemClock.elapsedRealtime())
                        }
                        // Mentra Live 2: the phone burns the BES over GATT and that leg ends on
                        // the burn's own result, so the BES's report is not an update status.
                        if (isMentraLive2()) return

                        // Only send if nonterminal display progress changed to a new 5% increment.
                        if ("PROGRESS" == besOtaStatus && besOtaProgressVal == lastBesOtaProgress) {
                            return
                        }

                        Bridge.log(
                                "LIVE: 📱 BES OTA progress via sr_adota - type: " +
                                        type +
                                        ", raw: " +
                                        rawProgress +
                                        "%, rounded: " +
                                        progress +
                                        "%, display: " +
                                        besOtaProgressVal +
                                        "%"
                        )

                        if ("FINISHED" == besOtaStatus || "FAILED" == besOtaStatus) {
                            lastBesOtaProgress = -1 // Reset for next OTA
                        } else {
                            lastBesOtaProgress = besOtaProgressVal
                        }

                        val syntheticStatus = when (besOtaStatus) {
                            "FINISHED" -> "step_complete"
                            "FAILED" -> "failed"
                            else -> "in_progress"
                        }
                        val sid = if (cachedOtaSessionId != null) cachedOtaSessionId!! else ""
                        val totalSteps = if (cachedOtaTotalSteps > 0) cachedOtaTotalSteps else 1
                        val currentStep = if (cachedOtaCurrentStep > 0) cachedOtaCurrentStep else 1
                        val besOverallPercent =
                                computeBesOverallPercent(
                                        besOtaProgressVal,
                                        totalSteps,
                                        cachedOtaStepSequence
                                )
                        Bridge.sendOtaStatus(
                                sid,
                                totalSteps,
                                currentStep,
                                "bes",
                                "install",
                                besOtaProgressVal,
                                besOverallPercent,
                                syntheticStatus,
                                besOtaErrorMessage
                        )
                    }
                } catch (e: Exception) {
                    Log.e(TAG, "Error processing sr_adota BES OTA progress", e)
                }
            }
            MessageType.TOUCH -> handleTouchGesture(json.optInt("gesture", -1))
            "sr_tpevt" -> {
                // K900 touchpad event - convert to touch_event for frontend
                try {
                    val bodyObj = besBody(json)
                    if (bodyObj != null) {
                        handleTouchGesture(bodyObj.optInt("type", -1))
                    }
                } catch (e: Exception) {
                    Log.e(TAG, "Error parsing sr_tpevt", e)
                }
            }
            // The BES couldn't hand a phone message to the glasses' Android (off, or still booting).
            // The BES took the swipe volume setting; nothing on the phone follows it.
            "sr_fbvol" -> Log.d(TAG, "BES set the swipe volume: ${json.opt("B")}")
            MessageType.LOG -> Bridge.log("LIVE: BES log #${json.opt("packet_index") ?: "?"}: ${json.optString("body")}")
            "sr_log" -> Bridge.log("LIVE: BES log: ${json.opt("B")}")
            "sr_mdfail" -> besBody(json).let { Log.d(TAG, "BES couldn't deliver ${it?.optString("type")}: ${it?.optString("reason")}") }
            else -> {
                Log.d(TAG, "Unknown K900 command: " + command)

                // Check if this is a C-wrapped standard JSON message (not a true K900 command)
                // This happens when ASG Client sends standard JSON messages through
                // K900BluetoothManager
                // which automatically C-wraps them
                try {
                    // Try to parse the "C" field as JSON
                    val innerJson = JSONObject(command)

                    // If it has a "type" field or chunk envelope, it's a standard message that got
                    // C-wrapped
                    if (innerJson.has("type") || MessageChunker.isChunkedMessage(innerJson)) {
                        val messageType = innerJson.optString("type", "")
                        Log.d(
                                TAG,
                                "📦 Detected C-wrapped standard JSON message with type: " +
                                        messageType
                        )
                        Log.d(TAG, "🔓 Unwrapping and processing through standard message handler")

                        // Process through the standard message handler
                        processJsonMessage(innerJson)
                        return // Exit after processing
                    }
                } catch (e: JSONException) {
                    // Not valid JSON or doesn't have type field - treat as unknown K900 command
                    Log.d(
                            TAG,
                            "Command is not a C-wrapped JSON message, passing to data observable"
                    )
                }

                // Pass to data observable for custom processing
                // if (dataObservable != null) {
                // dataObservable.onNext(json);
                // }
            }
        }
    }

    /**
     * Map K900 sr_tpevt gesture type codes to gesture names. These match the gesture_name values
     * sent by ASG Client in touch_event messages.
     */
    private fun mapK900GestureType(type: Int): String? {
        when (type) {
            0 -> return "single_tap"
            1 -> return "double_tap"
            2 -> return "triple_tap"
            3 -> return "long_press"
            4 -> return "forward_swipe"
            5 -> return "backward_swipe"
            6 -> return "up_swipe"
            7 -> return "down_swipe"
            else -> return null
        }
    }

    /**
     * Send the coreToken to the ASG client for direct backend authentication. Retries a few times
     * with delay if token is empty (bridge may not have applied BluetoothSdkModule.update yet when
     * glasses_ready runs).
     */
    private fun sendCoreTokenToAsgClient() {
        Bridge.log("LIVE: Preparing to send coreToken to ASG client")

        val coreToken = getCoreToken()

        if (coreToken == null || coreToken.isEmpty()) {
            if (coreTokenRetryCount < CORE_TOKEN_MAX_RETRIES - 1) {
                coreTokenRetryCount++
                Log.d(
                        TAG,
                        "getCoreToken empty, retrying in " +
                                CORE_TOKEN_RETRY_DELAY_MS +
                                "ms (attempt " +
                                (coreTokenRetryCount + 1) +
                                "/" +
                                CORE_TOKEN_MAX_RETRIES +
                                ")"
                )
                handler.postDelayed(this::sendCoreTokenToAsgClient, CORE_TOKEN_RETRY_DELAY_MS)
                return
            }
            Log.e(
                    TAG,
                    "No coreToken available to send to ASG client after " +
                            CORE_TOKEN_MAX_RETRIES +
                            " attempts"
            )
            coreTokenRetryCount = 0
            return
        }

        coreTokenRetryCount = 0
        try {
            val tokenMsg = JSONObject()
            tokenMsg.put("type", "auth_token")
            tokenMsg.put("coreToken", coreToken)
            tokenMsg.put("timestamp", System.currentTimeMillis())

            Bridge.log("LIVE: Sending coreToken to ASG client")
            sendJson(tokenMsg)
        } catch (e: JSONException) {
            Log.e(TAG, "Error creating coreToken JSON message", e)
        }
    }

    /** Send stored user email to the ASG client for Sentry crash reporting */
    private fun sendStoredUserEmailToAsgClient() {
        val emailObj = DeviceStore.get("bluetooth", "auth_email")
        val storedEmail = if (emailObj is String) emailObj else ""

        if (storedEmail == null || storedEmail.isEmpty()) {
            Bridge.log("LIVE: No stored user email to send to ASG client")
            return
        }

        Bridge.log("LIVE: Sending stored user email to ASG client")
        sendUserEmailToGlasses(storedEmail)
    }

    /** Request battery status from the glasses */
    private fun requestBatteryStatus() {
        // JSONObject json = new JSONObject();
        // json.put("type", "request_battery_state");
        // sendDataToGlasses(json.toString());

        requestBatteryK900()
    }

    /**
     * Update battery status and notify listeners Matches iOS MentraLive.swift updateBatteryStatus
     * pattern
     */
    private fun updateBatteryStatus(level: Int, isCharging: Boolean) {
        // Keep the field in sync: percent-only messages (battery_status/sr_batv) re-pass
        // it as the last-known charging state, so a stale field would clobber the value
        // the sr_hrt PMU charg bit established.
        this.isCharging = isCharging

        // Update parent SGCManager fields
        DeviceStore.apply("glasses", "batteryLevel", level)
        DeviceStore.apply("glasses", "charging", isCharging)

        if (level >= 0) {
            Bridge.sendBatteryStatus(level, isCharging)
        }
    }

    private fun handleVoiceActivityDetectionStatus(enabled: Boolean) {
        Bridge.log("LIVE: Voice Activity Detection " + (if (enabled) "enabled" else "disabled"))
        Bridge.sendVoiceActivityDetectionStatus(enabled)
    }

    private fun handleSpeakingStatus(speaking: Boolean) {
        if (!isVoiceActivityDetectionEnabled()) {
            Bridge.log(
                    "LIVE: Ignoring speaking status because Voice Activity Detection is disabled"
            )
            return
        }
        Bridge.log("LIVE: Speaking status " + (if (speaking) "speaking" else "not speaking"))
        Bridge.sendSpeakingStatus(speaking)
    }

    private fun isVoiceActivityDetectionEnabled(): Boolean {
        val value = DeviceStore.get("bluetooth", "voice_activity_detection_enabled")
        return !(value is Boolean) || value
    }

    /**
     * Post-clamp tuning the glasses report as in force. Forwarded verbatim so
     * the screen can show the applied value next to the requested one.
     */
    private fun handleMicTuningState(body: JSONObject) {
        val state = MIC_TUNING_FIELDS.filter { body.has(it) }.associateWith { body.optInt(it, 0) }
        sendMicTuningState(state, body.optInt("gen", 0), body.optInt("ovr", 0) != 0)
    }

    private fun sendMicLevel(rms: Int, gateOpen: Boolean, speakerElevated: Boolean, generation: Int) {
        // Measured under a config we have already replaced.
        if (generation >= micTuningGeneration) Bridge.sendMicRms(rms, gateOpen, speakerElevated, generation)
    }

    private fun sendMicTuningState(fields: Map<String, Int>, generation: Int, overridden: Boolean) {
        val state = HashMap<String, Any>(fields)
        state["generation"] = generation
        state["overridden"] = overridden
        micTuningGeneration = generation
        Bridge.sendMicTuningState(state)
    }

    /**
     * What the wear poll loop is actually running. A rejected patch comes back
     * with the unchanged values and a non-zero result code, so the screen can
     * show that the request did not take.
     */
    private fun handleWearTuningState(json: JSONObject, body: JSONObject) =
            // K900 replies carry the result code in "S"; 0 is RC_SUCCESS.
            sendWearTuningState(body, body.optInt("interval", 0), body.optInt("gen", 0), json.optInt("S", 0) == 0)

    private fun sendWearTuningState(body: JSONObject, interval: Int, generation: Int, accepted: Boolean) {
        val state = HashMap<String, Any>()
        state["enabled"] = body.optInt("enabled", 0) != 0
        state["interval"] = interval
        state["count"] = body.optInt("count", 0)
        state["majority"] = body.optInt("majority", 0)
        state["generation"] = generation
        state["accepted"] = accepted
        Bridge.sendWearTuningState(state)
    }

    private fun handleSwitchStatus(
            switchType: Int,
            switchValue: Int,
            timestamp: Long,
            resultCode: Int = -1
    ) {
        Bridge.sendSwitchStatus(switchType, switchValue, timestamp)
        if (switchType == AUTO_POWER_OFF_SWITCH_TYPE) {
            val ok = resultCode == 0
            Bridge.log(
                    "LIVE: 🔋 auto power-off sr_swit reply type=$switchType switch=$switchValue" +
                            " result=$resultCode ok=$ok"
            )
        }
        if (switchType == VOICE_ACTIVITY_DETECTION_SWITCH_TYPE &&
                        (switchValue == 0 || switchValue == 1)
        ) {
            handleVoiceActivityDetectionStatus(switchValue == 1)
        }
    }

    /**
     * Update WiFi status and notify listeners Matches iOS MentraLive.swift updateWifiStatus pattern
     */
    private fun updateWifiStatus(
            connected: Boolean,
            ssid: String,
            localIp: String,
            error: String? = null
    ) {
        Bridge.log("LIVE: 🌐 Updating WiFi status - connected: " + connected + ", SSID: " + ssid)

        // Update parent SGCManager fields
        DeviceStore.apply("glasses", "wifiConnected", connected)
        DeviceStore.apply("glasses", "wifiSsid", ssid)
        DeviceStore.apply("glasses", "wifiLocalIp", localIp)

        // Send event to bridge for cloud communication
        Bridge.sendWifiStatusChange(connected, ssid, localIp, error)
    }

    /**
     * Update hotspot status and notify listeners Matches iOS MentraLive.swift updateHotspotStatus
     * pattern
     */
    private fun updateHotspotStatus(
            enabled: Boolean,
            ssid: String,
            password: String,
            gatewayIp: String
    ) {
        Bridge.log("LIVE: 🔥 Updating hotspot status - enabled: " + enabled + ", SSID: " + ssid)

        // Update parent SGCManager fields
        DeviceStore.apply("glasses", "hotspotEnabled", enabled)
        DeviceStore.apply("glasses", "hotspotSsid", ssid)
        DeviceStore.apply("glasses", "hotspotPassword", password)
        DeviceStore.apply("glasses", "hotspotGatewayIp", gatewayIp)

        // Send hotspot status change event (matches iOS emitHotspotStatusChange)
        Bridge.sendHotspotStatusChange(enabled, ssid, password, gatewayIp)
    }

    /** Handle hotspot error and notify React Native */
    private fun handleHotspotError(errorMessage: String, timestamp: Long) {
        Bridge.log("LIVE: 🔥 ❌ Hotspot error: " + errorMessage)

        // Send hotspot error event to React Native
        Bridge.sendHotspotError(errorMessage, timestamp)
    }

    /** Send battery status to connected phone via BLE */
    private fun sendBatteryStatusOverBle(level: Int, charging: Boolean) {
        if (isConnected && bluetoothGatt != null) {
            try {
                val batteryStatus = JSONObject()
                batteryStatus.put("type", "battery_status")
                batteryStatus.put("level", level)
                batteryStatus.put("charging", charging)
                batteryStatus.put("timestamp", System.currentTimeMillis())

                // Convert to string and send via BLE
                val jsonString = batteryStatus.toString()
                Bridge.log(
                        "LIVE: 🔋 Sending battery status via BLE: " +
                                level +
                                "% " +
                                (if (charging) "(charging)" else "(not charging)")
                )
                sendDataToGlasses(jsonString, false)
            } catch (e: JSONException) {
                Log.e(TAG, "Error creating battery status JSON", e)
            }
        } else {
            Bridge.log("LIVE: Cannot send battery status - not connected to BLE device")
        }
    }

    /** Request WiFi status from the glasses */
    private fun requestWifiStatus() {
        try {
            val json = JSONObject()
            json.put("type", "request_wifi_status")
            if (isMentraLive2()) {
                sendMessage(Nodes.ASG, MessageType.REPORT_WIFI, json.put("type", MessageType.REPORT_WIFI))
                return
            }
            sendJson(json, true)
        } catch (e: JSONException) {
            Log.e(TAG, "Error creating WiFi status request", e)
        }
    }

    /**
     * Request WiFi scan from the glasses This will ask the glasses to scan for available networks
     */
    override fun requestWifiScan(scanId: String?) {
        try {
            val json = JSONObject()
            json.put("type", "request_wifi_scan")
            if (!scanId.isNullOrEmpty()) {
                json.put("scanId", scanId)
            }
            sendJson(json, true)
            Bridge.log("LIVE: Sending WiFi scan request to glasses")
        } catch (e: JSONException) {
            Log.e(TAG, "Error creating WiFi scan request", e)
        }
    }

    /**
     * The 16-character relay file names keep only 15 characters of the report id, so two reports
     * can share them. The phone routes a received file to the report registered under its name;
     * refuse a second report until the owner's Cloud POST is confirmed or its ownership expires.
     */
    private fun reserveIncidentRelays(vararg relays: BleIncidentLogRelay) {
        synchronized(bleIncidentLogRelays) {
            val now = SystemClock.elapsedRealtime()
            for (relay in relays) {
                val owner = bleIncidentLogRelays[relay.fileBaseKey] ?: continue
                if (owner.incidentId != relay.incidentId &&
                        now - owner.reservedAtMs < INCIDENT_RELAY_OWNERSHIP_MS) {
                    throw BluetoothSdkException(
                            "incident_relay_busy",
                            "BLE relay ${relay.fileBaseKey} is still owned by report ${owner.incidentId}.",
                    )
                }
            }
            for (relay in relays) {
                bleIncidentLogRelays[relay.fileBaseKey] = relay
            }
        }
    }

    override fun sendIncidentId(incidentId: String, apiBaseUrl: String?) {
        if (!isConnected || bluetoothGatt == null || txCharacteristic == null) {
            throw BluetoothSdkException(
                "glasses_not_connected", "Cannot request incident logs because the glasses BLE link is not ready.",
            )
        }
        // The JS token sync may happen after glasses_ready. Use only its current native store value.
        val coreToken = DeviceStore.get("bluetooth", "core_token") as? String
        if (coreToken.isNullOrBlank()) {
            throw BluetoothSdkException("core_token_unavailable", "Cannot request incident logs without the current Core access token.")
        }
        // Logs only ever go to the signed-in Core: there is no default to fall back to.
        val base = apiBaseUrl?.trim().orEmpty()
        if (base.isEmpty()) {
            throw BluetoothSdkException("core_url_unavailable", "Cannot request incident logs without the signed-in Core's URL.")
        }
        val sessionGeneration = bleSessionGeneration.get()
        try {
            val bKey = IncidentLogBleRelayNaming.bleFileBaseName(incidentId, 'B')
            val lKey = IncidentLogBleRelayNaming.bleFileBaseName(incidentId, 'L')
            val tokenOwner = coreTokenOwner(coreToken)
            val bRelay = BleIncidentLogRelay(bKey, incidentId, base, BleIncidentLogKind.FIRMWARE, tokenOwner)
            val lRelay = BleIncidentLogRelay(lKey, incidentId, base, BleIncidentLogKind.LOGCAT, tokenOwner)
            reserveIncidentRelays(bRelay, lRelay)

            val auth = JSONObject()
            auth.put("type", "auth_token")
            auth.put("coreToken", coreToken)
            auth.put("timestamp", System.currentTimeMillis())
            val json = JSONObject()
            json.put("type", "upload_incident_logs")
            json.put("incidentId", incidentId)
            // Wake ASG with its current token before the upload command enters the same FIFO.
            if (!sendJson(auth, true, true, sessionGeneration) ||
                    sessionGeneration != bleSessionGeneration.get() ||
                    !isConnected || bluetoothGatt == null || txCharacteristic == null ||
                    !sendJson(json, true, true, sessionGeneration) || sessionGeneration != bleSessionGeneration.get()) {
                bleIncidentLogRelays.remove(bKey, bRelay)
                bleIncidentLogRelays.remove(lKey, lRelay)
                throw BluetoothSdkException("incident_dispatch_failed", "Could not queue the glasses incident-log request.")
            }
            Bridge.log(
                    "LIVE: Queued incidentId to glasses for log upload: " +
                            incidentId +
                            " (BLE relay keys " +
                            bKey +
                            ", " +
                            lKey +
                            ")"
            )
        } catch (e: JSONException) {
            throw BluetoothSdkException("incident_dispatch_failed", "Could not create the glasses incident-log request.", e)
        }
    }

    override fun sendBesCrashReported(incidentKey: String, reportId: String) {
        if (!isConnected || bluetoothGatt == null || txCharacteristic == null) {
            throw BluetoothSdkException(
                "glasses_not_connected", "Cannot report the BES crash because the glasses BLE link is not ready.",
            )
        }
        val sessionGeneration = bleSessionGeneration.get()
        try {
            val json = JSONObject()
            json.put("type", "bes_crash_reported")
            json.put("incidentKey", incidentKey)
            json.put("reportId", reportId)
            if (!sendJson(json, true, true, sessionGeneration) || sessionGeneration != bleSessionGeneration.get()) {
                throw BluetoothSdkException("bes_crash_dispatch_failed", "Could not queue bes_crash_reported to the glasses.")
            }
            Bridge.log("LIVE: Queued bes_crash_reported incidentKey=$incidentKey reportId=$reportId")
        } catch (e: JSONException) {
            throw BluetoothSdkException("bes_crash_dispatch_failed", "Could not create bes_crash_reported.", e)
        }
    }

    /** Query gallery status from the glasses */
    override fun queryGalleryStatus() {
        try {
            val json = JSONObject()
            json.put("type", "query_gallery_status")
            sendJson(json, true)
            Bridge.log("LIVE: 📸 Sending gallery status query to glasses")
        } catch (e: JSONException) {
            Log.e(TAG, "📸 Error creating gallery status query", e)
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
    fun sendOtaStart(otaVersionUrl: String? = null) {
        if (noMentraLive2Message("ota_start")) return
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

    fun sendOtaQueryStatus() {
        if (noMentraLive2Message("ota_query_status")) return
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

    /**
     * Request version info from glasses. Glasses will respond with version_info message containing
     * build number, firmware version, etc.
     */
    override fun requestVersionInfo() {
        requestVersionInfo(null)
    }

    fun requestVersionInfo(requestId: String?) {
        try {
            val json = JSONObject()
            json.put("type", "request_version")
            requestId?.let { json.put("request_id", it) }
            if (isMentraLive2()) {
                requestMessage(Nodes.ASG, MessageType.VERSION, JSONObject()) { answer ->
                    emitMentraLive2VersionAnswer(answer, requestId)
                }
                return
            }
            // Wake ASG so the version request and its response can finish after idle.
            sendJson(json, true)
            Bridge.log("LIVE: 📱 Requesting version info from glasses")
        } catch (e: JSONException) {
            Log.e(TAG, "📱 Error creating request_version command", e)
        }
    }

    fun sendTouchGestureDefaultBehaviorEnabled(requestId: String, gesture: TouchGesture, enabled: Boolean) {
        val sessionGeneration = bleSessionGeneration.get()
        if (!isConnected) throw BluetoothSdkException("not_connected", "Mentra Live glasses are not connected.")
        val body = JSONObject().put("request_id", requestId).put("gesture", gesture.wireName).put("enabled", enabled)
        if (isMentraLive2()) {
            requestMessage(Nodes.BES, MessageType.TOUCH_GESTURE_DEFAULT, body) { answer ->
                emitSettingsAnswer(MessageType.TOUCH_GESTURE_DEFAULT, body, answer)
            }
            return
        }
        val command = JSONObject().put("C", "cs_tpdef").put("V", 1).put("B", body.toString())
        val packet = K900ProtocolUtils.packDataToK900(
            command.toString().toByteArray(StandardCharsets.UTF_8),
            K900ProtocolUtils.CMD_TYPE_STRING,
            k900LengthEndian(),
        ) ?: throw BluetoothSdkException("command_send_failed", "Could not encode the touch gesture setting.")
        queueData(packet, sessionGeneration = sessionGeneration)
    }

    fun sendGalleryServerEnabled(requestId: String, enabled: Boolean) {
        val json = JSONObject()
            .put("type", "set_gallery_server_enabled")
            .put("request_id", requestId)
            .put("enabled", enabled)
        sendJson(json, true)
    }

    override fun sendGalleryMode() {
        val active = DeviceStore.get("bluetooth", "gallery_mode") as Boolean
        sendGalleryMode(null, active)
    }

    fun sendGalleryMode(requestId: String?, active: Boolean) {
        Bridge.log("LIVE: 📸 Sending gallery mode active to glasses: " + active)
        try {
            val json = JSONObject()
            json.put("type", "save_in_gallery_mode")
            if (requestId != null && !requestId.isEmpty()) {
                json.put("request_id", requestId)
            }
            json.put("active", active)
            json.put("timestamp", System.currentTimeMillis())
            sendJson(json, true)
            Bridge.log("LIVE: 📸 ✅ Gallery mode command sent successfully")
        } catch (e: JSONException) {
            Log.e(TAG, "📸 💥 Error creating gallery mode JSON", e)
        }
    }

    /** Send heartbeat ping to glasses and handle periodic battery requests */
    private fun sendHeartbeat() {
        if (!glassesReady || connectionState != ConnTypes.CONNECTED) {
            Bridge.log("LIVE: Skipping heartbeat - glasses not ready or not connected")
            return
        }
        if (besOtaHeartbeatGuard.shouldSuppress(SystemClock.elapsedRealtime())) {
            Bridge.log("LIVE: Skipping heartbeat while BES OTA owns the UART")
            return
        }

        try {
            // Send ping message (no ACK needed for heartbeats)
            val pingMsg = JSONObject()
            pingMsg.put("type", "ping")
            sendJsonWithoutAck(pingMsg)

            // Send custom audio TX command
            // sendEnableCustomAudioTxMessage(shouldUseGlassesMic);

            // Increment heartbeat counter
            heartbeatCounter++
            Bridge.log("LIVE: 💓 Heartbeat #" + heartbeatCounter + " sent")

            // Request battery status every N heartbeats
            if (heartbeatCounter % BATTERY_REQUEST_EVERY_N_HEARTBEATS == 0) {
                Bridge.log(
                        "LIVE: 🔋 Requesting battery status (heartbeat #" + heartbeatCounter + ")"
                )
                requestBatteryStatus()
            }
        } catch (e: JSONException) {
            Log.e(TAG, "Error creating heartbeat message", e)
        }
    }

    /** Start the heartbeat mechanism */
    private fun startHeartbeat() {
        // Mentra Live 2 has no heartbeat: the BES pushes its battery.
        if (isMentraLive2()) return
        // Bridge.log("LIVE: 💓 Starting heartbeat mechanism");
        heartbeatCounter = 0
        heartbeatHandler.removeCallbacks(heartbeatRunnable!!) // Remove any existing callbacks
        heartbeatHandler.postDelayed(heartbeatRunnable!!, HEARTBEAT_INTERVAL_MS.toLong())

        // Also start test messages for ACK verification
        // startTestMessages();
    }

    /** Stop the heartbeat mechanism */
    private fun stopHeartbeat() {
        Bridge.log("LIVE: 💓 Stopping heartbeat mechanism")
        heartbeatHandler.removeCallbacks(heartbeatRunnable!!)
        heartbeatCounter = 0

        // Also stop test messages
        // stopTestMessages();
    }

    private fun startSignalStrengthPolling() {
        Bridge.log("LIVE: 📶 Starting RSSI polling")
        rssiReadHandler.removeCallbacks(rssiReadRunnable!!)
        requestSignalStrength()
        rssiReadHandler.postDelayed(rssiReadRunnable!!, RSSI_READ_INTERVAL_MS)
    }

    private fun stopSignalStrengthPolling() {
        Bridge.log("LIVE: 📶 Stopping RSSI polling")
        rssiReadHandler.removeCallbacks(rssiReadRunnable!!)
        rssiReadInProgress = false
    }

    private fun requestSignalStrength() {
        if (!isConnected || bluetoothGatt == null) {
            return
        }

        if (!hasPermissions()) {
            Bridge.log("LIVE: 📶 Cannot read RSSI - missing Bluetooth permission")
            return
        }

        if (rssiReadInProgress) {
            Bridge.log("LIVE: 📶 Skipping RSSI read - previous read still pending")
            return
        }

        // A read would hold the GATT client the BES update channel is writing through.
        if (besUpdateChannel != null) {
            return
        }

        // Not through the GATT queue: Android doesn't serialize RSSI reads with writes, so a
        // lost RSSI callback stalls only RSSI polling.
        val started = bluetoothGatt!!.readRemoteRssi()
        rssiReadInProgress = started
        if (!started) {
            Bridge.log("LIVE: 📶 RSSI read did not start")
        }
    }

    private fun updateSignalStrength(rssi: Int) {
        val now = System.currentTimeMillis()
        DeviceStore.apply("glasses", "signalStrength", rssi)
        DeviceStore.apply("glasses", "signalStrengthUpdatedAt", now)
        GlassesLinkDiagnostics.recordRssi(rssi, now)
        Bridge.log("LIVE: 📶 RSSI: " + rssi + " dBm")
    }

    /** Start the micbeat mechanism - periodically enable custom audio TX */
    private fun startMicBeat() {
        // A resumed custom-audio stream starts a new sequence domain.
        DeviceManager.getInstance().resetMicSequenceBaseline()
        micOnCount++
        Bridge.log("LIVE: 🎤 Mic ON/OFF count: " + micOnCount + " on, " + micOffCount + " off")
        micBeatCount = 0

        // Initialize custom audio TX immediately
        sendEnableCustomAudioTxMessage(shouldUseGlassesMic)

        micBeatRunnable =
                object : Runnable {
                    override fun run() {
                        Bridge.log("LIVE: 🎤 Sending micbeat - enabling custom audio TX")

                        sendEnableCustomAudioTxMessage(true)
                        micBeatCount++

                        // Schedule next micbeat
                        micBeatHandler.postDelayed(this, MICBEAT_INTERVAL_MS)
                    }
                }

        micBeatHandler.removeCallbacks(micBeatRunnable!!) // Remove any existing callbacks
        micBeatHandler.postDelayed(micBeatRunnable!!, MICBEAT_INTERVAL_MS)
    }

    /** Stop the micbeat mechanism */
    private fun stopMicBeat() {
        micOffCount++
        Bridge.log("LIVE: 🎤 Mic ON/OFF count: " + micOnCount + " on, " + micOffCount + " off")
        sendEnableCustomAudioTxMessage(false)
        if (micBeatRunnable != null) {
            micBeatHandler.removeCallbacks(micBeatRunnable!!)
        }
        micBeatCount = 0
    }

    /** Send a periodic test message to verify ACK system */
    private fun sendTestMessage() {
        if (!GlassesTransport.shared.reachable()) {
            Bridge.log("LIVE: Skipping test message - the glasses aren't reachable")
            return
        }

        try {
            testMessageCounter++
            val testMsg = JSONObject()
            testMsg.put("type", "test_message")
            testMsg.put("counter", testMessageCounter)
            testMsg.put("timestamp", System.currentTimeMillis())
            testMsg.put("message", "ACK test message #" + testMessageCounter)
            testMsg.put("deviceId", deviceId) // Include device ID for debugging

            Bridge.log(
                    "LIVE: 🧪 Sending test message #" + testMessageCounter + " for ACK verification"
            )
            sendJson(testMsg, true) // This will include esoteric mId and ACK tracking
        } catch (e: JSONException) {
            Log.e(TAG, "Error creating test message", e)
        }
    }

    /** Start the periodic test message system */
    private fun startTestMessages() {
        Bridge.log(
                "LIVE: 🧪 Starting periodic test message system (every " +
                        TEST_MESSAGE_INTERVAL_MS +
                        "ms)"
        )
        testMessageCounter = 0
        if (testMessageRunnable != null) {
            testMessageHandler.removeCallbacks(
                    testMessageRunnable!!
            ) // Remove any existing callbacks
            testMessageHandler.postDelayed(testMessageRunnable!!, TEST_MESSAGE_INTERVAL_MS.toLong())
        }
    }

    /** Stop the periodic test message system */
    private fun stopTestMessages() {
        Bridge.log("LIVE: 🧪 Stopping periodic test message system")
        if (testMessageRunnable != null) {
            testMessageHandler.removeCallbacks(testMessageRunnable!!)
        }
        testMessageCounter = 0
    }

    /** Dump all thread states for debugging BLE failures */
    private fun dumpThreadStates() {
        Log.e(TAG, "📸 THREAD STATE DUMP - START")
        try {
            val allThreads = Thread.getAllStackTraces()
            for ((thread, stack) in allThreads) {
                Log.e(
                        TAG,
                        "📌 Thread: " +
                                thread.name +
                                " (ID: " +
                                thread.id +
                                ", State: " +
                                thread.state +
                                ", Priority: " +
                                thread.priority +
                                ")"
                )

                // Only print first 5 stack frames to avoid log spam
                for (i in 0 until Math.min(5, stack.size)) {
                    Log.e(TAG, "    at " + stack[i].toString())
                }
                if (stack.size > 5) {
                    Log.e(TAG, "    ... " + (stack.size - 5) + " more frames")
                }
            }
        } catch (e: Exception) {
            Log.e(TAG, "Error dumping thread states", e)
        }
        Log.e(TAG, "📸 THREAD STATE DUMP - END")
    }

    /** Check if we have the necessary permissions */
    private fun hasPermissions(): Boolean {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            return ActivityCompat.checkSelfPermission(
                    context!!,
                    Manifest.permission.BLUETOOTH_CONNECT
            ) == PackageManager.PERMISSION_GRANTED
        } else {
            return ActivityCompat.checkSelfPermission(context!!, Manifest.permission.BLUETOOTH) ==
                    PackageManager.PERMISSION_GRANTED
        }
    }

    // Helper method for permission checking when needed in different contexts
    private fun checkPermission(): Boolean {
        return hasPermissions()
    }

    // SmartGlassesCommunicator interface implementation

    override fun findCompatibleDevices() {
        if (postGattLifecycle { findCompatibleDevices() }) return
        connectionRequestEpoch++
        Bridge.log("LIVE: Finding compatible Mentra Live glasses")

        // A fresh user scan owns the radio. Invalidate delayed reconnect callbacks
        // and replace any active fast reconnect scan with discovery mode.
        reconnectGeneration++
        if (isScanning) {
            stopScan()
        }
        manualDiscoveryActive = true
        // Discovery-only: isReconnecting false, so a leftover savedDeviceName is no connect target.
        isReconnecting = false

        if (bluetoothAdapter == null) {
            Log.e(TAG, "Bluetooth not available")
            return
        }

        if (!bluetoothAdapter!!.isEnabled()) {
            Log.e(TAG, "Bluetooth is not enabled")
            return
        }

        // Stale Classic ACL keeps Mentra Live from advertising — drop A2DP/HFP (keep bond)
        // so a pairing/discovery scan can see the unit again. Keep the active session's
        // audio; tear down other bonded Lives so a second unit can advertise.
        releaseStaleClassicForDiscovery()

        // Start scanning for BLE devices
        startScan()
        handler.post { emitConnectedPendingDeviceForPairingScan() }
    }

    private fun releaseStaleClassicForDiscovery() {
        val adapter = bluetoothAdapter ?: return
        val bonded =
                try {
                    adapter.bondedDevices?.toList().orEmpty()
                } catch (e: Exception) {
                    Bridge.log("LIVE: Classic: discovery release — cannot list bonded: " + e.message)
                    return
                }
        val mentraBonded =
                bonded.filter { isMentraLiveBluetoothName(safeDeviceName(it)) }
        if (mentraBonded.isEmpty()) {
            return
        }
        val currentAddress = connectedDevice?.address
        for (device in mentraBonded) {
            if (currentAddress != null && device.address.equals(currentAddress, ignoreCase = true)) {
                continue
            }
            Bridge.log(
                    "LIVE: Classic: releasing stale A2DP/HFP before discovery for " +
                            safeDeviceName(device) +
                            " (" +
                            device.address +
                            ")"
            )
            disconnectClassicProfiles(device)
        }
    }

    override fun connectById(id: String) {
        if (postGattLifecycle { connectById(id) }) return
        if (!isExplicitPairingAttempt()) {
            // An automatic connect names the saved glasses; a record for other glasses ends.
            MentraLivePairingStateStore.update("connect_by_id") { it.bindDevice(id) }
        }
        if (automaticConnectBlocked()) {
            Bridge.log(
                    "LIVE: connectById deferred — pairing state ${MentraLivePairingStateStore.describe()}"
            )
            savedDeviceName = id
            armPairingPauseTimer()
            startPairingWatchScan()
            return
        }
        reconnectGeneration++
        manualDiscoveryActive = false
        if (isScanning) {
            stopScan()
        }
        isReconnecting = false
        Bridge.log("LIVE: Connecting to Mentra Live glasses by ID: " + id)
        savedDeviceName = id
        // A pending connect to other glasses is not this target's attempt: drop it.
        val pendingAddress = bluetoothGatt?.device?.address
        if (isConnecting && !isConnected && pendingAddress != null && pendingAddress != reconnectScanAddress()) {
            Bridge.log("LIVE: Dropping the pending connect to $pendingAddress for $id")
            isConnecting = false
            connectionTimeoutRunnable?.let { connectionTimeoutHandler.removeCallbacks(it) }
            connectionTimeoutRunnable = null
            closeGattQuietly(true)
        }
        connectToSmartGlasses()
    }

    /**
     * True while Android is showing (or about to show) the system pairing dialog for
     * CTKD Classic bonding. Calling [removeBond] / tearing down the SGC here aborts that
     * dialog and forces a full re-pair.
     */
    fun isCtkdBondingInProgress(): Boolean {
        val device = connectedDevice ?: return false
        return device.bondState == BluetoothDevice.BOND_BONDING
    }

    /**
     * Set by [DeviceManager.forget] before [forget]: the glasses keep former owners' keys
     * (`pairing_info.former_owner_keys`), so Unpair leaves this phone's bond for a later reclaim.
     */
    var keepBondsOnForget = false

    override fun forget() {
        if (postGattLifecycle { forget() }) return
        Bridge.log("LIVE: Forgetting Mentra Live glasses")
        GlassesTransport.shared.peer(null)

        // Clear saved device name so a leftover name can't bypass the pairing-mode
        // discovery filter for this unit on a subsequent rescan (parity with iOS forget()).
        savedDeviceName = ""

        // Reset reconnection state
        isReconnecting = false
        manualDiscoveryActive = false

        val ctx = context ?: Bridge.getContext()
        val bondedAddress = connectedDevice?.address
        if (isScanning) {
            stopScan()
            emitStopScanEvent()
        }
        // Tell glasses to drop Mentra owner before tearing the link. removeBond
        // alone leaves glasses NV owned, so the next pair hits OWNER_ONLY.
        try {
            val unpair = JSONObject()
            unpair.put("type", "unpair")
            if (isMentraLive2()) sendMessage(Nodes.BES, MessageType.UNPAIR, unpair.put("type", MessageType.UNPAIR))
            else sendJsonWithoutAck(unpair, true)
        } catch (e: JSONException) {
            Log.e(TAG, "Error creating unpair command", e)
        }
        // Give the unpair write a beat to leave GATT before destroy() cancels the queue.
        unpairFlushRunnable?.let { handler.removeCallbacks(it) }
        unpairFlushPending = true
        val flush =
                Runnable {
                    unpairFlushPending = false
                    unpairFlushRunnable = null
                    // Drop GATT first. removeBond while the BLE link is still encrypted often
                    // returns true on Samsung but the OS Bluetooth UI keeps the dual-mode pair.
                    disconnect()
                    unbondBondedMentraLiveDevices(ctx, bondedAddress, !keepBondsOnForget)
                }
        unpairFlushRunnable = flush
        handler.postDelayed(flush, UNPAIR_FLUSH_MS)
    }

    override fun disconnect() {
        if (postGattLifecycle { disconnect() }) return
        if (unpairFlushPending) {
            Bridge.log("LIVE: disconnect deferred — waiting for unpair write")
            return
        }
        Bridge.log("LIVE: Disconnecting from Mentra Live glasses")
        destroy()
    }

    override fun exit() {
        Bridge.log("LIVE: [STUB]")
    }

    override fun setSilentMode(enabled: Boolean) {}

    override fun getBatteryStatus() {}

    override fun setHeadUpAngle(angle: Int) {}

    override fun setDashboardPosition(height: Int, depth: Int) {}

    override fun showDashboard() {}

    override fun ping() {
        Bridge.log("LIVE: ping()")
        keepAwake()
    }

    override fun dbg1() {}
    override fun dbg2() {}

    override fun displayBitmap(
            base64ImageData: String,
            x: Int?,
            y: Int?,
            width: Int?,
            height: Int?
    ): Boolean {
        return false
    }

    private fun selectedConnectionAddress(): String? = SelectedDeviceAddress.resolve(
        savedDeviceName,
        DeviceStore.get("bluetooth", "pending_device_name") as? String,
        DeviceStore.get("bluetooth", "pending_device_address") as? String,
        DeviceStore.get("bluetooth", "device_name") as? String,
        DeviceStore.get("bluetooth", "device_address") as? String,
    )

    /**
     * Connect glasses, app start and Bluetooth back on all come here, and take the same path as
     * an automatic reconnect: [handleReconnection]. When an attempt is already pending, this joins
     * it rather than starting over, so pressing Connect (or Cancel, then Connect) does nothing the
     * connecting state was not already doing.
     */
    fun connectToSmartGlasses() {
        if (postGattLifecycle { connectToSmartGlasses() }) return
        if (automaticConnectBlocked()) {
            Bridge.log(
                    "LIVE: connectToSmartGlasses blocked — pairing state ${MentraLivePairingStateStore.describe()}"
            )
            return
        }
        Bridge.log("LIVE: Connecting to Mentra Live glasses")
        if (isConnected) {
            Bridge.log("LIVE: #@32 Already connected to Mentra Live glasses")
            updateConnectionState(ConnTypes.CONNECTED)
            return
        }
        if (bluetoothAdapter?.isEnabled != true) {
            Bridge.log("LIVE: Bluetooth is not available or not enabled")
            updateConnectionState(ConnTypes.DISCONNECTED)
            return
        }
        handleReconnection()
    }

    private fun findBondedDeviceByName(name: String): BluetoothDevice? {
        if (name.isEmpty() || bluetoothAdapter == null) {
            return null
        }
        return try {
            bluetoothAdapter!!.bondedDevices?.firstOrNull { safeDeviceName(it) == name }
        } catch (e: SecurityException) {
            Bridge.log("LIVE: Unable to read bonded devices: " + e.message)
            null
        } catch (e: Exception) {
            Bridge.log("LIVE: Error reading bonded devices: " + e.message)
            null
        }
    }

    override fun setMicEnabled(enabled: Boolean) {
        Bridge.log("LIVE: 🎤 Microphone state change requested: " + enabled)

        // Update the microphone state tracker
        isMicrophoneEnabled = enabled

        DeviceStore.apply("glasses", "micEnabled", enabled)

        // Update the shouldUseGlassesMic flag to reflect the current state
        this.shouldUseGlassesMic = enabled

        // Update the intent state for the suspend/resume state machine
        micIntentEnabled = enabled

        if (enabled) {
            // User wants mic ON
            // Check if we should suspend due to phone audio (only if BLOCK_AUDIO_DUPLEX is enabled)
            if (BLOCK_AUDIO_DUPLEX && phoneAudioMonitor != null && phoneAudioMonitor!!.isPlaying()
            ) {
                // Phone is currently playing audio - don't start mic yet, mark as suspended
                micSuspendedForAudio = true
                Bridge.log(
                        "LIVE: 🎤 Mic requested but phone audio is playing - suspending until audio stops"
                )
            } else {
                // Safe to start mic
                micSuspendedForAudio = false
                Bridge.log("LIVE: 🎤 Microphone enabled, starting audio input handling")
                startMicBeat()
            }
        } else {
            // User wants mic OFF - clear suspended state and stop
            micSuspendedForAudio = false
            Bridge.log("LIVE: 🎤 Microphone disabled, stopping audio input handling")
            stopMicBeat()
        }
    }

    /**
     * Handle phone audio playback state changes Called by PhoneAudioMonitor when phone starts/stops
     * playing audio
     *
     * State machine logic:
     * - When phone starts playing audio: suspend LC3 mic if it was running
     * - When phone stops playing audio: resume LC3 mic if it was suspended
     */
    private fun handlePhoneAudioStateChanged(isPlaying: Boolean) {
        Bridge.log(
                "LIVE: 🎵 Phone audio state changed: " + (if (isPlaying) "PLAYING" else "STOPPED")
        )

        if (isPlaying) {
            // Phone started playing audio - suspend mic if it was running
            if (micIntentEnabled && !micSuspendedForAudio) {
                Bridge.log(
                        "LIVE: 🎤 Phone audio started - suspending LC3 mic to avoid MCU overload"
                )
                stopMicBeat()
                micSuspendedForAudio = true
            }
        } else {
            // Phone stopped playing audio - resume mic if it was suspended
            if (micIntentEnabled && micSuspendedForAudio) {
                Bridge.log("LIVE: 🎤 Phone audio stopped - resuming LC3 mic")
                micSuspendedForAudio = false
                startMicBeat()
            }
        }
    }

    override fun uploadPhoto(request: PhotoRequest) = sendTakePhoto(request, localFile = false, deferred = false)

    /**
     * A photo kept on the phone. On glasses with deferred photos ([deferred]) the glasses keep it
     * and send only its preview, then the full photo on [fetchPhoto]; on older glasses it comes
     * whole now, as a file.
     */
    fun capturePhoto(request: PhotoRequest, deferred: Boolean) = sendTakePhoto(request, localFile = !deferred, deferred)

    /** Ask the glasses for a deferred photo's full size, or ([preview]) its preview again. */
    fun fetchPhoto(request: PhotoRequest, preview: Boolean) {
        val json = JSONObject()
        json.put("type", "fetch_photo")
        json.put("requestId", request.requestId)
        json.put("size", request.size.value)
        json.put("compress", request.compress.value)
        if (preview) json.put("preview", true)
        sendJson(json, true)
    }

    private fun sendTakePhoto(request: PhotoRequest, localFile: Boolean, deferred: Boolean) {
        val requestId = request.requestId
        val size = request.size.value
        val mode = request.mode.value
        // A local photo has no upload target, but the glasses expect one: without it they
        // route a save-to-gallery request to their gallery and transfer nothing, and reject
        // a thumbnail request. So it names a stand-in, which the BLE transfer method never
        // contacts.
        val webhookUrl = if (localFile) LOCAL_PHOTO_TARGET else request.webhookUrl
        val transferMethod = if (localFile) "ble" else request.transferMethod
        val authToken = if (localFile) null else request.authToken
        val compress = request.compress.value
        val save = request.save
        val sound = request.sound
        val exposureTimeNs = request.exposureTimeNs
        val iso = request.iso
        val hasAuthToken = authToken != null && !authToken.isEmpty()
        Bridge.log(
                "LIVE: Requesting photo: " +
                        requestId +
                        " with size: " +
                        size +
                        ", mode=" +
                        mode +
                        ", webhookUrl: " +
                        webhookUrl +
                        ", authToken: " +
                        (if (hasAuthToken) "***" else "none") +
                        ", compress=" +
                        compress +
                        ", save=" +
                        save +
                        ", sound=" +
                        sound +
                        ", exposureTimeNs=" +
                        exposureTimeNs +
                        ", iso=" +
                        iso +
                        ", aeDivisor=" +
                        request.aeExposureDivisor +
                        ", isoCap=" +
                        request.isoCap
        )
        Bridge.log(
                "LIVE: PHOTO PIPELINE [5/6] uploadPhoto() entry — requestId=" +
                        requestId
        )

        try {
            val json = JSONObject()
            json.put("type", "take_photo")
            json.put("requestId", requestId)
            if (webhookUrl != null && !webhookUrl.isEmpty()) {
                json.put("webhookUrl", webhookUrl)
            }
            if (hasAuthToken) {
                json.put("authToken", authToken)
            }
            if (size != null && !size.isEmpty()) {
                json.put("size", size)
            }
            json.put("mode", mode)
            json.put("compress", compress)
            json.put("save", save)
            json.put("sound", sound)
            if (exposureTimeNs != null && exposureTimeNs > 0L) {
                Bridge.log(
                        "LIVE: Using manual exposure time for photo request " +
                                requestId +
                                ": " +
                                exposureTimeNs +
                                " ns"
                )
                json.put("exposureTimeNs", exposureTimeNs)
            }
            if (iso != null && iso > 0) {
                Bridge.log("LIVE: Using manual ISO for photo request " + requestId + ": ISO " + iso)
                json.put("iso", iso)
            }
            PhotoRequest.appendScanFields(json, request)
            if (deferred) {
                // The glasses keep it and name the files they send (preview if asked, then full photo).
                json.put("deferred", true)
                if (request.preview) json.put("preview", true)
                if (request.queue) json.put("queue", true)
                Bridge.log("LIVE: PHOTO PIPELINE [6/6] Dispatching deferred take_photo " + requestId)
                sendJson(json, true)
                return
            }

            // Always generate BLE ID for potential fallback
            val bleImgId = nextBleImgId()
            json.put("bleImgId", bleImgId)

            // Miniapps may explicitly skip direct Wi-Fi upload and force the
            // phone-relayed BLE path. Auto remains the default.
            json.put("transferMethod", transferMethod)

            // Always prepare for potential BLE transfer
            if (localFile) {
                val transfer = BlePhotoTransfer(bleImgId, requestId, null)
                transfer.localFile = true
                blePhotoTransfers[bleImgId] = transfer
            } else if (webhookUrl != null && !webhookUrl.isEmpty()) {
                // Store the transfer info for BLE route - include authToken
                val transfer = BlePhotoTransfer(bleImgId, requestId, webhookUrl)
                transfer.authToken = authToken // Store authToken for BLE transfer
                blePhotoTransfers[bleImgId] = transfer
            }

            Bridge.log("LIVE: Using " + transferMethod + " transfer mode with BLE fallback ID: " + bleImgId)
            Bridge.log(
                    "LIVE: PHOTO PIPELINE [5b/6] JSON ready mode=" +
                            mode +
                            " — " +
                            summarizeOutgoingMessage(json.toString()) +
                            ", wakeup=true"
            )
            Bridge.log("LIVE: PHOTO PIPELINE [6/6] Dispatching take_photo to sendJson()")

            sendJson(json, true)
        } catch (e: JSONException) {
            Log.e(TAG, "Error creating photo request JSON", e)
        }
    }

    /** Delete deferred photos on the glasses: these, or all of them when [requestIds] is null. */
    fun releasePhotos(requestIds: List<String>?) {
        try {
            val json = JSONObject()
            json.put("type", "release_photos")
            if (requestIds == null) json.put("all", true) else json.put("requestIds", JSONArray(requestIds))
            sendJson(json, true)
        } catch (e: JSONException) {
            Log.e(TAG, "Error creating release_photos JSON", e)
        }
    }

    fun warmUpCamera(
        requestId: String,
        size: PhotoSize,
        mode: PhotoMode = PhotoMode.PHOTO,
        exposureTimeNs: Long?,
        durationMs: Int,
        zsl: Boolean? = null,
        mfnr: Boolean? = null,
    ) {
        Bridge.log(
                "LIVE: warmUpCamera() entry — requestId=" +
                        requestId +
                        ", size=" +
                        size.value +
                        ", mode=" +
                        mode.value +
                        ", durationMs=" +
                        durationMs
        )

        try {
            val json = JSONObject()
            json.put("type", "camera_warm_up")
            json.put("requestId", requestId)
            val sizeValue = size.value
            json.put("size", if (sizeValue.isNotEmpty()) sizeValue else "medium")
            json.put("mode", mode.value)
            if (exposureTimeNs != null && exposureTimeNs > 0L) {
                json.put("exposureTimeNs", exposureTimeNs)
            }
            if (mfnr != null) {
                json.put("mfnr", mfnr)
            }
            if (zsl != null) {
                json.put("zsl", zsl)
            }
            json.put("durationMs", if (durationMs > 0) durationMs else 15000)
            sendJson(json, true)
        } catch (e: JSONException) {
            Log.e(TAG, "Error creating camera warm up JSON", e)
        }
    }

    fun stopCameraWarmUp(requestId: String) {
        if (!isConnected) {
            throw IllegalStateException("not_connected")
        }
        val json = JSONObject()
        json.put("type", "camera_warm_up_stop")
        json.put("requestId", requestId)
        sendJson(json, true)
    }

    /** The camera light stays on for [requestId] for [durationMs] unless held again (`camera_light_hold`). */
    fun holdCameraLight(requestId: String, durationMs: Int) {
        if (!isConnected) throw IllegalStateException("not_connected")
        val json = JSONObject()
        json.put("type", "camera_light_hold")
        json.put("requestId", requestId)
        json.put("durationMs", durationMs)
        sendJson(json, true)
    }

    /** Ends [requestId]'s hold on the camera light (`camera_light_release`). */
    fun releaseCameraLight(requestId: String) {
        if (!isConnected) throw IllegalStateException("not_connected")
        val json = JSONObject()
        json.put("type", "camera_light_release")
        json.put("requestId", requestId)
        sendJson(json, true)
    }

    override fun replayStreamControlReady() {
        val sid = glassesSessionId ?: return
        if (streamControlVersion != 1) return
        Bridge.log("LIVE: Replaying stream_control_ready sid=$sid version=$streamControlVersion")
        Bridge.sendTypedMessage(
            "stream_control_ready",
            mapOf(
                "sid" to sid,
                "streamControlVersion" to streamControlVersion,
            ),
        )
    }

    override fun startStream(message: MutableMap<String, Any>) {
        Bridge.log("LIVE: Starting RTMP stream")

        try {
            val json = JSONObject(message as Map<*, *>)
            // Remove timestamp as iOS does
            json.remove("timestamp")
            json.put("controllerProbeVersion", 1)
            json.put("controllerId", com.mentra.bluetoothsdk.streaming.StreamControllerProbe.controllerId)
            sendJson(json, true)
        } catch (e: Exception) {
            Log.e(TAG, "Error creating RTMP stream start JSON", e)
        }
    }

    override fun stopStream() {
        Bridge.log("LIVE: Requesting to stop RTMP stream")
        try {
            val json = JSONObject()
            json.put("type", "stop_stream")

            sendJson(json, true)
        } catch (e: JSONException) {
            Log.e(TAG, "Error creating RTMP stream stop JSON", e)
        }
    }

    /** Track a BLE photo transfer request */
    private fun trackBlePhotoTransfer(bleImgId: String, requestId: String, webhookUrl: String?) {
        val transfer = BlePhotoTransfer(bleImgId, requestId, webhookUrl)
        blePhotoTransfers[bleImgId] = transfer
        Bridge.log(
                "LIVE: Tracking BLE photo transfer - bleImgId: " +
                        bleImgId +
                        ", requestId: " +
                        requestId
        )
    }

    /**
     * Check if the ASG client is connected to WiFi
     * @return true if connected to WiFi, false otherwise
     */
    fun isGlassesWifiConnected(): Boolean {
        return wifiConnected // Using parent SGCManager getter
    }

    /**
     * Get the SSID of the WiFi network the ASG client is connected to
     * @return SSID string, or empty string if not connected
     */
    fun getGlassesWifiSsid(): String {
        return wifiSsid
    }

    /** Manually request a WiFi status update from the ASG client */
    fun refreshGlassesWifiStatus() {
        if (isConnected) {
            requestWifiStatus()
        }
    }

    override fun getConnectedBluetoothName(): String {
        val name = connectedDevice?.name
        if (name != null) {
            return name
        }
        return ""
    }

    // Debug video command loop vars
    private var debugVideoCommandRunnable: Runnable? = null
    private var debugCommandCounter = 0

    // SOC readiness check parameters
    private var readinessCheckRunnable: Runnable? = null
    private var readinessCheckCounter = 0
    // private boolean glassesReady = false; // Track if glasses have confirmed they're ready

    /**
     * Starts the glasses SOC readiness check loop This sends a "phone_ready" message every 5
     * seconds until we receive a "glasses_ready" response, indicating the SOC is booted
     */
    private fun startReadinessCheckLoop() {
        // Stop any existing readiness check
        stopReadinessCheckLoop()

        // Reset counter and ready flag
        readinessCheckCounter = 0
        glassesReady = false

        Bridge.log("LIVE: 🔄 Starting glasses SOC readiness check loop")

        readinessCheckRunnable =
                object : Runnable {
                    override fun run() {
                        if (isConnected && !isKilled && !glassesReady) {
                            readinessCheckCounter++

                            Bridge.log(
                                    "LIVE: 🔄 Readiness check #" +
                                            readinessCheckCounter +
                                            ": waiting for glasses SOC to boot"
                            )
                            requestReadyK900()

                            // Schedule next check only if glasses are still not ready
                            if (!glassesReady) {
                                handler.postDelayed(this, READINESS_CHECK_INTERVAL_MS.toLong())
                            }
                        } else {
                            Bridge.log(
                                    "LIVE: 🔄 Readiness check loop stopping - connected: " +
                                            isConnected +
                                            ", killed: " +
                                            isKilled +
                                            ", glassesReady: " +
                                            glassesReady
                            )
                        }
                    }
                }

        // Start the loop
        handler.post(readinessCheckRunnable!!)
    }

    /** Stops the glasses SOC readiness check loop */
    private fun stopReadinessCheckLoop() {
        if (readinessCheckRunnable != null) {
            handler.removeCallbacks(readinessCheckRunnable!!)
            readinessCheckRunnable = null
            Bridge.log("LIVE: 🔄 Stopped glasses SOC readiness check loop")
        }
    }

    // ============================================================================
    // CTKD (Cross-Transport Key Derivation) Implementation for BES Devices
    // ============================================================================

    /** Initialize the bonding receiver for CTKD support */
    private fun initializeBondingReceiver() {
        bondingReceiver =
                object : BroadcastReceiver() {
                    override fun onReceive(context: Context, intent: Intent) {
                        val action = intent.action
                        if (BluetoothDevice.ACTION_BOND_STATE_CHANGED == action) {
                            val device =
                                    intent.getParcelableExtra<BluetoothDevice>(
                                            BluetoothDevice.EXTRA_DEVICE
                                    )
                            val bondState =
                                    intent.getIntExtra(
                                            BluetoothDevice.EXTRA_BOND_STATE,
                                            BluetoothDevice.ERROR
                                    )
                            val previousBondState =
                                    intent.getIntExtra(
                                            BluetoothDevice.EXTRA_PREVIOUS_BOND_STATE,
                                            BluetoothDevice.ERROR
                                    )
                            // Hidden SystemApi extras — string keys are stable across Android
                            // versions.
                            // EXTRA_REASON / EXTRA_UNBOND_REASON expose why the OS rejected/cleared
                            // a bond
                            // (auth_failed, repeated_attempts, remote_auth_canceled,
                            // remote_device_down, etc.).
                            val reason =
                                    intent.getIntExtra("android.bluetooth.device.extra.REASON", -1)
                            val unbondReason =
                                    intent.getIntExtra(
                                            "android.bluetooth.device.extra.UNBOND_REASON",
                                            -1
                                    )

                            if (device != null &&
                                            connectedDevice != null &&
                                            device.address == connectedDevice!!.address
                            ) {

                                Bridge.log(
                                        "LIVE: CTKD: Bond state changed for device " +
                                                device.name +
                                                " - Current: " +
                                                bondState +
                                                ", Previous: " +
                                                previousBondState +
                                                ", reason=" +
                                                reason +
                                                ", unbondReason=" +
                                                unbondReason
                                )

                                when (bondState) {
                                    BluetoothDevice.BOND_BONDED ->
                                            run {
                                                Bridge.log(
                                                        "LIVE: CTKD: Successfully bonded - checking Classic audio services"
                                                )
                                                markPairingTiming(
                                                        "ctkd_bonded",
                                                        "glassesReadyReceived=$glassesReadyReceived queueSize=${sendQueue.size}"
                                                )
                                                if (isKilled) {
                                                    Bridge.log(
                                                            "LIVE: CTKD: Ignoring bond complete — SGC destroyed"
                                                    )
                                                    return@run
                                                }
                                                bondingRetryCount =
                                                        0 // Reset retry counter on success
                                                // During an explicit secure pair the bond alone is
                                                // not ownership: keep the failure timeout armed
                                                // until pairing_info reports owner_committed.
                                                if (!shouldGateReadyOnOwnerCommit(device)) {
                                                    cancelSecureBondWait()
                                                }
                                                // Bond != audio profile. Explicitly open A2DP
                                                // after createBond() completes (already-bonded
                                                // path does this at GATT connect).
                                                // markAudioConnected / sendAudioConnected fire
                                                // when the A2DP path completes.
                                                prepareClassicAudio(device)

                                                // Safety net: if glasses_ready somehow missed
                                                // setting fullyBooted, catch up here.
                                                if (glassesReadyReceived) {
                                                    val alreadyBooted =
                                                            DeviceStore.store.get(
                                                                    "glasses",
                                                                    "fullyBooted"
                                                            ) as? Boolean
                                                                    ?: false
                                                    if (!alreadyBooted &&
                                                                    awaitingPairingInfoForReadiness
                                                    ) {
                                                        // Unknown capability: pairing_info or
                                                        // its bounded wait decides readiness.
                                                        Bridge.log(
                                                                "LIVE: CTKD bonded; readiness still waiting for pairing_info"
                                                        )
                                                    } else if (!alreadyBooted &&
                                                                    shouldGateReadyOnOwnerCommit(device)
                                                    ) {
                                                        // Bonded, but the glasses have not
                                                        // reported owner_committed. pairing_info
                                                        // finishes readiness (or the wait fails).
                                                        Bridge.log(
                                                                "LIVE: CTKD bonded; glasses_ready received but owner not committed yet — waiting for pairing_info"
                                                        )
                                                        markPairingTiming(
                                                                "waiting_owner_commit",
                                                                "queueSize=${sendQueue.size}"
                                                        )
                                                        awaitingSecurePairingConfirmation = true
                                                        armSecureBondWait()
                                                    } else if (!alreadyBooted) {
                                                        Bridge.log(
                                                                "LIVE: Audio: CTKD bonded; catching up fullyBooted (glasses_ready already received)"
                                                        )
                                                        awaitingSecurePairingConfirmation = false
                                                        endPairingTiming(
                                                                "fully_connected",
                                                                "via=ctkd_bond+glasses_ready queueSize=${sendQueue.size}"
                                                        )
                                                        DeviceStore.apply(
                                                                "glasses",
                                                                "fullyBooted",
                                                                true
                                                        )
                                                        updateConnectionState(ConnTypes.CONNECTED)
                                                    } else {
                                                        Bridge.log(
                                                                "LIVE: Audio: CTKD bonded after pairing UI already advanced"
                                                        )
                                                        markPairingTiming(
                                                                "ctkd_bonded_after_fully_connected",
                                                                "queueSize=${sendQueue.size}"
                                                        )
                                                    }
                                                }
                                            }
                                    BluetoothDevice.BOND_NONE -> {
                                        classicAudioServiceDiscovery.cancel()
                                        Bridge.log(
                                                "LIVE: CTKD: ❌ Bonding failed or removed for device"
                                        )
                                        val sinceReconnect =
                                                lastAutoReconnectLinkAt?.let {
                                                    SystemClock.elapsedRealtime() - it
                                                }
                                        if (MentraLiveOwnerLossPolicy.isOwnerRejectionOnBondRemoved(
                                                        previousBondState,
                                                        bondState,
                                                        isKilled,
                                                        unpairFlushPending,
                                                        isExplicitPairingAttempt(),
                                                        sinceReconnect,
                                                        isSavedGlassesSecureFirmware(),
                                                ) && recordAuthRejection("bond_removed_by_glasses")
                                        ) {
                                            return
                                        }
                                        markPairingTiming(
                                                "ctkd_bond_none",
                                                "prev=$previousBondState queueSize=${sendQueue.size}"
                                        )
                                        if (previousBondState == BluetoothDevice.BOND_BONDED) {
                                            // A real unpair ends this Classic session. Invalidate
                                            // the target so delayed profile broadcasts cannot
                                            // make pairing look connected again.
                                            classicAudioConnectionTracker.invalidate(device.address)
                                        } else {
                                            // A failed/cancelled bond may be retried below, so keep
                                            // the target while clearing any partial profile state.
                                            classicAudioConnectionTracker.clear(device.address)
                                        }
                                        audioConnected = false
                                        if (previousBondState == BluetoothDevice.BOND_BONDING &&
                                                        isExplicitPairingAttempt() &&
                                                        isSecurePairingTarget() &&
                                                        !MentraLiveOwnerLossPolicy.isSecurePairingDeclined(
                                                                // AOSP's EXTRA_UNBOND_REASON key is
                                                                // "extra.REASON".
                                                                reason
                                                        )
                                        ) {
                                            // Not a decline, such as Android removing a stale bond
                                            // while it bonds again: no result yet. The owner commit
                                            // and bond decide, within the secure bond wait.
                                            Bridge.log(
                                                    "LIVE: CTKD: secure pairing bond reset (reason=$reason), not declined — waiting for the bond"
                                            )
                                            armSecureBondWait()
                                        } else if (previousBondState == BluetoothDevice.BOND_BONDING &&
                                                        isExplicitPairingAttempt() &&
                                                        isSecurePairingTarget()
                                        ) {
                                            // The person declined Android's pairing request. Secure
                                            // glasses own a phone only through this bond, and
                                            // re-prompting only repeats the system dialog; let the
                                            // pairing screen offer Try again.
                                            Bridge.log(
                                                    "LIVE: CTKD: secure pairing declined (reason=$reason) — reporting pairing failure"
                                            )
                                            bondingRetryCount = 0
                                            cancelSecureBondWait()
                                            Bridge.sendPairFailureEvent("errors:pairingCouldNotStart")
                                        } else if (previousBondState == BluetoothDevice.BOND_BONDING) {
                                            // User cancelled or bonding failed - retry up to
                                            // MAX_BONDING_RETRIES times
                                            bondingRetryCount++
                                            Bridge.log(
                                                    "LIVE: CTKD: Bonding process failed (attempt " +
                                                            bondingRetryCount +
                                                            "/" +
                                                            MAX_BONDING_RETRIES +
                                                            ")"
                                            )

                                            if (bondingRetryCount < MAX_BONDING_RETRIES &&
                                                            connectedDevice != null
                                            ) {
                                                Bridge.log(
                                                        "LIVE: CTKD: 🔄 Retrying bonding in " +
                                                                BONDING_RETRY_DELAY_MS +
                                                                "ms..."
                                                )
                                                handler.postDelayed(
                                                        Runnable {
                                                            if (isKilled) {
                                                                return@Runnable
                                                            }
                                                            if (connectedDevice != null &&
                                                                            connectedDevice!!
                                                                                    .bondState !=
                                                                                    BluetoothDevice
                                                                                            .BOND_BONDED
                                                            ) {
                                                                Bridge.log(
                                                                        "LIVE: CTKD: 🔄 Initiating bonding retry #" +
                                                                                bondingRetryCount
                                                                )
                                                                createBond(connectedDevice!!)
                                                            }
                                                        },
                                                        BONDING_RETRY_DELAY_MS
                                                )
                                            } else {
                                                Bridge.log(
                                                        "LIVE: CTKD: ❌ Max bonding retries reached - disconnecting device"
                                                )
                                                // Bridge.sendError("bt_classic_pairing_required",
                                                // "Bluetooth Classic pairing is required. Please
                                                // accept the pairing dialog to use your glasses.");
                                                // Disconnect since we can't proceed without BT
                                                // Classic
                                                // disconnect();
                                            }
                                        } else if (previousBondState == BluetoothDevice.BOND_BONDED
                                        ) {
                                            // Send audio disconnected event for platform parity
                                            // with iOS
                                            Bridge.sendAudioDisconnected()
                                        }
                                    }
                                    BluetoothDevice.BOND_BONDING -> {
                                            Bridge.log(
                                                    "LIVE: CTKD: 🔄 Bonding in progress with device"
                                            )
                                            markPairingTiming("ctkd_bonding")
                                    }
                                    else ->
                                            Bridge.log(
                                                    "LIVE: CTKD: Unknown bond state: " + bondState
                                            )
                                }
                            }
                        }
                    }
                }
    }

    /** Register the bonding receiver for CTKD monitoring */
    private fun registerBondingReceiver() {
        if (!isBondingReceiverRegistered && bondingReceiver != null) {
            val filter = IntentFilter(BluetoothDevice.ACTION_BOND_STATE_CHANGED)
            context!!.registerReceiver(bondingReceiver, filter)
            isBondingReceiverRegistered = true
            Bridge.log("LIVE: CTKD: Bonding receiver registered")
        }
    }

    /** Unregister the bonding receiver */
    private fun unregisterBondingReceiver() {
        if (isBondingReceiverRegistered && bondingReceiver != null) {
            try {
                context!!.unregisterReceiver(bondingReceiver)
                isBondingReceiverRegistered = false
                Bridge.log("LIVE: CTKD: Bonding receiver unregistered")
            } catch (e: Exception) {
                Bridge.log("LIVE: CTKD: Error unregistering bonding receiver: " + e.message)
            }
        }
    }

    /** Observe the two Android Classic audio profiles that Mentra Live exposes. */
    private fun initializeClassicAudioReceiver() {
        classicAudioReceiver =
                object : BroadcastReceiver() {
                    override fun onReceive(context: Context?, intent: Intent?) {
                        if (intent?.action == BluetoothDevice.ACTION_UUID) {
                            intent.bluetoothDeviceExtra()?.let { classicAudioServiceDiscovery.onUuids(it) }
                            return
                        }
                        if (intent?.action != BluetoothA2dp.ACTION_CONNECTION_STATE_CHANGED &&
                                intent?.action != BluetoothHeadset.ACTION_CONNECTION_STATE_CHANGED) return
                        val device = intent.bluetoothDeviceExtra() ?: return
                        noteClassicDisconnecting(device, intent)
                        refreshClassicAudioConnectionState(device)
                    }
                }
    }

    /**
     * Android's Bluetooth settings Disconnect drops every Classic profile of the glasses (A2DP,
     * and HFP unless the unworn glasses closed it) and leaves the app's BLE link up, so Home went
     * on showing them connected. When all the connected profiles start disconnecting within
     * [CLASSIC_DISCONNECT_PAIR_MS] while the app neither asked nor lost BLE, and the glasses
     * answer over BLE within [CLASSIC_DISCONNECT_CONFIRM_MS], the person disconnected them: it
     * lasts like the app's Disconnect, even if the glasses paged their audio back meanwhile. A
     * restart, power off, pairing window or range loss takes BLE down too; turning off Media or
     * Call audio leaves the other profile up.
     */
    private fun noteClassicDisconnecting(device: BluetoothDevice, intent: Intent) {
        if (intent.getIntExtra(BluetoothProfile.EXTRA_PREVIOUS_STATE, -1) != BluetoothProfile.STATE_CONNECTED ||
                        intent.getIntExtra(BluetoothProfile.EXTRA_STATE, -1) != BluetoothProfile.STATE_DISCONNECTING
        ) {
            return
        }
        if (isKilled || !isConnected || connectedDevice?.address != device.address) return
        if (bluetoothAdapter?.state != BluetoothAdapter.STATE_ON) return
        val now = SystemClock.elapsedRealtime()
        val ownTeardownAt = lastOwnClassicTeardownAt
        if (ownTeardownAt != null && now - ownTeardownAt < OWN_CLASSIC_TEARDOWN_MS) return
        val profile =
                if (intent.action == BluetoothA2dp.ACTION_CONNECTION_STATE_CHANGED) ClassicAudioProfile.A2DP
                else ClassicAudioProfile.HEADSET
        classicDisconnectingAt[profile] = now
        val wereUp = classicAudioConnectionTracker.connectedProfiles() + profile
        if (!wholeClassicDeviceDisconnecting(wereUp, classicDisconnectingAt, now, CLASSIC_DISCONNECT_PAIR_MS)) return
        if (classicDisconnectCheck != null) return
        Bridge.log("LIVE: Classic: Android is disconnecting the glasses' audio - checking the glasses stay up")
        val session = gattEpoch
        // Mentra Live's ping draws a reply; Mentra Live 2 has no ping, so its own traffic answers.
        if (!isMentraLive2()) sendJsonWithoutAck(JSONObject().put("type", "ping"))
        val check =
                Runnable {
                    classicDisconnectCheck = null
                    if (isKilled || !isConnected || gattEpoch != session || lastInboundAt <= now) {
                        return@Runnable
                    }
                    Bridge.log("LIVE: Classic: Android disconnected the glasses - staying disconnected")
                    DeviceManager.getInstance().disconnectByUser()
                }
        classicDisconnectCheck = check
        handler.postDelayed(check, CLASSIC_DISCONNECT_CONFIRM_MS)
    }

    private fun registerClassicAudioReceiver() {
        val ctx = context ?: return
        val receiver = classicAudioReceiver ?: return
        if (isClassicAudioReceiverRegistered) return

        try {
            val filter =
                    IntentFilter().apply {
                        addAction(BluetoothDevice.ACTION_UUID)
                        addAction(BluetoothA2dp.ACTION_CONNECTION_STATE_CHANGED)
                        addAction(BluetoothHeadset.ACTION_CONNECTION_STATE_CHANGED)
                    }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                ctx.registerReceiver(receiver, filter, Context.RECEIVER_EXPORTED)
            } else {
                ctx.registerReceiver(receiver, filter)
            }
            isClassicAudioReceiverRegistered = true
            Bridge.log("LIVE: Classic: A2DP/HFP status receiver registered")
        } catch (e: Exception) {
            Bridge.log("LIVE: Classic: failed to register status receiver: " + e.message)
        }
    }

    private fun unregisterClassicAudioReceiver() {
        if (!isClassicAudioReceiverRegistered || classicAudioReceiver == null) return

        try {
            context?.unregisterReceiver(classicAudioReceiver)
        } catch (e: Exception) {
            Bridge.log("LIVE: Classic: failed to unregister status receiver: " + e.message)
        } finally {
            isClassicAudioReceiverRegistered = false
        }
    }

    /**
     * Broadcast payloads are hints, never current truth (even when the MAC matches). Query both
     * profiles and publish one combined snapshot. A newer refresh or teardown invalidates all
     * outstanding results, including a previous connection to the same physical glasses.
     */
    private fun refreshClassicAudioConnectionState(device: BluetoothDevice) {
        if (Looper.myLooper() != handler.looper) {
            handler.post { refreshClassicAudioConnectionState(device) }
            return
        }
        if (isKilled) return
        val adapter = bluetoothAdapter ?: return
        val ctx = context ?: return
        val ticket = classicAudioConnectionTracker.beginSnapshot(device.address) ?: return
        val states = mutableMapOf<ClassicAudioProfile, Boolean>()
        for ((profileId, audioProfile) in listOf(
            BluetoothProfile.A2DP to ClassicAudioProfile.A2DP,
            BluetoothProfile.HEADSET to ClassicAudioProfile.HEADSET,
        )) {
            try {
                val requested = adapter.getProfileProxy(ctx, object : BluetoothProfile.ServiceListener {
                    override fun onServiceConnected(profile: Int, proxy: BluetoothProfile) {
                        // Close before dispatch: destroy() may discard queued handler work.
                        val connectedState = try {
                            if (profile != profileId) null
                            else proxy.getConnectionState(device) == BluetoothProfile.STATE_CONNECTED
                        } catch (e: Exception) {
                            Bridge.log("LIVE: Classic: snapshot unavailable: " + e.message)
                            null
                        } finally {
                            try { adapter.closeProfileProxy(profileId, proxy) }
                            catch (_: Exception) {}
                        }
                        if (connectedState == null) return
                        handler.post {
                                if (isKilled || profile != profileId) return@post
                                states[audioProfile] = connectedState
                                val connected = readyClassicAudioSnapshot(states) ?: return@post
                                classicAudioConnectionTracker.applySnapshot(
                                        ticket, device.address, connected) {
                                    if (ClassicAudioProfile.A2DP in connected) {
                                        markAudioConnected(device)
                                    } else if (states[ClassicAudioProfile.A2DP] == false && audioConnected) {
                                        audioConnected = false
                                        Bridge.sendAudioDisconnected()
                                    }
                                }
                        }
                    }
                    override fun onServiceDisconnected(profile: Int) {}
                }, profileId)
                if (!requested) {
                    // Unknown is not disconnected. A successful other-profile read can still
                    // publish connected without waiting for this unavailable service.
                    Bridge.log("LIVE: Classic: profile service unavailable: $profileId")
                }
            } catch (e: Exception) {
                Bridge.log("LIVE: Classic: profile query unavailable: " + e.message)
            }
        }
    }

    @Suppress("DEPRECATION")
    private fun Intent.bluetoothDeviceExtra(): BluetoothDevice? =
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                getParcelableExtra(BluetoothDevice.EXTRA_DEVICE, BluetoothDevice::class.java)
            } else {
                getParcelableExtra(BluetoothDevice.EXTRA_DEVICE)
            }

    /**
     * Start CTKD Classic bonding / A2DP only after BLE notifications are ready. Calling this from
     * onConnectionStateChange(CONNECTED) races dual-mode stacks and frequently yields GATT 19
     * (peer terminate) on reconnect when A2DP is already up.
     */
    private fun maybeInitiateCtkdAudioAfterBleReady() {
        if (isKilled) {
            return
        }
        val device = connectedDevice
        if (device == null) {
            Bridge.log("LIVE: CTKD: Skipping initiate — no connected device")
            return
        }
        if (ctkdInitiatedThisGattSession) {
            return
        }
        if (MentraLiveOwnerLossPolicy.shouldDeferCtkdBond(
                        isExplicitPairingAttempt(),
                        isSecurePairingTarget(),
                        device.bondState,
                        pairingInfoSeen,
                )
        ) {
            Bridge.log("LIVE: CTKD: deferring bond until pairing_info allows it")
            return
        }
        ctkdInitiatedThisGattSession = true
        Bridge.log(
                "LIVE: CTKD: BLE ready - initiating CTKD bonding for BT Classic (bondState=" +
                        device.bondState +
                        ")"
        )
        markPairingTiming("ctkd_initiate", "bondState=${device.bondState}")
        when (device.bondState) {
            BluetoothDevice.BOND_BONDED -> {
                Bridge.log(
                        "LIVE: CTKD: Device is already bonded - checking Classic audio services"
                )
                markPairingTiming("ctkd_already_bonded")
                prepareClassicAudio(device)
            }
            BluetoothDevice.BOND_BONDING -> {
                // Secure pairing firmware may request SMP as soon as GATT connects.
                // Let that in-flight procedure finish instead of calling createBond twice.
                Bridge.log("LIVE: CTKD: Bonding already in progress - waiting for completion")
                markPairingTiming("ctkd_bonding_already_in_progress")
            }
            else -> createBond(device)
        }
    }

    /**
     * Create bond with device for CTKD (Cross-Transport Key Derivation) This will establish both
     * BLE and BT Classic connections automatically
     */
    private fun createBond(device: BluetoothDevice?): Boolean {
        try {
            if (device == null) {
                Bridge.log("LIVE: CTKD: Cannot create bond - device is null")
                return false
            }

            Bridge.log("LIVE: CTKD: Creating bond with device " + device.name + " for CTKD")
            val method = device.javaClass.getMethod("createBond")
            val result = method.invoke(device) as Boolean
            Bridge.log("LIVE: CTKD: Bond creation initiated, result: " + result)
            return result
        } catch (e: Exception) {
            Bridge.log("LIVE: CTKD: Error creating bond: " + e.message)
            return false
        }
    }

    /** Remove bond with device to disconnect BT Classic */
    private fun removeBond(device: BluetoothDevice?): Boolean {
        try {
            if (device == null) {
                Bridge.log("LIVE: CTKD: Cannot remove bond - device is null")
                return false
            }

            Bridge.log("LIVE: CTKD: Removing bond with device " + device.name)
            val method = device.javaClass.getMethod("removeBond")
            val result = method.invoke(device) as Boolean
            Bridge.log("LIVE: CTKD: Bond removal initiated, result: " + result)
            classicAudioConnectionTracker.invalidate(device.address)
            return result
        } catch (e: Exception) {
            Bridge.log("LIVE: CTKD: Error removing bond: " + e.message)
            return false
        }
    }

    /** Check if BT Classic is connected via CTKD */
    fun isBtClassicConnected(): Boolean {
        return classicAudioConnectionTracker.connected
    }

    private fun prepareClassicAudio(device: BluetoothDevice) {
        if (!canConnectClassicAudio(device)) return
        // Secure glasses (BES 3.4+) connect their owner's A2DP/HFP themselves; starting it here
        // too races them, and in pairing mode Android shows "Couldn't connect". The app start
        // below is only for glasses on 3.3 or older: delete it once none remain.
        val secure = sessionPairingInfoSecure
                ?: if (isExplicitPairingAttempt()) selectedTargetSecureCapability() ?: false.takeIf { unknownCapabilityWaitExpired }
                else DeviceStore.get("bluetooth", "mentra_live_secure_firmware") as? Boolean
        if (secure == true) return refreshClassicAudioConnectionState(device)
        // Not known yet: pairing_info, or its deadline, calls this again.
        if (secure == null) return
        val gatt = bluetoothGatt
        classicAudioServiceDiscovery.connectWhenDiscovered(device) {
            if (bluetoothGatt === gatt && canConnectClassicAudio(device)) connectA2dpProfile(device)
        }
    }

    private fun canConnectClassicAudio(device: BluetoothDevice): Boolean =
            !isKilled && !automaticConnectBlocked() && isConnected && notificationsEnabled &&
                    ctkdInitiatedThisGattSession && connectedDevice?.address == device.address &&
                    device.bondState == BluetoothDevice.BOND_BONDED

    /** A2DP profile service listener for connecting to already-bonded devices */
    private val a2dpServiceListener: BluetoothProfile.ServiceListener =
            object : BluetoothProfile.ServiceListener {
                override fun onServiceConnected(profile: Int, proxy: BluetoothProfile) {
                    if (profile == BluetoothProfile.A2DP) {
                        if (isKilled) {
                            Bridge.log(
                                    "LIVE: A2DP: Ignoring onServiceConnected — SGC destroyed (stale profile callback)"
                            )
                            try {
                                if (bluetoothAdapter != null && proxy != null) {
                                    bluetoothAdapter!!.closeProfileProxy(
                                            BluetoothProfile.A2DP,
                                            proxy
                                    )
                                }
                            } catch (e: Exception) {
                                Bridge.log("LIVE: A2DP: Error closing stale proxy: " + e.message)
                            }
                            return
                        }
                        a2dpProfile = proxy as BluetoothA2dp
                        Bridge.log("LIVE: A2DP: Profile proxy obtained")

                        // Now connect to the device if we have one pending
                        if (connectedDevice != null &&
                                        connectedDevice!!.bondState == BluetoothDevice.BOND_BONDED
                        ) {
                            connectA2dpWithProxy(connectedDevice!!)
                        }
                    }
                }

                override fun onServiceDisconnected(profile: Int) {
                    if (profile == BluetoothProfile.A2DP) {
                        Bridge.log("LIVE: A2DP: Profile proxy disconnected")
                        a2dpProfile = null
                        isA2dpProxyRegistered = false // Reset so we can request a new proxy
                    }
                }
            }

    /** Helper to connect A2DP using the proxy - called from service listener or directly */
    private fun connectA2dpWithProxy(device: BluetoothDevice?) {
        if (isKilled) {
            Bridge.log("LIVE: A2DP: Skipping connectA2dpWithProxy — SGC destroyed")
            return
        }
        if (device == null || !canConnectClassicAudio(device) ||
                !ClassicAudioServiceDiscovery.hasAudioSink(device)) return
        if (a2dpProfile == null) {
            Bridge.log("LIVE: A2DP: Cannot connect - proxy or device is null")
            return
        }

        try {
            val state = a2dpProfile!!.getConnectionState(device)
            Bridge.log("LIVE: A2DP: Current connection state: " + state)
            refreshClassicAudioConnectionState(device)

            if (state == BluetoothProfile.STATE_CONNECTED) {
                Bridge.log("LIVE: A2DP: Already connected to " + device.name)
                a2dpConnectAttempts = 0
            } else if (state == BluetoothProfile.STATE_DISCONNECTED) {
                Bridge.log("LIVE: A2DP: Connecting to " + device.name)
                // Use reflection to call connect() as it's a hidden API
                val connectMethod =
                        BluetoothA2dp::class.java.getMethod("connect", BluetoothDevice::class.java)
                val result = connectMethod.invoke(a2dpProfile, device) as Boolean
                Bridge.log("LIVE: A2DP: Connect initiated, result: " + result)
                if (result) {
                    scheduleA2dpConnectRetry(device, "waiting for STATE_CONNECTED")
                } else {
                    scheduleA2dpConnectRetry(device, "connect() returned false")
                }
            } else if (state == BluetoothProfile.STATE_CONNECTING) {
                Bridge.log("LIVE: A2DP: Already connecting — waiting for STATE_CONNECTED")
                scheduleA2dpConnectRetry(device, "still connecting")
            } else {
                scheduleA2dpConnectRetry(device, "device disconnecting")
            }
        } catch (e: Exception) {
            Bridge.log("LIVE: A2DP: Error connecting: " + e.message)
            scheduleA2dpConnectRetry(device, "exception: ${e.message}")
        }
    }

    private fun scheduleA2dpConnectRetry(device: BluetoothDevice, reason: String) {
        a2dpConnectAttempts++
        if (a2dpConnectAttempts > A2DP_CONNECT_MAX_ATTEMPTS) {
            Bridge.log(
                    "LIVE: A2DP: Giving up after $A2DP_CONNECT_MAX_ATTEMPTS attempts ($reason). " +
                            "Classic bond may exist, but A2DP/HFP is not up. BLE/LC3 still works."
            )
            return
        }
        Bridge.log(
                "LIVE: A2DP: Retry $a2dpConnectAttempts/$A2DP_CONNECT_MAX_ATTEMPTS in " +
                        "${A2DP_CONNECT_RETRY_MS}ms ($reason)"
        )
        val gatt = bluetoothGatt
        handler.postDelayed(
                Runnable {
                    if (bluetoothGatt === gatt && canConnectClassicAudio(device)) {
                        connectA2dpWithProxy(device)
                    }
                },
                A2DP_CONNECT_RETRY_MS
        )
    }

    private fun armSecureBondWait() {
        if (!MentraLiveOwnerLossPolicy.shouldRunSecureBondWait(
                        isExplicitPairingAttempt(),
                        isSecurePairingTarget(),
                )
        ) {
            return
        }
        if (secureBondWaitRunnable != null) return
        val runnable = Runnable {
            secureBondWaitRunnable = null
            if (isKilled || !isExplicitPairingAttempt()) return@Runnable
            val alreadyBooted = DeviceStore.store.get("glasses", "fullyBooted") as? Boolean ?: false
            if (alreadyBooted) return@Runnable
            // A bond alone no longer ends the wait: the glasses must also have reported
            // owner_committed. If both arrived, readiness is being finished by the bond or
            // pairing_info handlers.
            val device = connectedDevice
            if (device != null &&
                            !MentraLiveOwnerLossPolicy.shouldDeferReadyForBond(
                                    isSecurePairingTarget(),
                                    device.bondState,
                                    securePairingConfirmed,
                            )
            ) {
                return@Runnable
            }
            awaitingSecurePairingConfirmation = false
            Bridge.log(
                    "LIVE: secure pairing bond wait expired " +
                            "(bond=${device?.bondState} ownerCommitted=$securePairingConfirmed)"
            )
            Bridge.sendPairFailureEvent("errors:pairingCouldNotStart")
        }
        secureBondWaitRunnable = runnable
        handler.postDelayed(runnable, MentraLiveOwnerLossPolicy.SECURE_BOND_WAIT_MS)
    }

    private fun cancelSecureBondWait() {
        secureBondWaitRunnable?.let { handler.removeCallbacks(it) }
        secureBondWaitRunnable = null
    }

    /** Forget the owner commit when the GATT session ends or a new one starts, like iOS. */
    private fun resetSecurePairingConfirmation() {
        securePairingConfirmed = false
        sessionPairingInfoSecure = null
        awaitingSecurePairingConfirmation = false
        awaitingPairingInfoForReadiness = false
        unknownCapabilityWaitExpired = false
        phoneHelloSentThisSession = false
        pairSelectSentThisSession = false
        // Also tear down any in-flight owner-commit wait so a leftover 40s timer can't fire
        // pairingCouldNotStart on a later session after GATT drops mid-wait. The other
        // session timers die with the session too.
        cancelSecureBondWait()
        cancelUnknownCapabilityPairingInfoWait()
        cancelSecureFirmwareRefresh()
    }

    /**
     * Bounds the wait for `pairing_info` on an explicit pair to glasses of unknown capability.
     * Without one by the deadline the glasses count as legacy firmware and are reported ready.
     */
    private fun armUnknownCapabilityPairingInfoWait() {
        if (unknownCapabilityWaitRunnable != null) return
        val runnable = Runnable {
            unknownCapabilityWaitRunnable = null
            if (isKilled || !awaitingPairingInfoForReadiness) return@Runnable
            unknownCapabilityWaitExpired = true
            Bridge.log(
                    "LIVE: no pairing_info " +
                            "${MentraLivePairingReadinessPolicy.UNKNOWN_CAPABILITY_PAIRING_INFO_WAIT_MS}ms " +
                            "after glasses_ready — treating the pairing target as legacy firmware"
            )
            resolveUnknownCapabilityReadiness("unknown_capability_timeout")
            connectedDevice?.let { prepareClassicAudio(it) }
        }
        unknownCapabilityWaitRunnable = runnable
        handler.postDelayed(
                runnable,
                MentraLivePairingReadinessPolicy.UNKNOWN_CAPABILITY_PAIRING_INFO_WAIT_MS,
        )
    }

    private fun cancelUnknownCapabilityPairingInfoWait() {
        unknownCapabilityWaitRunnable?.let { handler.removeCallbacks(it) }
        unknownCapabilityWaitRunnable = null
    }

    /**
     * Ends readiness parked for `pairing_info`. A secure report switches to the owner-commit rule
     * (with the [armSecureBondWait] deadline); a legacy report, or none by the deadline, reports
     * ready now.
     */
    private fun resolveUnknownCapabilityReadiness(via: String) {
        awaitingPairingInfoForReadiness = false
        cancelUnknownCapabilityPairingInfoWait()
        if (isKilled || !glassesReadyReceived) return
        when (pairingReadiness(connectedDevice)) {
            MentraLivePairingReadinessPolicy.Readiness.AWAIT_OWNER_COMMIT -> {
                Bridge.log(
                        "LIVE: pairing target reported secure firmware — waiting for BLE bond / owner commit " +
                                "(bond=${connectedDevice?.bondState} ownerCommitted=$securePairingConfirmed)"
                )
                markPairingTiming("waiting_owner_commit", "queueSize=${sendQueue.size}")
                awaitingSecurePairingConfirmation = true
                armSecureBondWait()
            }
            MentraLivePairingReadinessPolicy.Readiness.AWAIT_PAIRING_INFO -> {
                // Not reachable: pairing_info arrived or the wait expired. Keep a deadline anyway.
                awaitingPairingInfoForReadiness = true
                armUnknownCapabilityPairingInfoWait()
            }
            MentraLivePairingReadinessPolicy.Readiness.READY -> completeSecurePairingReadiness(via)
        }
    }

    /**
     * A ready session refreshes `mentra_live_secure_firmware`: `pairing_info` writes it, and a
     * session without one within [MentraLivePairingReadinessPolicy.SECURE_FIRMWARE_REFRESH_MS]
     * clears it, so glasses rolled back to old firmware stop counting as secure.
     */
    private fun armSecureFirmwareRefresh() {
        if (pairingInfoSeen || secureFirmwareRefreshRunnable != null) return
        val runnable = Runnable {
            secureFirmwareRefreshRunnable = null
            if (isKilled || !isConnected || !glassesReadyReceived) return@Runnable
            val secure =
                    MentraLivePairingReadinessPolicy.secureFirmwareAfterReadySession(pairingInfoSeen)
                            ?: return@Runnable
            if (isSavedGlassesSecureFirmware() != secure) {
                Bridge.log(
                        "LIVE: no pairing_info " +
                                "${MentraLivePairingReadinessPolicy.SECURE_FIRMWARE_REFRESH_MS}ms after " +
                                "glasses_ready — glasses are not secure-pairing firmware"
                )
            }
            rememberSecureFirmware(secure)
        }
        secureFirmwareRefreshRunnable = runnable
        handler.postDelayed(runnable, MentraLivePairingReadinessPolicy.SECURE_FIRMWARE_REFRESH_MS)
    }

    private fun cancelSecureFirmwareRefresh() {
        secureFirmwareRefreshRunnable?.let { handler.removeCallbacks(it) }
        secureFirmwareRefreshRunnable = null
    }

    /**
     * True while an explicit secure pair must keep waiting: either the BLE bond or the glasses'
     * `owner_committed` is still missing. Non-explicit reconnects and legacy targets never gate.
     */
    private fun shouldGateReadyOnOwnerCommit(device: BluetoothDevice?): Boolean =
            isExplicitPairingAttempt() &&
                    MentraLiveOwnerLossPolicy.shouldDeferReadyForBond(
                            isSecurePairingTarget(),
                            device?.bondState,
                            securePairingConfirmed,
                    )

    /**
     * Finishes readiness that glasses_ready parked for the owner commit. Runs from
     * `pairing_info` once `owner_committed` arrives; if the BLE bond is still missing, the
     * BOND_BONDED handler finishes it instead. Also finishes a parked unknown-capability target
     * once [resolveUnknownCapabilityReadiness] found it ready.
     */
    private fun completeSecurePairingReadiness(via: String) {
        if (isKilled || !glassesReadyReceived) return
        val alreadyBooted = DeviceStore.store.get("glasses", "fullyBooted") as? Boolean ?: false
        if (alreadyBooted) {
            awaitingSecurePairingConfirmation = false
            cancelSecureBondWait()
            return
        }
        if (shouldGateReadyOnOwnerCommit(connectedDevice)) {
            Bridge.log("LIVE: owner committed but BLE bond not reported yet — waiting for bond")
            return
        }
        awaitingSecurePairingConfirmation = false
        cancelSecureBondWait()
        endPairingTiming("fully_connected", "via=$via queueSize=${sendQueue.size}")
        DeviceStore.apply("glasses", "fullyBooted", true)
        updateConnectionState(ConnTypes.CONNECTED)
        if (!audioConnected) {
            markPairingTiming("waiting_ctkd_bond", "queueSize=${sendQueue.size}")
        }
    }

    /** Helper to mark audio as connected and notify */
    private fun markAudioConnected(device: BluetoothDevice) {
        if (isKilled) {
            Bridge.log(
                    "LIVE: A2DP: Ignoring markAudioConnected — SGC destroyed (would confuse DeviceManager)"
            )
            return
        }
        val wasAudioConnected = audioConnected
        audioConnected = true
        if (!wasAudioConnected) {
            Bridge.sendAudioConnected(safeDeviceName(device))
        }
        if (glassesReadyReceived) {
            if (awaitingPairingInfoForReadiness) {
                Bridge.log("LIVE: A2DP up while readiness waits for pairing_info — not marking paired yet")
                return
            }
            if (!MentraLiveOwnerLossPolicy.shouldMarkReadyFromAudio(
                            isExplicitPairingAttempt(),
                            isSecurePairingTarget(),
                            device.bondState,
                            securePairingConfirmed,
                    )
            ) {
                Bridge.log("LIVE: A2DP up before BLE bond / owner commit — not marking paired")
                awaitingSecurePairingConfirmation = true
                armSecureBondWait()
                return
            }
            awaitingSecurePairingConfirmation = false
            cancelSecureBondWait()
            Bridge.log(
                    "LIVE: A2DP: Both audio and glasses_ready confirmed - marking as fully connected"
            )
            endPairingTiming(
                    "fully_connected",
                    "via=a2dp+glasses_ready queueSize=${sendQueue.size}"
            )
            DeviceStore.apply("glasses", "fullyBooted", true)
            updateConnectionState(ConnTypes.CONNECTED)
        } else {
            markPairingTiming("a2dp_connected_waiting_glasses_ready")
        }
    }

    /**
     * Connect to A2DP audio profile for an already-bonded device This is needed because being
     * bonded doesn't automatically connect the audio profile
     */
    private fun connectA2dpProfile(device: BluetoothDevice?) {
        if (isKilled) {
            Bridge.log("LIVE: A2DP: Skipping connectA2dpProfile — SGC destroyed")
            return
        }
        if (device == null) {
            Bridge.log("LIVE: A2DP: Cannot connect - device is null")
            return
        }

        if (bluetoothAdapter == null) {
            Bridge.log("LIVE: A2DP: Cannot connect - BluetoothAdapter is null")
            return
        }

        Bridge.log("LIVE: A2DP: Requesting A2DP profile proxy for " + device.name)
        a2dpConnectAttempts = 0

        // If we already have the proxy, try to connect directly
        if (a2dpProfile != null) {
            connectA2dpWithProxy(device)
            return
        }

        // Get the A2DP profile proxy
        if (!isA2dpProxyRegistered) {
            val result =
                    bluetoothAdapter!!.getProfileProxy(
                            context,
                            a2dpServiceListener,
                            BluetoothProfile.A2DP
                    )
            if (result) {
                isA2dpProxyRegistered = true
                Bridge.log("LIVE: A2DP: Profile proxy request successful, waiting for callback")
            } else {
                Bridge.log(
                        "LIVE: A2DP: Failed to get profile proxy — Classic audio not connected"
                )
            }
        } else {
            Bridge.log("LIVE: A2DP: Proxy already registered, waiting for callback")
        }
    }

    /**
     * Drop Classic audio profiles (A2DP + HFP). App disconnect previously only closed BLE GATT /
     * the A2DP proxy, so Android Settings still showed Mentra Live as connected and the next BLE
     * reconnect fought a live Classic link (GATT 19). Bond is intentionally kept for reconnect —
     * only [forget] calls removeBond.
     */
    private fun disconnectClassicProfiles(device: BluetoothDevice?) {
        if (device == null || bluetoothAdapter == null || context == null) {
            Bridge.log("LIVE: Classic: skip profile teardown — missing device/adapter/context")
            return
        }
        Bridge.log(
                "LIVE: Classic: tearing down A2DP/HFP for " +
                        safeDeviceName(device) +
                        " (" +
                        device.address +
                        ")"
        )
        // The BLE device reference may already be cleared after a GATT drop. The tracker owns the
        // authoritative target address, so let it decide whether this teardown belongs to the
        // active Classic session instead of consulting connectedDevice.
        lastOwnClassicTeardownAt = SystemClock.elapsedRealtime()
        if (classicAudioConnectionTracker.invalidate(device.address)) {
            audioConnected = false
        }

        if (a2dpProfile != null) {
            invokeHiddenProfileDisconnect(
                    a2dpProfile!!,
                    device,
                    BluetoothA2dp::class.java,
                    "A2DP"
            )
        } else {
            requestProfileDisconnect(BluetoothProfile.A2DP, device, BluetoothA2dp::class.java, "A2DP")
        }
        // HFP/SCO often stays up after A2DP-only teardown (shows as "Bluetooth Headset" in routes).
        requestProfileDisconnect(
                BluetoothProfile.HEADSET,
                device,
                BluetoothHeadset::class.java,
                "HFP"
        )
    }

    private fun invokeHiddenProfileDisconnect(
            proxy: BluetoothProfile,
            device: BluetoothDevice,
            proxyClass: Class<*>,
            label: String
    ) {
        try {
            val state = proxy.getConnectionState(device)
            Bridge.log("LIVE: Classic: " + label + " state=" + state)
            if (state == BluetoothProfile.STATE_CONNECTED ||
                            state == BluetoothProfile.STATE_CONNECTING
            ) {
                val disconnectMethod =
                        proxyClass.getMethod("disconnect", BluetoothDevice::class.java)
                val result = disconnectMethod.invoke(proxy, device) as Boolean
                Bridge.log("LIVE: Classic: " + label + " disconnect result=" + result)
            } else {
                Bridge.log("LIVE: Classic: " + label + " already idle — nothing to disconnect")
            }
        } catch (e: Exception) {
            Bridge.log("LIVE: Classic: " + label + " disconnect error: " + e.message)
        }
    }

    private fun requestProfileDisconnect(
            profile: Int,
            device: BluetoothDevice,
            proxyClass: Class<*>,
            label: String
    ) {
        val adapter = bluetoothAdapter ?: return
        val ctx = context ?: return
        try {
            val ok =
                    adapter.getProfileProxy(
                            ctx,
                            object : BluetoothProfile.ServiceListener {
                                override fun onServiceConnected(
                                        profileType: Int,
                                        proxy: BluetoothProfile
                                ) {
                                    if (profileType != profile) {
                                        return
                                    }
                                    try {
                                        invokeHiddenProfileDisconnect(
                                                proxy,
                                                device,
                                                proxyClass,
                                                label
                                        )
                                    } finally {
                                        try {
                                            adapter.closeProfileProxy(profile, proxy)
                                        } catch (e: Exception) {
                                            Bridge.log(
                                                    "LIVE: Classic: error closing " +
                                                            label +
                                                            " proxy: " +
                                                            e.message
                                            )
                                        }
                                    }
                                }

                                override fun onServiceDisconnected(profileType: Int) {}
                            },
                            profile
                    )
            Bridge.log("LIVE: Classic: requested " + label + " proxy for disconnect, ok=" + ok)
        } catch (e: Exception) {
            Bridge.log("LIVE: Classic: failed to request " + label + " proxy: " + e.message)
        }
    }

    /** Close the A2DP profile proxy */
    private fun closeA2dpProxy() {
        if (a2dpProfile != null && bluetoothAdapter != null) {
            Bridge.log("LIVE: A2DP: Closing profile proxy")
            bluetoothAdapter!!.closeProfileProxy(BluetoothProfile.A2DP, a2dpProfile)
            a2dpProfile = null
        }
        isA2dpProxyRegistered = false
    }

    fun destroy() {
        if (postGattLifecycle { destroy() }) return
        // Nothing waiting for these glasses may reach the next ones.
        GlassesTransport.shared.peer(null)
        connectionRequestEpoch++
        Bridge.log("LIVE: Destroying MentraLiveSGC")
        unregisterWireTestReceiver()

        // Mark as killed to prevent reconnection attempts
        isKilled = true
        clearHeldBesLogs()
        classicAudioServiceDiscovery.cancel()
        // The pairing state itself lives on in MentraLivePairingStateStore.
        cancelPairingPauseTimer()
        unpairFlushRunnable?.let { handler.removeCallbacks(it) }
        unpairFlushRunnable = null
        unpairFlushPending = false

        // Stop scanning if in progress
        if (isScanning) {
            stopScan()
            emitStopScanEvent()
        }

        // CTKD Implementation: Unregister bonding receiver
        unregisterBondingReceiver()
        unregisterClassicAudioReceiver()

        // Tear down Classic (A2DP/HFP) before GATT close. Closing only the proxy left the
        // phone's system Bluetooth UI showing Mentra Live still connected.
        // BLE loss clears connectedDevice while the OS audio profiles can remain connected.
        // Use this session's existing Classic target before resetting the tracker below.
        val classicDevice = connectedDevice ?: classicAudioConnectionTracker.targetForDisconnect()?.let {
            bluetoothAdapter?.getRemoteDevice(it)
        }
        disconnectClassicProfiles(classicDevice)
        closeA2dpProxy()
        classicAudioConnectionTracker.reset()
        DeviceStore.apply("glasses", "bluetoothClassicConnected", false)

        // Stop readiness check loop
        stopReadinessCheckLoop()

        // Stop heartbeat mechanism
        stopHeartbeat()

        // Stop RSSI polling
        stopSignalStrengthPolling()

        // Stop micbeat mechanism
        stopMicBeat()

        // Stop phone audio monitor
        if (phoneAudioMonitor != null) {
            phoneAudioMonitor!!.stopMonitoring()
            Bridge.log("LIVE: 🎵 Phone audio monitor stopped")
        }

        // Clear pending descriptor writes
        pendingDescriptorWrites.clear()
        isDescriptorWriteInProgress = false
        notificationsEnabled = false

        // Cancel connection timeout
        if (connectionTimeoutRunnable != null) {
            connectionTimeoutHandler.removeCallbacks(connectionTimeoutRunnable!!)
        }

        // Cancel any pending handlers
        handler.removeCallbacksAndMessages(null)
        fileProcessingHandler.removeCallbacksAndMessages(null)
        heartbeatHandler.removeCallbacksAndMessages(null)
        rssiReadHandler.removeCallbacksAndMessages(null)
        micBeatHandler.removeCallbacksAndMessages(null)
        connectionTimeoutHandler.removeCallbacksAndMessages(null)
        testMessageHandler.removeCallbacksAndMessages(null)

        // Clean up message tracking
        pendingMessages.keys.toList().forEach { id ->
            if (pendingMessages.remove(id) != null) finishDelivery(id, false)
        }
        incomingChunkReassembler.clear()
        Bridge.log("LIVE: Cleared pending message tracking")

        // Release RGB LED control authority before disconnecting
        // DISABLED: MentraLive is not supposed to send this command
        // if (rgbLedAuthorityClaimed) {
        //     sendRgbLedControlAuthority(false);
        // }

        // Close the L2CAP channels (if open)
        closeL2capChannels()

        // Disconnect from GATT if connected
        closeGattQuietly(true)

        isConnected = false
        isConnecting = false

        // Clear the send queue
        sendQueue.clear()

        // Clear file packet reassembly buffer
        clearFilePacketBuffer()
        fileProcessingThread.quitSafely()

        // Reset state variables
        isReconnecting = false
        glassesReady = false
        glassesReadyReceived = false
        resetSecurePairingConfirmation()
        audioConnected = false
        ctkdInitiatedThisGattSession = false
        classicAudioServiceDiscovery.cancel()
        DeviceStore.apply("glasses", "fullyBooted", false)
        updateConnectionState(ConnTypes.DISCONNECTED)

        // Note: We don't null context here to prevent race conditions with BLE callbacks
        // The isKilled flag above serves as our destruction indicator
        // dataObservable = null;

        // Set connection state to disconnected
        // connectionEvent(SmartGlassesConnectionState.DISCONNECTED);

        // Clean up LC3 audio player
        if (lc3AudioPlayer != null) {
            lc3AudioPlayer!!.stopPlay()
        }

        // Clean up LC3 decoder
        if (lc3DecoderPtr != 0L) {
            Lc3Cpp.freeDecoder(lc3DecoderPtr)
            lc3DecoderPtr = 0
            Bridge.log("LIVE: Freed LC3 decoder resources")
        }
    }

    // Display methods - all stub implementations since Mentra Live has no display

    // @Override
    // public void setFontSize(SmartGlassesFontSize fontSize) {
    //     Bridge.log("LIVE: [STUB] Device has no display. Cannot set font size: " + fontSize);
    // }

    fun sendButtonPhotoSettings(size: String?) {
        sendButtonPhotoSettings(null, size)
    }

    fun sendButtonPhotoSettings(requestId: String?, size: String?) {
        sendButtonPhotoSettings(
            requestId,
            size,
            null,
            null,
            null,
            null,
            null,
            null,
            null,
            null,
            null,
            null,
            false,
        )
    }

    fun sendButtonPhotoSettings(
        requestId: String?,
        size: String?,
        mfnr: Boolean?,
        zsl: Boolean?,
        noiseReduction: Boolean?,
        edgeEnhancement: Boolean?,
        ispDigitalGain: Int?,
        ispAnalogGain: String?,
        aeExposureDivisor: Int?,
        isoCap: Int?,
        compress: String?,
        sound: Boolean?,
        resetCaptureTuning: Boolean,
    ) {
        val command = JSONObject()
        try {
            command.put("type", "button_photo_setting")
            if (requestId != null && !requestId.isEmpty()) {
                command.put("request_id", requestId)
            }
            if (size != null) {
                command.put("size", size)
            }
            if (mfnr != null) {
                command.put("mfnr", mfnr)
            }
            if (zsl != null) {
                command.put("zsl", zsl)
            }
            if (noiseReduction != null) {
                command.put("noiseReduction", noiseReduction)
            }
            if (edgeEnhancement != null) {
                command.put("edgeEnhancement", edgeEnhancement)
            }
            if (ispDigitalGain != null) {
                command.put("ispDigitalGain", ispDigitalGain)
            }
            if (!ispAnalogGain.isNullOrEmpty()) {
                command.put("ispAnalogGain", ispAnalogGain)
            }
            if (aeExposureDivisor != null && aeExposureDivisor > 1) {
                command.put("aeExposureDivisor", aeExposureDivisor)
            }
            if (isoCap != null && isoCap > 0) {
                command.put("isoCap", isoCap)
            }
            if (!compress.isNullOrEmpty()) {
                command.put("compress", PhotoCompression.fromValue(compress).value)
            }
            if (sound != null) {
                command.put("sound", sound)
            }
            if (resetCaptureTuning) {
                command.put("resetCaptureTuning", true)
            }
            sendJson(command, true)
        } catch (e: Exception) {
            Log.e(TAG, "Error sending button photo settings", e)
        }
    }

    override fun sendButtonVideoRecordingSettings() {
        try {
            val videoSettingsObj = DeviceStore.get("bluetooth", "button_video_settings")
            var videoWidth = 1920 // defaults
            var videoHeight = 1080
            var videoFps = 30

            if (videoSettingsObj is Map<*, *>) {
                @Suppress("UNCHECKED_CAST") val videoSettings = videoSettingsObj as Map<String, Any>
                videoWidth = (videoSettings.getOrDefault("width", videoWidth) as Number).toInt()
                videoHeight = (videoSettings.getOrDefault("height", videoHeight) as Number).toInt()
                videoFps = (videoSettings.getOrDefault("fps", videoFps) as Number).toInt()
            } else {
                val width = DeviceStore.get("bluetooth", "button_video_width")
                val height = DeviceStore.get("bluetooth", "button_video_height")
                val fps = DeviceStore.get("bluetooth", "button_video_fps")
                if (width is Number) {
                    videoWidth = width.toInt()
                }
                if (height is Number) {
                    videoHeight = height.toInt()
                }
                if (fps is Number) {
                    videoFps = fps.toInt()
                }
            }
            sendButtonVideoRecordingSettings(null, videoWidth, videoHeight, videoFps)
        } catch (e: Exception) {
            Log.e(TAG, "❌ [SETTINGS_SYNC] Error sending button video recording settings", e)
        }
    }

    fun sendButtonVideoRecordingSettings(
            requestId: String?,
            videoWidth: Int,
            videoHeight: Int,
            videoFps: Int
    ) {
        try {
            Bridge.log(
                    "LIVE: 🎥 [SETTINGS_SYNC] Sending button video recording settings: " +
                            videoWidth +
                            "x" +
                            videoHeight +
                            "@" +
                            videoFps +
                            "fps"
            )

            val json = JSONObject()
            json.put("type", "button_video_recording_setting")
            if (requestId != null && !requestId.isEmpty()) {
                json.put("request_id", requestId)
            }
            val settings = JSONObject()
            settings.put("width", videoWidth)
            settings.put("height", videoHeight)
            settings.put("fps", videoFps)
            json.put("params", settings)
            Bridge.log("LIVE: 📤 [SETTINGS_SYNC] BLE packet prepared: " + json.toString())
            sendJson(json)
            Bridge.log("LIVE: ✅ [SETTINGS_SYNC] Video settings transmitted via BLE")
        } catch (e: JSONException) {
            Log.e(TAG, "❌ [SETTINGS_SYNC] Error sending button video recording settings", e)
        }
    }

    override fun sendText(text: String) {
        Bridge.log("LIVE: [STUB] Device has no display. Text would show: " + text)
    }

    override fun sendTextWall(text: String) {
        Bridge.log("LIVE: [STUB] Device has no display. Text wall would show: " + text)
    }

    fun displayBitmap(bitmap: Bitmap) {
        Bridge.log("LIVE: [STUB] Device has no display. Cannot display bitmap.")
    }

    fun displayTextLine(text: String) {
        Bridge.log("LIVE: [STUB] Device has no display. Text line would show: " + text)
    }

    fun displayReferenceCardSimple(title: String, body: String) {
        Bridge.log("LIVE: [STUB] Device has no display. Reference card would show: " + title)
    }

    override fun setBrightness(level: Int, autoMode: Boolean) {
        Bridge.log("LIVE: [STUB] Device has no display. Cannot set brightness: " + level)
    }

    fun showHomeScreen() {
        Bridge.log("LIVE: [STUB] Device has no display. Cannot show home screen.")
    }

    fun blankScreen() {
        Bridge.log("LIVE: [STUB] Device has no display. Cannot blank screen.")
    }

    fun displayRowsCard(rowStrings: Array<String>) {
        Bridge.log(
                "LIVE: [STUB] Device has no display. Cannot display rows card with " +
                        rowStrings.size +
                        " rows"
        )
    }

    fun showNaturalLanguageCommandScreen(prompt: String, naturalLanguageArgs: String) {
        Bridge.log(
                "LIVE: [STUB] Device has no display. Cannot show natural language command screen: " +
                        prompt
        )
    }

    fun updateNaturalLanguageCommandScreen(naturalLanguageArgs: String) {
        Bridge.log(
                "LIVE: [STUB] Device has no display. Cannot update natural language command screen"
        )
    }

    fun scrollingTextViewIntermediateText(text: String) {
        Bridge.log("LIVE: [STUB] Device has no display. Cannot display scrolling text: " + text)
    }

    fun displayPromptView(title: String, options: Array<String>) {
        Bridge.log("LIVE: [STUB] Device has no display. Cannot display prompt view: " + title)
    }

    fun displayCustomContent(json: String) {
        Bridge.log("LIVE: [STUB] Device has no display. Cannot display custom content")
    }

    override fun clearDisplay() {
        Log.w(TAG, "MentraLiveSGC does not support clearDisplay")
    }

    fun displayReferenceCardImage(title: String, body: String, imgUrl: String) {
        Bridge.log(
                "LIVE: [STUB] Device has no display. Reference card with image would show: " + title
        )
    }

    override fun sendDoubleTextWall(top: String, bottom: String) {
        Bridge.log(
                "LIVE: [STUB] Device has no display. Double text wall would show: " +
                        top +
                        " / " +
                        bottom
        )
    }

    fun displayBulletList(title: String, bullets: Array<String>) {
        Bridge.log(
                "LIVE: [STUB] Device has no display. Bullet list would show: " +
                        title +
                        " with " +
                        bullets.size +
                        " items"
        )
    }

    fun startScrollingTextViewMode(title: String) {
        Bridge.log(
                "LIVE: [STUB] Device has no display. Scrolling text view would start with: " + title
        )
    }

    fun scrollingTextViewFinalText(text: String) {
        Bridge.log("LIVE: [STUB] Device has no display. Scrolling text view would show: " + text)
    }

    fun stopScrollingTextViewMode() {
        // Not supported on Mentra Live
    }

    /**
     * Enable or disable receiving custom GATT audio from the glasses microphone.
     * @param enable True to enable, false to disable.
     */
    fun sendEnableCustomAudioTxMessage(enable: Boolean) {
        if (isMentraLive2()) {
            sendMessage(Nodes.BES, MessageType.CUSTOM_AUDIO_TX, JSONObject().put("enable", enable))
            return
        }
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

    /**
     * Enable or disable audio playback through phone speakers when receiving LC3 audio from
     * glasses. This allows you to hear what the glasses microphone is picking up in real-time.
     * @param enable True to enable audio playback, false to disable.
     */
    fun enableAudioPlayback(enable: Boolean) {
        audioPlaybackEnabled = enable
        if (enable) {
            Bridge.log("LIVE: 🔊 Audio playback enabled")
            if (lc3AudioPlayer != null) {
                lc3AudioPlayer!!.startPlay()
                Bridge.log("LIVE: 🔊 LC3 audio player started")
            } else {
                Bridge.log("LIVE: ⚠️ LC3 audio player is null - playback not available")
            }
        } else {
            Bridge.log("LIVE: 🔊 Audio playback disabled")
            if (lc3AudioPlayer != null) {
                lc3AudioPlayer!!.stopPlay()
                Bridge.log("LIVE: 🔊 LC3 audio player stopped")
            }
        }
    }

    /**
     * Check if audio playback is currently enabled.
     * @return True if audio playback is enabled, false otherwise.
     */
    fun isAudioPlaybackEnabled(): Boolean {
        return audioPlaybackEnabled
    }

    /**
     * Set the volume for audio playback.
     * @param volume Volume level from 0.0f (muted) to 1.0f (full volume).
     */
    fun setAudioPlaybackVolume(volume: Float) {
        if (lc3AudioPlayer != null) {
            // Clamp volume to valid range
            val clampedVolume = Math.max(0.0f, Math.min(1.0f, volume))
            // Note: LC3Player doesn't have setVolume method, using system volume
            Bridge.log(
                    "LIVE: Audio playback volume request: " +
                            clampedVolume +
                            " (handled by system volume)"
            )
        }
    }

    /**
     * Get the current audio playback volume.
     * @return Current volume level from 0.0f to 1.0f.
     */
    fun getAudioPlaybackVolume(): Float {
        // Note: LC3Player doesn't have a getVolume method, so we'll return a default
        // In a real implementation, you might want to track this separately
        return 1.0f // Default to full volume
    }

    /** Stop any currently playing audio immediately. */
    fun stopAudioPlayback() {
        if (lc3AudioPlayer != null) {
            lc3AudioPlayer!!.stopPlay()
            Bridge.log("LIVE: Audio playback stopped")
        }
    }

    /**
     * Check if audio is currently playing.
     * @return True if audio is currently playing, false otherwise.
     */
    fun isAudioPlaying(): Boolean {
        return lc3AudioPlayer != null && audioPlaybackEnabled
    }

    /** Pause audio playback. */
    fun pauseAudioPlayback() {
        if (lc3AudioPlayer != null) {
            lc3AudioPlayer!!.stopPlay()
            Bridge.log("LIVE: Audio playback paused")
        }
    }

    /** Resume audio playback. */
    fun resumeAudioPlayback() {
        if (lc3AudioPlayer != null) {
            lc3AudioPlayer!!.startPlay()
            Bridge.log("LIVE: Audio playback resumed")
        }
    }

    /**
     * Get audio playback statistics and status information.
     * @return JSONObject containing audio playback information.
     */
    fun getAudioPlaybackStatus(): JSONObject {
        val status = JSONObject()
        try {
            status.put("enabled", audioPlaybackEnabled)
            status.put("playing", isAudioPlaying())
            status.put("volume", getAudioPlaybackVolume())
            status.put("initialized", lc3AudioPlayer != null)
            status.put("playerType", "LC3Player")
        } catch (e: JSONException) {
            Log.e(TAG, "Error creating audio playback status JSON", e)
        }
        return status
    }

    /**
     * Enable or disable rolling audio recording When enabled, saves the last 20 seconds of audio as
     * M4A file every 20 seconds
     * @param enable True to enable rolling recording, false to disable
     */
    fun enableRollingRecording(enable: Boolean) {
        rollingRecordingEnabled = enable
        if (lc3AudioPlayer != null) {
            lc3AudioPlayer!!.enableRollingRecording(enable)
            Bridge.log("LIVE: 🎙️ Rolling recording " + (if (enable) "ENABLED" else "DISABLED"))
        } else {
            Bridge.log("LIVE: ⚠️ Cannot enable rolling recording - LC3 player not initialized")
        }
    }

    /**
     * Check if rolling recording is currently enabled.
     * @return True if rolling recording is enabled, false otherwise.
     */
    fun isRollingRecordingEnabled(): Boolean {
        return rollingRecordingEnabled
    }

    fun requestReadyK900() {
        try {
            val cmdObject = JSONObject()
            cmdObject.put("C", "cs_hrt") // Video command
            // cmdObject.put("W", 1);        // Wake up MTK system
            cmdObject.put("B", "") // Add the body
            val jsonStr = cmdObject.toString()
            Bridge.log("LIVE: Sending hrt command: " + jsonStr)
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

    fun keepAwake() {
        try {
            val json = JSONObject()
            json.put("type", "keep_awake")
            sendJson(json, true)
        } catch (e: JSONException) {
            Log.e(TAG, "Error creating keep_awake command", e)
        }
    }

    fun requestBatteryK900() {
        if (isMentraLive2()) {
            besRequest(MessageType.BATTERY)
            return
        }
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

    /**
     * A BES command's body object: on Mentra Live 2 the message body itself, which carries its
     * fields at the top level; on Mentra Live the K900 frame's "B" object.
     */
    private fun besBody(json: JSONObject): JSONObject? = if (isMentraLive2()) json else json.optJSONObject("B")

    private fun optK900Body(json: JSONObject?): JSONObject? {
        if (json != null && isMentraLive2()) return json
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

    private fun cancelGlassesMediaVolumeTimeoutLocked() {
        if (glassesMediaVolumeTimeoutRunnable != null) {
            handler.removeCallbacks(glassesMediaVolumeTimeoutRunnable!!)
            glassesMediaVolumeTimeoutRunnable = null
        }
    }

    /** Starts the reply timeout once the volume command has left the send queue. */
    private fun startGlassesMediaVolumeTimeoutOnceSent() {
        synchronized(glassesMediaVolumeLock) {
            if (pendingGetGlassesVolumeSuccess != null || pendingSetGlassesVolumeSuccess != null) {
                scheduleGlassesMediaVolumeTimeoutLocked()
            }
        }
    }

    private fun scheduleGlassesMediaVolumeTimeoutLocked() {
        cancelGlassesMediaVolumeTimeoutLocked()
        glassesMediaVolumeTimeoutRunnable = Runnable {
            var gOk: Consumer<Map<String, Any>>? = null
            var gErr: Consumer<String>? = null
            var sOk: Consumer<Map<String, Any>>? = null
            var sErr: Consumer<String>? = null
            synchronized(glassesMediaVolumeLock) {
                gOk = pendingGetGlassesVolumeSuccess
                gErr = pendingGetGlassesVolumeError
                sOk = pendingSetGlassesVolumeSuccess
                sErr = pendingSetGlassesVolumeError
                pendingGetGlassesVolumeSuccess = null
                pendingGetGlassesVolumeError = null
                pendingSetGlassesVolumeSuccess = null
                pendingSetGlassesVolumeError = null
                cancelGlassesMediaVolumeTimeoutLocked()
            }
            if (gErr != null) {
                handler.post { gErr!!.accept("glasses_volume_timeout") }
            }
            if (sErr != null) {
                handler.post { sErr!!.accept("glasses_volume_timeout") }
            }
        }
        handler.postDelayed(
                glassesMediaVolumeTimeoutRunnable!!,
                GLASSES_MEDIA_VOLUME_TIMEOUT_MS.toLong()
        )
    }

    private fun sendGlassesMediaVolumeGetCommand(): Boolean {
        try {
            val cmdObject = JSONObject()
            if (isMentraLive2()) {
                return besRequest(MessageType.VOLUME, onSent = ::startGlassesMediaVolumeTimeoutOnceSent)
            }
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

    private fun sendGlassesMediaVolumeSetCommand(level: Int): Boolean {
        val clamped = Math.max(0, Math.min(15, level))
        try {
            if (isMentraLive2()) {
                return besRequest(MessageType.SET_VOLUME, JSONObject().put("volume", clamped), ::startGlassesMediaVolumeTimeoutOnceSent)
            }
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

    private fun handleSrGetvol(json: JSONObject) {
        val body = optK900Body(json)
        val vol = if (body != null) body.optInt("vol", -1) else -1
        var status = json.optInt("S", -1)
        if (status < 0 && body != null) {
            status = body.optInt("S", -1)
        }
        answerGlassesVolume(vol, status)
    }

    /** Answers the pending glasses volume read with [vol] (0-15). */
    private fun answerGlassesVolume(vol: Int, status: Int) {
        var ok: Consumer<Map<String, Any>>? = null
        var err: Consumer<String>? = null
        synchronized(glassesMediaVolumeLock) {
            if (pendingGetGlassesVolumeSuccess == null) {
                Bridge.log(
                        "LIVE: sr_getvol with no pending request (status=" +
                                status +
                                ", vol=" +
                                vol +
                                ")"
                )
                return
            }
            ok = pendingGetGlassesVolumeSuccess
            err = pendingGetGlassesVolumeError
            pendingGetGlassesVolumeSuccess = null
            pendingGetGlassesVolumeError = null
            cancelGlassesMediaVolumeTimeoutLocked()
        }

        if (vol < 0 || vol > 15) {
            Bridge.log("LIVE: sr_getvol invalid vol=" + vol)
            if (err != null) {
                handler.post { err!!.accept("glasses_volume_invalid_response") }
            }
            return
        }

        val map = HashMap<String, Any>()
        map["level"] = vol
        map["statusCode"] = status
        Bridge.log("LIVE: sr_getvol received vol=" + vol + " (0-15), statusCode=" + status)
        if (ok != null) {
            handler.post { ok!!.accept(map) }
        }
    }

    private fun handleSrVol(json: JSONObject) {
        val status = json.optInt("S", -1)

        var ok: Consumer<Map<String, Any>>? = null
        synchronized(glassesMediaVolumeLock) {
            if (pendingSetGlassesVolumeSuccess == null) {
                Bridge.log("LIVE: sr_vol with no pending request (status=" + status + ")")
                return
            }
            ok = pendingSetGlassesVolumeSuccess
            pendingSetGlassesVolumeSuccess = null
            pendingSetGlassesVolumeError = null
            cancelGlassesMediaVolumeTimeoutLocked()
        }

        val map = HashMap<String, Any>()
        map["statusCode"] = status
        if (ok != null) {
            handler.post { ok!!.accept(map) }
        }
    }

    /** Read glasses media step volume (0–15) via K900 cs_getvol / sr_getvol. */
    fun getGlassesMediaVolume(onSuccess: Consumer<Map<String, Any>>, onError: Consumer<String>) {
        if (!GlassesTransport.shared.reachable()) {
            handler.post { onError.accept("glasses_not_ready") }
            return
        }
        synchronized(glassesMediaVolumeLock) {
            if (pendingGetGlassesVolumeSuccess != null || pendingSetGlassesVolumeSuccess != null) {
                handler.post { onError.accept("glasses_volume_busy") }
                return
            }
            pendingGetGlassesVolumeSuccess = onSuccess
            pendingGetGlassesVolumeError = onError
        }
        if (!sendGlassesMediaVolumeGetCommand()) {
            synchronized(glassesMediaVolumeLock) {
                pendingGetGlassesVolumeSuccess = null
                pendingGetGlassesVolumeError = null
                cancelGlassesMediaVolumeTimeoutLocked()
            }
            handler.post { onError.accept("glasses_volume_send_failed") }
        }
    }

    /** Set glasses media step volume (0–15) via K900 cs_vol / sr_vol. */
    fun setGlassesMediaVolume(
            level: Int,
            onSuccess: Consumer<Map<String, Any>>,
            onError: Consumer<String>
    ) {
        if (!GlassesTransport.shared.reachable()) {
            handler.post { onError.accept("glasses_not_ready") }
            return
        }
        synchronized(glassesMediaVolumeLock) {
            if (pendingGetGlassesVolumeSuccess != null || pendingSetGlassesVolumeSuccess != null) {
                handler.post { onError.accept("glasses_volume_busy") }
                return
            }
            pendingSetGlassesVolumeSuccess = onSuccess
            pendingSetGlassesVolumeError = onError
        }
        if (!sendGlassesMediaVolumeSetCommand(level)) {
            synchronized(glassesMediaVolumeLock) {
                pendingSetGlassesVolumeSuccess = null
                pendingSetGlassesVolumeError = null
                cancelGlassesMediaVolumeTimeoutLocked()
            }
            handler.post { onError.accept("glasses_volume_send_failed") }
        }
    }

    // ---------------------------------------
    // Power Control Methods
    // ---------------------------------------

    /**
     * Send shutdown command to the glasses. This will initiate a graceful shutdown of the device.
     */
    override fun sendShutdown() {
        Bridge.log("LIVE: 🔌 Sending shutdown command to glasses")
        try {
            val json = JSONObject()
            json.put("type", "shutdown")
            sendJson(json)
        } catch (e: JSONException) {
            Log.e(TAG, "Error creating shutdown command", e)
        }
    }

    /** Send reboot command to the glasses. This will initiate a reboot of the device. */
    override fun sendReboot() {
        Bridge.log("LIVE: 🔄 Sending reboot command to glasses")
        // Mentra Live 2: reboot is the update wire's request; the client replies, then reboots.
        if (isMentraLive2()) {
            requestMessage(Nodes.ASG, MessageType.REBOOT, JSONObject()) {}
            return
        }
        try {
            val json = JSONObject()
            json.put("type", "reboot")
            sendJson(json)
        } catch (e: JSONException) {
            Log.e(TAG, "Error creating reboot command", e)
        }
    }

    // ---------------------------------------
    // IMU Methods
    // ---------------------------------------

    /**
     * Request a single IMU reading from the glasses Power-optimized: sensors turn on briefly then
     * off
     */
    fun requestImuSingle() {
        Bridge.log("LIVE: Requesting single IMU reading")
        try {
            val json = JSONObject()
            json.put("type", "imu_single")
            sendJson(json)
        } catch (e: JSONException) {
            Log.e(TAG, "Error creating IMU single request", e)
        }
    }

    /**
     * Start IMU streaming from the glasses
     * @param rateHz Sampling rate in Hz (1-100)
     * @param batchMs Batching period in milliseconds (0-1000)
     */
    fun startImuStream(rateHz: Int, batchMs: Long) {
        Bridge.log("LIVE: Starting IMU stream: " + rateHz + "Hz, batch: " + batchMs + "ms")
        try {
            val json = JSONObject()
            json.put("type", "imu_stream_start")
            json.put("rate_hz", rateHz)
            json.put("batch_ms", batchMs)
            sendJson(json)
        } catch (e: JSONException) {
            Log.e(TAG, "Error creating IMU stream start request", e)
        }
    }

    /** Stop IMU streaming from the glasses */
    fun stopImuStream() {
        Bridge.log("LIVE: Stopping IMU stream")
        try {
            val json = JSONObject()
            json.put("type", "imu_stream_stop")
            sendJson(json)
        } catch (e: JSONException) {
            Log.e(TAG, "Error creating IMU stream stop request", e)
        }
    }

    /**
     * Subscribe to gesture detection on the glasses Power-optimized: uses accelerometer-only at low
     * rate
     * @param gestures List of gestures to detect ("head_up", "head_down", "nod_yes", "shake_no")
     */
    fun subscribeToImuGestures(gestures: List<String>) {
        Bridge.log("LIVE: Subscribing to IMU gestures: " + gestures)
        try {
            val json = JSONObject()
            json.put("type", "imu_subscribe_gesture")
            json.put("gestures", JSONArray(gestures))
            sendJson(json)
        } catch (e: JSONException) {
            Log.e(TAG, "Error creating IMU gesture subscription", e)
        }
    }

    /** Unsubscribe from all gesture detection */
    fun unsubscribeFromImuGestures() {
        Bridge.log("LIVE: Unsubscribing from IMU gestures")
        try {
            val json = JSONObject()
            json.put("type", "imu_unsubscribe_gesture")
            sendJson(json)
        } catch (e: JSONException) {
            Log.e(TAG, "Error creating IMU gesture unsubscription", e)
        }
    }

    /** Handle IMU response from glasses */
    private fun handleImuResponse(json: JSONObject) {
        try {
            val type = json.getString("type")

            when (type) {
                "imu_response" ->
                        // Single IMU reading
                        handleSingleImuData(json)
                "imu_stream_response" ->
                        // Stream of IMU readings
                        handleStreamImuData(json)
                "imu_gesture_response" ->
                        // Gesture detected
                        handleImuGesture(json)
                "imu_gesture_subscribed" ->
                        // Gesture subscription confirmed
                        Bridge.log(
                                "LIVE: IMU gesture subscription confirmed: " +
                                        json.optJSONArray("gestures")
                        )
                "imu_ack" ->
                        // Command acknowledgment
                        Bridge.log("LIVE: IMU command acknowledged: " + json.optString("message"))
                "imu_error" ->
                        // Error response
                        Log.e(TAG, "IMU error: " + json.optString("error"))
                else -> Log.w(TAG, "Unknown IMU response type: " + type)
            }
        } catch (e: JSONException) {
            Log.e(TAG, "Error handling IMU response", e)
        }
    }

    private fun handleSingleImuData(json: JSONObject) {
        try {
            // Extract IMU data
            val accel = json.getJSONArray("accel")
            val gyro = json.getJSONArray("gyro")
            val mag = json.getJSONArray("mag")
            val quat = json.getJSONArray("quat")
            val euler = json.getJSONArray("euler")

            Log.d(
                    TAG,
                    String.format(
                            "IMU Single Reading - Accel: [%.2f, %.2f, %.2f], Euler: [%.1f°, %.1f°, %.1f°]",
                            accel.getDouble(0),
                            accel.getDouble(1),
                            accel.getDouble(2),
                            euler.getDouble(0),
                            euler.getDouble(1),
                            euler.getDouble(2)
                    )
            )

            // Send IMU data event via Bridge (matches iOS emitImuDataEvent)
            val accelArray =
                    doubleArrayOf(accel.getDouble(0), accel.getDouble(1), accel.getDouble(2))
            val gyroArray = doubleArrayOf(gyro.getDouble(0), gyro.getDouble(1), gyro.getDouble(2))
            val magArray = doubleArrayOf(mag.getDouble(0), mag.getDouble(1), mag.getDouble(2))
            val quatArray =
                    doubleArrayOf(
                            quat.getDouble(0),
                            quat.getDouble(1),
                            quat.getDouble(2),
                            quat.getDouble(3)
                    )
            val eulerArray =
                    doubleArrayOf(euler.getDouble(0), euler.getDouble(1), euler.getDouble(2))

            Bridge.sendImuDataEvent(
                    accelArray,
                    gyroArray,
                    magArray,
                    quatArray,
                    eulerArray,
                    System.currentTimeMillis()
            )
        } catch (e: JSONException) {
            Log.e(TAG, "Error parsing single IMU data", e)
        }
    }

    private fun jsonArrayToDoubleArray(source: JSONArray?, expectedLength: Int): DoubleArray {
        if (source == null) {
            return DoubleArray(0)
        }
        val length = Math.min(expectedLength, source.length())
        val out = DoubleArray(length)
        for (i in 0 until length) {
            out[i] = source.optDouble(i, 0.0)
        }
        return out
    }

    private fun handleStreamImuData(json: JSONObject) {
        try {
            val readings = json.getJSONArray("readings")

            for (i in 0 until readings.length()) {
                val reading = readings.getJSONObject(i)
                handleSingleImuData(reading)
            }
        } catch (e: JSONException) {
            Log.e(TAG, "Error parsing stream IMU data", e)
        }
    }

    private fun handleImuGesture(json: JSONObject) {
        try {
            val gesture = json.getString("gesture")
            val timestamp = json.optLong("timestamp", System.currentTimeMillis())

            Bridge.log("LIVE: IMU Gesture detected: " + gesture)

            // Send IMU gesture event via Bridge (matches iOS emitImuGestureEvent)
            Bridge.sendImuGestureEvent(gesture, timestamp)
        } catch (e: JSONException) {
            Log.e(TAG, "Error parsing IMU gesture", e)
        }
    }

    /** Negotiated K900 STRING length endianness for outbound frames to the glasses. */
    private fun k900LengthEndian(): K900LengthCodec.Endian =
            if (peerK900Le) K900LengthCodec.Endian.LE else K900LengthCodec.Endian.BE

    /**
     * Parse a {@code wire_caps} object from a version_info/glasses_ready message and update the
     * negotiated per-link endianness and binary support. Missing wire_caps leaves the legacy
     * defaults (BE, no binary) untouched so older glasses keep working.
     */
    /**
     * Drop every negotiated wire-session artifact and bump the session generation so
     * scheduled callbacks from the old session stand down. Called on BLE disconnect and on
     * glasses_ready: the glasses run onTransportReset() before sending glasses_ready, so a
     * mid-link ASG restart (no BLE disconnect) resets THEIR side to legacy framing - the
     * phone must treat every glasses_ready as a new wire epoch and renegotiate (bounded by
     * the per-session handshake attempt cap) instead of trusting stale v2-active state.
     */
    private fun resetWireNegotiationState() {
        incomingChunkReassembler.clear()
        peerWireProtocolVersion = 0
        useBinaryWireProtocol = false
        wireHandshakeQueued = false
        wireHandshakeAttempts = 0
        wireSessionGeneration++
        peerK900Le = false
        peerWireCapsBinary = false
        peerFilePayloadV2 = false
        peerWearTuning = false
        peerMicTuning = false
        micTuningGeneration = 0
        BleJsonCompact.resetSession()
        wireHandshakeSentGeneration = -1
    }

    /**
     * A glasses_ready that echoes a readyId answers a phone_ready exchange. The answer to the
     * exchange the phone is waiting on, and any answer from a glasses process other than the one
     * this link last handled (an asg restart resets for every exchange it first sees), followed a
     * transport reset. Any other answer repeats an exchange that process already reset for, or one
     * superseded by the pending exchange, whose answer is still to come.
     */
    private fun isRepeatedGlassesReady(readyId: String, sid: String?): Boolean =
            readyId != pendingReadyId && sid == readyGlassesSessionId

    private fun resetReadinessExchange() {
        pendingReadyId = null
        readyGlassesSessionId = null
    }

    /** Sends phone_ready to (re)start the glasses-driven readiness flow. */
    private fun sendPhoneReady(reason: String) {
        val readyId = pendingReadyId ?: UUID.randomUUID().toString()
        pendingReadyId = readyId
        Bridge.log(
                "LIVE: 📱 Sending phone_ready to glasses ($reason, exchange $readyId) - " +
                        "waiting for glasses_ready response"
        )
        markPairingTiming("phone_ready_sent", "reason=$reason queueSize=${sendQueue.size}")
        val readyMsg = JSONObject()
        readyMsg.put("type", "phone_ready")
        readyMsg.put("timestamp", System.currentTimeMillis())
        readyMsg.put("readyId", readyId)
        sendJson(readyMsg, true)
    }

    /**
     * Tracks the glasses process session id (`sid`) and re-runs the phone-driven readiness
     * flow when it changes under a live BLE link. The BES holds the link across asg_client
     * restarts (APK OTA, crash recovery), so a restarted glasses process is invisible to
     * transport state; the sid is the explicit protocol signal.
     *
     * Tri-state by design (retro-compat with pre-sid glasses builds):
     * - no `sid` key: legacy glasses - do nothing, today's behavior;
     * - sid appears where none was known on an ESTABLISHED session: the glasses just
     *   updated from a pre-sid build and restarted - treat as a restart (this is the
     *   upgrade OTA itself);
     * - sid differs from the recorded one: the glasses restarted - treat as a restart;
     * - same sid: same process, no action.
     *
     * A restart is handled as a LOGICAL session reset: send phone_ready immediately
     * (instead of waiting for the next sr_hrt heartbeat, and bypassing its stale
     * glassesReady suppression); the returning glasses_ready runs the full existing
     * remote-wire-reset flow. glassesReady/fullyBooted are deliberately left untouched -
     * the physical link never dropped, so the connection UI must not flap. The RN layer
     * is notified so the OTA coordinator can treat it as its reconnect edge.
     */
    private fun handleGlassesSessionId(json: JSONObject) {
        val sid = json.optString("sid", "")
        if (sid.isEmpty()) return
        val previous = glassesSessionId
        if (sid == previous) return
        glassesSessionId = sid
        if (previous == null && !readinessCompletedThisBleSession) {
            // First sid of a fresh BLE session before readiness completes: the normal
            // pairing/readiness flow is already running - just record it.
            return
        }
        Bridge.log(
                "LIVE: 🔁 Glasses session changed (${previous ?: "<pre-sid build>"} -> $sid) - " +
                        "asg restarted under a live link, re-running readiness"
        )
        sendPhoneReady("glasses session changed")
        try {
            val payload = HashMap<String, Any>()
            payload["previous_sid"] = previous ?: ""
            payload["sid"] = sid
            Bridge.sendTypedMessage("glasses_session_changed", payload)
        } catch (e: Exception) {
            Log.e(TAG, "Error emitting glasses_session_changed", e)
        }
    }

    private fun parsePeerWireCaps(json: JSONObject) {
        val caps = json.optJSONObject("wire_caps") ?: return
        if (caps.optBoolean("k900_le", false)) {
            if (!peerK900Le) {
                peerK900Le = true
                Bridge.log("LIVE: wire_caps negotiated k900 endian=LE")
            }
        }
        if (caps.has("binary")) {
            peerWireCapsBinary = caps.optBoolean("binary", false)
        }
        if (caps.has("file_payload_v2")) {
            peerFilePayloadV2 = caps.optBoolean("file_payload_v2", false)
        }
        if (caps.has("wear_tuning") && !peerWearTuning) {
            // Firmware advertises this as a JSON bool (`true`), not `1`.
            // optInt("wear_tuning") returns 0 for a boolean and used to
            // no-op every Super Mode wear button.
            peerWearTuning = jsonFlagOn(caps, "wear_tuning")
            if (peerWearTuning) {
                Bridge.log("LIVE: wire_caps wear_tuning supported")
                // Nothing to push: wear reporting starts off on the glasses
                // and stays off until the tuning screen asks for it. One read
                // per link: the flag is cleared on every wire epoch, but the
                // glasses only forget tuning on BLE disconnect.
                if (!wearTuningQueriedThisLink) {
                    wearTuningQueriedThisLink = true
                    requestWearTuning()
                }
            }
        }
        if (caps.has("mic_tuning") && !peerMicTuning) {
            peerMicTuning = jsonFlagOn(caps, "mic_tuning")
            if (peerMicTuning) {
                // Caps can arrive after the on-connect batch already ran, in
                // which case the tuning send was skipped. Do it now.
                Bridge.log("LIVE: wire_caps mic_tuning supported")
                sendMicTuningSetting()
            }
        }
    }

    private fun advertiseFilePayloadCapabilityToBes() {
        if (!peerFilePayloadV2) return
        if (isMentraLive2()) return // Mentra Live 2's files don't go through the BES's K900 frames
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

    private fun maybeSendWireHandshake() {
        // Only attempt the v2 binary handshake once the glasses have advertised binary support via
        // wire_caps. Older builds that report build>=5 but lack wire_caps stay on the legacy path.
        if (buildNumberInt < 5 ||
                        !peerWireCapsBinary ||
                        wireHandshakeQueued ||
                        peerWireProtocolVersion >= BleWireProtocol.PROTOCOL_V2
        ) {
            return
        }
        sendWireHandshake()
    }

    private fun sendWireHandshake() {
        if (buildNumberInt < 5) {
            return
        }
        try {
            val payload = BleWireProtocol.HANDSHAKE_PAYLOAD_V2.toByteArray(StandardCharsets.UTF_8)
            var flags = BleWireProtocol.BLE_WIRE_FLAG_HANDSHAKE.toInt()
            flags = flags or BleWireProtocol.BLE_WIRE_FLAG_FIRST_FRAG.toInt()
            flags = flags or BleWireProtocol.BLE_WIRE_FLAG_LAST_FRAG.toInt()
            val packed =
                    K900ProtocolUtils.packBinaryFragment(
                            flags.toByte(),
                            0,
                            0,
                            1,
                            payload
                    )
            Bridge.log("LIVE: Sending BLE wire v2 handshake")
            markPairingTiming(
                    "wire_handshake_sent",
                    "attempt=${wireHandshakeAttempts + 1} queueSize=${sendQueue.size}"
            )
            wireHandshakeQueued = true
            wireHandshakeSentGeneration = wireSessionGeneration
            queueData(packed, null)
            // The handshake and its reply are fire-and-forget binary frames with no ACK
            // tracking; if either is lost, wireHandshakeQueued would block every future
            // attempt and the session would silently stay on the legacy string wire.
            // Re-arm after a grace period so negotiation can retry, bounded per session
            // so a peer that advertises binary but never answers doesn't get pinged
            // forever (later caps/version triggers may still retry explicitly).
            wireHandshakeAttempts++
            val scheduledGeneration = wireSessionGeneration
            handler.postDelayed(
                    {
                        if (scheduledGeneration == wireSessionGeneration &&
                                        wireHandshakeQueued &&
                                        peerWireProtocolVersion < BleWireProtocol.PROTOCOL_V2
                        ) {
                            Bridge.log(
                                    "LIVE: BLE wire v2 handshake unanswered after " +
                                            WIRE_HANDSHAKE_RETRY_GRACE_MS +
                                            "ms (attempt " +
                                            wireHandshakeAttempts +
                                            "/" +
                                            WIRE_HANDSHAKE_MAX_ATTEMPTS +
                                            ") - re-arming"
                            )
                            markPairingTiming(
                                    "wire_handshake_unanswered",
                                    "attempt=$wireHandshakeAttempts queueSize=${sendQueue.size}"
                            )
                            wireHandshakeQueued = false
                            if (wireHandshakeAttempts < WIRE_HANDSHAKE_MAX_ATTEMPTS) {
                                maybeSendWireHandshake()
                            }
                        }
                    },
                    WIRE_HANDSHAKE_RETRY_GRACE_MS
            )
        } catch (e: Exception) {
            Log.e(TAG, "Failed to send wire handshake", e)
        }
    }

    private fun activateBinaryWireV2Session(logMessage: String) {
        peerWireProtocolVersion = BleWireProtocol.PROTOCOL_V2
        useBinaryWireProtocol = true
        wireHandshakeQueued = false
        wireHandshakeAttempts = 0
        peerK900Le = true
        BleJsonCompact.markSessionConnected(System.currentTimeMillis())
        Bridge.log(logMessage)
    }

    private fun handlePeerWireHandshake() {
        if (wireHandshakeSentGeneration != wireSessionGeneration) {
            Bridge.log("LIVE: Ignoring wire v2 handshake reply from a previous session epoch")
            return
        }
        markPairingTiming("wire_handshake_confirmed", "queueSize=${sendQueue.size}")
        activateBinaryWireV2Session("LIVE: Peer confirmed BLE wire protocol v2")
    }

    private fun processBinaryWireFrame(data: ByteArray) {
        val info = K900ProtocolUtils.extractBinaryFragmentInfo(data) ?: run {
            Log.w(TAG, "Failed to parse binary wire frame")
            return
        }

        if (BleWireProtocol.isHandshakeV2(info)) {
            handlePeerWireHandshake()
            return
        }

        if (!useBinaryWireProtocol && buildNumberInt >= 5) {
            activateBinaryWireV2Session(
                    "LIVE: Auto-enabled BLE wire v2 from incoming binary frame"
            )
        }

        val reassembled =
                incomingChunkReassembler.addBinaryFragment(
                        info.msgId,
                        info.fragIdx,
                        info.fragCount,
                        info.payload
                )
                ?: return

        try {
            val jsonStr = String(reassembled, StandardCharsets.UTF_8)
            val json = expandCompactWireJson(JSONObject(jsonStr))
            if (json == null) {
                Log.w(TAG, "Rejected unsupported compact reassembled wire form")
                return
            }
            if (!BleTraceLogger.isQuietType(json.optString("type"))) {
                logWireMetrics(
                        reassembled.size,
                        data.size,
                        info.fragCount,
                        BleWireProtocol.PROTOCOL_V2,
                        "glasses_to_phone"
                )
            }
            processJsonMessage(json)
        } catch (e: JSONException) {
            Log.e(TAG, "Failed to parse reassembled binary wire JSON", e)
        }
    }

    private fun compactWireJson(json: JSONObject): JSONObject {
        if (!useBinaryWireProtocol || buildNumberInt < 5) {
            return json
        }
        return try {
            BleJsonCompact.encode(json)
        } catch (_: JSONException) {
            json
        }
    }

    private fun expandCompactWireJson(json: JSONObject): JSONObject? {
        if (!useBinaryWireProtocol || buildNumberInt < 5) {
            return json
        }
        return try {
            BleJsonCompact.decodeIfSupported(json)
        } catch (_: JSONException) {
            json
        }
    }

    private fun logWireMetrics(
            payloadBytes: Int,
            wireBytes: Int,
            packetCount: Int,
            protocolVersion: Int,
            direction: String,
            bridgeLogging: Boolean = true,
    ) {
        transportLog(
                "BLE_TRACE direction=" +
                        direction +
                        " proto=v" +
                        protocolVersion +
                        " payload=" +
                        payloadBytes +
                        " wire=" +
                        wireBytes +
                        " packets=" +
                        packetCount,
                bridgeLogging,
        )
    }

    /**
     * Send data directly to the glasses using the K900 protocol utility. This method uses
     * K900ProtocolUtils.packJsonToK900 to handle C-wrapping and protocol formatting. Large messages
     * are automatically chunked if they exceed the 400-byte threshold.
     *
     * @param data The string data to be sent to the glasses
     */
    fun sendDataToGlasses(data: String?, wakeup: Boolean) {
        sendDataToGlasses(data, wakeup, bleSessionGeneration.get())
    }

    /**
     * [onSent] runs once the message's last write has left the send queue: a sender waiting for
     * a reply starts its timer there, so time spent queued behind other writes doesn't count.
     */
    private fun sendDataToGlasses(
            data: String?,
            wakeup: Boolean,
            sessionGeneration: Long,
            bridgeLogging: Boolean = true,
            onSent: (() -> Unit)? = null,
    ): Boolean {
        if (data == null || data.isEmpty()) {
            Log.e(TAG, "Cannot send empty data to glasses")
            return false
        }
        if (sessionGeneration != bleSessionGeneration.get()) {
            transportLog(
                    "LIVE: Dropping send request from stale BLE session $sessionGeneration",
                    bridgeLogging,
            )
            return false
        }
        sendOnMentraLive2(data, sessionGeneration, bridgeLogging, onSent)?.let { return it }

        val wireData =
                try {
                    if (useBinaryWireProtocol && buildNumberInt >= 5) {
                        compactWireJson(JSONObject(data)).toString()
                    } else {
                        data
                    }
                } catch (_: JSONException) {
                    data
                }

        try {
            val outgoingSummary = summarizeOutgoingMessage(wireData)
            val commandTraceInfo = parseOutgoingBleCommandTraceInfo(data)
            val isPhotoRequest = outgoingSummary.contains("type=take_photo")
            if (isPhotoRequest) {
                Bridge.log(
                        "LIVE: PHOTO PIPELINE BLE handoff — sendDataToGlasses() start, wakeup=" +
                                wakeup +
                                ", " +
                                outgoingSummary
                )
            }

            if (useBinaryWireProtocol && buildNumberInt >= 5) {
                return sendDataToGlassesBinary(
                        wireData,
                        wakeup,
                        commandTraceInfo,
                        isPhotoRequest,
                        sessionGeneration,
                        bridgeLogging,
                        onSent,
                )
            }

            // First check if the message needs chunking
            // Create a test C-wrapped version to check size
            val testWrapper = JSONObject()
            testWrapper.put("C", wireData)
            if (wakeup) {
                testWrapper.put("W", 1)
            }
            val testWrappedJson = testWrapper.toString()

            // Check if chunking is needed
            if (MessageChunker.needsChunking(testWrappedJson)) {
                transportLog("LIVE: Message exceeds threshold, chunking required", bridgeLogging)
                if (isPhotoRequest) {
                    Bridge.log(
                            "LIVE: PHOTO PIPELINE BLE handoff — chunking enabled for request payload"
                    )
                }

                // Extract message ID if present for ACK tracking
                var messageId = -1L
                try {
                    val originalJson = JSONObject(wireData)
                    messageId = originalJson.optLong("mId", -1)
                } catch (e: JSONException) {
                    // Not a JSON message or no mId, that's okay
                }

                // Create chunks
                val chunks = MessageChunker.createChunks(wireData, messageId, wakeup)
                if (chunks.isEmpty()) return false
                transportLog("LIVE: Sending " + chunks.size + " chunks", bridgeLogging)
                if (isPhotoRequest) {
                    Bridge.log(
                            "LIVE: PHOTO PIPELINE BLE handoff — created " +
                                    chunks.size +
                                    " chunks for transmission"
                    )
                }

                // Send each chunk
                for (i in 0 until chunks.size) {
                    val chunk = chunks[i]
                    val chunkStr = chunk.toString()

                    // Pack each chunk using the normal K900 protocol with the negotiated endianness
                    val packedData =
                            K900ProtocolUtils.packJsonToK900(
                                    chunkStr,
                                            wakeup && i == 0,
                                            k900LengthEndian()
                                    ) // Only wakeup on first chunk

                    val trace =
                            createBleWriteTrace(
                                    commandTraceInfo,
                                    chunk.optString("id", "").takeIf { it.isNotBlank() },
                                    chunk.optInt("c", i),
                                    chunk.optInt("n", chunks.size),
                                    chunk.optString("d", "")
                                            .toByteArray(StandardCharsets.UTF_8)
                                            .size,
                                    packedData.size,
                                    wakeup && i == 0,
                                    true
                            )
                    logBleChunkTrace(
                            "created",
                            trace,
                            mapOf(
                                    "chunkJsonBytes" to
                                            chunkStr.toByteArray(StandardCharsets.UTF_8).size,
                                    "messageBytes" to wireData.toByteArray(StandardCharsets.UTF_8).size
                            )
                    )

                    // Queue the chunk for sending
                    queueData(
                            packedData,
                            trace,
                            sessionGeneration,
                            onSent.takeIf { i == chunks.size - 1 },
                    )

                    // Add small delay between chunks to avoid overwhelming the connection
                    if (i < chunks.size - 1) {
                        try {
                            Thread.sleep(50) // 50ms delay between chunks
                        } catch (e: InterruptedException) {
                            Log.w(TAG, "Interrupted during chunk delay")
                        }
                    }
                }

                transportLog("LIVE: All chunks queued for transmission", bridgeLogging)
                if (isPhotoRequest) {
                    Bridge.log("LIVE: PHOTO PIPELINE BLE handoff — all photo chunks queued")
                }
            } else {
                // Normal single message transmission
                transportLog(
                        "LIVE: Sending data to glasses: " +
                                loggableOutgoingPayload(wireData, commandTraceInfo.commandType),
                        bridgeLogging
                )

                // Pack the data using the centralized utility with the negotiated endianness
                val packedData =
                        K900ProtocolUtils.packJsonToK900(wireData, wakeup, k900LengthEndian())
                val trace =
                        createBleWriteTrace(
                                commandTraceInfo,
                                null,
                                null,
                                null,
                                wireData.toByteArray(StandardCharsets.UTF_8).size,
                                packedData.size,
                                wakeup,
                                false
                        )
                logBleChunkTrace(
                        "created",
                        trace,
                        mapOf("messageBytes" to wireData.toByteArray(StandardCharsets.UTF_8).size)
                )

                // Queue the data for sending
                queueData(packedData, trace, sessionGeneration, onSent)
                if (isPhotoRequest) {
                    Bridge.log(
                            "LIVE: PHOTO PIPELINE BLE handoff — packedLen=" +
                                    packedData.size +
                                    " bytes queued"
                    )
                }
            }
        } catch (e: Exception) {
            Log.e(TAG, "Error creating data JSON", e)
            return false
        }
        return sessionGeneration == bleSessionGeneration.get()
    }

    private fun sendDataToGlassesBinary(
            data: String,
            wakeup: Boolean,
            commandTraceInfo: OutgoingBleCommandTraceInfo,
            isPhotoRequest: Boolean,
            sessionGeneration: Long,
            bridgeLogging: Boolean,
            onSent: (() -> Unit)?,
    ): Boolean {
        val payloadBytes = data.toByteArray(StandardCharsets.UTF_8)
        var messageId = 0
        var ackRequested = false
        try {
            val originalJson = JSONObject(data)
            messageId = (originalJson.optLong("mId", 0L) and 0xFFFFL).toInt()
            ackRequested = originalJson.has("mId")
        } catch (_: JSONException) {
            // Raw non-JSON payloads are still sent as a single binary fragment.
        }

        val fragments =
                MessageChunker.createBinaryFragments(
                        payloadBytes,
                        messageId,
                        wakeup,
                        ackRequested
                )
        if (fragments.isEmpty()) return false
        var totalWireBytes = 0
        for (i in fragments.indices) {
            val fragment = fragments[i]
            val packedData =
                    K900ProtocolUtils.packBinaryFragment(
                            fragment.flags,
                            fragment.msgId,
                            fragment.fragIdx,
                            fragment.fragCount,
                            fragment.payload
                    )
            totalWireBytes += packedData.size

            val trace =
                    createBleWriteTrace(
                            commandTraceInfo,
                            null,
                            fragment.fragIdx,
                            fragment.fragCount,
                            fragment.payload.size,
                            packedData.size,
                            wakeup && i == 0,
                            fragments.size > 1
                    )
            logBleChunkTrace(
                    "created",
                    trace,
                    mapOf(
                            "messageBytes" to payloadBytes.size,
                            "wireProtocol" to "v2"
                    )
            )
            queueData(
                    packedData,
                    trace,
                    sessionGeneration,
                    onSent.takeIf { i == fragments.size - 1 },
            )

            if (i < fragments.size - 1) {
                try {
                    Thread.sleep(50)
                } catch (e: InterruptedException) {
                    Log.w(TAG, "Interrupted during binary fragment delay")
                }
            }
        }

        logWireMetrics(
                payloadBytes.size,
                totalWireBytes,
                fragments.size,
                BleWireProtocol.PROTOCOL_V2,
                "phone_to_glasses",
                bridgeLogging,
        )

        if (isPhotoRequest) {
            Bridge.log(
                    "LIVE: PHOTO PIPELINE BLE handoff — binary v2 queued " +
                            fragments.size +
                            " fragments, wireBytes=" +
                            totalWireBytes
            )
        }
        return sessionGeneration == bleSessionGeneration.get()
    }

    private fun parseOutgoingBleCommandTraceInfo(payload: String): OutgoingBleCommandTraceInfo {
        return try {
            val obj = JSONObject(payload)
            OutgoingBleCommandTraceInfo(
                    commandType = obj.optString("type", "unknown"),
                    requestId = optNonBlankString(obj, "requestId"),
                    appId = optNonBlankString(obj, "appId"),
                    messageId = if (obj.has("mId")) obj.optLong("mId") else null
            )
        } catch (_: Exception) {
            OutgoingBleCommandTraceInfo(
                    commandType = "unknown",
                    requestId = null,
                    appId = null,
                    messageId = null
            )
        }
    }

    private fun createBleWriteTrace(
            commandInfo: OutgoingBleCommandTraceInfo,
            chunkId: String?,
            chunkIndex: Int?,
            totalChunks: Int?,
            payloadBytes: Int?,
            packedBytes: Int,
            wakeup: Boolean,
            chunked: Boolean
    ): BleWriteTrace {
        return BleWriteTrace(
                sequence = bleWriteTraceSequence.getAndIncrement(),
                commandType = commandInfo.commandType,
                requestId = commandInfo.requestId,
                appId = commandInfo.appId,
                messageId = commandInfo.messageId,
                chunkId = chunkId,
                chunkIndex = chunkIndex,
                totalChunks = totalChunks,
                payloadBytes = payloadBytes,
                packedBytes = packedBytes,
                wakeup = wakeup,
                chunked = chunked,
                queuedAtMs = System.currentTimeMillis()
        )
    }

    private fun optNonBlankString(obj: JSONObject, key: String): String? {
        return obj.optString(key, "").takeIf { it.isNotBlank() }
    }

    private fun logBleChunkTrace(
            stage: String,
            trace: BleWriteTrace?,
            extra: Map<String, Any?> = emptyMap()
    ) {
        logBleTrace("sdk_ble_chunk", stage, trace, extra)
    }

    private fun logBleWriteTrace(
            stage: String,
            trace: BleWriteTrace?,
            extra: Map<String, Any?> = emptyMap()
    ) {
        logBleTrace("sdk_ble_write", stage, trace, extra)
    }

    private fun logBleTrace(
            layer: String,
            stage: String,
            trace: BleWriteTrace?,
            extra: Map<String, Any?> = emptyMap()
    ) {
        if (trace == null) {
            return
        }

        val warningReason = bleTraceWarningReason(stage, extra)
        if (warningReason == null) {
            return
        }

        try {
            val payload = mutableMapOf<String, Any>(
                    "level" to "warning",
                    "warningReason" to warningReason,
                    "stage" to stage,
                    "sequence" to trace.sequence,
                    "commandType" to trace.commandType,
                    "packedBytes" to trace.packedBytes,
                    "wakeup" to trace.wakeup,
                    "chunked" to trace.chunked,
                    "queuedAtMs" to trace.queuedAtMs
            )
            trace.requestId?.let { payload["requestId"] = it }
            trace.appId?.let { payload["appId"] = it }
            trace.messageId?.let { payload["messageId"] = it }
            trace.chunkId?.let { payload["chunkId"] = it }
            trace.chunkIndex?.let {
                payload["chunkIndex"] = it
                payload["chunkNumber"] = it + 1
            }
            trace.totalChunks?.let { payload["totalChunks"] = it }
            trace.payloadBytes?.let { payload["payloadBytes"] = it }
            extra.forEach { (key, value) ->
                if (value != null) {
                    payload[key] = value
                }
            }

            BleTraceLogger.logMap("phone_to_glasses", layer, trace.commandType, payload)
        } catch (e: Exception) {
            Log.d(TAG, "BLE trace logging failed for $layer/$stage", e)
        }
    }

    private fun bleTraceWarningReason(stage: String, extra: Map<String, Any?>): String? {
        if (extra["errorClass"] != null || extra["errorMessage"] != null) {
            return "ble_write_error"
        }
        if (extra["success"] == false) {
            return "ble_write_failed"
        }
        if (extra["writeAccepted"] == false) {
            return "ble_write_rejected"
        }

        if (traceLongAtLeast(extra["queueDelayMs"], SIGNIFICANT_BLE_TRACE_DELAY_MS)) {
            return "queue_delay"
        }
        if (traceLongAtLeast(extra["callbackDelayMs"], SIGNIFICANT_BLE_TRACE_DELAY_MS)) {
            return "write_callback_delay"
        }
        if (traceLongAtLeast(extra["remainingDelayMs"], SIGNIFICANT_BLE_TRACE_DELAY_MS)) {
            return "rate_limit_delay"
        }
        if (traceLongAtLeast(extra["nextProcessDelayMs"], SIGNIFICANT_BLE_TRACE_DELAY_MS)) {
            return "next_process_delay"
        }
        if (extra["retryDelayMs"].asTraceLong() != null) {
            return "write_retry"
        }
        if (stage == "queued" &&
                        traceIntAtLeast(extra["queueSizeAfterAdd"], SIGNIFICANT_BLE_TRACE_QUEUE_SIZE)
        ) {
            return "queue_depth"
        }
        return null
    }

    private fun traceLongAtLeast(value: Any?, threshold: Long): Boolean {
        return (value.asTraceLong() ?: Long.MIN_VALUE) >= threshold
    }

    private fun traceIntAtLeast(value: Any?, threshold: Int): Boolean {
        return (value.asTraceInt() ?: Int.MIN_VALUE) >= threshold
    }

    private fun Any?.asTraceLong(): Long? {
        return when (this) {
            is Number -> this.toLong()
            is String -> this.toLongOrNull()
            else -> null
        }
    }

    private fun Any?.asTraceInt(): Int? {
        return when (this) {
            is Number -> this.toInt()
            is String -> this.toIntOrNull()
            else -> null
        }
    }

    /**
     * Credentials are sent unchanged but never logged; the BLE trace redacts their fields.
     */
    private fun loggableOutgoingPayload(payload: String, commandType: String): String =
            try {
                val json = JSONObject(payload)
                if (json.has("password") || json.has("coreToken")) "<$commandType with credentials omitted>"
                else payload
            } catch (_: JSONException) {
                payload
            }

    private fun summarizeOutgoingMessage(payload: String?): String {
        if (payload == null || payload.isEmpty()) {
            return "type=unknown, requestId=none, appId=none, mode=none, transferMethod=none, bleImgId=none, exposureTimeNs=none, iso=none, mId=none"
        }
        try {
            val obj = JSONObject(payload)
            val type = obj.optString("type", "unknown")
            val requestId = obj.optString("requestId", "none")
            val appId = obj.optString("appId", "none")
            val transferMethod = obj.optString("transferMethod", "none")
            val bleImgId = obj.optString("bleImgId", "none")
            val mode = if (obj.has("mode")) obj.optString("mode", "photo") else "none"
            val exposure =
                    if (obj.has("exposureTimeNs")) obj.optLong("exposureTimeNs").toString()
                    else "none"
            val iso = if (obj.has("iso")) obj.optInt("iso").toString() else "none"
            val mId = if (obj.has("mId")) obj.optLong("mId").toString() else "none"
            return "type=" +
                    type +
                    ", requestId=" +
                    requestId +
                    ", appId=" +
                    appId +
                    ", transferMethod=" +
                    transferMethod +
                    ", bleImgId=" +
                    bleImgId +
                    ", mode=" +
                    mode +
                    ", exposureTimeNs=" +
                    exposure +
                    ", iso=" +
                    iso +
                    ", mId=" +
                    mId
        } catch (ignored: JSONException) {
            return "type=non_json, payloadLen=" + payload.length
        }
    }

    /**
     * Sends WiFi credentials to the smart glasses
     *
     * @param ssid The WiFi network name
     * @param password The WiFi password
     */
    override fun sendWifiCredentials(ssid: String, password: String) {
        Bridge.log("LIVE: 432432 Sending WiFi credentials to glasses - SSID: " + ssid)

        // Validate inputs
        if (ssid == null || ssid.isEmpty()) {
            Log.e(TAG, "Cannot set WiFi credentials - SSID is empty")
            return
        }

        try {
            // Send WiFi credentials to the ASG client
            val wifiCommand = JSONObject()
            wifiCommand.put("type", "set_wifi_credentials")
            wifiCommand.put("ssid", ssid)
            wifiCommand.put("password", if (password != null) password else "")
            if (isMentraLive2()) {
                sendMessage(Nodes.ASG, MessageType.CONNECT_WIFI, wifiCommand.put("type", MessageType.CONNECT_WIFI))
                return
            }
            sendJson(wifiCommand, true)
        } catch (e: JSONException) {
            Log.e(TAG, "Error creating WiFi credentials JSON", e)
        }
    }

    /** Disconnect from WiFi on the glasses */
    fun disconnectFromWifi() {
        Bridge.log("LIVE: 📶 Sending WiFi disconnect command to glasses")

        try {
            // Send WiFi disconnect command to the ASG client
            val wifiCommand = JSONObject()
            wifiCommand.put("type", "disconnect_wifi")
            sendJson(wifiCommand, true)
        } catch (e: JSONException) {
            Log.e(TAG, "Error creating WiFi disconnect JSON", e)
        }
    }

    /**
     * Forget a WiFi network on the glasses - removes cached credentials This sends the SSID so the
     * K900 SystemUI can properly clear the cached credentials
     */
    override fun forgetWifiNetwork(ssid: String) {
        forgetWifiNetwork(ssid, null, null)
    }

    override fun forgetWifiNetwork(ssid: String, requestId: String?, sid: String?): Boolean {
        if (!isConnected || bluetoothGatt == null || txCharacteristic == null || ssid.isBlank()) return false
        if ((requestId == null) != (sid == null)) return false
        if (requestId != null && (requestId.isBlank() || sid.isNullOrBlank())) return false
        Log.d(TAG, "LIVE: 📶 Sending WiFi forget command for SSID: " + ssid)

        try {
            val wifiCommand = JSONObject()
            wifiCommand.put("type", "forget_wifi")
            wifiCommand.put("ssid", ssid)
            if (!requestId.isNullOrEmpty()) {
                wifiCommand.put("requestId", requestId)
            }
            if (!sid.isNullOrEmpty()) {
                wifiCommand.put("sid", sid)
                wifiCommand.put("protocolVersion", 1)
            }
            // This dispatch runs under the WiFi lifecycle lock. Keep its transport logs
            // native-only so a public log listener cannot re-enter reset before it is queued.
            return sendJson(wifiCommand, true, bridgeLogging = false)
        } catch (e: JSONException) {
            Log.e(TAG, "Error creating WiFi forget JSON", e)
        }
        return false
    }

    override fun requestSavedWifiNetworks(requestId: String, sid: String): Boolean {
        if (!isConnected || bluetoothGatt == null || txCharacteristic == null || requestId.isBlank() || sid.isBlank()) return false
        val command = JSONObject()
        command.put("type", "request_saved_wifi_networks")
        command.put("requestId", requestId)
        command.put("protocolVersion", 1)
        if (sid.isNotEmpty()) {
            command.put("sid", sid)
        }
        return sendJson(command, true, bridgeLogging = false)
    }

    override fun sendHotspotState(enabled: Boolean) {
        Bridge.log("LIVE: 🔥 Sending hotspot state to glasses - enabled: " + enabled)
        try {
            // Send hotspot state command to the ASG client
            val hotspotCommand = JSONObject()
            hotspotCommand.put("type", "set_hotspot_state")
            hotspotCommand.put("enabled", enabled)
            if (isMentraLive2()) {
                sendMessage(Nodes.ASG, MessageType.SET_HOTSPOT, hotspotCommand.put("type", MessageType.SET_HOTSPOT))
                return
            }
            sendJson(hotspotCommand, true)
            Bridge.log("LIVE: 🔥 ✅ Hotspot state command sent successfully")
        } catch (e: JSONException) {
            Log.e(TAG, "🔥 💥 Error creating hotspot state JSON", e)
        }
    }

    fun sendWifiAdbStateToPeer(enabled: Boolean, expectedBluetoothMac: String) {
        if (noMentraLive2Message("set_wifi_adb_state")) {
            throw BluetoothSdkException("command_send_failed", "Mentra Live 2 has no Wi-Fi debugging message.")
        }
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
        if (noMentraLive2Message("set_wifi_adb_state")) return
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

    override fun sendSetSystemTime(timestampMs: Long) {
        Bridge.log("LIVE: ⏰ Sending set_system_time to glasses: " + timestampMs)
        try {
            val command = JSONObject()
            command.put("type", "set_system_time")
            command.put("timestamp_ms", timestampMs)
            sendJson(command, true)
        } catch (e: JSONException) {
            Log.e(TAG, "⏰ Error creating set_system_time JSON", e)
        }
    }

    /**
     * Sends user email to glasses for crash reporting identification
     *
     * @param email The user's email address
     */
    override fun sendUserEmailToGlasses(email: String) {
        Bridge.log("LIVE: Sending user email to glasses for crash reporting")

        if (email == null || email.isEmpty()) {
            Log.w(TAG, "Cannot send user email - email is empty")
            return
        }

        try {
            val emailCommand = JSONObject()
            emailCommand.put("type", "user_email")
            emailCommand.put("email", email)
            sendJson(emailCommand, true)
            Log.d(TAG, "User email sent to glasses successfully")
        } catch (e: JSONException) {
            Log.e(TAG, "Error creating user email JSON", e)
        }
    }

    fun sendCustomCommand(commandJson: String) {
        Bridge.log("LIVE: Received custom command: " + commandJson)

        try {
            val json = JSONObject(commandJson)
            val type = json.optString("type", "")

            when (type) {
                "request_wifi_scan" -> requestWifiScan(null)
                "rgb_led_control_on", "rgb_led_control_off" -> {
                    // Forward LED control commands directly to glasses via BLE
                    Log.d(TAG, "💡 Forwarding LED control command to glasses: " + type)
                    sendJson(json, true)
                }
                else -> {
                    Log.w(
                            TAG,
                            "Unknown custom command type: " +
                                    type +
                                    " - attempting to forward to glasses"
                    )
                    // Forward unknown commands to glasses - they might handle them
                    sendJson(json, true)
                }
            }
        } catch (e: JSONException) {
            Log.e(TAG, "Error parsing custom command JSON", e)
        }
    }

    /** Send a JSON object to the glasses without ACK tracking (for non-critical messages) */
    private fun sendJsonWithoutAck(json: JSONObject?, wakeRequested: Boolean) {
        if (json != null) {
            val jsonStr = json.toString()
            Bridge.log("LIVE: 📤 Sending JSON without ACK tracking: " + jsonStr)
            sendDataToGlasses(jsonStr, wakeRequested && GlassesWakeRule.wakes(json))
        } else {
            Bridge.log("LIVE: Cannot send JSON to ASG, JSON is null")
        }
    }

    private fun sendAckToGlasses(messageId: Long) {
        val ack = JSONObject()
        ack.put("type", "msg_ack")
        ack.put("mId", messageId)
        sendJsonWithoutAck(ack)
    }

    /** Sends with wakeup as GlassesWakeRule decides for the message. */
    private fun sendJsonWithoutAck(json: JSONObject?) {
        sendJsonWithoutAck(json, true)
    }

    /**
     * Claim or release RGB LED control authority from BES chipset
     * @param claimControl true to claim control, false to release
     */
    private fun sendRgbLedControlAuthority(claimControl: Boolean) {
        // Mentra Live 2's ASG client drives the LED itself.
        if (isMentraLive2()) return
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
     * Send RGB LED control command to glasses Matches iOS implementation for cross-platform
     * consistency
     */
    override fun sendRgbLedControl(
            requestId: String,
            packageName: String?,
            action: String,
            color: String?,
            onDurationMs: Int,
            offDurationMs: Int,
            count: Int
    ) {
        if (!GlassesTransport.shared.reachable()) {
            Bridge.log("LIVE: Cannot handle RGB LED control - glasses not connected")
            Bridge.sendRgbLedControlResponse(requestId, false, "glasses_not_connected")
            return
        }

        if (!rgbLedAuthorityClaimed) {
            sendRgbLedControlAuthority(true)
        }

        try {
            val command = JSONObject()
            command.put("requestId", requestId)

            if (packageName != null && !packageName.isEmpty()) {
                command.put("packageName", packageName)
            }

            when (action) {
                "on" -> {
                    val ledIndex = ledIndexForColor(color)
                    command.put("type", "rgb_led_control_on")
                    command.put("led", ledIndex)
                    command.put("ontime", onDurationMs)
                    command.put("offtime", offDurationMs)
                    command.put("count", count)
                }
                "off" -> command.put("type", "rgb_led_control_off")
                else -> {
                    Bridge.log("LIVE: Unsupported RGB LED action: " + action)
                    Bridge.sendRgbLedControlResponse(requestId, false, "unsupported_action")
                    return
                }
            }

            Bridge.log("LIVE: 💡 Forwarding RGB LED command to glasses: " + command.toString())
            sendJson(command, true)
        } catch (e: JSONException) {
            Log.e(TAG, "Error building RGB LED command", e)
            Bridge.sendRgbLedControlResponse(requestId, false, "json_error")
        }
    }

    /** Convert color string to LED index Matches iOS implementation */
    private fun ledIndexForColor(color: String?): Int {
        if (color == null) return 0

        when (color.lowercase()) {
            "red" -> return 0
            "green" -> return 1
            "blue" -> return 2
            "orange" -> return 3
            "white" -> return 4
            else -> return 0
        }
    }

    /**
     * Get statistics about the message tracking system
     * @return String with tracking statistics
     */
    fun getMessageTrackingStats(): String {
        val stats = StringBuilder()
        stats.append("Message Tracking Stats:\n")
        stats.append("- Pending messages: ").append(pendingMessages.size).append("\n")
        stats.append("- Next message ID: ").append(messageIdCounter.get()).append("\n")
        stats.append("- ACK timeout: ").append(ACK_TIMEOUT_MS).append("ms\n")
        stats.append("- Max retries: ").append(MAX_RETRY_ATTEMPTS).append("\n")

        if (!pendingMessages.isEmpty()) {
            stats.append("- Pending message IDs: ")
            for (messageId in pendingMessages.keys) {
                val msg = pendingMessages[messageId]
                if (msg != null) {
                    stats.append(messageId).append("(retry:").append(msg.retryCount).append(") ")
                }
            }
        }

        return stats.toString()
    }

    // ---------------------------------------
    // File Transfer Methods
    // ---------------------------------------

    /** Keep file assembly ordered without blocking BLE callbacks or the Android main looper. */
    private fun enqueueFilePacket(packetInfo: K900ProtocolUtils.FilePacketInfo) {
        fileProcessingHandler.post { processFilePacket(packetInfo) }
    }

    /** Process a received file packet */
    private fun processFilePacket(packetInfo: K900ProtocolUtils.FilePacketInfo) {
        // Calculate total packets based on actual pack size (not hardcoded FILE_PACK_SIZE)
        val totalPackets =
                if (packetInfo.packSize > 0)
                        (packetInfo.fileSize + packetInfo.packSize - 1) / packetInfo.packSize
                else 1
        if (packetInfo.packIndex % FILE_PACKET_LOG_INTERVAL == 0 ||
                        packetInfo.packIndex == totalPackets - 1
        ) {
            Log.d(
                    TAG,
                    "File transfer ${packetInfo.fileName}: " +
                            "${packetInfo.packIndex + 1}/$totalPackets packets"
            )
        }

        // Check if this is a BLE photo transfer we're tracking
        // The filename might have an extension (.avif or .jpg), but we track by ID only
        var bleImgId = packetInfo.fileName
        val dotIndex = bleImgId.lastIndexOf('.')
        if (dotIndex > 0) {
            bleImgId = bleImgId.substring(0, dotIndex)
        }

        val incidentRelay = bleIncidentLogRelays[bleImgId]
        if (incidentRelay != null) {
            Bridge.log("LIVE: 📦 BLE incident log relay packet for: " + bleImgId)

            if (incidentRelay.session == null) {
                activeFileTransfers.remove(packetInfo.fileName)
                incidentRelay.session =
                        FileTransferSession(packetInfo.fileName, packetInfo.fileSize, packetInfo.flags)
                incidentRelay.session!!.recalculateTotalPackets(packetInfo.packSize)
                Bridge.log(
                        "LIVE: 📦 Started BLE incident log transfer: " +
                                packetInfo.fileName +
                                " (" +
                                packetInfo.fileSize +
                                " bytes, " +
                                incidentRelay.session!!.totalPackets +
                                " packets, packSize=" +
                                packetInfo.packSize +
                                ")"
                )
            }

            val added = incidentRelay.session!!.addPacket(packetInfo.packIndex, packetInfo.data)

            if (added && incidentRelay.session!!.shouldCheckCompletion(packetInfo.packIndex)) {
                if (incidentRelay.session!!.isComplete) {
                    val payload = incidentRelay.session!!.assembleFile()
                    if (payload != null) {
                        uploadBleIncidentLogPayload(incidentRelay, packetInfo.fileName, payload)
                    } else {
                        sendTransferCompleteConfirmation(packetInfo.fileName, false)
                        // Keep relay entry so glasses can retry after transfer_complete:false.
                        incidentRelay.session = null
                    }
                } else {
                    val missingPackets = incidentRelay.session!!.getMissingPackets()
                    Log.e(
                            TAG,
                            "❌ BLE incident log transfer incomplete. Missing " +
                                    missingPackets.size +
                                    " packets: " +
                                    missingPackets
                    )
                    sendTransferCompleteConfirmation(packetInfo.fileName, false)
                    // Keep relay entry so glasses can retry after transfer_complete:false.
                    incidentRelay.session = null
                }
            }

            return
        }

        val photoTransfer = blePhotoTransfers[bleImgId]
        if (photoTransfer != null) {
            // This is a BLE photo transfer
            // Get or create session for this transfer
            if (photoTransfer.session == null) {
                photoTransfer.session =
                        FileTransferSession(packetInfo.fileName, packetInfo.fileSize, packetInfo.flags)
                // Recalculate total packets based on actual pack size (handles variable MTU)
                photoTransfer.session!!.recalculateTotalPackets(packetInfo.packSize)
                Bridge.log(
                        "LIVE: 📦 Started BLE photo transfer: " +
                                packetInfo.fileName +
                                " (" +
                                packetInfo.fileSize +
                                " bytes, " +
                                photoTransfer.session!!.totalPackets +
                                " packets, packSize=" +
                                packetInfo.packSize +
                                ")"
                )
            }

            // Add packet to session
            val added = photoTransfer.session!!.addPacket(packetInfo.packIndex, packetInfo.data)

            // Check completion when final packet arrives or transfer is complete
            if (added && photoTransfer.session!!.shouldCheckCompletion(packetInfo.packIndex)) {
                if (photoTransfer.session!!.isComplete) {
                    // Transfer is complete - process successfully
                    val transferEndTime = System.currentTimeMillis()
                    val totalDuration = transferEndTime - photoTransfer.phoneStartTime
                    val bleTransferDuration =
                            if (photoTransfer.bleTransferStartTime > 0)
                                    (transferEndTime - photoTransfer.bleTransferStartTime)
                            else 0

                    Bridge.log("LIVE: ✅ BLE photo transfer complete: " + packetInfo.fileName)
                    Bridge.log(
                            "LIVE: ⏱️ Total duration (request to complete): " + totalDuration + "ms"
                    )
                    Bridge.log(
                            "LIVE: ⏱️ Glasses compression: " +
                                    photoTransfer.glassesCompressionDurationMs +
                                    "ms"
                    )
                    if (bleTransferDuration > 0) {
                        Bridge.log("LIVE: ⏱️ BLE transfer duration: " + bleTransferDuration + "ms")
                        Bridge.log(
                                "LIVE: 📊 Transfer rate: " +
                                        (packetInfo.fileSize * 1000 / bleTransferDuration) +
                                        " bytes/sec"
                        )
                    }

                    // Get complete image data (AVIF or JPEG)
                    val imageData = photoTransfer.session!!.assembleFile()
                    if (imageData != null) {
                        // Process and upload the photo
                        processAndUploadBlePhoto(photoTransfer, imageData)
                    }

                    // Send completion confirmation to glasses
                    sendTransferCompleteConfirmation(packetInfo.fileName, true)

                    // Clean up - use the bleImgId without extension
                    blePhotoTransfers.remove(bleImgId)
                } else {
                    // Final packet received but transfer incomplete - tell glasses to retry
                    val missingPackets = photoTransfer.session!!.getMissingPackets()
                    Log.e(
                            TAG,
                            "❌ BLE photo transfer incomplete after final packet. Missing " +
                                    missingPackets.size +
                                    " packets: " +
                                    missingPackets
                    )
                    Log.e(TAG, "❌ Telling glasses to retry entire transfer")

                    // Tell glasses transfer failed, they will retry. Keep the photo transfer
                    // entry so the retry still maps back to the original requestId.
                    sendTransferCompleteConfirmation(packetInfo.fileName, false)
                    photoTransfer.session = null
                }
            }

            return // Exit after handling BLE photo
        }

        // Regular file transfer (not a BLE photo)
        var session = activeFileTransfers[packetInfo.fileName]
        if (session == null) {
            // New file transfer
            session = FileTransferSession(packetInfo.fileName, packetInfo.fileSize, packetInfo.flags)
            // Recalculate total packets based on actual pack size (handles variable MTU)
            session.recalculateTotalPackets(packetInfo.packSize)
            activeFileTransfers[packetInfo.fileName] = session

            Bridge.log(
                    "LIVE: 📦 Started new file transfer: " +
                            packetInfo.fileName +
                            " (" +
                            packetInfo.fileSize +
                            " bytes, " +
                            session.totalPackets +
                            " packets, packSize=" +
                            packetInfo.packSize +
                            ")"
            )
        }

        // Add packet to session
        val added = session.addPacket(packetInfo.packIndex, packetInfo.data)

        if (added) {
            // Check completion when final packet arrives or transfer is complete
            if (session.shouldCheckCompletion(packetInfo.packIndex)) {
                if (session.isComplete) {
                    // Transfer is complete - process successfully
                    Bridge.log("LIVE: 📦 File transfer complete: " + packetInfo.fileName)

                    if (IncidentLogBleRelayNaming.isRelayFileName(packetInfo.fileName)) {
                        // No relay registered (e.g. the app restarted mid-relay): nothing reached
                        // Cloud, so success would make the glasses mark the incident uploaded.
                        Log.w(TAG, "Incident log relay without a registered report: " + packetInfo.fileName)
                        sendTransferCompleteConfirmation(packetInfo.fileName, false)
                        activeFileTransfers.remove(packetInfo.fileName)
                        return
                    }

                    // Assemble and save the file
                    val fileData = session.assembleFile()
                    if (fileData != null) {
                        saveReceivedFile(packetInfo.fileName, fileData, packetInfo.fileType)
                    }

                    // Send completion confirmation to glasses
                    sendTransferCompleteConfirmation(packetInfo.fileName, true)

                    // Remove from active transfers
                    activeFileTransfers.remove(packetInfo.fileName)
                } else {
                    // Final packet received but transfer incomplete - tell glasses to retry
                    val missingPackets = session.getMissingPackets()
                    Log.e(
                            TAG,
                            "❌ File transfer incomplete after final packet. Missing " +
                                    missingPackets.size +
                                    " packets: " +
                                    missingPackets
                    )
                    Log.e(
                            TAG,
                            "❌ Expected " +
                                    session.totalPackets +
                                    " packets, received FILE_READ notifications: " +
                                    fileReadNotificationCount
                    )
                    Log.e(TAG, "❌ Telling glasses to retry entire transfer")

                    // Tell glasses transfer failed, they will retry
                    sendTransferCompleteConfirmation(packetInfo.fileName, false)
                    activeFileTransfers.remove(packetInfo.fileName)
                }
            }
        } else {
            // Packet already received or invalid index
            Log.w(TAG, "📦 Duplicate or invalid packet: " + packetInfo.packIndex)
            // BES chip handles ACKs automatically
        }
    }

    /** Request missing packets from glasses */
    private fun requestMissingPackets(fileName: String, missingPackets: List<Int>) {
        if (missingPackets.isEmpty()) {
            Bridge.log(
                    "LIVE: ✅ No missing packets for " + fileName + " - should not have been called"
            )
            return
        }

        // Check if too many packets are missing (>50% = likely failure)
        val session = activeFileTransfers[fileName]
        if (session != null && missingPackets.size > session.totalPackets / 2) {
            Log.e(
                    TAG,
                    "❌ Too many missing packets (" +
                            missingPackets.size +
                            "/" +
                            session.totalPackets +
                            ") for " +
                            fileName +
                            " - treating as failed transfer"
            )

            // Send failure confirmation to glasses
            sendTransferCompleteConfirmation(fileName, false)

            // Clean up the failed session
            activeFileTransfers.remove(fileName)
            return
        }

        Bridge.log(
                "LIVE: 🔍 Requesting retransmission of " +
                        missingPackets.size +
                        " missing packets for " +
                        fileName +
                        ": " +
                        missingPackets
        )

        try {
            // Send missing packets request to glasses
            val request = JSONObject()
            request.put("type", "request_missing_packets")
            request.put("fileName", fileName)

            val missingArray = JSONArray()
            for (packetIndex in missingPackets) {
                missingArray.put(packetIndex)
            }
            request.put("missingPackets", missingArray)

            sendJson(request, true) // Wake up glasses for this request
        } catch (e: JSONException) {
            Log.e(TAG, "Error creating missing packets request", e)
        }
    }

    /** Send transfer completion confirmation to glasses */
    private fun sendTransferCompleteConfirmation(fileName: String, success: Boolean) {
        try {
            val confirmation = JSONObject()
            confirmation.put("type", "transfer_complete")
            confirmation.put("fileName", fileName)
            confirmation.put("success", success)
            confirmation.put("timestamp", System.currentTimeMillis())

            Log.d(
                    TAG,
                    (if (success) "✅" else "❌") +
                            " Sending transfer completion confirmation for: " +
                            fileName +
                            " (success: " +
                            success +
                            ")"
            )
            sendJson(confirmation, true)
        } catch (e: JSONException) {
            Log.e(TAG, "Error creating transfer completion confirmation", e)
        }
    }

    /** Save received file to storage */
    private fun saveReceivedFile(fileName: String, fileData: ByteArray, fileType: Byte) {
        try {
            // Get or create the directory for saving files
            val dir = File(context!!.getExternalFilesDir(null), FILE_SAVE_DIR)
            if (!dir.exists()) {
                dir.mkdirs()
            }

            // Generate unique filename with timestamp
            val sdf = SimpleDateFormat("yyyyMMdd_HHmmss", Locale.US)
            val timestamp = sdf.format(Date())

            // Determine file extension based on type
            var extension = ""
            when (fileType) {
                K900ProtocolUtils.CMD_TYPE_PHOTO -> {
                    // For photos, try to preserve the original extension
                    val photoExtIndex = fileName.lastIndexOf('.')
                    if (photoExtIndex > 0) {
                        extension = fileName.substring(photoExtIndex)
                    } else {
                        extension = ".jpg" // Default to JPEG if no extension
                    }
                }
                K900ProtocolUtils.CMD_TYPE_VIDEO -> extension = ".mp4"
                K900ProtocolUtils.CMD_TYPE_AUDIO -> extension = ".wav"
                else -> {
                    // Try to get extension from original filename
                    val dotIndex = fileName.lastIndexOf('.')
                    if (dotIndex > 0) {
                        extension = fileName.substring(dotIndex)
                    }
                }
            }

            // Create unique filename
            var baseFileName = fileName
            if (baseFileName.contains(".")) {
                baseFileName = baseFileName.substring(0, baseFileName.lastIndexOf('.'))
            }
            val uniqueFileName = baseFileName + "_" + timestamp + extension

            // Save the file
            val file = File(dir, uniqueFileName)
            FileOutputStream(file).use { fos ->
                fos.write(fileData)
                fos.flush()

                Bridge.log("LIVE: 💾 Saved file: " + file.absolutePath)

                // Notify about the received file
                notifyFileReceived(file.absolutePath, fileType)
            }
        } catch (e: Exception) {
            Log.e(TAG, "Error saving received file: " + fileName, e)
        }
    }

    /** Notify listeners about received file */
    private fun notifyFileReceived(filePath: String, fileType: Byte) {
        // Create event based on file type
        val event = JSONObject()
        try {
            event.put("type", "file_received")
            event.put("filePath", filePath)
            event.put("fileType", String.format("0x%02X", fileType))
            event.put("timestamp", System.currentTimeMillis())

            // Emit event through data observable
            // if (dataObservable != null) {
            // dataObservable.onNext(event);
            // }

            // You could also post an EventBus event here if needed
            // EventBus.getDefault().post(new FileReceivedEvent(filePath, fileType));

        } catch (e: JSONException) {
            Log.e(TAG, "Error creating file received event", e)
        }
    }

    private fun uploadBleIncidentLogPayload(
            relay: BleIncidentLogRelay,
            fileName: String,
            jsonUtf8: ByteArray
    ) {
        handler.post {
            // A different report now owns this name, so saving or confirming here would mark
            // ITS file done. Drop the stale completion before it touches Cloud or the glasses.
            val owner = bleIncidentLogRelays[relay.fileBaseKey]
            if (owner != null && owner.incidentId != relay.incidentId) {
                Log.w(TAG, "Dropping stale incident relay callback for " + relay.fileBaseKey)
                return@post
            }
            if (relay.kind == BleIncidentLogKind.FIRMWARE) {
                saveBesUntilMtkArrives(relay, fileName, jsonUtf8)
            } else {
                postIncidentLog(relay, fileName, jsonUtf8, 0) { success, _ ->
                    finishMtkUpload(relay, fileName, success)
                }
            }
        }
    }

    /**
     * The glasses send the BES file first, then wait for transfer_complete before the MTK file.
     * Keep the BES bytes on the phone and accept the transfer immediately so the MTK log can
     * arrive and be uploaded first. The BES upload follows that POST.
     */
    private fun saveBesUntilMtkArrives(
            relay: BleIncidentLogRelay,
            fileName: String,
            jsonUtf8: ByteArray,
    ) {
        val held = HeldBesLog(relay, fileName, jsonUtf8)
        // The glasses drop their copy once they see this confirmation, so persist the bytes
        // before acknowledging ownership. A process death or destroy() during the hold/upload
        // then resumes from disk instead of stranding an already-acknowledged incident. With no
        // durable copy, the glasses keep theirs and retry.
        if (!persistHeldBes(held)) {
            relay.session = null
            sendTransferCompleteConfirmation(fileName, false)
            return
        }
        val previous = heldBesLogs[relay.incidentId]
        previous?.flush?.let { handler.removeCallbacks(it) }
        val flush = Runnable { flushHeldBesIfMtkMissing(relay.incidentId) }
        held.flush = flush
        heldBesLogs[relay.incidentId] = held
        handler.postDelayed(flush, BES_HOLD_MS)
        sendTransferCompleteConfirmation(fileName, true)
        Bridge.log("LIVE: Saved BES log until the MTK log is uploaded: " + relay.incidentId)
    }

    private fun mtkTransferInProgress(incidentId: String): Boolean {
        for (relay in bleIncidentLogRelays.values) {
            if (relay.incidentId != incidentId || relay.kind != BleIncidentLogKind.LOGCAT) continue
            val session = relay.session ?: return false
            return !session.isComplete
        }
        return false
    }

    private fun flushHeldBesIfMtkMissing(incidentId: String) {
        val held = heldBesLogs[incidentId] ?: return
        if (held.uploadStarted) return
        val waited = SystemClock.elapsedRealtime() - held.savedAtMs
        if (waited < BES_MTK_WAIT_MAX_MS && mtkTransferInProgress(incidentId)) {
            val again = Runnable { flushHeldBesIfMtkMissing(incidentId) }
            held.flush = again
            handler.postDelayed(again, BES_HOLD_MS)
            return
        }
        startHeldBesUpload(incidentId)
    }

    private fun finishMtkUpload(relay: BleIncidentLogRelay, fileName: String, success: Boolean) {
        if (!success) {
            // Keep the saved BES bytes. The glasses retry the MTK file; it is uploaded first.
            relay.session = null
            sendTransferCompleteConfirmation(fileName, false)
            return
        }
        sendTransferCompleteConfirmation(fileName, true)
        // Release only after the glasses' confirmation is queued, so a report that reuses
        // this name is ordered behind the owner's completion.
        bleIncidentLogRelays.remove(relay.fileBaseKey, relay)
        startHeldBesUpload(relay.incidentId)
    }

    private fun startHeldBesUpload(incidentId: String) {
        val held = heldBesLogs[incidentId] ?: return
        if (held.uploadStarted) return
        held.uploadStarted = true
        held.flush?.let { handler.removeCallbacks(it) }
        held.flush = null
        // transfer_complete already told the glasses this file arrived, so they will not resend
        // it. Retry a failed Cloud POST on the phone.
        postIncidentLog(held.relay, held.fileName, held.bytes, 1) { success, status ->
            val rejected = IncidentLogBleUploadService.isPermanentRejection(status)
            if (rejected) {
                Log.e(TAG, "Cloud refused the BES log for " + incidentId + ": HTTP " + status)
            }
            if (success || rejected) {
                heldBesLogs.remove(incidentId, held)
                bleIncidentLogRelays.remove(held.relay.fileBaseKey, held.relay)
                deletePersistedBes(incidentId)
            } else {
                Log.e(TAG, "BES log upload failed after the MTK log for " + incidentId)
                // The flush timer is gone and the MTK relay is released, so nothing else will
                // retry this acknowledged artifact. Keep the durable copy and schedule another
                // attempt until Cloud confirms it.
                held.uploadStarted = false
                val retry = Runnable { startHeldBesUpload(incidentId) }
                held.flush = retry
                handler.postDelayed(retry, BES_RETRY_MS)
            }
        }
    }

    private fun postIncidentLog(
            relay: BleIncidentLogRelay,
            fileName: String,
            jsonUtf8: ByteArray,
            attemptsLeft: Int,
            onDone: (Boolean, Int) -> Unit,
    ) {
        val token = getCoreToken()
        // After a sign-out or Core switch, the current token must not reach the report's Core.
        if (coreTokenOwner(token) != relay.tokenOwner) {
            handler.post { onDone(false, 0) }
            return
        }
        IncidentLogBleUploadService.upload(relay.apiBaseUrl, relay.incidentId, token, jsonUtf8) {
                success,
                status,
                message ->
            handler.post {
                val owner = bleIncidentLogRelays[relay.fileBaseKey]
                if (owner != null && owner.incidentId != relay.incidentId) {
                    Log.w(TAG, "Dropping stale incident relay callback for " + relay.fileBaseKey)
                    return@post
                }
                if (success) {
                    Bridge.log(
                            "LIVE: ✅ Incident log BLE relay uploaded (" +
                                    relay.kind +
                                    "): " +
                                    relay.incidentId
                    )
                    onDone(true, status)
                } else if (attemptsLeft > 0 && !IncidentLogBleUploadService.isPermanentRejection(status)) {
                    postIncidentLog(relay, fileName, jsonUtf8, attemptsLeft - 1, onDone)
                } else {
                    Log.e(
                            TAG,
                            "❌ Incident log BLE relay upload failed (" +
                                    relay.kind +
                                    "): " +
                                    message
                    )
                    onDone(false, status)
                }
            }
        }
    }

    /** Who a Core access token speaks for, or null if it isn't a readable token. */
    private fun coreTokenOwner(token: String?): String? {
        return try {
            val payload = token?.split(".")?.getOrNull(1) ?: return null
            val decoded = android.util.Base64.decode(
                    payload, android.util.Base64.URL_SAFE or android.util.Base64.NO_WRAP)
            val claims = JSONObject(String(decoded, StandardCharsets.UTF_8))
            claims.optString("iss") + "|" + claims.optString("sub")
        } catch (e: Exception) {
            null
        }
    }

    private fun clearHeldBesLogs() {
        // Only drop the in-memory timers and cache; the on-disk copies survive so a later
        // startup can finish uploading an acknowledged incident. Confirmed uploads already
        // deleted their files.
        for (held in heldBesLogs.values) {
            held.flush?.let { handler.removeCallbacks(it) }
        }
        heldBesLogs.clear()
    }

    private fun besHeldDir(): File? {
        val ctx = context ?: return null
        val base = ctx.getExternalFilesDir(null) ?: return null
        val dir = File(base, BES_HELD_DIR)
        if (!dir.exists() && !dir.mkdirs()) return null
        return dir
    }

    private fun besHeldFileName(incidentId: String): String =
            incidentId.replace(Regex("[^A-Za-z0-9._-]"), "_") + ".json"

    /** Durably store a held BES log so its Cloud POST can survive process death or destroy(). */
    private fun persistHeldBes(held: HeldBesLog): Boolean {
        try {
            val dir = besHeldDir() ?: return false
            val record = JSONObject()
            record.put("incidentId", held.relay.incidentId)
            record.put("fileBaseKey", held.relay.fileBaseKey)
            record.put("apiBaseUrl", held.relay.apiBaseUrl)
            record.put("tokenOwner", held.relay.tokenOwner ?: JSONObject.NULL)
            record.put("fileName", held.fileName)
            record.put(
                    "bytesBase64",
                    android.util.Base64.encodeToString(held.bytes, android.util.Base64.NO_WRAP),
            )
            val tmp = File(dir, besHeldFileName(held.relay.incidentId) + ".tmp")
            FileOutputStream(tmp).use {
                it.write(record.toString().toByteArray(StandardCharsets.UTF_8))
                it.fd.sync()
            }
            // Rename so a reader never observes a partially written record.
            if (!tmp.renameTo(File(dir, besHeldFileName(held.relay.incidentId)))) {
                tmp.delete()
                return false
            }
            return true
        } catch (e: Exception) {
            Log.e(TAG, "Failed to persist held BES log for " + held.relay.incidentId, e)
            return false
        }
    }

    private fun deletePersistedBes(incidentId: String) {
        try {
            val dir = besHeldDir() ?: return
            File(dir, besHeldFileName(incidentId)).delete()
        } catch (e: Exception) {
            Log.e(TAG, "Failed to delete persisted BES log for " + incidentId, e)
        }
    }

    /**
     * Re-POST any BES logs that were acknowledged to the glasses but whose Cloud upload never
     * confirmed before the previous process ended. The glasses no longer hold these, so the
     * phone is the only source; keep retrying until Cloud accepts each one.
     */
    private fun resumePersistedBesUploads() {
        if (isKilled) return
        val dir = besHeldDir() ?: return
        val files = dir.listFiles { file -> file.name.endsWith(".json") } ?: return
        for (file in files) {
            // An entry still tracked in memory is being handled by its live flush/upload path.
            if (heldBesLogs.values.any { besHeldFileName(it.relay.incidentId) == file.name }) continue
            if (!resumingBesFiles.add(file.name)) continue
            resumePersistedBesFile(file)
        }
    }

    private fun resumePersistedBesFile(file: File) {
        if (isKilled) {
            resumingBesFiles.remove(file.name)
            return
        }
        val record =
                try {
                    JSONObject(String(file.readBytes(), StandardCharsets.UTF_8))
                } catch (e: Exception) {
                    Log.e(TAG, "Dropping unreadable persisted BES log: " + file.name, e)
                    file.delete()
                    resumingBesFiles.remove(file.name)
                    return
                }
        val incidentId = record.optString("incidentId")
        val apiBaseUrl = record.optString("apiBaseUrl")
        val bytes =
                try {
                    android.util.Base64.decode(record.optString("bytesBase64"), android.util.Base64.NO_WRAP)
                } catch (e: IllegalArgumentException) {
                    Log.e(TAG, "Dropping persisted BES log with bad payload: " + file.name, e)
                    file.delete()
                    resumingBesFiles.remove(file.name)
                    return
                }
        if (incidentId.isEmpty() || apiBaseUrl.isEmpty()) {
            file.delete()
            resumingBesFiles.remove(file.name)
            return
        }
        val token = getCoreToken()
        val tokenOwner = if (record.isNull("tokenOwner")) null else record.optString("tokenOwner")
        // A different account or Core is signed in: wait for the one this report belongs to.
        if (coreTokenOwner(token) != tokenOwner) {
            handler.postDelayed({ resumePersistedBesFile(file) }, BES_RETRY_MS)
            return
        }
        IncidentLogBleUploadService.upload(apiBaseUrl, incidentId, token, bytes) { success, status, message ->
            handler.post {
                if (success || IncidentLogBleUploadService.isPermanentRejection(status)) {
                    Bridge.log("LIVE: Resumed BES log upload finished for " + incidentId + ": HTTP " + status)
                    file.delete()
                    resumingBesFiles.remove(file.name)
                } else if (!isKilled) {
                    Log.e(TAG, "Resumed BES log upload failed for " + incidentId + ": " + message)
                    handler.postDelayed({ resumePersistedBesFile(file) }, BES_RETRY_MS)
                }
            }
        }
    }

    /** Process and upload a BLE photo transfer */
    private fun processAndUploadBlePhoto(transfer: BlePhotoTransfer, imageData: ByteArray) {
        if (transfer.preview) {
            val preview = PhotoPreview(
                "data:image/jpeg;base64," + android.util.Base64.encodeToString(imageData, android.util.Base64.NO_WRAP),
                transfer.previewWidth,
                transfer.previewHeight,
            )
            Bridge.sendTypedMessage("photo_preview", preview.values + ("requestId" to transfer.requestId))
            return
        }
        if (transfer.localFile) {
            saveBlePhotoOnPhone(transfer, imageData)
            return
        }
        Bridge.log("LIVE: Processing BLE photo for upload. RequestId: " + transfer.requestId)
        val uploadStartTime = System.currentTimeMillis()

        // Save BLE photo locally for debugging/backup
        try {
            val dir = File(context!!.getExternalFilesDir(null), FILE_SAVE_DIR)
            if (!dir.exists()) {
                dir.mkdirs()
            }

            // BLE photos are ALWAYS AVIF format
            val fileName = "BLE_" + transfer.bleImgId + "_" + System.currentTimeMillis() + ".avif"
            val file = File(dir, fileName)

            FileOutputStream(file).use { fos ->
                fos.write(imageData)
                Bridge.log("LIVE: 💾 Saved BLE photo locally: " + file.absolutePath)
            }
        } catch (e: Exception) {
            Log.e(TAG, "Error saving BLE photo locally", e)
        }

        // Use BlePhotoUploadService to handle decoding and upload
        BlePhotoUploadService.processAndUploadPhoto(
                imageData,
                transfer.requestId,
                transfer.webhookUrl,
                transfer.authToken,
                object : BlePhotoUploadService.UploadCallback {
                    override fun onSuccess(requestId: String, responseBody: String?) {
                        val uploadDuration = System.currentTimeMillis() - uploadStartTime
                        val totalDuration = System.currentTimeMillis() - transfer.phoneStartTime

                        Bridge.log(
                                "LIVE: ✅ BLE photo uploaded successfully via phone relay for requestId: " +
                                        requestId
                        )
                        Bridge.log("LIVE: ⏱️ Upload duration: " + uploadDuration + "ms")
                        Bridge.log("LIVE: ⏱️ Total end-to-end duration: " + totalDuration + "ms")
                        sendPhotoTerminalSuccessResponse(
                                requestId,
                                transfer.webhookUrl,
                                responseBody
                        )
                    }

                    override fun onError(requestId: String, error: String?) {
                        val uploadDuration = System.currentTimeMillis() - uploadStartTime
                        Log.e(
                                TAG,
                                "❌ BLE photo upload failed for requestId: " +
                                        requestId +
                                        ", error: " +
                                        error
                        )
                        Log.e(TAG, "⏱️ Failed after: " + uploadDuration + "ms")
                        Bridge.sendPhotoError(
                                requestId,
                                "PHONE_UPLOAD_FAILED",
                                "BLE photo upload failed: " + error
                        )
                    }
                }
        )
    }

    /** Keep a BLE photo on the phone as a JPEG file and answer the request with its file URI. */
    private fun saveBlePhotoOnPhone(transfer: BlePhotoTransfer, imageData: ByteArray) {
        Bridge.log("LIVE: Saving BLE photo on the phone. RequestId: " + transfer.requestId)
        val ctx = context
        if (ctx == null) {
            Bridge.sendPhotoError(transfer.requestId, "PHONE_SAVE_FAILED", "No app context to save the photo")
            return
        }
        BlePhotoUploadService.processAndSavePhoto(
                imageData,
                transfer.requestId,
                File(ctx.cacheDir, LOCAL_PHOTO_DIR),
                object : BlePhotoUploadService.SaveCallback {
                    override fun onSaved(requestId: String, file: File) {
                        Bridge.log(
                                "LIVE: ⏱️ Local photo end-to-end duration: " +
                                        (System.currentTimeMillis() - transfer.phoneStartTime) +
                                        "ms"
                        )
                        val event = HashMap<String, Any>()
                        event["type"] = "photo_response"
                        event["state"] = "success"
                        event["success"] = true
                        event["requestId"] = requestId
                        event["uploadUrl"] = ""
                        event["photoUrl"] = android.net.Uri.fromFile(file).toString()
                        event["contentType"] = "image/jpeg"
                        event["fileSizeBytes"] = file.length()
                        event["timestamp"] = System.currentTimeMillis()
                        Bridge.sendPhotoResponse(event)
                    }

                    override fun onError(requestId: String, error: String?) {
                        Bridge.sendPhotoError(
                                requestId,
                                "PHONE_SAVE_FAILED",
                                "Could not save the photo on the phone: " + error
                        )
                    }
                }
        )
    }

    private fun sendPhotoTerminalSuccessResponse(
            requestId: String,
            uploadUrl: String?,
            responseBody: String?
    ) {
        val event = HashMap<String, Any>()
        event["type"] = "photo_response"
        event["state"] = "success"
        event["success"] = true
        event["requestId"] = requestId
        event["uploadUrl"] = if (uploadUrl != null) uploadUrl else ""
        event["timestamp"] = System.currentTimeMillis()
        copyPhotoUploadResponseMetadata(event, responseBody)
        Bridge.sendPhotoResponse(event)
    }

    private fun copyPhotoUploadResponseMetadata(
            event: MutableMap<String, Any>,
            responseBody: String?
    ) {
        if (responseBody == null || responseBody.trim().isEmpty()) {
            return
        }
        try {
            val response = JSONObject(responseBody)
            copyJsonField(event, response, "photoUrl")
            copyJsonField(event, response, "statusUrl")
            copyJsonField(event, response, "mimeType")
            copyJsonField(event, response, "contentType")
            copyJsonField(event, response, "bytes")
            copyJsonField(event, response, "size")
        } catch (e: JSONException) {
            Bridge.log("LIVE: BLE upload response body was not JSON metadata")
        }
    }

    @Throws(JSONException::class)
    private fun copyJsonField(event: MutableMap<String, Any>, response: JSONObject, key: String) {
        if (response.has(key) && !response.isNull(key)) {
            event[key] = response.get(key)
        }
    }

    /** Send photo upload success notification to glasses */
    private fun sendPhotoUploadSuccess(requestId: String) {
        try {
            val json = JSONObject()
            json.put("type", "photo_upload_result")
            json.put("requestId", requestId)
            json.put("success", true)

            sendJson(json, true)
        } catch (e: JSONException) {
            Log.e(TAG, "Error creating photo upload success message", e)
        }
    }

    /** Send photo upload error notification to glasses */
    private fun sendPhotoUploadError(requestId: String, error: String) {
        try {
            val json = JSONObject()
            json.put("type", "photo_upload_result")
            json.put("requestId", requestId)
            json.put("success", false)
            json.put("error", error)

            sendJson(json, true)
        } catch (e: JSONException) {
            Log.e(TAG, "Error creating photo upload error message", e)
        }
    }

    /**
     * Get the current Core access token, synced from JS into the in-memory DeviceStore
     * (BluetoothSdkModule.update). Empty when there is none: credentials are never read from
     * plain storage.
     */
    private fun getCoreToken(): String {
        val fromStore = DeviceStore.get("bluetooth", "core_token")
        return if (fromStore is String) fromStore else ""
    }

    /** Delete the Core token older builds left in plain SharedPreferences. */
    private fun forgetLegacyCoreToken() {
        val prefs = context?.getSharedPreferences(LEGACY_AUTH_PREFS_NAME, Context.MODE_PRIVATE) ?: return
        if (prefs.contains(LEGACY_KEY_CORE_TOKEN)) prefs.edit().remove(LEGACY_KEY_CORE_TOKEN).apply()
    }

    /** Send BLE transfer completion notification */
    private fun sendBleTransferComplete(requestId: String, bleImgId: String, success: Boolean) {
        try {
            val json = JSONObject()
            json.put("type", "ble_photo_transfer_complete")
            json.put("requestId", requestId)
            json.put("bleImgId", bleImgId)
            json.put("success", success)

            sendJson(json, true)
            Bridge.log("LIVE: Sent BLE transfer complete notification: " + json.toString())
        } catch (e: JSONException) {
            Log.e(TAG, "Error creating BLE transfer complete message", e)
        }
    }

    /**
     * Send BLE MTU config to glasses so they can adjust file packet sizes. The BES2700 chip on the
     * glasses truncates packets to 253 bytes (256 MTU - 3 ATT header) regardless of negotiated MTU.
     * By sending the actual MTU, glasses can use smaller packet sizes that fit within this limit.
     */
    private fun sendBleMtuConfig(mtu: Int) {
        // No Mentra Live 2 node reads set_ble_mtu.
        if (isMentraLive2()) return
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

    /** Send user settings to glasses after connection is established */
    private fun sendUserSettings() {
        Bridge.log("LIVE: [VIDEO_SYNC] Sending user settings to glasses on connection")

        // Send button video recording settings
        sendButtonVideoRecordingSettings()

        // Send button max recording time
        sendButtonMaxRecordingTime()

        // Send button photo settings
        sendButtonPhotoSettings()

        // Send camera FOV setting (K900 / Mentra Live)
        sendCameraFovSetting()

        // Send gallery mode state (camera app running status)
        sendGalleryMode()

        // Send glasses-side Voice Activity Detection setting.
        sendVoiceActivityDetectionSetting()

        // Send glasses-side loudness / Barrier gate setting.
        sendLoudnessGateSetting()

        // Send glasses-side auto power-off setting.
        sendAutoPowerOffSetting()

        // Send mic tuning. With nothing authorized this sends a reset, which is
        // what returns a freshly connected pair of glasses to stock behaviour.
        sendMicTuningSetting()
    }

    /**
     * Push the effective mic tuning to the glasses.
     *
     * The store holds only what the engine has authorized for this process; a
     * missing value means "no tuning", which is sent as an explicit reset
     * rather than silently skipped. That is what keeps a persisted super-mode
     * value from surviving into a session where super mode is off.
     */
    override fun sendMicTuningSetting() {
        if (!isConnected) {
            Bridge.log("LIVE: Cannot send mic tuning - not connected")
            return
        }
        if (!peerMicTuning) {
            Bridge.log("LIVE: mic_tuning cap not advertised; sending cs_mictun anyway")
        }

        try {
            val tuning = DeviceStore.get("bluetooth", "mic_tuning")
            val body = JSONObject()
            @Suppress("UNCHECKED_CAST")
            val fields = tuning as? Map<String, Any>
            var sent = 0
            if (fields != null) {
                val names = if (isMentraLive2()) MENTRA_LIVE_2_MIC_TUNING_FIELDS else MIC_TUNING_FIELDS.map { it to it }
                for ((name, field) in names) {
                    val raw = fields[name]
                    val number = raw as? Number ?: continue
                    body.put(field, number.toInt())
                    sent++
                }
            }
            if (sent == 0) {
                body.put("reset", 1)
            }

            val serialized = body.toString()
            if (serialized == lastSentMicTuningBody) {
                Bridge.log("LIVE: 🎚️ Mic tuning unchanged this link, not resending: " + serialized)
                return
            }

            Bridge.log("LIVE: 🎚️ Sending mic tuning to glasses: " + serialized)
            if (isMentraLive2()) {
                besRequest(MessageType.SET_MIC_TUNING, body)
                lastSentMicTuningBody = serialized
                return
            }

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
        } catch (e: JSONException) {
            Log.e(TAG, "Error creating mic tuning command", e)
        }
    }

    /** Ask the glasses what tuning they are actually running (sr_micst). */
    override fun requestMicTuningState() {
        if (!isConnected) {
            Bridge.log("LIVE: Cannot send cs_micst - not connected")
            return
        }
        if (!peerMicTuning) {
            Bridge.log("LIVE: mic_tuning cap not advertised; sending cs_micst anyway")
        }
        sendMicTuningCommand("cs_micst", MessageType.MIC_TUNING, JSONObject())
    }

    /** Read the current wear state (sr_wrst). Always available. */
    override fun queryWearState() {
        sendWearCommandIfReady("cs_wrst", MessageType.WORN, JSONObject())
    }

    /**
     * Turn wear reporting on or off for this session.
     *
     * Deliberately not the NV-backed cs_swit type 1: the glasses must forget
     * this on disconnect, and any later switch write would re-persist a wear
     * bit that had been enabled once.
     */
    override fun setWearReporting(enabled: Boolean) {
        val body = JSONObject()
        body.put("enabled", if (enabled) 1 else 0)
        sendWearCommandIfReady("cs_weartun", MessageType.SET_WEAR_TUNING, body)
    }

    /** Move the debounce vote. Negative means "leave this one alone". */
    override fun setWearTuning(intervalMs: Int, count: Int, majority: Int) {
        val body = JSONObject()
        if (intervalMs >= 0) body.put(if (isMentraLive2()) "interval_ms" else "interval", intervalMs)
        if (count >= 0) body.put("count", count)
        if (majority >= 0) body.put("majority", majority)
        if (body.length() == 0) return
        sendWearCommandIfReady("cs_weartun", MessageType.SET_WEAR_TUNING, body)
    }

    /** Ask what the poll loop is actually running (sr_weartun). */
    override fun requestWearTuning() {
        sendWearCommandIfReady("cs_wearst", MessageType.WEAR_TUNING, JSONObject())
    }

    /**
     * Restore firmware defaults and disable reporting. Distinct from sending
     * the default vote values, which would leave reporting on.
     */
    override fun resetWearTuning() {
        val body = JSONObject()
        body.put("reset", 1)
        sendWearCommandIfReady("cs_weartun", MessageType.SET_WEAR_TUNING, body)
    }

    /**
     * JSON wire_caps flags arrive as bools (`true`) or ints (`1`).
     * [JSONObject.optInt] returns 0 for a boolean, which used to hide
     * advertised capabilities.
     */
    private fun jsonFlagOn(obj: JSONObject, key: String): Boolean {
        if (!obj.has(key) || obj.isNull(key)) return false
        return when (val value = obj.opt(key)) {
            is Boolean -> value
            is Number -> value.toInt() != 0
            is String -> value == "1" || value.equals("true", ignoreCase = true)
            else -> false
        }
    }

    private fun sendWearCommandIfReady(command: String, type: String, body: JSONObject) {
        if (!isConnected) {
            Bridge.log("LIVE: Cannot send $command - not connected")
            return
        }
        if (!peerWearTuning && command != "cs_wrst") {
            Bridge.log("LIVE: wear_tuning cap not advertised; sending $command anyway")
        }
        sendWearCommand(command, type, body)
    }

    /** [command] with [body] on Mentra Live, request [type] on Mentra Live 2. */
    private fun sendWearCommand(command: String, type: String, body: JSONObject) {
        if (isMentraLive2()) {
            Bridge.log("LIVE: 👓 $type $body")
            besRequest(type, body)
            return
        }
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

    /** Enable or disable the sr_micrms readout; every Mentra Live 2 BES has it. */
    override fun setMicRmsTelemetry(enabled: Boolean) {
        if (!isConnected || !(peerMicTuning || isMentraLive2())) return
        val body = JSONObject()
        body.put("on", if (enabled) 1 else 0)
        sendMicTuningCommand("cs_micrms", MessageType.MIC_LEVEL, body)
    }

    /** [command] with [body] on Mentra Live, request [type] on Mentra Live 2. */
    private fun sendMicTuningCommand(command: String, type: String, body: JSONObject) {
        if (isMentraLive2()) {
            besRequest(type, body)
            return
        }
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

    override fun sendVoiceActivityDetectionSetting() {
        val value = DeviceStore.get("bluetooth", "voice_activity_detection_enabled")
        val enabled =
                if (value is Boolean) value
                else BluetoothSdkDefaults.VOICE_ACTIVITY_DETECTION_ENABLED

        Bridge.log("LIVE: 🎤 Sending Voice Activity Detection setting to glasses: " + enabled)

        if (!isConnected) {
            Bridge.log("LIVE: Cannot send Voice Activity Detection setting - not connected")
            return
        }
        if (isMentraLive2()) {
            setLive2Switch("voice_activity", enabled)
            Bridge.sendVoiceActivityDetectionStatus(enabled)
            return
        }

        try {
            val body = JSONObject()
            body.put("type", VOICE_ACTIVITY_DETECTION_SWITCH_TYPE)
            body.put("switch", if (enabled) 1 else 0)

            val cmdObject = JSONObject()
            cmdObject.put("C", "cs_swit")
            cmdObject.put("V", 1)
            cmdObject.put("B", body.toString())

            val packedData =
                    K900ProtocolUtils.packDataToK900(
                            cmdObject.toString().toByteArray(StandardCharsets.UTF_8),
                            K900ProtocolUtils.CMD_TYPE_STRING,
                            k900LengthEndian()
                    )
            if (packedData == null) {
                Bridge.log("LIVE: Failed to pack Voice Activity Detection setting command")
                return
            }
            queueData(packedData)
            Bridge.sendVoiceActivityDetectionStatus(enabled)
        } catch (e: JSONException) {
            Log.e(TAG, "Error creating Voice Activity Detection setting command", e)
        }
    }

    override fun sendLoudnessGateSetting() {
        val value = DeviceStore.get("bluetooth", "loudness_gate_enabled")
        val enabled =
                if (value is Boolean) value
                else BluetoothSdkDefaults.LOUDNESS_GATE_ENABLED

        Bridge.log("LIVE: 🎚️ Sending loudness/Barrier gate setting to glasses: " + enabled)

        if (!isConnected) {
            Bridge.log("LIVE: Cannot send loudness gate setting - not connected")
            return
        }
        if (isMentraLive2()) {
            setLive2Switch("loudness_gate", enabled)
            return
        }

        try {
            val body = JSONObject()
            body.put("type", LOUDNESS_GATE_SWITCH_TYPE)
            body.put("switch", if (enabled) 1 else 0)

            val cmdObject = JSONObject()
            cmdObject.put("C", "cs_swit")
            cmdObject.put("V", 1)
            cmdObject.put("B", body.toString())

            val packedData =
                    K900ProtocolUtils.packDataToK900(
                            cmdObject.toString().toByteArray(StandardCharsets.UTF_8),
                            K900ProtocolUtils.CMD_TYPE_STRING,
                            k900LengthEndian()
                    )
            if (packedData == null) {
                Bridge.log("LIVE: Failed to pack loudness gate setting command")
                return
            }
            queueData(packedData)
        } catch (e: JSONException) {
            Log.e(TAG, "Error creating loudness gate setting command", e)
        }
    }

    override fun sendAutoPowerOffSetting() {
        val value = DeviceStore.get("bluetooth", "auto_power_off_enabled")
        val enabled =
                if (value is Boolean) value
                else BluetoothSdkDefaults.AUTO_POWER_OFF_ENABLED

        Bridge.log(
                "LIVE: 🔋 Sending auto power-off setting to glasses: enabled=$enabled" +
                        " (cs_swit type=$AUTO_POWER_OFF_SWITCH_TYPE)"
        )

        if (!isConnected) {
            Bridge.log("LIVE: Cannot send auto power-off setting - not connected")
            return
        }
        if (isMentraLive2()) {
            setLive2Switch("auto_power_off", enabled)
            return
        }

        try {
            val body = JSONObject()
            body.put("type", AUTO_POWER_OFF_SWITCH_TYPE)
            body.put("switch", if (enabled) 1 else 0)

            val cmdObject = JSONObject()
            cmdObject.put("C", "cs_swit")
            cmdObject.put("V", 1)
            cmdObject.put("B", body.toString())
            // Wake the MTK like iOS does: the ASG only sees the BES's mirror of this write while
            // it's awake, and a pair marked persist.mentra.wear_detection_off undoes it there.
            cmdObject.put("W", 1)

            val packedData =
                    K900ProtocolUtils.packDataToK900(
                            cmdObject.toString().toByteArray(StandardCharsets.UTF_8),
                            K900ProtocolUtils.CMD_TYPE_STRING,
                            k900LengthEndian()
                    )
            if (packedData == null) {
                Bridge.log("LIVE: Failed to pack auto power-off setting command")
                return
            }
            queueData(packedData)
            Bridge.log(
                    "LIVE: 🔋 Queued auto power-off cs_swit type=$AUTO_POWER_OFF_SWITCH_TYPE" +
                            " switch=${if (enabled) 1 else 0}"
            )
        } catch (e: JSONException) {
            Log.e(TAG, "Error creating auto power-off setting command", e)
        }
    }

    /** Send button photo settings to glasses, replaying all stored scan-tuning fields. */
    override fun sendButtonPhotoSettings() {
        val legacyZslMfnr =
            DeviceStore.get(ObservableStore.BLUETOOTH_CATEGORY, "button_photo_zsl_mfnr") as Boolean?
        val size = DeviceStore.get(ObservableStore.BLUETOOTH_CATEGORY, "button_photo_size") as String?
        val mfnr =
            (DeviceStore.get(ObservableStore.BLUETOOTH_CATEGORY, "button_photo_mfnr") as Boolean?)
                ?: legacyZslMfnr
        val zsl =
            (DeviceStore.get(ObservableStore.BLUETOOTH_CATEGORY, "button_photo_zsl") as Boolean?)
                ?: legacyZslMfnr
        val noiseReduction = DeviceStore.get(ObservableStore.BLUETOOTH_CATEGORY, "button_photo_noise_reduction") as Boolean?
        val edgeEnhancement = DeviceStore.get(ObservableStore.BLUETOOTH_CATEGORY, "button_photo_edge_enhancement") as Boolean?
        val ispDigitalGain = DeviceStore.get(ObservableStore.BLUETOOTH_CATEGORY, "button_photo_isp_digital_gain") as Int?
        val ispAnalogGain = DeviceStore.get(ObservableStore.BLUETOOTH_CATEGORY, "button_photo_isp_analog_gain") as String?
        val aeExposureDivisor = DeviceStore.get(ObservableStore.BLUETOOTH_CATEGORY, "button_photo_ae_exposure_divisor") as Int?
        val isoCap = DeviceStore.get(ObservableStore.BLUETOOTH_CATEGORY, "button_photo_iso_cap") as Int?
        val compress = DeviceStore.get(ObservableStore.BLUETOOTH_CATEGORY, "button_photo_compress") as String?
        val sound = DeviceStore.get(ObservableStore.BLUETOOTH_CATEGORY, "button_photo_sound") as Boolean?
        sendButtonPhotoSettings(
            null, size, mfnr, zsl, noiseReduction, edgeEnhancement,
            ispDigitalGain, ispAnalogGain, aeExposureDivisor, isoCap, compress, sound, false,
        )
    }

    /** Send camera FOV setting to glasses (K900 / Mentra Live). */
    override fun sendCameraFovSetting() {
        var fov = 118
        var roiPosition = 0
        try {
            val raw = DeviceStore.get("bluetooth", "camera_fov")
            if (raw is Map<*, *>) {
                @Suppress("UNCHECKED_CAST") val map = raw as Map<String, Any>
                val f = map["fov"]
                val r = map["roi_position"]
                if (f is Number) fov = f.toInt()
                if (r is Number) roiPosition = r.toInt()
            }
        } catch (e: Exception) {
            Log.w(TAG, "Could not read camera_fov from store, using defaults", e)
        }

        sendCameraFovSetting(null, fov, roiPosition)
    }

    fun sendCameraFovSetting(requestId: String?, fov: Int, roiPosition: Int) {
        Bridge.log("LIVE: Sending camera FOV setting: fov=" + fov + ", roiPosition=" + roiPosition)

        if (!GlassesTransport.shared.reachable()) {
            Log.w(TAG, "Cannot send camera FOV setting - not connected")
            return
        }

        try {
            val json = JSONObject()
            json.put("type", "camera_fov_setting")
            if (requestId != null && !requestId.isEmpty()) {
                json.put("request_id", requestId)
            }
            val params = JSONObject()
            params.put("fov", fov)
            params.put("roi_position", roiPosition)
            json.put("params", params)
            sendJson(json, true)
        } catch (e: JSONException) {
            Log.e(TAG, "Error creating camera FOV setting message", e)
        }
    }

    fun sendCameraFovOverride(
        requestId: String,
        leaseId: String,
        fov: Int,
        roiPosition: Int,
        ttlMs: Int,
    ) {
        val json = JSONObject()
        json.put("type", "camera_fov_override")
        json.put("request_id", requestId)
        json.put(
            "params",
            JSONObject()
                .put("lease_id", leaseId)
                .put("fov", fov)
                .put("roi_position", roiPosition)
                .put("ttl_ms", ttlMs),
        )
        sendJson(json, true)
    }

    fun releaseCameraFovOverride(requestId: String, leaseId: String) {
        val json = JSONObject()
        json.put("type", "camera_fov_override_release")
        json.put("request_id", requestId)
        json.put("params", JSONObject().put("lease_id", leaseId))
        sendJson(json, true)
    }

    /**
     * Send camera tuning config (ANR / gain) to the glasses via the {@code camera_tuning_config}
     * command. The ASG client relays this as a {@code camconfig} broadcast to the camera HAL.
     *
     * @param requestId optional request ID echoed in the settings_ack response
     * @param anrOn     {@code true} = ANR enabled, {@code false} = ANR disabled
     * @param gainOn    {@code true} = stock gain params, {@code false} = pixsmart gain-off params
     */
    fun sendCameraTuningConfig(requestId: String?, anrOn: Boolean, gainOn: Boolean) {
        Bridge.log("LIVE: Sending camera tuning config: anr=$anrOn, gain=$gainOn")

        if (!GlassesTransport.shared.reachable()) {
            Log.w(TAG, "Cannot send camera tuning config - not connected")
            return
        }

        try {
            val json = JSONObject()
            json.put("type", "camera_tuning_config")
            if (!requestId.isNullOrEmpty()) {
                json.put("request_id", requestId)
            }
            json.put("anr", anrOn)
            json.put("gain", gainOn)
            sendJson(json, true)
        } catch (e: JSONException) {
            Log.e(TAG, "Error creating camera tuning config message", e)
        }
    }

    /**
     * Send button max recording time to glasses Matches iOS MentraLive.swift
     * sendButtonMaxRecordingTime pattern
     */
    override fun sendButtonMaxRecordingTime() {
        val rawMinutes = DeviceStore.get("bluetooth", "button_max_recording_time")
        val minutes = if (rawMinutes is Number) rawMinutes.toInt() else 10
        sendButtonMaxRecordingTime(null, minutes)
    }

    fun sendButtonMaxRecordingTime(requestId: String?, minutes: Int) {
        Bridge.log("LIVE: Sending button max recording time")

        if (!GlassesTransport.shared.reachable()) {
            Bridge.log("LIVE: Cannot send button max recording time - not connected")
            return
        }

        try {
            val json = JSONObject()
            json.put("type", "button_max_recording_time")
            if (requestId != null && !requestId.isEmpty()) {
                json.put("request_id", requestId)
            }
            json.put("minutes", minutes)
            sendJson(json, true)
        } catch (e: JSONException) {
            Log.e(TAG, "Error creating button max recording time message", e)
        }
    }

    override fun startVideoRecording(
            requestId: String,
            save: Boolean,
            sound: Boolean
    ) {
        startVideoRecording(requestId, save, sound, 0, 0, 0, 0) // Use defaults
    }

    /**
     * Start video recording with optional resolution settings
     * @param requestId Request ID for tracking
     * @param save Whether to save the video
     * @param sound Whether to enable start/stop sounds
     * @param width Video width (0 for default)
     * @param height Video height (0 for default)
     * @param fps Video frame rate (0 for default)
     * @param maxRecordingTimeMinutes Auto-stop timer in minutes (0 = record until stopped)
     */
    override fun startVideoRecording(
            requestId: String,
            save: Boolean,
            sound: Boolean,
            width: Int,
            height: Int,
            fps: Int,
            maxRecordingTimeMinutes: Int
    ) {
        Bridge.log(
                "LIVE: Starting video recording: requestId=" +
                        requestId +
                        ", save=" +
                        save +
                        ", sound=" +
                        sound +
                        ", resolution=" +
                        width +
                        "x" +
                        height +
                        "@" +
                        fps +
                        "fps" +
                        ", maxRecordingTimeMinutes=" +
                        maxRecordingTimeMinutes
        )

        if (!GlassesTransport.shared.reachable()) {
            Log.w(TAG, "Cannot start video recording - not connected")
            return
        }

        try {
            val json = JSONObject()
            json.put("type", "start_video_recording")
            json.put("requestId", requestId)
            json.put("save", save)
            json.put("sound", sound)

            // Auto-stop timer; only sent when set (> 0). 0 = record until stopped.
            if (maxRecordingTimeMinutes > 0) {
                json.put("maxRecordingTimeMinutes", maxRecordingTimeMinutes)
            }

            // Add video settings when any field is overridden. Each field is sent
            // only when > 0; the glasses merge the missing fields onto their saved
            // button-video defaults, so a partial override (e.g. fps-only) still
            // takes effect instead of being dropped here.
            if (width > 0 || height > 0 || fps > 0) {
                val settings = JSONObject()
                if (width > 0) settings.put("width", width)
                if (height > 0) settings.put("height", height)
                if (fps > 0) settings.put("fps", fps)
                json.put("settings", settings)
            }

            sendJson(json, true) // Wake up glasses for this command
        } catch (e: JSONException) {
            Log.e(TAG, "Failed to create start video recording command", e)
        }
    }

    override fun stopVideoRecording(requestId: String) {
        stopVideoRecording(requestId, null, null)
    }

    override fun queryVideoRecordingStatus(requestId: String) {
        if (!GlassesTransport.shared.reachable()) {
            Log.w(TAG, "Cannot query video recording status - not connected")
            return
        }
        try {
            val json = JSONObject()
            json.put("type", "get_video_recording_status")
            json.put("requestId", requestId)
            sendJson(json, true)
        } catch (e: JSONException) {
            Log.e(TAG, "Failed to create video recording status query", e)
        }
    }

    override fun stopVideoRecording(requestId: String, webhookUrl: String?, authToken: String?) {
        Bridge.log(
                "LIVE: Stopping video recording: requestId=" +
                        requestId +
                        ", webhook=" +
                        (if (webhookUrl.isNullOrEmpty()) "none" else "set")
        )

        if (!GlassesTransport.shared.reachable()) {
            Log.w(TAG, "Cannot stop video recording - not connected")
            return
        }

        try {
            val json = JSONObject()
            json.put("type", "stop_video_recording")
            json.put("requestId", requestId)
            // Webhook upload target, supplied at stop so the token is fresh.
            // Only sent when present; empty webhook = keep video on device.
            if (!webhookUrl.isNullOrEmpty()) {
                json.put("webhookUrl", webhookUrl)
            }
            if (!authToken.isNullOrEmpty()) {
                json.put("authToken", authToken)
            }
            sendJson(json, true) // Wake up glasses for this command
        } catch (e: JSONException) {
            Log.e(TAG, "Failed to create stop video recording command", e)
        }
    }

    /**
     * Process incoming LC3 audio packet from the glasses. Packet Structure: Byte 0: 0xF1 (Audio
     * data identifier) Byte 1: Sequence number (0-255) Bytes 2-401: LC3 encoded audio data (400
     * bytes - 10 frames × 40 bytes per frame)
     */
    private fun processLc3AudioPacket(data: ByteArray?) {
        // Bridge.log("LIVE: Processing LC3 audio packet: " + data.length + " bytes");

        if (data == null || data.size < 2) {
            Log.w(TAG, "Invalid LC3 audio packet received: too short")
            return
        }

        // Check for audio packet header
        if (data[0] == 0xF1.toByte()) {
            // Bridge.log("LIVE: Valid LC3 audio packet received");
            val sequenceNumber = data[1]
            val receiveTime = System.currentTimeMillis()

            val lc3Data = Arrays.copyOfRange(data, 2, data.size)

            // Enhanced LC3 packet logging and saving
            logLc3PacketDetails(lc3Data, sequenceNumber, receiveTime)
            // saveLc3AudioPacket(lc3Data, sequenceNumber);

            // Bridge.log("LIVE: Received LC3 audio packet seq=" + sequenceNumber + ", size=" +
            // lc3Data.length);

            // Forward raw LC3 to DeviceManager (matches iOS behavior)
            // MentraLive uses 40-byte LC3 frames
            DeviceManager.getInstance().handleGlassesMicData(
                lc3Data,
                LC3_FRAME_SIZE,
                sequenceNumber.toInt() and 0xff,
            )

            // Bridge.log("LIVE: 🔊 Audio playback enabled: " + audioPlaybackEnabled);
            // } else {
            // Log.w(TAG, "No audio processing callback registered - audio data will not be
            // processed");
            // }

            // Play LC3 audio directly through LC3 player if enabled
            // This allows monitoring of the glasses microphone in real-time
            if (audioPlaybackEnabled && lc3AudioPlayer != null) {
                // log 1/50th of the time:
                if (Math.random() < 0.02) {
                    Bridge.log(
                            "LIVE: 🔊 Playing LC3 audio through phone speakers: " +
                                    data.size +
                                    " bytes"
                    )
                }
                // The data array already contains the full packet with F1 header and sequence
                // Just pass it directly to the LC3 player
                lc3AudioPlayer!!.write(data, 0, data.size)
                // Bridge.log("LIVE: 🔊 Playing LC3 audio through phone speakers: " + data.length +
                // " bytes");
            } else if (!audioPlaybackEnabled) {
                // Audio playback is disabled - only processing for PCM conversion
                // Bridge.log("LIVE: 🔇 Audio playback disabled - processing for PCM only");
            }
        } else {
            Bridge.log("LIVE: ⚠️ Received non-audio packet on LC3 characteristic.")
        }
    }

    /**
     * Sends an LC3 audio packet to the glasses.
     * @param lc3Data The raw LC3 encoded audio data (e.g., 400 bytes - 10 frames × 40 bytes per
     * frame).
     */
    fun sendLc3AudioPacket(lc3Data: ByteArray?) {
        if (lc3WriteCharacteristic == null) {
            Log.w(TAG, "Cannot send LC3 audio packet, characteristic not available.")
            return
        }
        if (lc3Data == null || lc3Data.isEmpty()) {
            Log.w(TAG, "Cannot send empty LC3 data.")
            return
        }

        // Packet Structure: Header (1) + Sequence (1) + Data (N)
        val packet = ByteArray(lc3Data.size + 2)
        packet[0] = 0xF1.toByte() // Audio data identifier
        packet[1] = lc3SequenceNumber++ // Sequence number

        System.arraycopy(lc3Data, 0, packet, 2, lc3Data.size)

        // We use queueData to handle rate-limiting and sending
        queueData(packet)
    }

    /** Initialize LC3 audio logging and file saving */
    private fun initializeLc3Logging() {
        if (!LC3_LOGGING_ENABLED) {
            return
        }

        try {
            // Create logs directory
            val logsDir = File(context!!.getExternalFilesDir(null), LC3_LOG_DIR)
            Bridge.log("LIVE: 🎯 Attempting to create LC3 logs directory: " + logsDir.absolutePath)

            if (!logsDir.exists()) {
                val created = logsDir.mkdirs()
                if (created) {
                    Log.i(TAG, "✅ Successfully created LC3 logs directory: " + logsDir.absolutePath)
                } else {
                    Log.e(TAG, "❌ Failed to create LC3 logs directory: " + logsDir.absolutePath)
                    // Try to get more info about why it failed
                    val parentDir = logsDir.parentFile
                    if (parentDir != null) {
                        Log.e(
                                TAG,
                                "📁 Parent directory exists: " +
                                        parentDir.exists() +
                                        ", writable: " +
                                        parentDir.canWrite()
                        )
                    }
                    return // Exit early if directory creation fails
                }
            } else {
                Log.i(TAG, "✅ LC3 logs directory already exists: " + logsDir.absolutePath)
            }

            // Create new audio file with timestamp
            val timestamp = lc3TimestampFormat.format(Date())
            currentLc3FileName = "lc3_audio_" + timestamp + ".raw"
            val audioFile = File(logsDir, currentLc3FileName)

            lc3AudioFileStream = FileOutputStream(audioFile)

            // Reset statistics
            totalLc3PacketsReceived = 0
            totalLc3BytesReceived = 0
            firstLc3PacketTime = System.currentTimeMillis()
            lastLc3PacketTime = firstLc3PacketTime

            Log.i(TAG, "🎵 LC3 Audio logging initialized - File: " + currentLc3FileName)
            Log.i(TAG, "📁 LC3 logs directory: " + logsDir.absolutePath)
        } catch (e: Exception) {
            Log.e(TAG, "❌ Failed to initialize LC3 audio logging", e)
        }
    }

    /** Save LC3 audio packet to file */
    private fun saveLc3AudioPacket(lc3Data: ByteArray, sequenceNumber: Byte) {
        Bridge.log("LIVE: 🎵 Saving LC3 audio packet to file: " + lc3Data.size + " bytes")
        if (!LC3_SAVING_ENABLED || lc3AudioFileStream == null) {
            Bridge.log("LIVE: 🎵 LC3 audio saving disabled or file stream not initialized")
            return
        }

        // Log the current file path for debugging
        if (currentLc3FileName != null) {
            val logsDir = File(context!!.getExternalFilesDir(null), LC3_LOG_DIR)
            val fullPath = File(logsDir, currentLc3FileName).absolutePath
            Log.i(TAG, "📁 LC3 Audio file path #####: " + fullPath)
        } else {
            Log.i(TAG, "📁 LC3 Audio file path for saving failed %%%%%%%: " + currentLc3FileName)
        }

        try {
            // Write packet header: [timestamp][sequence][length][data]
            val timestamp = System.currentTimeMillis()
            val timeStr = lc3PacketTimestampFormat.format(Date(timestamp))

            // Write timestamp and metadata
            val header =
                    String.format("[%s] SEQ:%d LEN:%d\n", timeStr, sequenceNumber, lc3Data.size)
            lc3AudioFileStream!!.write(header.toByteArray(StandardCharsets.UTF_8))

            // Write raw LC3 data
            lc3AudioFileStream!!.write(lc3Data)
            lc3AudioFileStream!!.write('\n'.code) // Newline separator

            lc3AudioFileStream!!.flush()
        } catch (e: Exception) {
            Log.e(TAG, "❌ Failed to save LC3 audio packet", e)
        }
    }

    /** Log detailed LC3 packet information */
    private fun logLc3PacketDetails(data: ByteArray, sequenceNumber: Byte, receiveTime: Long) {
        if (!LC3_LOGGING_ENABLED) {
            return
        }

        // Update statistics
        totalLc3PacketsReceived++
        totalLc3BytesReceived += data.size
        lastLc3PacketTime = receiveTime

        if (firstLc3PacketTime == 0L) {
            firstLc3PacketTime = receiveTime
        }

        // Calculate packet timing
        val timeSinceFirst = receiveTime - firstLc3PacketTime
        val timeSinceLast = receiveTime - lastLc3PacketTime

        // Log detailed packet information
        // Log.i(TAG, String.format("🎵 LC3 PACKET #%d RECEIVED:", sequenceNumber));
        // Log.i(TAG, String.format("   📊 Size: %d bytes", data.length));
        // Log.i(TAG, String.format("   ⏰ Time: %s", lc3PacketTimestampFormat.format(new
        // Date(receiveTime))));
        // Log.i(TAG, String.format("   ⏱️  Since first: +%dms", timeSinceFirst));
        // Log.i(TAG, String.format("   ⏱️  Since last: +%dms", timeSinceLast));
        // Log.i(TAG, String.format("   📈 Total packets: %d", totalLc3PacketsReceived));
        // Log.i(TAG, String.format("   📈 Total bytes: %d", totalLc3BytesReceived));

        // Log first few bytes for debugging
        if (data.isNotEmpty()) {
            val hexDump = StringBuilder("   🔍 First 16 bytes: ")
            for (i in 0 until Math.min(16, data.size)) {
                hexDump.append(String.format("%02X ", data[i].toInt() and 0xFF))
            }
            // Log.d(TAG, hexDump.toString());
        }

        // Log packet statistics every 10 packets
        if (totalLc3PacketsReceived % 10 == 0) {
            val duration = lastLc3PacketTime - firstLc3PacketTime
            val packetsPerSecond =
                    if (duration > 0) (totalLc3PacketsReceived * 1000.0) / duration else 0.0
            val bytesPerSecond =
                    if (duration > 0) (totalLc3BytesReceived * 1000.0) / duration else 0.0

            // Log.i(TAG, String.format("📊 LC3 STATS UPDATE:"));
            // Log.i(TAG, String.format("   🎯 Packets/sec: %.2f", packetsPerSecond));
            // Log.i(TAG, String.format("   🎯 Bytes/sec: %.2f", bytesPerSecond));
            // Log.i(TAG, String.format("   🎯 Average packet size: %.1f bytes",
            //     totalLc3PacketsReceived > 0 ? (double) totalLc3BytesReceived /
            // totalLc3PacketsReceived : 0));
        }
    }

    /** Close LC3 audio logging and save final statistics */
    private fun closeLc3Logging() {
        if (lc3AudioFileStream != null) {
            try {
                // Write final statistics to file
                if (totalLc3PacketsReceived > 0) {
                    val duration = lastLc3PacketTime - firstLc3PacketTime
                    val packetsPerSecond =
                            if (duration > 0) (totalLc3PacketsReceived * 1000.0) / duration else 0.0
                    val bytesPerSecond =
                            if (duration > 0) (totalLc3BytesReceived * 1000.0) / duration else 0.0

                    var stats = String.format("\n=== LC3 AUDIO SESSION STATISTICS ===\n")
                    stats += String.format("Total packets received: %d\n", totalLc3PacketsReceived)
                    stats += String.format("Total bytes received: %d\n", totalLc3BytesReceived)
                    stats += String.format("Session duration: %d ms\n", duration)
                    stats += String.format("Average packets/sec: %.2f\n", packetsPerSecond)
                    stats += String.format("Average bytes/sec: %.2f\n", bytesPerSecond)
                    stats +=
                            String.format(
                                    "Average packet size: %.1f bytes\n",
                                    totalLc3BytesReceived.toDouble() / totalLc3PacketsReceived
                            )
                    stats += String.format("Session ended: %s\n", lc3TimestampFormat.format(Date()))
                    stats += "==========================================\n"

                    lc3AudioFileStream!!.write(stats.toByteArray(StandardCharsets.UTF_8))
                }

                lc3AudioFileStream!!.close()
                lc3AudioFileStream = null

                Log.i(
                        TAG,
                        "🎵 LC3 Audio logging closed - Final stats written to: " +
                                currentLc3FileName
                )
                Log.i(
                        TAG,
                        String.format(
                                "📊 Final Statistics: %d packets, %d bytes, %.2f packets/sec",
                                totalLc3PacketsReceived,
                                totalLc3BytesReceived,
                                if (totalLc3PacketsReceived > 0)
                                        (totalLc3PacketsReceived * 1000.0) /
                                                (lastLc3PacketTime - firstLc3PacketTime)
                                else 0.0
                        )
                )
            } catch (e: Exception) {
                Log.e(TAG, "❌ Error closing LC3 audio logging", e)
            }
        }
    }

    /** Public method to manually initialize LC3 logging (for testing/debugging) */
    fun manualInitializeLc3Logging() {
        Log.i(TAG, "🔧 Manual LC3 logging initialization requested")
        initializeLc3Logging()
    }

    /** Get current LC3 logging statistics */
    fun getLc3LoggingStats(): String {
        if (totalLc3PacketsReceived == 0) {
            return "No LC3 packets received yet"
        }

        val duration = lastLc3PacketTime - firstLc3PacketTime
        val packetsPerSecond =
                if (duration > 0) (totalLc3PacketsReceived * 1000.0) / duration else 0.0
        val bytesPerSecond = if (duration > 0) (totalLc3BytesReceived * 1000.0) / duration else 0.0

        return String.format(
                "LC3 Stats: %d packets, %d bytes, %.2f packets/sec, %.2f bytes/sec, avg size: %.1f bytes",
                totalLc3PacketsReceived,
                totalLc3BytesReceived,
                packetsPerSecond,
                bytesPerSecond,
                totalLc3BytesReceived.toDouble() / totalLc3PacketsReceived
        )
    }

    /** Get the current LC3 log file path */
    fun getCurrentLc3LogFilePath(): String {
        if (currentLc3FileName == null) {
            return "No LC3 log file active"
        }
        val logsDir = File(context!!.getExternalFilesDir(null), LC3_LOG_DIR)
        return File(logsDir, currentLc3FileName).absolutePath
    }

    /** List all LC3 log files with their sizes */
    fun listAllLc3LogFiles(): String {
        try {
            val logsDir = File(context!!.getExternalFilesDir(null), LC3_LOG_DIR)
            if (!logsDir.exists()) {
                return "LC3 logs directory does not exist"
            }

            val files = logsDir.listFiles { dir, name -> name.endsWith(".raw") }
            if (files == null || files.isEmpty()) {
                return "No LC3 log files found"
            }

            val result = StringBuilder("LC3 Log Files:\n")
            for (file in files) {
                val sizeKB = file.length() / 1024
                result.append(String.format("  📄 %s (%d KB)\n", file.name, sizeKB))
            }
            return result.toString()
        } catch (e: Exception) {
            return "Error listing LC3 log files: " + e.message
        }
    }
}
