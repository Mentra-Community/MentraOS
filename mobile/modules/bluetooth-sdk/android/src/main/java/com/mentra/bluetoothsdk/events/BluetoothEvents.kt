package com.mentra.bluetoothsdk

data class ButtonPressEvent(
    val buttonId: String,
    val pressType: String,
    val timestamp: Long? = null,
    /** The request ID of the photo the glasses took for this press, for [MentraBluetoothSdk.onButtonPhoto]. */
    val photo: String? = null,
    /** The glasses acted on a short press themselves: a photo for their gallery, or the end of a video. */
    val local: Boolean = false,
)

data class TouchEvent(
    val values: Map<String, Any>,
) {
    val deviceModel: String? get() = stringValue(values, "deviceModel")
    val gestureName: String? get() = stringValue(values, "gestureName")
    val timestamp: Long? get() = longValue(values, "timestamp")
    val isSwipe: Boolean get() = gestureName?.contains("swipe", ignoreCase = true) == true
}

data class SwipeEvent(
    val values: Map<String, Any>,
) {
    val deviceModel: String? get() = stringValue(values, "deviceModel")
    val gestureName: String? get() = stringValue(values, "gestureName")
    val timestamp: Long? get() = longValue(values, "timestamp")
}

/**
 * A message to the glasses that didn't get through: no ACK after its retries (`no_ack`), no
 * version_info answer to request_version (`no_version_info`), or no BLE link to write it on
 * (`not_written`). `mId` is absent when the message carried none.
 */
data class MessageDeliveryFailedEvent(
    val commandType: String,
    val reason: String,
    val messageId: Long?,
) {
    constructor(values: Map<String, Any>) : this(
        commandType = values["commandType"] as? String ?: "unknown",
        reason = values["reason"] as? String ?: "unknown",
        messageId = (values["mId"] as? Number)?.toLong(),
    )

    val values: Map<String, Any>
        get() = buildMap {
            put("commandType", commandType)
            put("reason", reason)
            messageId?.let { put("mId", it) }
        }
}

data class BatteryStatusEvent(
    val level: Int?,
    val charging: Boolean?,
    val values: Map<String, Any>,
)

data class VoiceActivityDetectionStatusEvent(
    val voiceActivityDetectionEnabled: Boolean,
    val values: Map<String, Any>,
)

data class SpeakingStatusEvent(
    val speaking: Boolean,
    val values: Map<String, Any>,
)

data class MicHealthEvent(
    val reason: String,
    val sequenceGapEvents: Long,
    val decodeFailures: Long,
    val lastLc3ReceivedAt: Long?,
    val lastPcmProducedAt: Long?,
    val timestamp: Long,
    val values: Map<String, Any>,
) {
    companion object {
        internal fun fromMap(values: Map<String, Any>): MicHealthEvent =
            MicHealthEvent(
                reason = stringValue(values, "reason") ?: "",
                sequenceGapEvents = longValue(values, "sequenceGapEvents") ?: 0,
                decodeFailures = longValue(values, "decodeFailures") ?: 0,
                lastLc3ReceivedAt = longValue(values, "lastLc3ReceivedAt"),
                lastPcmProducedAt = longValue(values, "lastPcmProducedAt"),
                timestamp = longValue(values, "timestamp") ?: System.currentTimeMillis(),
                values = values,
            )
    }
}

data class OtaStartAckEvent(
    val timestamp: Long?,
    val values: Map<String, Any>,
) {
    companion object {
        internal fun fromMap(values: Map<String, Any>): OtaStartAckEvent =
            OtaStartAckEvent(
                timestamp = longValue(values, "timestamp"),
                values = values,
            )
    }
}

data class OtaStatusEvent(
    val sessionId: String,
    val totalSteps: Int,
    val currentStep: Int,
    val stepType: String,
    val phase: String,
    val stepPercent: Int,
    val overallPercent: Int,
    val status: String,
    val errorMessage: String?,
    val glassesTimeMs: Long?,
    val values: Map<String, Any>,
) {
    companion object {
        internal fun fromMap(values: Map<String, Any>): OtaStatusEvent =
            OtaStatusEvent(
                sessionId = stringValue(values, "session_id") ?: "",
                totalSteps = numberValue(values, "total_steps") ?: 0,
                currentStep = numberValue(values, "current_step") ?: 0,
                stepType = stringValue(values, "step_type") ?: "",
                phase = stringValue(values, "phase") ?: "",
                stepPercent = numberValue(values, "step_percent") ?: 0,
                overallPercent = numberValue(values, "overall_percent") ?: 0,
                status = stringValue(values, "status") ?: "",
                errorMessage = stringValue(values, "error_message"),
                glassesTimeMs = longValue(values, "glasses_time_ms"),
                values = values,
            )
    }
}

