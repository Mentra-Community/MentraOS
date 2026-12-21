package com.mentra.bluetoothsdk

import com.mentra.bluetoothsdk.sgcs.GlassesAudioSetupPolicy
import com.mentra.bluetoothsdk.sgcs.GlassesAudioSetupState

data class WifiScanResult(
    val ssid: String,
    val requiresPassword: Boolean,
    val signalStrength: Int,
    val frequency: Int? = null,
) {
    internal fun toMap(): Map<String, Any> {
        val map =
            mutableMapOf<String, Any>(
                "ssid" to ssid,
                "requiresPassword" to requiresPassword,
                "signalStrength" to signalStrength,
            )
        frequency?.let { map["frequency"] = it }
        return map
    }

    companion object {
        internal fun fromMap(values: Map<String, Any>): WifiScanResult =
            WifiScanResult(
                ssid = stringValue(values, "ssid") ?: "",
                requiresPassword = boolValue(values, "requiresPassword") ?: false,
                signalStrength = numberValue(values, "signalStrength") ?: -1,
                frequency = numberValue(values, "frequency"),
            )
    }
}

internal data class GlassesStatus(
    val fullyBooted: Boolean,
    val connected: Boolean,
    val micEnabled: Boolean,
    val voiceActivityDetectionEnabled: Boolean,
    val connectionState: GlassesConnectionState,
    val bluetoothClassicConnected: Boolean,
    val bluetoothClassicProfilesConnected: Boolean,
    val bluetoothAudioRouted: Boolean,
    val signalStrength: Int,
    val signalStrengthUpdatedAt: Long,
    val deviceModel: String,
    val androidVersion: String,
    val firmwareVersion: String,
    val besFirmwareVersion: String,
    val mtkFirmwareVersion: String,
    val bluetoothMacAddress: String,
    val wifiMacAddress: String,
    val leftMacAddress: String,
    val rightMacAddress: String,
    val macAddress: String,
    val buildNumber: String,
    val systemTimeMs: Long?,
    val otaVersionUrl: String,
    val appVersion: String,
    /**
     * Package the glasses client actually runs as, from version_info_1. Empty on glasses whose
     * client predates the field. "com.mentra.asg_client" is the stock client; anything else is a
     * sideloaded build that OTA must not drive.
     */
    val packageName: String,
    val hotspotOtaVersion: Int,
    /**
     * Deferred photos (capturePhoto): the glasses' version, 0 without. Null until the glasses'
     * service app has said, in this connection's version_info.
     */
    val deferredPhotosVersion: Int? = null,
    /** The glasses transport's envelope version the glasses serve; null or 0 without (Mentra Live). */
    val bluetoothName: String,
    val serialNumber: String,
    val style: String,
    val color: String,
    val wifi: WifiStatus,
    val batteryLevel: Int,
    val charging: Boolean,
    /** A cable powers the glasses' charger, charging or full; null from glasses that don't say (Mentra Live 2 does). */
    val chargerConnected: Boolean? = null,
    val caseBatteryLevel: Int,
    val caseCharging: Boolean,
    val caseOpen: Boolean,
    val caseRemoved: Boolean,
    val heat: GlassesHeat = GlassesHeat.OK,
    /** Whether the glasses are worn; see [WearState]. */
    val wearState: WearState = WearState.UNKNOWN,
    val hotspot: HotspotStatus,
    val headUp: Boolean,
    val controllerConnected: Boolean,
    val controllerFullyBooted: Boolean,
    val controllerMacAddress: String,
    val controllerBatteryLevel: Int,
    val controllerSignalStrength: Int,
    val ringSignalStrength: Int,
    /** Mentra Live `MentraLivePairingState` map (`{state, windowId?, endsAtMs?}`); absent for other glasses. */
    val pairingState: Map<String, Any>? = null,
    /**
     * `GlassesAudioSetupState` map, on every model. Derived from [fullyBooted] by
     * [GlassesAudioSetupPolicy] rather than stored, so a snapshot that reports ready never
     * carries a stale `idle`.
     */
    val audioSetup: Map<String, Any> = GlassesAudioSetupPolicy.state(fullyBooted).toMap(),
) {
    internal fun toMap(): Map<String, Any> {
        val values =
            mutableMapOf<String, Any>(
            "connection" to connectionState.toStatusMap(connected, fullyBooted),
            "micEnabled" to micEnabled,
            "voiceActivityDetectionEnabled" to voiceActivityDetectionEnabled,
            "bluetoothClassicConnected" to bluetoothClassicConnected,
            "bluetoothClassicProfilesConnected" to bluetoothClassicProfilesConnected,
            "bluetoothAudioRouted" to bluetoothAudioRouted,
            "signalStrength" to signalStrength,
            "signalStrengthUpdatedAt" to signalStrengthUpdatedAt,
            "deviceModel" to deviceModel,
            "androidVersion" to androidVersion,
            "firmwareVersion" to firmwareVersion,
            "besFirmwareVersion" to besFirmwareVersion,
            "mtkFirmwareVersion" to mtkFirmwareVersion,
            "bluetoothMacAddress" to bluetoothMacAddress,
            "wifiMacAddress" to wifiMacAddress,
            "leftMacAddress" to leftMacAddress,
            "rightMacAddress" to rightMacAddress,
            "macAddress" to macAddress,
            "buildNumber" to buildNumber,
            "otaVersionUrl" to otaVersionUrl,
            "appVersion" to appVersion,
            "packageName" to packageName,
            "hotspotOtaVersion" to hotspotOtaVersion,
            "bluetoothName" to bluetoothName,
            "serialNumber" to serialNumber,
            "style" to style,
            "color" to color,
            "wifi" to wifi.toMap(),
            "batteryLevel" to batteryLevel,
            "charging" to charging,
            "caseBatteryLevel" to caseBatteryLevel,
            "caseCharging" to caseCharging,
            "caseOpen" to caseOpen,
            "caseRemoved" to caseRemoved,
            "heat" to heat.value,
            "wearState" to wearState.value,
            "hotspot" to hotspot.toMap(),
            "headUp" to headUp,
            "controllerConnected" to controllerConnected,
            "controllerFullyBooted" to controllerFullyBooted,
            "controllerMacAddress" to controllerMacAddress,
            "controllerBatteryLevel" to controllerBatteryLevel,
            "controllerSignalStrength" to controllerSignalStrength,
            "ringSignalStrength" to ringSignalStrength,
        )
        systemTimeMs?.let { values["systemTimeMs"] = it }
        deferredPhotosVersion?.let { values["deferredPhotosVersion"] = it }
        chargerConnected?.let { values["chargerConnected"] = it }
        pairingState?.let { values["pairingState"] = it }
        values["audioSetup"] = audioSetup
        return values
    }

    companion object {
        internal fun fromMap(values: Map<String, Any>): GlassesStatus =
            GlassesStatus(
                fullyBooted = boolValue(values, "fullyBooted") ?: false,
                connected = boolValue(values, "connected") ?: false,
                micEnabled = boolValue(values, "micEnabled") ?: false,
                voiceActivityDetectionEnabled =
                    boolValue(values, "voiceActivityDetectionEnabled")
                        ?: BluetoothSdkDefaults.VOICE_ACTIVITY_DETECTION_ENABLED,
                connectionState = GlassesConnectionState.fromValue(stringValue(values, "connectionState")),
                bluetoothClassicConnected = boolValue(values, "bluetoothClassicConnected") ?: false,
                // Android has no separate profile/route signal; both mirror the Classic audio state.
                bluetoothClassicProfilesConnected = boolValue(values, "bluetoothClassicConnected") ?: false,
                bluetoothAudioRouted = boolValue(values, "bluetoothClassicConnected") ?: false,
                signalStrength = numberValue(values, "signalStrength") ?: -1,
                signalStrengthUpdatedAt = longValue(values, "signalStrengthUpdatedAt") ?: 0L,
                deviceModel = stringValue(values, "deviceModel") ?: "",
                androidVersion = stringValue(values, "androidVersion") ?: "",
                firmwareVersion = stringValue(values, "firmwareVersion") ?: "",
                besFirmwareVersion = stringValue(values, "besFirmwareVersion") ?: "",
                mtkFirmwareVersion = stringValue(values, "mtkFirmwareVersion") ?: "",
                bluetoothMacAddress = stringValue(values, "bluetoothMacAddress") ?: "",
                wifiMacAddress = stringValue(values, "wifiMacAddress") ?: "",
                leftMacAddress = stringValue(values, "leftMacAddress") ?: "",
                rightMacAddress = stringValue(values, "rightMacAddress") ?: "",
                macAddress = stringValue(values, "macAddress") ?: "",
                buildNumber = stringValue(values, "buildNumber") ?: "",
                systemTimeMs = longValue(values, "systemTimeMs"),
                otaVersionUrl = stringValue(values, "otaVersionUrl") ?: "",
                appVersion = stringValue(values, "appVersion") ?: "",
                packageName = stringValue(values, "packageName") ?: "",
                hotspotOtaVersion = numberValue(values, "hotspotOtaVersion") ?: 0,
                deferredPhotosVersion = numberValue(values, "deferredPhotosVersion"),
                bluetoothName = stringValue(values, "bluetoothName") ?: "",
                serialNumber = stringValue(values, "serialNumber") ?: "",
                style = stringValue(values, "style") ?: "",
                color = stringValue(values, "color") ?: "",
                wifi = WifiStatus.fromStoreMap(values) ?: WifiStatus.Disconnected,
                batteryLevel = numberValue(values, "batteryLevel") ?: -1,
                charging = boolValue(values, "charging") ?: false,
                chargerConnected = boolValue(values, "chargerConnected"),
                caseBatteryLevel = numberValue(values, "caseBatteryLevel") ?: -1,
                caseCharging = boolValue(values, "caseCharging") ?: false,
                caseOpen = boolValue(values, "caseOpen") ?: true,
                caseRemoved = boolValue(values, "caseRemoved") ?: true,
                heat = GlassesHeat.fromValue(stringValue(values, "heat")),
                wearState = WearState.fromValue(stringValue(values, WearStore.STATE)),
                hotspot = HotspotStatus.fromStoreMap(values) ?: HotspotStatus.Disabled,
                headUp = boolValue(values, "headUp") ?: false,
                controllerConnected = boolValue(values, "controllerConnected") ?: false,
                controllerFullyBooted = boolValue(values, "controllerFullyBooted") ?: false,
                controllerMacAddress = stringValue(values, "controllerMacAddress") ?: "",
                controllerBatteryLevel = numberValue(values, "controllerBatteryLevel") ?: -1,
                controllerSignalStrength = numberValue(values, "controllerSignalStrength") ?: -1,
                ringSignalStrength = numberValue(values, "ringSignalStrength") ?: -1,
                pairingState = pairingStateValue(values),
            )
    }
}

