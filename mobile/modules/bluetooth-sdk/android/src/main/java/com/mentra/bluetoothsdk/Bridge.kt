//
//  Bridge.kt
//  AOS
//
//  Created by Matthew Fosse on 3/4/25.
//

package com.mentra.bluetoothsdk

import android.util.Base64
import android.util.Log
import com.mentra.bluetoothsdk.debug.BleTraceLogger
import com.mentra.bluetoothsdk.stt.WakeWordEvents
import java.util.HashMap
import java.util.UUID
import kotlin.jvm.JvmStatic
import kotlin.jvm.Synchronized
import kotlin.jvm.Volatile

/**
 * Bridge class for SDK communication between Expo modules and native Android code This is the
 * Android equivalent of the iOS Bridge.swift
 */
public class Bridge private constructor() {
    private var deviceManager: DeviceManager? = null

    companion object {
        private const val TAG = "Bridge"
        private const val MIC_SAMPLE_RATE = 16_000
        private const val PCM_BITS_PER_SAMPLE = 16
        private const val MIC_CHANNELS = 1
        private const val LC3_FRAME_DURATION_MS = 10
        private const val DEFAULT_LC3_FRAME_SIZE_BYTES = 60

        @Volatile private var instance: Bridge? = null

        private const val DEFAULT_EVENT_SINK_ID = "default"

        // Event sinks for JS and native consumers.
        private val eventSinks = linkedMapOf<String, (String, Map<String, Any>) -> Unit>()

        // Android Context for native operations
        private var appContext: android.content.Context? = null

        @JvmStatic
        @Synchronized
        fun getInstance(): Bridge {
            if (instance == null) {
                instance = Bridge()
            }
            return instance!!
        }

        /**
         * Initialize the Bridge with event callback and context This should be called from
         * BluetoothSdkModule
         */
        @JvmStatic
        fun initialize(
                context: android.content.Context,
                callback: (String, Map<String, Any>) -> Unit
        ) {
            Log.d(TAG, "Initializing Bridge with context and event callback")
            initialize(context)
            setEventSink(DEFAULT_EVENT_SINK_ID, callback)
        }

        @JvmStatic
        fun initialize(context: android.content.Context) {
            appContext = context
        }

        @JvmStatic
        @Synchronized
        fun addEventSink(callback: (String, Map<String, Any>) -> Unit): String {
            val id = UUID.randomUUID().toString()
            setEventSink(id, callback)
            return id
        }

        @JvmStatic
        @Synchronized
        fun removeEventSink(id: String) {
            eventSinks.remove(id)
        }

        @Synchronized
        private fun setEventSink(id: String, callback: (String, Map<String, Any>) -> Unit) {
            eventSinks[id] = callback
        }

        @Synchronized
        private fun getEventSinks(): List<(String, Map<String, Any>) -> Unit> {
            return eventSinks.values.toList()
        }

        /** Get the Android context for native operations */
        @JvmStatic
        fun getContext(): android.content.Context {
            return appContext ?: throw IllegalStateException("Bridge not initialized with context")
        }

        /** Log a message and send it to JavaScript */
        @JvmStatic
        fun log(message: String) {
            com.mentra.bluetoothsdk.utils.NativeLog.i(TAG, message)
        }

        /** Report tar.bz2 extraction progress to JavaScript. */
        @JvmStatic
        fun sendExtractionProgress(percentage: Int, bytesRead: Long, totalBytes: Long) {
            val data = HashMap<String, Any>()
            data["percentage"] = percentage
            data["bytesRead"] = bytesRead
            data["totalBytes"] = totalBytes
            sendTypedMessage("extraction_progress", data as Map<String, Any>)
        }

        /** Send head position event */
        @JvmStatic
        fun sendHeadUp(isUp: Boolean) {
            val data = HashMap<String, Any>()
            data["up"] = isUp
            sendTypedMessage("head_up", data as Map<String, Any>)
        }

        /** Emit a scripted simulated-device error for native test hosts. */
        @JvmStatic
        fun sendSimulatedError(error: String, code: String? = null) {
            val data = HashMap<String, Any>()
            data["error"] = error
            data["timestamp"] = System.currentTimeMillis()
            code?.takeIf { it.isNotBlank() }?.let { data["code"] = it }
            sendTypedMessage("simulated_error", data as Map<String, Any>)
        }

        /** Report a scripted simulated-device disconnect before its store transition. */
        @JvmStatic
        fun sendSimulatedDisconnect(reason: String) {
            val data = HashMap<String, Any>()
            data["reason"] = reason
            data["timestamp"] = System.currentTimeMillis()
            sendTypedMessage("simulated_disconnect", data as Map<String, Any>)
        }

        /** Send pair failure event */
        @JvmStatic
        fun sendPairFailureEvent(error: String, code: String? = null) {
            val data = HashMap<String, Any>()
            data["error"] = error
            if (code != null) data["code"] = code
            sendTypedMessage("pair_failure", data as Map<String, Any>)
        }

        @JvmStatic
        fun sendPairingInfo(
            hadPreviousBond: Boolean,
            pairingCode: String? = null,
            classicBondReady: Boolean = false,
            securePairingCapable: Boolean = true,
            protocolVersion: Int = 1,
            ownershipTransfer: Boolean = false,
            ownerCommitted: Boolean = false,
            autoAudio: Boolean = false,
        ) {
            val data = HashMap<String, Any>()
            data["had_previous_bond"] = hadPreviousBond
            if (pairingCode != null) data["pairing_code"] = pairingCode
            data["classic_bond_ready"] = classicBondReady
            data["secure_pairing_capable"] = securePairingCapable
            data["protocol_version"] = protocolVersion
            data["ownership_transfer"] = ownershipTransfer
            data["owner_committed"] = ownerCommitted
            data["auto_audio"] = autoAudio
            sendTypedMessage("pairing_info", data as Map<String, Any>)
        }

        /** Send audio connected event - matches iOS implementation for platform parity */
        @JvmStatic
        fun sendAudioConnected(deviceName: String) {
            val data = HashMap<String, Any>()
            data["deviceName"] = deviceName
            sendTypedMessage("audio_connected", data as Map<String, Any>)
        }

        /** Send audio disconnected event - matches iOS implementation for platform parity */
        @JvmStatic
        fun sendAudioDisconnected() {
            val data = HashMap<String, Any>()
            sendTypedMessage("audio_disconnected", data as Map<String, Any>)
        }

        /** [position]: where [data] begins on the microphone timeline (DeviceManager.handlePcm counts it). */
        @JvmStatic
        fun sendMicPcm(data: ByteArray, position: Long) {
            val source = DeviceStore.store.get("bluetooth", "currentMic") as? String ?: ""
            val body = micPcmEventBody(data, source, MIC_SAMPLE_RATE)
            body["position"] = position
            sendTypedMessage("mic_pcm", body as Map<String, Any>)
        }

        @JvmStatic
        fun sendMicPcm(data: ByteArray) {
            sendMicPcm(
                data,
                DeviceStore.store.get("bluetooth", "currentMic") as? String ?: "",
            )
        }

        @JvmStatic
        @JvmOverloads
        fun sendMicPcm(data: ByteArray, source: String, sampleRate: Int = MIC_SAMPLE_RATE) {
            require(sampleRate > 0) { "Microphone sample rate must be positive" }
            val body = micPcmEventBody(data, source, sampleRate)
            sendTypedMessage("mic_pcm", body as Map<String, Any>)
        }

        @JvmStatic
        @JvmOverloads
        fun sendMicLc3(
            data: ByteArray,
            sampleRate: Int = MIC_SAMPLE_RATE,
            frameDurationMs: Int = LC3_FRAME_DURATION_MS,
        ) {
            require(sampleRate > 0) { "LC3 sample rate must be positive" }
            require(frameDurationMs > 0) { "LC3 frame duration must be positive" }
            val body = micLc3EventBody(data, sampleRate, frameDurationMs)
            sendTypedMessage("mic_lc3", body as Map<String, Any>)
        }

        @JvmStatic
        internal fun sendMicHealth(health: MicHealth, reason: String) {
            val body = HashMap(health.toMap())
            body["reason"] = reason
            body["timestamp"] = System.currentTimeMillis()
            sendTypedMessage("mic_health", body)
        }

        private fun micPcmEventBody(data: ByteArray, source: String, sampleRate: Int): HashMap<String, Any> {
            val voiceActivityDetectionEnabled =
                    DeviceStore.get("glasses", "voiceActivityDetectionEnabled") as? Boolean
                            ?: BluetoothSdkDefaults.VOICE_ACTIVITY_DETECTION_ENABLED
            val body = HashMap<String, Any>()
            body["pcm"] = data
            body["sampleRate"] = sampleRate
            body["bitsPerSample"] = PCM_BITS_PER_SAMPLE
            body["channels"] = MIC_CHANNELS
            body["encoding"] = "pcm_s16le"
            body["voiceActivityDetectionEnabled"] = voiceActivityDetectionEnabled
            // Stamped per frame so a consumer that pinned the source can verify it rather than
            // assume it. Default calls read the selected microphone; scripted simulated audio
            // explicitly tags the source it is injecting.
            body["source"] = source
            body["ownSpeechAudible"] = com.mentra.bluetoothsdk.utils.audio.OwnSpeechPlayback.audibleToMic()
            return body
        }

        private fun micLc3EventBody(
            data: ByteArray,
            sampleRate: Int,
            frameDurationMs: Int,
        ): HashMap<String, Any> {
            val voiceActivityDetectionEnabled =
                    DeviceStore.get("glasses", "voiceActivityDetectionEnabled") as? Boolean
                            ?: BluetoothSdkDefaults.VOICE_ACTIVITY_DETECTION_ENABLED
            val frameSizeBytes =
                    (DeviceStore.store.get("bluetooth", "lc3_frame_size") as? Number)?.toInt()
                            ?: DEFAULT_LC3_FRAME_SIZE_BYTES
            val body = HashMap<String, Any>()
            body["lc3"] = data
            body["sampleRate"] = sampleRate
            body["channels"] = MIC_CHANNELS
            body["encoding"] = "lc3"
            body["frameDurationMs"] = frameDurationMs
            body["frameSizeBytes"] = frameSizeBytes
            body["bitrate"] = frameSizeBytes * 8 * 1000 / frameDurationMs
            body["packetizedFromGlasses"] = false
            body["voiceActivityDetectionEnabled"] = voiceActivityDetectionEnabled
            return body
        }

        /** Save a setting */
        @JvmStatic
        fun saveSetting(key: String, value: Any) {
            val body = HashMap<String, Any>()
            body["key"] = key
            body["value"] = value
            sendTypedMessage("save_setting", body as Map<String, Any>)
        }

        /** Send Voice Activity Detection status */
        @JvmStatic
        fun sendVoiceActivityDetectionStatus(enabled: Boolean) {
            DeviceStore.set("glasses", "voiceActivityDetectionEnabled", enabled)
            val body = HashMap<String, Any>()
            body["voiceActivityDetectionEnabled"] = enabled
            sendTypedMessage("voice_activity_detection_status", body as Map<String, Any>)
        }

        /** Send live speaking status reported by glasses-side Voice Activity Detection. */
        @JvmStatic
        fun sendSpeakingStatus(speaking: Boolean) {
            val body = HashMap<String, Any>()
            body["speaking"] = speaking
            body["timestamp"] = System.currentTimeMillis()
            sendTypedMessage("speaking_status", body as Map<String, Any>)
        }

        /**
         * Send a phone-side speech activity transition from the on-device Silero detector.
         * [silentForMs] is 0 while speaking; on a silence transition, how long it has been quiet.
         */
        @JvmStatic
        fun sendSpeechActivity(speaking: Boolean, silentForMs: Long) {
            val body = HashMap<String, Any>()
            body["speaking"] = speaking
            body["silentForMs"] = silentForMs
            body["timestamp"] = System.currentTimeMillis()
            sendTypedMessage("speech_activity", body as Map<String, Any>)
        }

        /** Send on-device keyword spotter state or a detection ([WakeWordEvents.body] says what each field is). */
        @JvmStatic
        fun sendWakeWord(
            kind: String,
            phrase: String,
            message: String? = null,
            path: String? = null,
            score: Float? = null,
            duringOwnSpeech: Boolean? = null,
            phraseStartPosition: Long? = null,
        ) {
            sendTypedMessage(
                "wake_word",
                WakeWordEvents.body(
                    kind,
                    phrase,
                    System.currentTimeMillis(),
                    message,
                    path,
                    score,
                    duringOwnSpeech,
                    phraseStartPosition,
                ),
            )
        }

        /** Send battery status */
        @JvmStatic
        fun sendBatteryStatus(level: Int, charging: Boolean) {
            val body = HashMap<String, Any>()
            body["level"] = level
            body["charging"] = charging
            body["timestamp"] = System.currentTimeMillis()
            sendTypedMessage("battery_status", body as Map<String, Any>)
        }

        /** Send discovered device */
        @JvmStatic
        @JvmOverloads
        fun sendDiscoveredDevice(
                deviceModel: String,
                deviceName: String,
                deviceAddress: String = "",
                rssi: Int? = null,
                projectName: String? = null,
                pairingMode: Boolean? = null,
                pairingCode: String? = null,
                securePairingCapable: Boolean? = null,
        ) {
            val searchResults =
                    (DeviceStore.store.getCategory("bluetooth")["searchResults"] as? List<*>)
                            ?.mapNotNull { result ->
                                (result as? Map<*, *>)?.entries
                                        ?.mapNotNull { (key, value) ->
                                            if (key is String && value != null) key to value else null
                                        }
                                        ?.toMap()
                            }
                            ?: emptyList()
            val id = listOfNotNull(deviceModel, projectName?.takeIf { it.isNotBlank() }, deviceName).joinToString(":")
            val newResult =
                    buildMap<String, Any> {
                        put("id", id)
                        put("model", deviceModel)
                        put("name", deviceName)
                        if (deviceAddress.isNotBlank()) {
                            put("address", deviceAddress)
                        }
                        projectName?.takeIf { it.isNotBlank() }?.let { put("projectName", it) }
                        rssi?.let { put("rssi", it) }
                        pairingMode?.let { put("pairingMode", it) }
                        pairingCode?.takeIf { it.isNotBlank() }?.let { put("pairingCode", it) }
                        securePairingCapable?.let { put("securePairingCapable", it) }
                    }
            // Keep the public searchResults array stable as glasses are added or removed.
            // Duplicate discoveries refresh their existing row; only new glasses append.
            val uniqueResults = mergeStableSearchResults(searchResults, newResult, deviceModel)
            DeviceStore.set("bluetooth", "searchResults", uniqueResults)
        }

        /** Drop glasses from the search results, for example when their pairing window closed. */
        @JvmStatic
        fun removeDiscoveredDevice(deviceModel: String, deviceName: String) {
            val searchResults =
                    DeviceStore.store.getCategory("bluetooth")["searchResults"] as? List<*> ?: return
            val remaining =
                    searchResults.filterNot { result ->
                        val values = result as? Map<*, *>
                        values?.get("model") == deviceModel && values["name"] == deviceName
                    }
            if (remaining.size == searchResults.size) return
            DeviceStore.set("bluetooth", "searchResults", remaining)
        }

        private fun mergeStableSearchResults(
                currentResults: List<Map<String, Any>>,
                newResult: Map<String, Any>,
                fallbackModel: String
        ): List<Map<String, Any>> {
            val newKey = searchResultKey(newResult, fallbackModel) ?: return currentResults
            val nextResults = currentResults.toMutableList()
            val existingIndex =
                    nextResults.indexOfFirst { result ->
                        searchResultKey(result, fallbackModel) == newKey
                    }
            if (existingIndex >= 0) {
                nextResults[existingIndex] = newResult
            } else {
                nextResults += newResult
            }
            return nextResults
        }

        private fun searchResultKey(result: Map<String, Any>, fallbackModel: String): String? {
            val id = result["id"] as? String
            if (!id.isNullOrBlank()) {
                return id
            }
            val model = result["model"] as? String ?: fallbackModel
            val name = result["name"] as? String ?: return null
            return "$model:$name"
        }

        // MARK: - Hardware Events

        /** Send button press event to React Native - matches iOS implementation */
        @JvmStatic
        fun sendButtonPressEvent(buttonId: String, pressType: String, photo: String? = null, local: Boolean = false) {
            val buttonData = HashMap<String, Any>()
            buttonData["buttonId"] = buttonId
            buttonData["pressType"] = pressType
            photo?.let { buttonData["photo"] = it }
            if (local) buttonData["local"] = true
            buttonData["timestamp"] = System.currentTimeMillis()

            sendTypedMessage("button_press", buttonData as Map<String, Any>)
        }

        /** Send miniapp selection event from glasses dashboard menu */
        @JvmStatic
        fun sendMiniappSelected(packageName: String) {
            val body = HashMap<String, Any>()
            body["packageName"] = packageName
            sendTypedMessage("miniapp_selected", body)
        }

        /** Send touch/gesture event from glasses - matches iOS implementation */
        @JvmStatic
        @JvmOverloads
        fun sendTouchEvent(
                deviceModel: String,
                gestureName: String,
                timestamp: Long,
                source: Int? = null
        ) {
            val body = HashMap<String, Any>()
            body["type"] = "touch_event"
            body["deviceModel"] = deviceModel
            body["gestureName"] = gestureName
            body["timestamp"] = timestamp
            if (source != null) {
                body["source"] = source
            }
            sendTypedMessage("touch_event", body)
        }

        /** Send swipe volume control status - matches iOS implementation */
        @JvmStatic
        fun sendSwipeVolumeStatus(enabled: Boolean, timestamp: Long) {
            val body = HashMap<String, Any>()
            body["enabled"] = enabled
            body["timestamp"] = timestamp
            sendTypedMessage("swipe_volume_status", body)
        }

        /** Send switch status from glasses - matches iOS implementation */
        @JvmStatic
        fun sendSwitchStatus(switchType: Int, value: Int, timestamp: Long) {
            val body = HashMap<String, Any>()
            body["switchType"] = switchType
            body["switchValue"] = value
            body["timestamp"] = timestamp
            sendTypedMessage("switch_status", body)
        }

        /**
         * Mic tuning values the glasses report as actually in force (post-clamp),
         * from sr_mictun / sr_micst.
         */
        @JvmStatic
        fun sendMicTuningState(state: Map<String, Any>) {
            sendTypedMessage("mic_tuning_state", HashMap(state))
        }

        /**
         * The raw wear report (sr_wrst / worn) for Super Mode tooling. Internal: the public wear
         * state is [WearStore]'s, published as `wear_state`.
         */
        @JvmStatic
        fun sendWearDiagnostics(worn: Boolean, extras: Map<String, Any> = emptyMap()) {
            val body = HashMap<String, Any>()
            body["worn"] = worn
            body.putAll(extras)
            sendTypedMessage("wear_diagnostics", body)
        }

        /** Wear vote config the glasses report as in force, from sr_weartun. */
        @JvmStatic
        fun sendWearTuningState(state: Map<String, Any>) {
            sendTypedMessage("wear_tuning", HashMap(state))
        }

        /** Disposable mic RMS sample from sr_micrms. */
        @JvmStatic
        fun sendMicRms(rms: Int, gateOpen: Boolean, speakerElevated: Boolean, generation: Int) {
            val body = HashMap<String, Any>()
            body["rms"] = rms
            body["gateOpen"] = gateOpen
            body["speakerElevated"] = speakerElevated
            body["generation"] = generation
            sendTypedMessage("mic_rms", body)
        }

        @JvmStatic
        fun sendPhotoError(requestId: String, errorCode: String, errorMessage: String) {
            val timestamp = System.currentTimeMillis()
            val event = HashMap<String, Any>()
            event["type"] = "photo_response"
            event["state"] = "error"
            event["requestId"] = requestId
            event["errorCode"] = errorCode
            event["errorMessage"] = errorMessage
            event["timestamp"] = timestamp
            sendTypedMessage("photo_response", event as Map<String, Any>)
        }

        @JvmStatic
        fun sendPhotoStatus(statusJson: Map<String, Any>) {
            sendTypedMessage("photo_status", statusJson)
        }

        @JvmStatic
        fun sendCameraStatus(statusJson: Map<String, Any>) {
            sendTypedMessage("camera_status", statusJson)
        }

        @JvmStatic
        fun sendPhotoResponse(responseJson: Map<String, Any>) {
            sendTypedMessage("photo_response", responseJson)
        }

        /** Send RGB LED control response */
        @JvmStatic
        @JvmOverloads
        fun sendRgbLedControlResponse(requestId: String, success: Boolean, error: String?, message: String? = null) {
            if (requestId.isEmpty()) return
            try {
                val body = HashMap<String, Any>()
                body["type"] = "rgb_led_control_response"
                body["requestId"] = requestId
                body["state"] = if (success) "success" else "error"
                if (!success) {
                    body["errorCode"] = error ?: "unknown_error"
                    message?.let { body["errorMessage"] = it }
                }
                sendTypedMessage("rgb_led_control_response", body)
            } catch (e: Exception) {
                log("Bridge: Error sending rgb_led_control_response: $e")
            }
        }

        @JvmStatic
        fun sendSettingsAck(values: Map<String, Any>) {
            val body = HashMap<String, Any>()
            body["type"] = "settings_ack"
            values.forEach { (key, value) ->
                body[key] = value
            }
            sendTypedMessage("settings_ack", body)
        }

        @JvmStatic
        fun sendVideoRecordingStatus(values: Map<String, Any>) {
            val body = HashMap<String, Any>()
            body["type"] = "video_recording_status"
            values.forEach { (key, value) ->
                body[key] = value
            }
            sendTypedMessage("video_recording_status", body)
        }

        @JvmStatic
        fun sendMediaUploadEvent(type: String, values: Map<String, Any>) {
            val body = HashMap<String, Any>()
            body["type"] = type
            values.forEach { (key, value) ->
                body[key] = value
            }
            sendTypedMessage(type, body)
        }

        @JvmStatic
        @JvmOverloads
        fun sendVersionInfo(values: Map<String, Any>, responseChunk: String = "version_info") {
            fun stringField(vararg keys: String): String =
                    keys.firstNotNullOfOrNull { key -> values[key] as? String } ?: ""
            val body = HashMap<String, Any>()
            body["type"] = "version_info"
            body[VersionInfoResponseAccumulator.RESPONSE_CHUNK_KEY] = responseChunk
            mapOf(
                "chunkIndex" to VersionInfoResponseAccumulator.RESPONSE_INDEX_KEY,
                "chunkCount" to VersionInfoResponseAccumulator.RESPONSE_COUNT_KEY,
                "final" to VersionInfoResponseAccumulator.RESPONSE_FINAL_KEY,
                "sid" to VersionInfoResponseAccumulator.RESPONSE_SID_KEY,
            ).forEach { (wireKey, internalKey) -> values[wireKey]?.let { body[internalKey] = it } }
            (values["requestId"] as? String ?: values["request_id"] as? String)
                    ?.takeIf { it.isNotEmpty() }
                    ?.let {
                        body[VersionInfoResponseAccumulator.RESPONSE_REQUEST_ID_KEY] = it
                    }
            body["versionInfoType"] = stringField("versionInfoType", "version_info_type")
            body["sid"] = stringField("sid")
            body["androidVersion"] = stringField("androidVersion", "android_version")
            body["firmwareVersion"] = stringField("firmwareVersion", "firmware_version")
            body["besFirmwareVersion"] = stringField("besFirmwareVersion", "bes_fw_version")
            (values["boardFaults"] ?: values["board_faults"])?.let { body["boardFaults"] = it }
            body["mtkFirmwareVersion"] = stringField("mtkFirmwareVersion", "mtk_fw_version")
            body["buildNumber"] = stringField("buildNumber", "build_number")
            // Only when present: this event fires per version_info chunk and only chunk 1
            // carries package_name, so an unconditional "" would clobber a known identity.
            stringField("packageName", "package_name").takeIf { it.isNotEmpty() }?.let {
                body["packageName"] = it
            }
            (values["systemTimeMs"] as? Number ?: values["system_time_ms"] as? Number)?.let {
                body["systemTimeMs"] = it.toLong()
            }
            body["otaVersionUrl"] = stringField("otaVersionUrl", "ota_version_url")
            body["appVersion"] = stringField("appVersion", "app_version")
            (values["hotspotOtaVersion"] as? Number
                            ?: values["hotspot_ota_version"] as? Number)
                    ?.let { body["hotspotOtaVersion"] = it.toInt() }
            for ((key, wireKey) in listOf(
                "wifiForgetResultVersion" to "wifi_forget_result_version",
                "savedWifiNetworksVersion" to "saved_wifi_networks_version",
            )) {
                if (values.containsKey(key) || values.containsKey(wireKey)) {
                    // Preserve malformed presence: it must not become legacy or be rounded to v1.
                    body[key] = values[key] ?: values[wireKey] ?: -1
                }
            }
            sendTypedMessage("version_info", body)
        }

        /**
         * Send transcription result to server Used by AOSManager to send pre-formatted
         * transcription results Matches the Swift structure exactly
         */
        @JvmStatic
        fun sendLocalTranscription(transcription: Map<String, Any>) {
            val text = transcription["text"] as? String
            if (text == null || text.isEmpty()) {
                log("Skipping empty transcription result")
                return
            }

            sendTypedMessage("local_transcription", transcription)
        }

        /** Convenience method for sending local transcription from transcriber */
        @JvmStatic
        fun sendLocalTranscription(text: String, isFinal: Boolean, language: String) {
            if (text.isEmpty()) {
                log("Skipping empty transcription result")
                return
            }

            val transcription =
                    mapOf(
                            "text" to text,
                            "isFinal" to isFinal,
                            "language" to language,
                            "type" to "local_transcription"
                    )

            sendTypedMessage("local_transcription", transcription)
        }

        // Bluetooth SDK bridge funcs:

        /** Send status update */
        @JvmStatic
        fun sendStatus(statusObj: Map<String, Any>) {
            val body = HashMap<String, Any>()
            body["bluetooth_status"] = statusObj
            sendTypedMessage("bluetooth_status_update", body as Map<String, Any>)
        }

        /** Send glasses serial number */
        @JvmStatic
        fun sendserialNumber(serialNumber: String, style: String, color: String) {
            val serialData = HashMap<String, Any>()
            serialData["serial_number"] = serialNumber
            serialData["style"] = style
            serialData["color"] = color

            val body = HashMap<String, Any>()
            body["glasses_serial_number"] = serialData
            sendTypedMessage("glasses_serial_number", body as Map<String, Any>)
        }

        /**
         * Send WiFi status change. [error] is the glasses' provisioning failure reason
         * (e.g. "connect_timeout", "connected_to_other_network") when this status is the
         * verdict of a failed connect attempt; null for routine link-state updates.
         */
        @JvmStatic
        @JvmOverloads
        fun sendWifiStatusChange(
                connected: Boolean,
                ssid: String?,
                localIp: String?,
                error: String? = null
        ) {
            val status = WifiStatus.fromStoreFields(connected, ssid, localIp) ?: return
            val payload =
                    if (error != null) status.toMap() + mapOf("error" to error)
                    else status.toMap()
            sendTypedMessage("wifi_status_change", payload)
        }

        @JvmStatic
        fun sendWifiForgetResult(
                requestId: String,
                sid: String,
                ssid: String,
                protocolVersion: Int,
                outcome: String,
                legacyDispatched: Boolean?,
                connected: Boolean?,
                currentSsid: String,
                localIp: String,
                error: String?,
        ) {
            val body =
                    normalizeWifiForgetResultEvent(
                            requestId,
                            sid,
                            ssid,
                            protocolVersion,
                            outcome,
                            legacyDispatched,
                            connected,
                            currentSsid,
                            localIp,
                            error,
                    )
            if (body == null) {
                log("Dropping malformed wifi_forget_result without modern or legacy fields")
                return
            }
            sendTypedMessage("wifi_forget_result", body)
        }

        @JvmStatic
        fun sendSavedWifiNetworks(
                requestId: String,
                sid: String,
                protocolVersion: Int,
                outcome: String,
                networks: List<String>,
                error: String?,
        ) {
            val body = HashMap<String, Any>()
            body["requestId"] = requestId
            body["sid"] = sid
            body["protocolVersion"] = protocolVersion
            body["outcome"] = outcome
            body["networks"] = networks
            if (error != null) body["error"] = error
            sendTypedMessage("saved_wifi_networks", body)
        }

        /**
         * Claim the WiFi scan-results store for a newly requested scan. Called by the
         * SDK when it generates the scanId, BEFORE the scan command goes out: store
         * ownership is decided at request time, not by whichever chunk arrives first,
         * so a delayed chunk from an older, abandoned scan can never reset or clobber
         * the current scan's accumulator.
         */
        @JvmStatic
        fun claimWifiScanResults(scanId: String) {
            DeviceStore.apply("bluetooth", "wifiScanActiveScanId", scanId)
        }

        /** Send WiFi scan results */
        @JvmStatic
        fun updateWifiScanResults(
                networks: List<Map<String, Any>>,
                scanComplete: Boolean,
                scanId: String? = null
        ) {
            // Only chunks echoing the active scanId claimed at request time may mutate
            // the store; foreign chunks are still forwarded to the SDK sink, which
            // drops stale ids itself. Scan-id-less chunks (old firmware) keep the
            // legacy accumulate-forever store behavior.
            val ownsStore =
                    scanId == null || scanId == DeviceStore.get("bluetooth", "wifiScanActiveScanId")
            var updatedNetworks: List<Map<String, Any>> = networks
            if (ownsStore) {
                var storedNetworks: List<Map<String, Any>> =
                        DeviceStore.get("bluetooth", "wifiScanResults") as? List<Map<String, Any>>
                                ?: emptyList()
                val lastScanId = DeviceStore.get("bluetooth", "wifiScanResultsScanId")
                if (scanId != null && scanId != lastScanId) {
                    // First chunk of a new scan: drop networks accumulated for a previous scan
                    // so stale entries never carry over into this scan's store.
                    storedNetworks = emptyList()
                    DeviceStore.apply("bluetooth", "wifiScanResultsScanId", scanId)
                }
                // add the networks to the storedNetworks array, removing duplicates by ssid
                val merged = storedNetworks.toMutableList()
                for (network in networks) {
                    if (!merged.any { it["ssid"] as? String == network["ssid"] as? String }) {
                        merged.add(network)
                    }
                }
                DeviceStore.apply("bluetooth", "wifiScanResults", merged)
                updatedNetworks = merged
            }
            val body = HashMap<String, Any>()
            // Correlated scans: the SDK accumulates and dedupes chunks per scanId itself,
            // so forward only this chunk; the merged store list is for UI consumers.
            body["networks"] = if (scanId != null) networks else updatedNetworks
            body["scanComplete"] = scanComplete
            if (scanId != null) {
                body["scanId"] = scanId
            }
            sendTypedMessage("wifi_scan_result", body)
        }

        /** Send gallery status - matches iOS MentraLive.swift handleGalleryStatus pattern */
        @JvmStatic
        fun sendGalleryStatus(
                photoCount: Int,
                videoCount: Int,
                totalCount: Int,
                totalSize: Long,
                hasContent: Boolean,
                cameraBusy: Boolean,
                cameraBusyReason: String?
        ) {
            val galleryData = HashMap<String, Any>()
            galleryData["type"] = "gallery_status"
            galleryData["photos"] = photoCount
            galleryData["videos"] = videoCount
            galleryData["total"] = totalCount
            galleryData["totalSize"] = totalSize
            galleryData["hasContent"] = hasContent
            galleryData["cameraBusy"] = cameraBusy
            if (!cameraBusyReason.isNullOrBlank()) {
                galleryData["cameraBusyReason"] = cameraBusyReason
            }

            sendTypedMessage("gallery_status", galleryData as Map<String, Any>)
        }

        /** Send hotspot status change - matches iOS MentraLive.swift emitHotspotStatusChange */
        @JvmStatic
        fun sendHotspotStatusChange(
                enabled: Boolean,
                ssid: String,
                password: String,
                gatewayIp: String
        ) {
            val status = HotspotStatus.fromStoreFields(enabled, ssid, password, gatewayIp) ?: return
            sendTypedMessage("hotspot_status_change", status.toMap())
        }

        /** Send hotspot error - notifies React Native of hotspot failures */
        @JvmStatic
        fun sendHotspotError(errorMessage: String, timestamp: Long) {
            val eventBody = HashMap<String, Any>()
            eventBody["errorMessage"] = errorMessage
            eventBody["timestamp"] = timestamp

            sendTypedMessage("hotspot_error", eventBody as Map<String, Any>)
        }

        /** Send MTK firmware update complete notification - matches iOS implementation */
        @JvmStatic
        fun sendMtkUpdateComplete(message: String) {
            val eventBody = HashMap<String, Any>()
            eventBody["message"] = message
            eventBody["timestamp"] = System.currentTimeMillis()
            sendTypedMessage("mtk_update_complete", eventBody as Map<String, Any>)
        }

        /** Send ota_start_ack — glasses confirmed receipt of ota_start command */
        @JvmStatic
        fun sendOtaStartAck() {
            val eventBody = HashMap<String, Any>()
            eventBody["timestamp"] = System.currentTimeMillis()
            sendTypedMessage("ota_start_ack", eventBody as Map<String, Any>)
        }

        @JvmStatic
        @JvmOverloads
        fun sendOtaStatus(
                sessionId: String,
                totalSteps: Int,
                currentStep: Int,
                stepType: String,
                phase: String,
                stepPercent: Int,
                overallPercent: Int,
                status: String,
                errorMessage: String? = null,
                glassesTimeMs: Long? = null,
                bytesDownloaded: Long? = null,
        ) {
            val eventBody = HashMap<String, Any>()
            eventBody["session_id"] = sessionId
            eventBody["total_steps"] = totalSteps
            eventBody["current_step"] = currentStep
            eventBody["step_type"] = stepType
            eventBody["phase"] = phase
            eventBody["step_percent"] = stepPercent
            eventBody["overall_percent"] = overallPercent
            eventBody["status"] = status
            bytesDownloaded?.let { eventBody["bytes_downloaded"] = it }
            errorMessage?.let { eventBody["error_message"] = it }
            if (glassesTimeMs != null && glassesTimeMs > 0) {
                eventBody["glasses_time_ms"] = glassesTimeMs
            }

            Log.d(TAG, "Bridge: sendOtaStatus: $eventBody")

            sendTypedMessage("ota_status", eventBody as Map<String, Any>)
        }

        /** Send stream status - forwards to websocket system (matches iOS) */
        @JvmStatic
        fun sendStreamStatus(statusJson: Map<String, Any>) {
            sendTypedMessage("stream_status", statusJson)
        }

        /** Send IMU data event - matches iOS MentraLive.swift emitImuDataEvent */
        @JvmStatic
        fun sendImuDataEvent(
                accel: DoubleArray,
                gyro: DoubleArray,
                mag: DoubleArray,
                quat: DoubleArray,
                euler: DoubleArray,
                timestamp: Long
        ) {
            val eventBody = HashMap<String, Any>()
            eventBody["accel"] = accel.toList()
            eventBody["gyro"] = gyro.toList()
            eventBody["mag"] = mag.toList()
            eventBody["quat"] = quat.toList()
            eventBody["euler"] = euler.toList()
            eventBody["timestamp"] = timestamp

            sendTypedMessage("imu_data_event", eventBody as Map<String, Any>)
        }

        /** Send IMU gesture event - matches iOS MentraLive.swift emitImuGestureEvent */
        @JvmStatic
        fun sendImuGestureEvent(gesture: String, timestamp: Long) {
            val eventBody = HashMap<String, Any>()
            eventBody["gesture"] = gesture
            eventBody["timestamp"] = timestamp

            sendTypedMessage("imu_gesture_event", eventBody as Map<String, Any>)
        }

        /**
         * Send a single accelerometer reading from the glasses IMU - matches iOS
         * Bridge.sendAccelEvent. A richer combined IMU event (gyro + magnetometer) is future work.
         */
        @JvmStatic
        fun sendAccelEvent(x: Float, y: Float, z: Float, timestamp: Long) {
            val body = HashMap<String, Any>()
            body["x"] = x
            body["y"] = y
            body["z"] = z
            body["timestamp"] = timestamp
            sendTypedMessage("accel_event", body as Map<String, Any>)
        }

        // Arbitrary WS Comms (don't use these, make a dedicated function for your use case):

        /** Send WebSocket text message */
        @JvmStatic
        fun sendWSText(msg: String) {
            val data = HashMap<String, Any>()
            data["text"] = msg
            sendTypedMessage("ws_text", data as Map<String, Any>)
        }

        /** Send WebSocket binary message */
        @JvmStatic
        fun sendWSBinary(data: ByteArray) {
            val base64String = Base64.encodeToString(data, Base64.NO_WRAP)
            val body = HashMap<String, Any>()
            body["base64"] = base64String
            sendTypedMessage("ws_bin", body as Map<String, Any>)
        }

        /**
         * Send a typed message to JavaScript Don't call this function directly, instead make a
         * function above that calls this function
         */
        @JvmStatic
        fun sendTypedMessage(type: String, body: Map<String, Any>) {
            var mutableBody = body
            if (body !is HashMap) {
                mutableBody = HashMap(body)
            }
            (mutableBody as HashMap<String, Any>)["type"] = type

            try {
                val sinks = getEventSinks()
                if (sinks.isEmpty()) {
                    Log.w(
                            TAG,
                            "Cannot send typed message '$type': no event sinks registered (app may be killed/backgrounded)"
                    )
                    return
                }

                val tracePayload = tracePayloadForTypedMessage(type, mutableBody as Map<String, Any>)
                if (tracePayload != null) {
                    try {
                        BleTraceLogger.logMap(
                            "phone_to_app",
                            "sdk_event_dispatch",
                            type,
                            tracePayload,
                        )
                    } catch (e: Exception) {
                        Log.d(TAG, "BLE trace logging failed for typed message '$type'", e)
                    }
                }

                // Send directly using type as event name - no JSON serialization
                sinks.forEach { sink ->
                    try {
                        sink(type, mutableBody as Map<String, Any>)
                    } catch (e: Exception) {
                        Log.e(
                                TAG,
                                "Error invoking event sink for type '$type' (listener may be dead)",
                                e
                        )
                        // Don't rethrow - one dead listener should not break other consumers.
                    }
                }
            } catch (e: Exception) {
                Log.e(TAG, "Error sending typed message of type '$type'", e)
            }
        }

        /**
         * Returns null for events that must not be traced.
         *
         * "log" is excluded so tracing never recurses back through NativeLog. Audio payload
         * events are excluded because they arrive at frame rate: tracing them turned every
         * microphone frame into a second bridge event, and each of those pins a JNI global
         * reference until JavaScript drains it. A JavaScript thread busy with call audio
         * cannot keep up, so the references accumulated until the process-wide table
         * overflowed and the runtime aborted. Audio faults (sequence gaps, decode failures)
         * are still reported through "mic_health", and healthy frames need no trace.
         */
        private fun tracePayloadForTypedMessage(
                type: String,
                body: Map<String, Any>
        ): Map<String, Any>? =
                when {
                    type == "log" -> null
                    isAudioPayloadEvent(type) -> null
                    else -> body
                }

        private fun isAudioPayloadEvent(type: String): Boolean =
                type == "mic_pcm" || type == "mic_lc3"
    }

    init {
        deviceManager = DeviceManager.Companion.getInstance()
        if (deviceManager == null) {
            Log.e(TAG, "Failed to initialize DeviceManager in Bridge constructor")
        }
    }
}