/** Mentra Live stored a BES crash incident; [values] is the glasses message with JSON nulls omitted. */
data class BesCrashDetectedEvent(
    val values: Map<String, Any>,
) {
    val incidentKey: String get() = stringValue(values, "incidentKey").orEmpty()
    val reason: String get() = stringValue(values, "reason").orEmpty()
    val state: String get() = stringValue(values, "state").orEmpty()
    val reportId: String? get() = stringValue(values, "reportId")?.takeIf { it.isNotEmpty() }
    @Suppress("UNCHECKED_CAST")
    val summary: Map<String, Any> get() = values["summary"] as? Map<String, Any> ?: emptyMap()

    /** Event body for JavaScript; `reportId` is null rather than absent before a report exists. */
    fun toEventMap(): Map<String, Any?> = values + ("reportId" to reportId)
}

data class OtaQueryResult(
    val values: Map<String, Any>,
) {
    val type: String get() = stringValue(values, "type").orEmpty()
    val status: String? get() = stringValue(values, "status")
}

data class SettingsAckEvent(
    val values: Map<String, Any>,
) {
    val requestId: String get() = stringValue(values, "requestId").orEmpty()
    val setting: String get() = stringValue(values, "setting").orEmpty()
    val status: String get() = stringValue(values, "status") ?: "applied"
    val timestamp: Long get() = longValue(values, "timestamp") ?: System.currentTimeMillis()
    val fov: Int? get() = numberValue(values, "fov")
    val roiPosition: Int? get() = numberValue(values, "roiPosition", "roi_position")
    val hardwareApplied: Boolean get() = boolValue(values, "hardwareApplied", "hardware_applied") ?: false
    val errorCode: String? get() = stringValue(values, "errorCode")
    val errorMessage: String? get() = stringValue(values, "errorMessage")
    /** Saved setting value, when included in the acknowledgement. */
    val enabled: Boolean? get() = values["enabled"] as? Boolean
    /** Whether the persistent gallery server is currently available over station Wi-Fi. */
    val listening: Boolean? get() = values["listening"] as? Boolean
    /** Current gallery base URL, available only with a running server and station Wi-Fi. */
    val url: String? get() = stringValue(values, "url")

}

data class RgbLedControlResponseEvent(
    val values: Map<String, Any>,
) {
    val requestId: String get() = stringValue(values, "requestId").orEmpty()
    val state: String get() = stringValue(values, "state") ?: "error"
    val errorCode: String? get() = stringValue(values, "errorCode")
    val errorMessage: String? get() = stringValue(values, "errorMessage")
}

interface MentraBluetoothSdkListener {
    fun onStateChanged(state: MentraBluetoothState) {}
    fun onGlassesChanged(glasses: GlassesRuntimeState) {}
    fun onSdkStateChanged(sdk: PhoneSdkRuntimeState) {}
    fun onScanChanged(scan: BluetoothScanState) {}
    fun onDeviceDiscovered(device: Device) {}
    fun onScanStopped(reason: ScanStopReason) {}
    fun onButtonPress(event: ButtonPressEvent) {}
    fun onTouch(event: TouchEvent) {}
    fun onSwipe(event: SwipeEvent) {}
    fun onHeadUpChanged(headUp: Boolean) {}
    /** The wear state changed, to [WearState.UNKNOWN] too (on disconnect, for one). */
    fun onWearStateChanged(status: WearStatus) {}
    /** A wear setting, the timeout the glasses report, or what they support changed. */
    fun onWearSettingsChanged(settings: WearSettings) {}
    fun onVoiceActivityDetectionStatus(event: VoiceActivityDetectionStatusEvent) {}
    fun onSpeakingStatus(event: SpeakingStatusEvent) {}
    fun onBatteryStatus(event: BatteryStatusEvent) {}
    fun onWifiStatusChanged(event: WifiStatusEvent) {}
    fun onHotspotStatusChanged(event: HotspotStatusEvent) {}
    fun onHotspotError(event: HotspotErrorEvent) {}
    fun onGalleryStatus(event: GalleryStatusEvent) {}
    fun onPhotoResponse(event: PhotoResponseEvent) {}
    fun onPhotoStatus(event: PhotoStatusEvent) {}
    fun onCameraStatus(event: CameraStatusEvent) {}
    fun onVideoRecordingStatus(event: VideoRecordingStatusEvent) {}
    fun onMediaUpload(event: MediaUploadEvent) {}
    fun onRgbLedControlResponse(event: RgbLedControlResponseEvent) {}
    fun onStreamStatus(event: StreamStatusEvent) {}
    fun onMessageDeliveryFailed(event: MessageDeliveryFailedEvent) {}
    fun onOtaStartAck(event: OtaStartAckEvent) {}
    fun onOtaStatus(event: OtaStatusEvent) {}
    fun onBesCrashDetected(event: BesCrashDetectedEvent) {}
    fun onSettingsAck(event: SettingsAckEvent) {}
    fun onVersionInfo(event: VersionInfoResult) {}
    fun onMicPcm(event: MicPcmEvent) {}
    fun onMicLc3(event: MicLc3Event) {}
    fun onMicHealth(event: MicHealthEvent) {}
    fun onLocalTranscription(event: LocalTranscriptionEvent) {}
    fun onDefaultDeviceChanged(device: Device?) {}
    fun onLog(message: String) {}
    fun onError(error: BluetoothError) {}
    fun onRawEvent(eventName: String, values: Map<String, Any>) {}
}

abstract class MentraBluetoothSdkCallback : MentraBluetoothSdkListener