/** `audioSetup` from an event or update map, keeping only a known state and its action. */
internal fun audioSetupValue(values: Map<String, Any>): Map<String, Any>? =
    GlassesAudioSetupState.fromMap(values["audioSetup"])?.toMap()

/** `pairingState` from a store or event map, keeping only string keys. */
internal fun pairingStateValue(values: Map<String, Any>): Map<String, Any>? {
    val raw = values["pairingState"] as? Map<*, *> ?: return null
    val state = raw["state"] as? String ?: return null
    val result = mutableMapOf<String, Any>("state" to state)
    (raw["windowId"] as? Number)?.let { result["windowId"] = it.toInt() }
    (raw["endsAtMs"] as? Number)?.let { result["endsAtMs"] = it.toLong() }
    return result
}

/**
 * What Mentra Live 2 kept after forgetting every phone (pairing-spec V10): no owner and 0 bonds is
 * the pairing state it was flashed with.
 */
data class ForgetAllPhonesResult(val ownerExists: Boolean, val bonds: Int) {
    fun toMap(): Map<String, Any> = mapOf("ownerExists" to ownerExists, "bonds" to bonds)
}

data class VersionInfoResult(
    val androidVersion: String,
    val firmwareVersion: String,
    val besFirmwareVersion: String,
    val mtkFirmwareVersion: String,
    val buildNumber: String,
    val systemTimeMs: Long?,
    val otaVersionUrl: String,
    val appVersion: String,
    val packageName: String,
    val hotspotOtaVersion: Int,
    val wifiForgetResultVersion: Int? = null,
    val savedWifiNetworksVersion: Int? = null,
    val versionInfoType: String? = null,
    val sid: String? = null,
    /** Mentra Live 2: the board parts that failed, by the BES's names (empty when every part answered); null when not reported. */
    val boardFaults: List<String>? = null,
) {
    internal fun toMap(): Map<String, Any> =
        buildMap {
            put("androidVersion", androidVersion)
            put("firmwareVersion", firmwareVersion)
            put("besFirmwareVersion", besFirmwareVersion)
            boardFaults?.let { put("boardFaults", it) }
            put("mtkFirmwareVersion", mtkFirmwareVersion)
            put("buildNumber", buildNumber)
            systemTimeMs?.let { put("systemTimeMs", it) }
            put("otaVersionUrl", otaVersionUrl)
            put("appVersion", appVersion)
            // Only when known: per-chunk events may omit package identity. Emitting an empty
            // value would overwrite a known identity, which the OTA guard uses to identify stock.
            if (packageName.isNotEmpty()) {
                put("packageName", packageName)
            }
            put("hotspotOtaVersion", hotspotOtaVersion)
            wifiForgetResultVersion?.let { put("wifiForgetResultVersion", it) }
            savedWifiNetworksVersion?.let { put("savedWifiNetworksVersion", it) }
            versionInfoType?.let { put("versionInfoType", it) }
            sid?.let { put("sid", it) }
        }

    companion object {
        internal fun from(status: GlassesStatus): VersionInfoResult =
            VersionInfoResult(
                androidVersion = status.androidVersion,
                firmwareVersion = status.firmwareVersion,
                besFirmwareVersion = status.besFirmwareVersion,
                mtkFirmwareVersion = status.mtkFirmwareVersion,
                buildNumber = status.buildNumber,
                systemTimeMs = status.systemTimeMs,
                otaVersionUrl = status.otaVersionUrl,
                appVersion = status.appVersion,
                packageName = status.packageName,
                hotspotOtaVersion = status.hotspotOtaVersion,
            )

        internal fun fromMap(values: Map<String, Any>): VersionInfoResult =
            VersionInfoResult(
                androidVersion = stringValue(values, "androidVersion", "android_version") ?: "",
                firmwareVersion = stringValue(values, "firmwareVersion", "firmware_version") ?: "",
                besFirmwareVersion = stringValue(values, "besFirmwareVersion", "bes_fw_version") ?: "",
                mtkFirmwareVersion = stringValue(values, "mtkFirmwareVersion", "mtk_fw_version") ?: "",
                buildNumber = stringValue(values, "buildNumber", "build_number") ?: "",
                systemTimeMs = longValue(values, "systemTimeMs", "system_time_ms"),
                otaVersionUrl = stringValue(values, "otaVersionUrl", "ota_version_url") ?: "",
                appVersion = stringValue(values, "appVersion", "app_version") ?: "",
                packageName = stringValue(values, "packageName", "package_name") ?: "",
                hotspotOtaVersion =
                    numberValue(values, "hotspotOtaVersion", "hotspot_ota_version") ?: 0,
                wifiForgetResultVersion =
                    numberValue(values, "wifiForgetResultVersion", "wifi_forget_result_version"),
                savedWifiNetworksVersion =
                    numberValue(values, "savedWifiNetworksVersion", "saved_wifi_networks_version"),
                versionInfoType = stringValue(values, "versionInfoType", "version_info_type"),
                sid = stringValue(values, "sid"),
                boardFaults =
                    ((values["boardFaults"] ?: values["board_faults"]) as? List<*>)?.map { it.toString() },
            )
    }
}

internal data class BluetoothStatus(
    val searching: Boolean,
    val searchingController: Boolean,
    val systemMicUnavailable: Boolean,
    val micEnabled: Boolean,
    val currentMic: String,
    val micRanking: List<String>,
    /**
     * Nearby glasses in stable discovery order. Existing entries keep their array position as
     * details refresh; new glasses append at the end, and removals should not reorder remaining
     * entries.
     */
    val searchResults: List<Device>,
    val wifiScanResults: List<WifiScanResult>,
    val lastLog: List<String>,
    val otherBtConnected: Boolean,
    val defaultWearable: String,
    val pendingWearable: String,
    val deviceName: String,
    val deviceAddress: String,
    val defaultController: String,
    val pendingController: String,
    val controllerDeviceName: String,
    val screenDisabled: Boolean,
    val preferredMic: String,
    val sensingEnabled: Boolean,
    val powerSavingMode: Boolean,
    val brightness: Int,
    val autoBrightness: Boolean,
    val dashboardHeight: Int,
    val dashboardDepth: Int,
    val headUpAngle: Int,
    val contextualDashboard: Boolean,
    val galleryModeEnabled: Boolean,
    val buttonPhotoSize: ButtonPhotoSize,
    val buttonMaxRecordingTime: Int,
    val buttonVideoWidth: Int,
    val buttonVideoHeight: Int,
    val buttonVideoFrameRate: Int,
    val shouldSendPcm: Boolean,
    val shouldSendLc3: Boolean,
    val shouldSendTranscript: Boolean,
    val localSttFallbackActive: Boolean,
    val shouldSendBootingMessage: Boolean,
) {
    val defaultDevice: Device?
        get() =
            defaultWearable.takeIf { it.isNotBlank() }?.let {
                Device(
                    model = DeviceModel.fromDeviceType(it),
                    name = deviceName,
                    address = deviceAddress.takeIf(String::isNotBlank),
                    productName = it,
                )
            }

    internal fun toMap(): Map<String, Any> =
        mapOf(
            "searching" to searching,
            "searchingController" to searchingController,
            "systemMicUnavailable" to systemMicUnavailable,
            "micEnabled" to micEnabled,
            "currentMic" to currentMic,
            "micRanking" to micRanking,
            "searchResults" to searchResults.map(Device::toMap),
            "wifiScanResults" to wifiScanResults.map { it.toMap() },
            "lastLog" to lastLog,
            "otherBtConnected" to otherBtConnected,
            "default_wearable" to defaultWearable,
            "pending_wearable" to pendingWearable,
            "device_name" to deviceName,
            "device_address" to deviceAddress,
            "default_controller" to defaultController,
            "pending_controller" to pendingController,
            "controller_device_name" to controllerDeviceName,
            "screen_disabled" to screenDisabled,
            "preferred_mic" to preferredMic,
            "sensing_enabled" to sensingEnabled,
            "power_saving_mode" to powerSavingMode,
            "brightness" to brightness,
            "auto_brightness" to autoBrightness,
            "dashboard_height" to dashboardHeight,
            "dashboard_depth" to dashboardDepth,
            "head_up_angle" to headUpAngle,
            "contextual_dashboard" to contextualDashboard,
            "galleryModeEnabled" to galleryModeEnabled,
            "button_photo_size" to buttonPhotoSize.value,
            "button_max_recording_time" to buttonMaxRecordingTime,
            "button_video_width" to buttonVideoWidth,
            "button_video_height" to buttonVideoHeight,
            "button_video_fps" to buttonVideoFrameRate,
            "should_send_pcm" to shouldSendPcm,
            "should_send_lc3" to shouldSendLc3,
            "should_send_transcript" to shouldSendTranscript,
            "local_stt_fallback_active" to localSttFallbackActive,
            "shouldSendBootingMessage" to shouldSendBootingMessage,
        )

    companion object {
        internal fun fromMap(values: Map<String, Any>): BluetoothStatus =
            BluetoothStatus(
                searching = boolValue(values, "searching") ?: false,
                searchingController = boolValue(values, "searchingController") ?: false,
                systemMicUnavailable = boolValue(values, "systemMicUnavailable") ?: false,
                micEnabled = boolValue(values, "micEnabled") ?: false,
                currentMic = stringValue(values, "currentMic") ?: "",
                micRanking = stringListValue(values, "micRanking"),
                searchResults =
                    mapListValue(values, "searchResults").mapNotNull(Device::fromMap),
                wifiScanResults =
                    mapListValue(values, "wifiScanResults").map(WifiScanResult::fromMap),
                lastLog = stringListValue(values, "lastLog"),
                otherBtConnected = boolValue(values, "otherBtConnected") ?: false,
                defaultWearable = stringValue(values, "default_wearable") ?: "",
                pendingWearable = stringValue(values, "pending_wearable") ?: "",
                deviceName = stringValue(values, "device_name") ?: "",
                deviceAddress = stringValue(values, "device_address") ?: "",
                defaultController = stringValue(values, "default_controller") ?: "",
                pendingController = stringValue(values, "pending_controller") ?: "",
                controllerDeviceName = stringValue(values, "controller_device_name") ?: "",
                screenDisabled = boolValue(values, "screen_disabled") ?: false,
                preferredMic = stringValue(values, "preferred_mic") ?: "auto",
                sensingEnabled = boolValue(values, "sensing_enabled") ?: true,
                powerSavingMode = boolValue(values, "power_saving_mode") ?: false,
                brightness = numberValue(values, "brightness") ?: 50,
                autoBrightness = boolValue(values, "auto_brightness") ?: true,
                dashboardHeight = numberValue(values, "dashboard_height") ?: 4,
                dashboardDepth = numberValue(values, "dashboard_depth") ?: 2,
                headUpAngle = numberValue(values, "head_up_angle") ?: 30,
                contextualDashboard = boolValue(values, "contextual_dashboard") ?: true,
                galleryModeEnabled =
                    boolValue(values, "gallery_mode") ?: boolValue(values, "galleryModeEnabled") ?: true,
                buttonPhotoSize = ButtonPhotoSize.fromValue(stringValue(values, "button_photo_size")),
                buttonMaxRecordingTime = numberValue(values, "button_max_recording_time") ?: 10,
                buttonVideoWidth = numberValue(values, "button_video_width") ?: 1280,
                buttonVideoHeight = numberValue(values, "button_video_height") ?: 720,
                buttonVideoFrameRate = numberValue(values, "button_video_fps") ?: 30,
                shouldSendPcm = boolValue(values, "should_send_pcm") ?: false,
                shouldSendLc3 = boolValue(values, "should_send_lc3") ?: false,
                shouldSendTranscript = boolValue(values, "should_send_transcript") ?: false,
                localSttFallbackActive = boolValue(values, "local_stt_fallback_active") ?: false,
                shouldSendBootingMessage = boolValue(values, "shouldSendBootingMessage") ?: true,
            )
    }
}

internal data class GlassesStatusUpdate(
    val fullyBooted: Boolean? = null,
    val connected: Boolean? = null,
    val micEnabled: Boolean? = null,
    val voiceActivityDetectionEnabled: Boolean? = null,
    val connectionState: GlassesConnectionState? = null,
    val bluetoothClassicConnected: Boolean? = null,
    val bluetoothClassicProfilesConnected: Boolean? = null,
    val bluetoothAudioRouted: Boolean? = null,
    val signalStrength: Int? = null,
    val signalStrengthUpdatedAt: Long? = null,
    val deviceModel: String? = null,
    val androidVersion: String? = null,
    val firmwareVersion: String? = null,
    val besFirmwareVersion: String? = null,
    val mtkFirmwareVersion: String? = null,
    val bluetoothMacAddress: String? = null,
    val wifiMacAddress: String? = null,
    val leftMacAddress: String? = null,
    val rightMacAddress: String? = null,
    val macAddress: String? = null,
    val buildNumber: String? = null,
    val otaVersionUrl: String? = null,
    val appVersion: String? = null,
    val packageName: String? = null,
    val hotspotOtaVersion: Int? = null,
    val deferredPhotosVersion: Int? = null,
    val bluetoothName: String? = null,
    val serialNumber: String? = null,
    val style: String? = null,
    val color: String? = null,
    val wifi: WifiStatus? = null,
    val batteryLevel: Int? = null,
    val charging: Boolean? = null,
    val chargerConnected: Boolean? = null,
    val caseBatteryLevel: Int? = null,
    val caseCharging: Boolean? = null,
    val caseOpen: Boolean? = null,
    val caseRemoved: Boolean? = null,
    val hotspot: HotspotStatus? = null,
    val headUp: Boolean? = null,
    val controllerConnected: Boolean? = null,
    val controllerFullyBooted: Boolean? = null,
    val controllerMacAddress: String? = null,
    val controllerBatteryLevel: Int? = null,
    val controllerSignalStrength: Int? = null,
    val ringSignalStrength: Int? = null,
    val pairingState: Map<String, Any>? = null,
    /** Explicit `GlassesAudioSetupState` map. When absent, an update that sets [fullyBooted] carries the matching state. */
    val audioSetup: Map<String, Any>? = null,
) {
    internal fun toMap(): Map<String, Any> =
        buildMap {
            if (fullyBooted != null || connected != null || connectionState != null) {
                val state =
                    connectionState
                        ?: if (connected == true || fullyBooted == true) {
                            GlassesConnectionState.CONNECTED
                        } else {
                            GlassesConnectionState.DISCONNECTED
                        }
                put("connection", state.toStatusMap(connected == true, fullyBooted == true))
            }
            putIfNotNull("micEnabled", micEnabled)
            putIfNotNull("voiceActivityDetectionEnabled", voiceActivityDetectionEnabled)
            putIfNotNull("bluetoothClassicConnected", bluetoothClassicConnected)
            putIfNotNull("bluetoothClassicProfilesConnected", bluetoothClassicProfilesConnected)
            putIfNotNull("bluetoothAudioRouted", bluetoothAudioRouted)
            putIfNotNull("signalStrength", signalStrength)
            putIfNotNull("signalStrengthUpdatedAt", signalStrengthUpdatedAt)
            putIfNotNull("deviceModel", deviceModel)
            putIfNotNull("androidVersion", androidVersion)
            putIfNotNull("firmwareVersion", firmwareVersion)
            putIfNotNull("besFirmwareVersion", besFirmwareVersion)
            putIfNotNull("mtkFirmwareVersion", mtkFirmwareVersion)
            putIfNotNull("bluetoothMacAddress", bluetoothMacAddress)
            putIfNotNull("wifiMacAddress", wifiMacAddress)
            putIfNotNull("leftMacAddress", leftMacAddress)
            putIfNotNull("rightMacAddress", rightMacAddress)
            putIfNotNull("macAddress", macAddress)
            putIfNotNull("buildNumber", buildNumber)
            putIfNotNull("otaVersionUrl", otaVersionUrl)
            putIfNotNull("appVersion", appVersion)
            putIfNotNull("packageName", packageName)
            putIfNotNull("hotspotOtaVersion", hotspotOtaVersion)
            putIfNotNull("deferredPhotosVersion", deferredPhotosVersion)
            putIfNotNull("bluetoothName", bluetoothName)
            putIfNotNull("serialNumber", serialNumber)
            putIfNotNull("style", style)
            putIfNotNull("color", color)
            wifi?.let {
                put("wifi", it.toMap())
            }
            putIfNotNull("batteryLevel", batteryLevel)
            putIfNotNull("charging", charging)
            putIfNotNull("chargerConnected", chargerConnected)
            putIfNotNull("caseBatteryLevel", caseBatteryLevel)
            putIfNotNull("caseCharging", caseCharging)
            putIfNotNull("caseOpen", caseOpen)
            putIfNotNull("caseRemoved", caseRemoved)
            hotspot?.let {
                put("hotspot", it.toMap())
            }
            putIfNotNull("headUp", headUp)
            putIfNotNull("controllerConnected", controllerConnected)
            putIfNotNull("controllerFullyBooted", controllerFullyBooted)
            putIfNotNull("controllerMacAddress", controllerMacAddress)
            putIfNotNull("controllerBatteryLevel", controllerBatteryLevel)
            putIfNotNull("controllerSignalStrength", controllerSignalStrength)
            putIfNotNull("ringSignalStrength", ringSignalStrength)
            pairingState?.let { put("pairingState", it) }
            (audioSetup ?: fullyBooted?.let { GlassesAudioSetupPolicy.state(it).toMap() })?.let {
                put("audioSetup", it)
            }
        }

    companion object {
        internal fun fromMap(values: Map<String, Any>): GlassesStatusUpdate =
            GlassesStatusUpdate(
                fullyBooted = optionalBoolValue(values, "fullyBooted"),
                connected = optionalBoolValue(values, "connected"),
                micEnabled = optionalBoolValue(values, "micEnabled"),
                voiceActivityDetectionEnabled = optionalBoolValue(values, "voiceActivityDetectionEnabled"),
                connectionState = GlassesConnectionState.optionalFromValue(optionalStringValue(values, "connectionState")),
                bluetoothClassicConnected = optionalBoolValue(values, "bluetoothClassicConnected"),
                bluetoothClassicProfilesConnected = optionalBoolValue(values, "bluetoothClassicProfilesConnected"),
                bluetoothAudioRouted = optionalBoolValue(values, "bluetoothAudioRouted"),
                signalStrength = optionalNumberValue(values, "signalStrength"),
                signalStrengthUpdatedAt = optionalLongValue(values, "signalStrengthUpdatedAt"),
                deviceModel = optionalStringValue(values, "deviceModel"),
                androidVersion = optionalStringValue(values, "androidVersion"),
                firmwareVersion = optionalStringValue(values, "firmwareVersion"),
                besFirmwareVersion = optionalStringValue(values, "besFirmwareVersion"),
                mtkFirmwareVersion = optionalStringValue(values, "mtkFirmwareVersion"),
                bluetoothMacAddress = optionalStringValue(values, "bluetoothMacAddress"),
                wifiMacAddress = optionalStringValue(values, "wifiMacAddress"),
                leftMacAddress = optionalStringValue(values, "leftMacAddress"),
                rightMacAddress = optionalStringValue(values, "rightMacAddress"),
                macAddress = optionalStringValue(values, "macAddress"),
                buildNumber = optionalStringValue(values, "buildNumber"),
                otaVersionUrl = optionalStringValue(values, "otaVersionUrl"),
                appVersion = optionalStringValue(values, "appVersion"),
                packageName = optionalStringValue(values, "packageName"),
                hotspotOtaVersion = optionalNumberValue(values, "hotspotOtaVersion"),
                deferredPhotosVersion = optionalNumberValue(values, "deferredPhotosVersion"),
                bluetoothName = optionalStringValue(values, "bluetoothName"),
                serialNumber = optionalStringValue(values, "serialNumber"),
                style = optionalStringValue(values, "style"),
                color = optionalStringValue(values, "color"),
                wifi =
                    if (hasAnyKey(values, "wifi")) {
                        WifiStatus.fromMap(values)
                    } else if (hasAnyKey(values, "wifiConnected", "wifiSsid", "wifiLocalIp")) {
                        WifiStatus.fromStoreMap(values)
                    } else {
                        null
                    },
                batteryLevel = optionalNumberValue(values, "batteryLevel"),
                charging = optionalBoolValue(values, "charging"),
                chargerConnected = optionalBoolValue(values, "chargerConnected"),
                caseBatteryLevel = optionalNumberValue(values, "caseBatteryLevel"),
                caseCharging = optionalBoolValue(values, "caseCharging"),
                caseOpen = optionalBoolValue(values, "caseOpen"),
                caseRemoved = optionalBoolValue(values, "caseRemoved"),
                hotspot =
                    if (hasAnyKey(values, "hotspot")) {
                        HotspotStatus.fromMap(values)
                    } else if (hasAnyKey(values, "hotspotEnabled", "hotspotSsid", "hotspotPassword", "hotspotGatewayIp")) {
                        HotspotStatus.fromStoreMap(values)
                    } else {
                        null
                    },
                headUp = optionalBoolValue(values, "headUp"),
                controllerConnected = optionalBoolValue(values, "controllerConnected"),
                controllerFullyBooted = optionalBoolValue(values, "controllerFullyBooted"),
                controllerMacAddress = optionalStringValue(values, "controllerMacAddress"),
                controllerBatteryLevel = optionalNumberValue(values, "controllerBatteryLevel"),
                controllerSignalStrength = optionalNumberValue(values, "controllerSignalStrength"),
                ringSignalStrength = optionalNumberValue(values, "ringSignalStrength"),
                pairingState = pairingStateValue(values),
                audioSetup = audioSetupValue(values),
            )
    }
}

internal data class BluetoothStatusUpdate(
    val searching: Boolean? = null,
    val searchingController: Boolean? = null,
    val systemMicUnavailable: Boolean? = null,
    val micEnabled: Boolean? = null,
    val currentMic: String? = null,
    val micRanking: List<String>? = null,
    /**
     * Nearby glasses in stable discovery order when included in an update. Existing entries keep
     * their array position as details refresh; new glasses append at the end, and removals should
     * not reorder remaining entries.
     */
    val searchResults: List<Device>? = null,
    val wifiScanResults: List<WifiScanResult>? = null,
    val lastLog: List<String>? = null,
    val otherBtConnected: Boolean? = null,
    val defaultWearable: String? = null,
    val pendingWearable: String? = null,
    val deviceName: String? = null,
    val deviceAddress: String? = null,
    val defaultController: String? = null,
    val pendingController: String? = null,
    val controllerDeviceName: String? = null,
    val screenDisabled: Boolean? = null,
    val preferredMic: String? = null,
    val sensingEnabled: Boolean? = null,
    val powerSavingMode: Boolean? = null,
    val brightness: Int? = null,
    val autoBrightness: Boolean? = null,
    val dashboardHeight: Int? = null,
    val dashboardDepth: Int? = null,
    val headUpAngle: Int? = null,
    val contextualDashboard: Boolean? = null,
    val galleryModeEnabled: Boolean? = null,
    val buttonPhotoSize: ButtonPhotoSize? = null,
    val buttonMaxRecordingTime: Int? = null,
    val buttonVideoWidth: Int? = null,
    val buttonVideoHeight: Int? = null,
    val buttonVideoFrameRate: Int? = null,
    val shouldSendPcm: Boolean? = null,
    val shouldSendLc3: Boolean? = null,
    val shouldSendTranscript: Boolean? = null,
    val localSttFallbackActive: Boolean? = null,
    val shouldSendBootingMessage: Boolean? = null,
) {
    internal fun toMap(): Map<String, Any> =
        buildMap {
            putIfNotNull("searching", searching)
            putIfNotNull("searchingController", searchingController)
            putIfNotNull("systemMicUnavailable", systemMicUnavailable)
            putIfNotNull("micEnabled", micEnabled)
            putIfNotNull("currentMic", currentMic)
            putIfNotNull("micRanking", micRanking)
            searchResults?.let { put("searchResults", it.map(Device::toMap)) }
            wifiScanResults?.let { put("wifiScanResults", it.map(WifiScanResult::toMap)) }
            putIfNotNull("lastLog", lastLog)
            putIfNotNull("otherBtConnected", otherBtConnected)
            putIfNotNull("default_wearable", defaultWearable)
            putIfNotNull("pending_wearable", pendingWearable)
            putIfNotNull("device_name", deviceName)
            putIfNotNull("device_address", deviceAddress)
            putIfNotNull("default_controller", defaultController)
            putIfNotNull("pending_controller", pendingController)
            putIfNotNull("controller_device_name", controllerDeviceName)
            putIfNotNull("screen_disabled", screenDisabled)
            putIfNotNull("preferred_mic", preferredMic)
            putIfNotNull("sensing_enabled", sensingEnabled)
            putIfNotNull("power_saving_mode", powerSavingMode)
            putIfNotNull("brightness", brightness)
            putIfNotNull("auto_brightness", autoBrightness)
            putIfNotNull("dashboard_height", dashboardHeight)
            putIfNotNull("dashboard_depth", dashboardDepth)
            putIfNotNull("head_up_angle", headUpAngle)
            putIfNotNull("contextual_dashboard", contextualDashboard)
            putIfNotNull("galleryModeEnabled", galleryModeEnabled)
            buttonPhotoSize?.let { put("button_photo_size", it.value) }
            putIfNotNull("button_max_recording_time", buttonMaxRecordingTime)
            putIfNotNull("button_video_width", buttonVideoWidth)
            putIfNotNull("button_video_height", buttonVideoHeight)
            putIfNotNull("button_video_fps", buttonVideoFrameRate)
            putIfNotNull("should_send_pcm", shouldSendPcm)
            putIfNotNull("should_send_lc3", shouldSendLc3)
            putIfNotNull("should_send_transcript", shouldSendTranscript)
            putIfNotNull("local_stt_fallback_active", localSttFallbackActive)
            putIfNotNull("shouldSendBootingMessage", shouldSendBootingMessage)
        }

    companion object {
        internal fun fromMap(values: Map<String, Any>): BluetoothStatusUpdate =
            BluetoothStatusUpdate(
                searching = optionalBoolValue(values, "searching"),
                searchingController = optionalBoolValue(values, "searchingController"),
                systemMicUnavailable = optionalBoolValue(values, "systemMicUnavailable"),
                micEnabled = optionalBoolValue(values, "micEnabled"),
                currentMic = optionalStringValue(values, "currentMic"),
                micRanking = optionalStringListValue(values, "micRanking"),
                searchResults =
                    optionalMapListValue(values, "searchResults")
                        ?.mapNotNull(Device::fromMap),
                wifiScanResults =
                    optionalMapListValue(values, "wifiScanResults")
                        ?.map(WifiScanResult::fromMap),
                lastLog = optionalStringListValue(values, "lastLog"),
                otherBtConnected = optionalBoolValue(values, "otherBtConnected"),
                defaultWearable = optionalStringValue(values, "default_wearable"),
                pendingWearable = optionalStringValue(values, "pending_wearable"),
                deviceName = optionalStringValue(values, "device_name"),
                deviceAddress = optionalStringValue(values, "device_address"),
                defaultController = optionalStringValue(values, "default_controller"),
                pendingController = optionalStringValue(values, "pending_controller"),
                controllerDeviceName = optionalStringValue(values, "controller_device_name"),
                screenDisabled = optionalBoolValue(values, "screen_disabled"),
                preferredMic = optionalStringValue(values, "preferred_mic"),
                sensingEnabled = optionalBoolValue(values, "sensing_enabled"),
                powerSavingMode = optionalBoolValue(values, "power_saving_mode"),
                brightness = optionalNumberValue(values, "brightness"),
                autoBrightness = optionalBoolValue(values, "auto_brightness"),
                dashboardHeight = optionalNumberValue(values, "dashboard_height"),
                dashboardDepth = optionalNumberValue(values, "dashboard_depth"),
                headUpAngle = optionalNumberValue(values, "head_up_angle"),
                contextualDashboard = optionalBoolValue(values, "contextual_dashboard"),
                galleryModeEnabled =
                    optionalBoolValue(values, "gallery_mode") ?: optionalBoolValue(values, "galleryModeEnabled"),
                buttonPhotoSize =
                    optionalStringValue(values, "button_photo_size")?.let(ButtonPhotoSize::fromValue),
                buttonMaxRecordingTime = optionalNumberValue(values, "button_max_recording_time"),
                buttonVideoWidth = optionalNumberValue(values, "button_video_width"),
                buttonVideoHeight = optionalNumberValue(values, "button_video_height"),
                buttonVideoFrameRate = optionalNumberValue(values, "button_video_fps"),
                shouldSendPcm = optionalBoolValue(values, "should_send_pcm"),
                shouldSendLc3 = optionalBoolValue(values, "should_send_lc3"),
                shouldSendTranscript = optionalBoolValue(values, "should_send_transcript"),
                localSttFallbackActive = optionalBoolValue(values, "local_stt_fallback_active"),
                shouldSendBootingMessage = optionalBoolValue(values, "shouldSendBootingMessage"),
            )
    }
}
