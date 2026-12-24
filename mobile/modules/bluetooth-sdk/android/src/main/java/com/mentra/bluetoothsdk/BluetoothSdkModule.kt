@file:Suppress("FunctionName")

package com.mentra.bluetoothsdk

import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleOwner
import com.mentra.bluetoothsdk.debug.BleTraceLogger
import com.mentra.bluetoothsdk.utils.DeviceTypes
import com.mentra.bluetoothsdk.utils.audio.PcmStreamManager
import com.mentra.bluetoothsdk.transport.GlassesTransport
import expo.modules.kotlin.exception.CodedException
import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.modules.ModuleDefinitionBuilder
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.security.MessageDigest

// Expo has no module-level error mapper, so SDK-backed registrations translate
// core exceptions here while keeping Expo types out of the native SDK API.
private inline fun <T> withExpoSdkError(block: () -> T): T =
        try {
            block()
        } catch (error: BluetoothSdkException) {
            throw CodedException(error.code, error.message ?: error.code, error)
        }

private suspend inline fun <T> withExpoSdkErrorSuspend(crossinline block: suspend () -> T): T =
        try {
            block()
        } catch (error: BluetoothSdkException) {
            throw CodedException(error.code, error.message ?: error.code, error)
        }

private inline fun <reified R> ModuleDefinitionBuilder.SdkAsyncFunction(
    name: String,
    crossinline body: () -> R,
) = AsyncFunction<R>(name) { withExpoSdkError { body() } }

private inline fun <reified R, reified P0> ModuleDefinitionBuilder.SdkAsyncFunction(
    name: String,
    crossinline body: (P0) -> R,
) = AsyncFunction<R, P0>(name) { p0 -> withExpoSdkError { body(p0) } }

private inline fun <reified R, reified P0, reified P1> ModuleDefinitionBuilder.SdkAsyncFunction(
    name: String,
    crossinline body: (P0, P1) -> R,
) = AsyncFunction<R, P0, P1>(name) { p0, p1 -> withExpoSdkError { body(p0, p1) } }

private inline fun <reified R, reified P0, reified P1, reified P2> ModuleDefinitionBuilder.SdkAsyncFunction(
    name: String,
    crossinline body: (P0, P1, P2) -> R,
) = AsyncFunction<R, P0, P1, P2>(name) { p0, p1, p2 -> withExpoSdkError { body(p0, p1, p2) } }

private inline fun <reified R, reified P0, reified P1, reified P2, reified P3>
    ModuleDefinitionBuilder.SdkAsyncFunction(
        name: String,
        crossinline body: (P0, P1, P2, P3) -> R,
    ) = AsyncFunction<R, P0, P1, P2, P3>(name) { p0, p1, p2, p3 ->
        withExpoSdkError { body(p0, p1, p2, p3) }
    }

private inline fun <
    reified R,
    reified P0,
    reified P1,
    reified P2,
    reified P3,
    reified P4,
    reified P5,
    reified P6,
> ModuleDefinitionBuilder.SdkAsyncFunction(
    name: String,
    crossinline body: (P0, P1, P2, P3, P4, P5, P6) -> R,
) = AsyncFunction<R, P0, P1, P2, P3, P4, P5, P6>(name) { p0, p1, p2, p3, p4, p5, p6 ->
    withExpoSdkError { body(p0, p1, p2, p3, p4, p5, p6) }
}

private inline fun <reified R> ModuleDefinitionBuilder.SdkFunction(
    name: String,
    crossinline body: () -> R,
) = Function<R>(name) { withExpoSdkError { body() } }

private inline fun <reified R, reified P0> ModuleDefinitionBuilder.SdkFunction(
    name: String,
    crossinline body: (P0) -> R,
) = Function<R, P0>(name) { p0 -> withExpoSdkError { body(p0) } }

private inline fun <reified R> ModuleDefinitionBuilder.SdkCoroutineFunction(
    name: String,
    crossinline body: suspend () -> R,
) = AsyncFunction(name) Coroutine { -> withExpoSdkErrorSuspend { body() } }

private inline fun <reified R, reified P0> ModuleDefinitionBuilder.SdkCoroutineFunction(
    name: String,
    crossinline body: suspend (P0) -> R,
) = AsyncFunction(name) Coroutine { p0: P0 -> withExpoSdkErrorSuspend { body(p0) } }

private inline fun <reified R, reified P0, reified P1> ModuleDefinitionBuilder.SdkCoroutineFunction(
    name: String,
    crossinline body: suspend (P0, P1) -> R,
) = AsyncFunction(name) Coroutine { p0: P0, p1: P1 -> withExpoSdkErrorSuspend { body(p0, p1) } }

private inline fun <reified R, reified P0, reified P1, reified P2> ModuleDefinitionBuilder.SdkCoroutineFunction(
    name: String,
    crossinline body: suspend (P0, P1, P2) -> R,
) = AsyncFunction(name) Coroutine { p0: P0, p1: P1, p2: P2 -> withExpoSdkErrorSuspend { body(p0, p1, p2) } }

private inline fun <reified R, reified P0, reified P1, reified P2, reified P3>
    ModuleDefinitionBuilder.SdkCoroutineFunction(
        name: String,
        crossinline body: suspend (P0, P1, P2, P3) -> R,
    ) = AsyncFunction(name) Coroutine { p0: P0, p1: P1, p2: P2, p3: P3 ->
        withExpoSdkErrorSuspend { body(p0, p1, p2, p3) }
    }

private inline fun <
    reified R,
    reified P0,
    reified P1,
    reified P2,
    reified P3,
    reified P4,
    reified P5,
    reified P6,
> ModuleDefinitionBuilder.SdkCoroutineFunction(
    name: String,
    crossinline body: suspend (P0, P1, P2, P3, P4, P5, P6) -> R,
) = AsyncFunction(name) Coroutine { p0: P0, p1: P1, p2: P2, p3: P3, p4: P4, p5: P5, p6: P6 ->
    withExpoSdkErrorSuspend { body(p0, p1, p2, p3, p4, p5, p6) }
}

class BluetoothSdkModule : Module() {
    private val photoCaptures = java.util.concurrent.ConcurrentHashMap<String, PhotoCapture>()

    private var sdk: MentraBluetoothSdk? = null

    /** The SDK this module created, for the glasses Wi-Fi bridge (MentraLocalNetworkModule). */
    internal val sdkInstance: MentraBluetoothSdk?
        get() = sdk
    private var deviceManager: DeviceManager? = null
    /** adb's way to give the glasses a Wi-Fi network (GlassesWifiReceiver). */
    private val glassesWifi = GlassesWifiReceiver { sdk }
    private var transportListeners: List<() -> Unit> = emptyList()
    private val logForwarding = LogForwardingBudget()
    private val sdkListener =
            object : MentraBluetoothSdkListener {
                override fun onGlassesChanged(glasses: GlassesRuntimeState) {
                    sendEvent(
                            "glasses_status",
                            sdk?.getRawGlassesStatus()?.toMap()
                                    ?: GlassesStatus.fromMap(DeviceStore.store.getCategory("glasses")).toMap()
                    )
                }

                override fun onSdkStateChanged(sdkState: PhoneSdkRuntimeState) {
                    sendEvent(
                            "bluetooth_status",
                            sdk?.getRawBluetoothStatus()?.toMap()
                                    ?: BluetoothStatus.fromMap(
                                                    DeviceStore.store.getCategory(ObservableStore.BLUETOOTH_CATEGORY)
                                            )
                                            .toMap()
                    )
                }

                override fun onDeviceDiscovered(device: Device) {
                    sendEvent("device_discovered", device.toMap())
                }

                override fun onDefaultDeviceChanged(device: Device?) {
                    val event =
                            buildMap<String, Any> {
                                device?.let { put("device", it.toMap()) }
                            }
                    sendEvent("default_device_changed", event)
                }

                override fun onScanStopped(reason: ScanStopReason) {
                    if (reason == ScanStopReason.COMPLETED) {
                        val status = sdk?.getRawBluetoothStatus()
                        val deviceModel =
                                status?.pendingWearable?.takeIf { it.isNotBlank() }
                                        ?: status?.defaultWearable
                                        ?: ""
                        sendEvent(
                                "compatible_glasses_search_stop",
                                mapOf(
                                        "type" to "compatible_glasses_search_stop",
                                        "deviceModel" to deviceModel,
                                )
                        )
                    }
                }

                override fun onButtonPress(event: ButtonPressEvent) {
                    event.photo?.let { id -> sdk?.photoCapture(id)?.let { photoCaptures[id] = it } }
                    sendEvent(
                            "button_press",
                            buildMap {
                                put("buttonId", event.buttonId)
                                put("pressType", event.pressType)
                                put("timestamp", event.timestamp ?: System.currentTimeMillis())
                                event.photo?.let { put("photo", it) }
                                if (event.local) put("local", true)
                            }
                    )
                }

                override fun onTouch(event: TouchEvent) {
                    sendEvent("touch_event", event.values)
                }

                override fun onHeadUpChanged(headUp: Boolean) {
                    sendEvent("head_up", mapOf("up" to headUp))
                }

                override fun onWearStateChanged(status: WearStatus) {
                    sendEvent("wear_state", status.toMap())
                }

                override fun onWearSettingsChanged(settings: WearSettings) {
                    sendEvent("wear_settings", settings.toMap())
                }

                override fun onVoiceActivityDetectionStatus(event: VoiceActivityDetectionStatusEvent) {
                    sendEvent("voice_activity_detection_status", event.values)
                }

                override fun onSpeakingStatus(event: SpeakingStatusEvent) {
                    sendEvent("speaking_status", event.values)
                }

                override fun onBatteryStatus(event: BatteryStatusEvent) {
                    sendEvent("battery_status", event.values)
                }

                override fun onWifiStatusChanged(event: WifiStatusEvent) {
                    sendEvent("wifi_status_change", event.values)
                }

                override fun onHotspotStatusChanged(event: HotspotStatusEvent) {
                    sendEvent("hotspot_status_change", event.values)
                }

                override fun onHotspotError(event: HotspotErrorEvent) {
                    sendEvent("hotspot_error", event.values)
                }

                override fun onGalleryStatus(event: GalleryStatusEvent) {
                    sendEvent("gallery_status", event.values)
                }

                override fun onPhotoResponse(event: PhotoResponseEvent) {
                    sendEvent("photo_response", event.values)
                }

                override fun onPhotoStatus(event: PhotoStatusEvent) {
                    sendEvent("photo_status", event.values)
                }

                override fun onCameraStatus(event: CameraStatusEvent) {
                    sendEvent("camera_status", event.values)
                }

                override fun onVideoRecordingStatus(event: VideoRecordingStatusEvent) {
                    sendEvent("video_recording_status", event.values)
                }

                override fun onMediaUpload(event: MediaUploadEvent) {
                    sendEvent(event.type, event.values)
                }

                override fun onRgbLedControlResponse(event: RgbLedControlResponseEvent) {
                    sendEvent("rgb_led_control_response", event.values)
                }

                override fun onStreamStatus(event: StreamStatusEvent) {
                    sendEvent("stream_status", event.values)
                }

                override fun onMessageDeliveryFailed(event: MessageDeliveryFailedEvent) {
                    sendEvent("message_delivery_failed", event.values)
                }

                override fun onOtaStartAck(event: OtaStartAckEvent) {
                    sendEvent("ota_start_ack", event.values)
                }

                override fun onOtaStatus(event: OtaStatusEvent) {
                    sendEvent("ota_status", event.values)
                }

                override fun onBesCrashDetected(event: BesCrashDetectedEvent) {
                    sendEvent("bes_crash_detected", event.toEventMap())
                }

                override fun onSettingsAck(event: SettingsAckEvent) {
                    sendEvent("settings_ack", event.values)
                }

                override fun onVersionInfo(event: VersionInfoResult) {
                    sendEvent("version_info", event.toMap() + mapOf("type" to "version_info"))
                }

                override fun onMicPcm(event: MicPcmEvent) {
                    sendEvent("mic_pcm", event.toMap())
                }

                override fun onMicLc3(event: MicLc3Event) {
                    sendEvent("mic_lc3", event.toMap())
                }

                override fun onMicHealth(event: MicHealthEvent) {
                    sendEvent("mic_health", event.values)
                }

                override fun onLocalTranscription(event: LocalTranscriptionEvent) {
                    sendEvent("local_transcription", event.values)
                }

                override fun onLog(message: String) {
                    // Each event pins a JNI global reference until JavaScript drains it. The
                    // log stream is the one source whose rate is unbounded, so it is budgeted.
                    val withheld = logForwarding.admit() ?: return
                    if (withheld > 0) {
                        val notice =
                                "[W/BluetoothSdkModule] withheld $withheld native log line(s) from " +
                                        "JavaScript to stay under ${logForwarding.maxPerWindow}/s; " +
                                        "logcat has them all"
                        sendEvent("log", mapOf("message" to notice))
                    }
                    sendEvent("log", mapOf("message" to message))
                }

                override fun onError(error: BluetoothError) {
                    val body = mutableMapOf<String, Any>("error" to error.message)
                    error.failureCode?.let { body["code"] = it }
                    sendEvent("pair_failure", body)
                }

                override fun onRawEvent(eventName: String, values: Map<String, Any>) {
                    sendEvent(eventName, values)
                }
        }

    private fun requireSdk(): MentraBluetoothSdk =
            sdk
                    ?: throw CodedException(
                            "sdk_not_initialized",
                            "Bluetooth SDK is not initialized.",
                            null,
                    )

    override fun definition() = ModuleDefinition {
        Name("BluetoothSdk")

        // Define events that can be sent to JavaScript
        Events(
            "transport_event",
            "transport_session",
            "transport_file_progress",
            "transport_file",
            "glasses_status",
            "bluetooth_status",
            "log",
            "sdk_update_notice",
            "device_discovered",
            "default_device_changed",
            // Individual event handlers
            "glasses_not_ready",
            "button_press",
            "touch_event",
            "accel_event",
            "CompassHeadingEvent",
            "CompassCalibrationEvent",
            "head_up",
            "voice_activity_detection_status",
            "speaking_status",
            "battery_status",
            "local_transcription",
            "wake_word",
            "speech_activity",
            "wifi_status_change",
            "wifi_scan_result",
            "wifi_forget_result",
            "saved_wifi_networks",
            "hotspot_status_change",
            "hotspot_error",
            "photo_response",
            "photo_status",
            "camera_status",
            "video_recording_status",
            "media_success",
            "media_error",
            "gallery_status",
            "compatible_glasses_search_stop",
            "heartbeat_sent",
            "heartbeat_received",
            "send_command_to_ble",
            "receive_command_from_ble",
            "swipe_volume_status",
            "switch_status",
            "mic_tuning_state",
            "mic_rms",
            "wear_state",
            "wear_settings",
            "wear_diagnostics",
            "wear_tuning",
            "rgb_led_control_response",
            "settings_ack",
            "version_info",
            "pair_failure",
            "pairing_info",
            "entering_pairing_mode",
            "pairing_mode_ended",
            "pairing_state_changed",
            "audio_setup_changed",
            "owner_replaced",
            "audio_pairing_needed",
            "audio_connected",
            "audio_disconnected",
            "save_setting",
            "phone_notification",
            "native_notification_status",
            "native_notification_delivery",
            "phone_notification_dismissed",
            "ws_text",
            "ws_bin",
            "mic_pcm",
            "mic_lc3",
            "mic_health",
            "stream_status",
            "message_delivery_failed",
            "mtk_update_complete",
            "glasses_session_changed",
            "ota_progress",
            "ota_start_ack",
            "ota_status",
            "ar99_ota_status",
            "bes_crash_detected",
            // Nex / BLE debug (NexEventUtils —Bridge.sendTypedMessage)
            "send_command_to_ble",
            "receive_command_from_ble",
            "miniapp_selected",
            "extraction_progress",
        )

        OnCreate {
            val context =
                    appContext.reactContext
                            ?: appContext.currentActivity
                                    ?: throw IllegalStateException("No context available")
            BleTraceLogger.logLifecycle(context, "BluetoothSdkModule", "module_create")
            sdk =
                    MentraBluetoothSdk.create(
                            context,
                            MentraBluetoothSdkConfig(
                                    analytics = BluetoothSdkAnalyticsConfig().withSurface("react_native")
                            ),
                            sdkListener,
                    )
            deviceManager = DeviceManager.getInstance()
            glassesWifi.register(context.applicationContext)
            val transport = GlassesTransport.shared
            transportListeners =
                    listOf(
                            transport.messages.addEventListener { event ->
                                sendEvent("transport_event", mapOf("from" to event.from, "type" to event.type, "body" to event.body.toString()))
                            },
                            transport.messages.addSessionListener { node -> sendEvent("transport_session", mapOf("node" to node)) },
                            { transport.appFiles = null },
                    )
            // Gallery media and recordings from the glasses: progress, then the whole file, which JavaScript moves.
            transport.appFiles = { file ->
                sendEvent(
                    "transport_file",
                    mapOf(
                        "name" to file.name,
                        "received" to file.received.toDouble(),
                        "size" to file.size.toDouble(),
                        "path" to file.path,
                        "sha256" to file.sha256,
                    ),
                )
            }
            val activity = appContext.currentActivity
            val activityIsResumed =
                    (activity as? LifecycleOwner)
                            ?.lifecycle
                            ?.currentState
                            ?.isAtLeast(Lifecycle.State.RESUMED) == true
            if (activityIsResumed) {
                deviceManager?.refreshForegroundServiceTypes()
            }
        }

        OnActivityEntersForeground {
            // Re-run after runtime permission dialogs and every app resume. This is the safe
            // point to add Android's while-in-use location foreground-service type.
            deviceManager?.refreshForegroundServiceTypes()
        }

        OnDestroy {
            BleTraceLogger.logLifecycle(
                    appContext.reactContext ?: appContext.currentActivity,
                    "BluetoothSdkModule",
                    "module_destroy"
            )
            transportListeners.forEach { it() }
            transportListeners = emptyList()
            (appContext.reactContext ?: appContext.currentActivity)?.applicationContext?.let { glassesWifi.unregister(it) }
            sdk?.close()
            PcmStreamManager.abortAll()
            sdk = null
            deviceManager = null
        }

        // MARK: - Observable Store Functions

        Function("getGlassesStatus") {
            sdk?.getRawGlassesStatus()?.toMap()
                    ?: GlassesStatus.fromMap(DeviceStore.store.getCategory("glasses")).toMap()
        }

        Function("getBluetoothStatus") {
            sdk?.getRawBluetoothStatus()?.toMap()
                    ?: BluetoothStatus.fromMap(DeviceStore.store.getCategory(ObservableStore.BLUETOOTH_CATEGORY))
                            .toMap()
        }

        Function("getDefaultDevice") { sdk?.getDefaultDevice()?.toMap() }

        Function("set") { category: String, key: String, value: Any? ->
            if (value != null) {
                DeviceStore.apply(category, key, value)
            }
        }

        Function("update") { category: String, values: Map<String, Any?> ->
            val normalizedCategory = ObservableStore.normalizeCategory(category)
            values.forEach { (key, value) ->
                if (value != null) {
                    DeviceStore.apply(normalizedCategory, key, value)
                }
            }
            // Persist core_token to SharedPreferences so MentraLive.getCoreToken() finds it
            // (bridge may run this after glasses_ready; prefs survive retries and next connection)
            // TODO: move this to the mantle:
            // if (category == "bluetooth") {
            //     values["core_token"]?.let { token ->
            //         val len = (token as? String)?.length ?: 0
            //         android.util.Log.d("BluetoothSdkModule", "update(core) core_token received, len=$len")
            //         if (token is String && token.isNotEmpty()) {
            //             val ctx = appContext.reactContext ?: appContext.currentActivity
            //             ctx?.let {
            //                 it.getSharedPreferences("augmentos_auth_prefs", android.content.Context.MODE_PRIVATE)
            //                     .edit()
            //                     .putString("core_token", token)
            //                     .apply()
            //                 android.util.Log.d("BluetoothSdkModule", "Persisted core_token to SharedPreferences, len=${token.length}")
            //             }
            //         }
            //     }
            // }
        }

        // MARK: - Display Commands

        SdkAsyncFunction("displayEvent") { params: Map<String, Any> ->
            sdk?.displayEvent(DisplayEventRequest(params))
        }

        SdkAsyncFunction("displayText") { text: String, x: Int?, y: Int?, size: Int? ->
            sdk?.displayText(
                    text = text,
                    x = x ?: 0,
                    y = y ?: 0,
                    size = size ?: 24,
            )
        }

        SdkAsyncFunction("clearDisplay") { -> sdk?.clearDisplay() }

        SdkAsyncFunction("setDashboardContent") { content: String ->
            sdk?.setDashboardContent(content)
        }

        // MARK: - Connection Commands

        SdkAsyncFunction("connectDefault") { -> sdk?.connectDefault() }

        SdkAsyncFunction("connectDefaultWithOptions") { options: Map<String, Any> ->
            sdk?.connectDefault(options.toMentraConnectOptions())
        }

        SdkAsyncFunction("setDefaultDevice") { device: Map<String, Any>? ->
            sdk?.setDefaultDevice(device.toMentraDevice())
        }

        SdkAsyncFunction("connectWithOptions") { device: Map<String, Any>, options: Map<String, Any> ->
            sdk?.connect(
                    device.toMentraDevice()
                            ?: throw IllegalArgumentException("connect requires a Device with model and name."),
                    options.toMentraConnectOptions(),
            )
        }

        SdkAsyncFunction("connectSimulated") { -> sdk?.connectSimulated() }

        SdkAsyncFunction("disconnect") { -> sdk?.disconnect() }

        SdkAsyncFunction("forget") { -> sdk?.forget() }

        SdkCoroutineFunction("unpair") { removeBond: Boolean? -> sdk?.unpair(removeBond == true) }

        AsyncFunction("connectDefaultController") { deviceManager?.connectDefaultController() }

        AsyncFunction("disconnectController") { deviceManager?.disconnectController() }

        AsyncFunction("forgetController") { deviceManager?.forgetController() }

        SdkAsyncFunction("startScan") { model: String ->
            sdk?.startScan(model)
        }

        SdkAsyncFunction("getBondedGlasses") { ->
            com.mentra.bluetoothsdk.sgcs.MentraLiveBase.soleBondedMentraLive(Bridge.getContext())?.let {
                mapOf("name" to (it.name ?: ""), "address" to it.address)
            }
        }

        SdkAsyncFunction("getScanDiagnostic") { model: String ->
            sdk?.connectedDeviceScanDiagnostic(DeviceModel.fromDeviceType(model))?.let {
                mapOf("code" to it.code, "message" to it.message)
            }
        }

        SdkAsyncFunction("stopScan") { -> sdk?.stopScan() }

        SdkAsyncFunction("cancelConnectionAttempt") { -> sdk?.cancelConnectionAttempt() }

        SdkAsyncFunction("showDashboard") { -> sdk?.showDashboard() }

        AsyncFunction("ping") { deviceManager?.ping() }

        // The glasses messages: an event to a node on the glasses, resolved with the link that
        // carried it once the node acknowledged it.
        AsyncFunction("transportSend") Coroutine { to: String, type: String, body: String, options: String ->
            val result = GlassesTransport.shared.send(to, type, org.json.JSONObject(body), messageOptions(options))
            if (!result.acked) throw CodedException(result.code!!, "No route to $to: ${result.reason}", null)
            mapOf("link" to (result.link ?: ""))
        }

        // A request to a node on the glasses, resolved with its ok's body (JSON text); rejected
        // with the error's code. Progress comes as `transport_event` with `progressOf` set.
        AsyncFunction("transportRequest") Coroutine {
            to: String, type: String, body: String, options: String, timeoutMs: Double, progressTag: String ->
            val answer =
                GlassesTransport.shared.request(
                    to,
                    type,
                    org.json.JSONObject(body),
                    messageOptions(options),
                    timeoutMs.toLong(),
                    onProgress = { progress: org.json.JSONObject ->
                        sendEvent("transport_event", mapOf("from" to to, "type" to type, "body" to progress.toString(), "progressOf" to progressTag))
                    },
                )
            if (!answer.ok) throw CodedException(answer.code!!, answer.message ?: answer.code!!, null)
            (answer.body ?: org.json.JSONObject()).toString()
        }

        // A file to an endpoint on the glasses, or its `length` bytes from `offset`, resolved with
        // the link that carried it once the glasses have it all (for the BES updater: once the BES
        // applied it). Progress comes as `transport_file_progress`, at most once a percent.
        AsyncFunction("transportSendFile") Coroutine {
            endpoint: String, path: String, name: String, size: Double, sha256: String, needsFastLink: Boolean, offset: Double, length: Double ->
            val file =
                GlassesTransport.OutgoingFile(
                    path.removePrefix("file://"),
                    name,
                    size.toLong(),
                    sha256,
                    needsFastLink,
                    offset.toLong(),
                    length.toLong(),
                )
            var lastPercent = -1L
            val result =
                GlassesTransport.shared.sendFile(endpoint, file) { sent, total ->
                    val percent = if (total > 0) sent * 100 / total else 0
                    if (percent != lastPercent) {
                        lastPercent = percent
                        sendEvent(
                            "transport_file_progress",
                            mapOf("endpoint" to endpoint, "name" to name, "sent" to sent.toDouble(), "total" to total.toDouble()),
                        )
                    }
                }
            if (!result.acked) throw CodedException(result.code!!, "No route to $endpoint: ${result.reason}", null)
            mapOf("link" to (result.link ?: ""))
        }

        // The links up now to an endpoint, for status, as JSON: {"messages": [...], "files": [...]}.
        // A List return made the app build register Expo's return type through an unresolved
        // reified marker, which crashed the app at launch (#2968); a String needs no such type.
        Function("transportRoutes") { endpoint: String ->
            val transport = GlassesTransport.shared
            org.json.JSONObject()
                .put("messages", org.json.JSONArray(transport.routes(endpoint)))
                .put("files", org.json.JSONArray(transport.fileRoutes(endpoint)))
                .toString()
        }

        AsyncFunction("dbg1") {
            deviceManager?.dbg1()
            deviceManager?.sgc?.dbg1()
        }
        AsyncFunction("dbg2") {
            deviceManager?.dbg2()
            deviceManager?.sgc?.dbg2()
        }

        // Stub on Android — iOS uses this for the jetsam stress test.
        Function("getMemoryMB") { -> 0.0 }

        // MARK: - Mic tuning (internal SDK surface only)

        AsyncFunction("setMicRmsTelemetry") { enabled: Boolean ->
            deviceManager?.sgc?.setMicRmsTelemetry(enabled)
        }

        // Fire-and-forget: the answer arrives as a mic_tuning_state event, which
        // the screen is subscribed to anyway.
        AsyncFunction("requestMicTuningState") { deviceManager?.sgc?.requestMicTuningState() }

        // MARK: - Wear detection (internal SDK surface only)

        // All fire-and-forget; answers arrive as wear_diagnostics / wear_tuning events.
        AsyncFunction("queryWearState") { deviceManager?.queryWearState() }

        AsyncFunction("setWearReporting") { enabled: Boolean ->
            deviceManager?.setWearReporting(enabled)
        }

        AsyncFunction("setWearTuning") { intervalMs: Int, count: Int, majority: Int ->
            deviceManager?.setWearTuning(intervalMs, count, majority)
        }

        AsyncFunction("requestWearTuning") { deviceManager?.requestWearTuning() }

        AsyncFunction("resetWearTuning") { deviceManager?.resetWearTuning() }

        // MARK: - Incident Reporting

        SdkCoroutineFunction("sendIncidentId") { incidentId: String, apiBaseUrl: String? ->
            requireSdk().sendIncidentId(incidentId, apiBaseUrl)
        }

        SdkCoroutineFunction("sendBesCrashReported") { incidentKey: String, reportId: String ->
            requireSdk().sendBesCrashReported(incidentKey, reportId)
        }

        // MARK: - Native Notification Centre

        // Public controls use the SDK facade; phone payload delivery uses DeviceManager.
        SdkAsyncFunction("configureNativeNotifications") { config: Map<String, Any> ->
            requireSdk().configureNativeNotifications(NativeNotificationConfig.fromMap(config))
        }
        SdkAsyncFunction("getNativeNotificationStatus") { ->
            requireSdk().getNativeNotificationStatus().toMap()
        }
        AsyncFunction("sendPhoneNotification") { notification: Map<String, Any> ->
            deviceManager?.sendPhoneNotification(notification)
        }

        // MARK: - WiFi Commands

        SdkCoroutineFunction("requestWifiScan") { -> requireSdk().requestWifiScan().map { it.toMap() } }

        SdkCoroutineFunction("getSavedWifiNetworks") { -> requireSdk().getSavedWifiNetworks().toMap() }

        SdkCoroutineFunction("sendWifiCredentials") { ssid: String, password: String ->
            requireSdk().sendWifiCredentials(ssid, password).values
        }

        SdkCoroutineFunction("forgetWifiNetwork") { ssid: String ->
            requireSdk().forgetWifiNetwork(ssid).toMap()
        }

        SdkCoroutineFunction("setHotspotState") { enabled: Boolean ->
            requireSdk().setHotspotState(enabled).values
        }

        SdkCoroutineFunction("setWifiAdbState") { enabled: Boolean, expectedBluetoothMac: String? ->
            val current = sdk ?: throw BluetoothSdkException("glasses_not_connected", "Bluetooth SDK is unavailable.")
            current.setWifiAdbState(enabled, expectedBluetoothMac)
        }

        SdkCoroutineFunction("setSystemTime") { timestampMs: Double ->
            sdk?.setSystemTime(timestampMs.toLong())
        }

        // MARK: - Gallery Commands

        SdkCoroutineFunction("setGalleryServerEnabled") { enabled: Boolean ->
            requireSdk().setGalleryServerEnabled(enabled).values
        }

        SdkCoroutineFunction("setTouchGestureDefaultBehaviorEnabled") { gesture: String, enabled: Boolean ->
            requireSdk().setTouchGestureDefaultBehaviorEnabled(TouchGesture.fromWireName(gesture), enabled).values
        }

        SdkCoroutineFunction("setGalleryModeEnabled") { enabled: Boolean ->
            requireSdk().setGalleryModeEnabled(enabled).values
        }

        SdkAsyncFunction("setVoiceActivityDetectionEnabled") { enabled: Boolean ->
            sdk?.setVoiceActivityDetectionEnabled(enabled)
        }

        SdkAsyncFunction("setVoiceActivityDetectionStrictness") { strictness: String ->
            requireSdk().setVoiceActivityDetectionStrictness(
                VoiceActivityDetectionStrictness.fromValue(strictness)
                    ?: throw BluetoothSdkException("invalid_argument", "Unknown strictness: $strictness"),
            )
        }

        SdkCoroutineFunction("setMicPickupMode") { mode: String ->
            requireSdk().setMicPickupMode(
                MicPickupMode.fromValue(mode)
                    ?: throw BluetoothSdkException("invalid_argument", "Unknown mic pickup mode: $mode"),
            ).value
        }

        SdkAsyncFunction("setLoudnessGateEnabled") { enabled: Boolean ->
            sdk?.setLoudnessGateEnabled(enabled)
        }

        SdkAsyncFunction("setWearDetectionEnabled") { enabled: Boolean ->
            sdk?.setWearDetectionEnabled(enabled)
        }

        SdkAsyncFunction("setUnwornPowerOffEnabled") { enabled: Boolean ->
            sdk?.setUnwornPowerOffEnabled(enabled)
        }

        SdkCoroutineFunction("setUnwornPowerOffTimeout") { ms: Int ->
            requireSdk().setUnwornPowerOffTimeout(ms)
        }

        Function("getWearStatus") { (sdk?.getWearStatus() ?: WearStore.status()).toMap() }

        Function("getWearSettings") { (sdk?.getWearSettings() ?: WearStore.settings()).toMap() }

        @Suppress("DEPRECATION")
        SdkCoroutineFunction("setPhotoCaptureDefaults") { params: Map<String, Any?> ->
            requireSdk().setPhotoCaptureDefaults(PhotoCaptureDefaults.fromMap(params)).values
        }

        SdkCoroutineFunction("setVideoRecordingDefaults") { width: Int, height: Int, fps: Int ->
            requireSdk().setVideoRecordingDefaults(VideoRecordingDefaults(width, height, fps)).values
        }

        SdkCoroutineFunction("setMaxVideoRecordingDuration") { minutes: Int ->
            requireSdk().setMaxVideoRecordingDuration(minutes).values
        }

        SdkCoroutineFunction("setCameraFov") { fov: Map<String, Any> ->
            val value = (fov["fov"] as? Number)?.toInt() ?: CameraFov.DEFAULT_FOV
            val roiPosition = CameraRoiPosition.fromValue(
                (fov["roiPosition"] as? Number)?.toInt()
                    ?: (fov["roi_position"] as? Number)?.toInt(),
            )
            requireSdk().setCameraFov(CameraFov(value, roiPosition)).values
        }

        SdkCoroutineFunction("setCameraFovOverride") { params: Map<String, Any> ->
            val leaseId = params["leaseId"] as? String ?: throw IllegalArgumentException("leaseId is required")
            val value = (params["fov"] as? Number)?.toInt() ?: CameraFov.DEFAULT_FOV
            val roiPosition = CameraRoiPosition.fromValue(
                (params["roiPosition"] as? Number)?.toInt()
                    ?: (params["roi_position"] as? Number)?.toInt(),
            )
            val ttlMs = (params["ttlMs"] as? Number)?.toInt() ?: 300000
            requireSdk().setCameraFovOverride(leaseId, CameraFov(value, roiPosition), ttlMs).values
        }

        SdkCoroutineFunction("releaseCameraFovOverride") { leaseId: String ->
            requireSdk().releaseCameraFovOverride(leaseId).values
        }

        SdkCoroutineFunction("setCameraTuningConfig") { anrOn: Boolean, gainOn: Boolean ->
            requireSdk().setCameraTuningConfig(anrOn, gainOn).values
        }

        SdkCoroutineFunction("queryGalleryStatus") { -> requireSdk().queryGalleryStatus().values }

        SdkCoroutineFunction("uploadPhoto") { params: Map<String, Any?> ->
            val req = PhotoRequest.fromMap(params)
            Bridge.log(
                    "NATIVE: PHOTO PIPELINE [3/6] BluetoothSdk.uploadPhoto requestId=${req.requestId} size=${req.size} mode=${req.mode.value} compress=${req.compress} sound=${req.sound} exposureTimeNs=${req.exposureTimeNs} iso=${req.iso}"
            )
            requireSdk().uploadPhoto(req).values
        }

        SdkCoroutineFunction("warmUpCamera") { params: Map<String, Any?> ->
            val requestId = params["requestId"] as? String
            val size = PhotoSize.fromValue(params["size"] as? String)
            val mode = PhotoMode.fromValue(params["mode"] as? String)
            val exposureRaw = (params["exposureTimeNs"] as? Number)?.toDouble()
            val exposureTimeNs =
                if (exposureRaw != null && exposureRaw.isFinite() && exposureRaw > 0) exposureRaw.toLong() else null
            val durationRaw = (params["durationMs"] as? Number)?.toInt() ?: 0
            val durationMs = if (durationRaw > 0) durationRaw else 15000
            val zsl = params["zsl"] as? Boolean
            val mfnr = params["mfnr"] as? Boolean
            requireSdk().warmUpCamera(requestId, size, mode, exposureTimeNs, durationMs, zsl, mfnr).values
        }

        SdkCoroutineFunction("stopCameraWarmUp") { requestId: String ->
            requireSdk().stopCameraWarmUp(requestId)
        }

        SdkCoroutineFunction("holdCameraLightLease") { requestId: String, durationMs: Int ->
            requireSdk().holdCameraLightLease(requestId, durationMs)
        }

        SdkCoroutineFunction("releaseCameraLight") { requestId: String ->
            requireSdk().releaseCameraLight(requestId)
        }

        // A capture's stages, by its request ID: the JS PhotoCapture awaits each one.
        SdkCoroutineFunction("capturePhoto") { params: Map<String, Any?> ->
            val capture = requireSdk().capturePhoto(PhotoRequest.fromMap(params))
            val cutoff = System.currentTimeMillis() - 30 * 60_000L
            photoCaptures.values.removeIf { it.createdAtMs < cutoff }
            photoCaptures[capture.requestId] = capture
            capture.requestId
        }

        SdkAsyncFunction("subscribeButtonPhotos") { params: Map<String, Any?>? ->
            requireSdk().subscribeButtonPhotos(params?.let { PhotoRequest.fromMap(it) })
        }

        SdkCoroutineFunction("photoCaptureStage") { requestId: String, stage: String ->
            val capture = photoCaptures[requestId]
                ?: throw BluetoothSdkException("photo_released", "No photo capture $requestId.")
            when (stage) {
                "captured" -> capture.captured().let { null }
                "preview" -> capture.preview().values
                else -> capture.photo().values
            }
        }

        SdkAsyncFunction("releasePhotoCapture") { requestId: String ->
            photoCaptures.remove(requestId)?.release()
        }

        // A photo file on the phone (from the glasses Wi-Fi link, or a stream frame): its thumbnail beside it.
        SdkCoroutineFunction("makePhotoThumbnail") { fileUri: String ->
            withContext(Dispatchers.IO) { PhotoThumbnails.make(fileUri)?.values }
        }

        // MARK: - OTA Commands

        SdkFunction("setOtaVersionUrl") { otaVersionUrl: String ->
            requireSdk().setOtaVersionUrl(otaVersionUrl)
        }

        SdkFunction("getOtaVersionUrl") { -> requireSdk().getOtaVersionUrl() }

        // Runs on Dispatchers.IO, not the shared Expo AsyncFunctionQueue:
        // manifest fetches and version waits can block for several seconds.
        SdkCoroutineFunction("checkForOtaUpdate") { ->
            withContext(Dispatchers.IO) { requireSdk().checkForOtaUpdate() }
        }

        SdkCoroutineFunction("startOtaUpdate") { otaVersionUrl: String? ->
            val sdk = requireSdk()
            if (otaVersionUrl.isNullOrBlank()) {
                sdk.startOtaUpdate().values
            } else {
                sdk.startOtaUpdate(otaVersionUrl).values
            }
        }

        SdkCoroutineFunction("sendOtaQueryStatus") { -> requireSdk().sendOtaQueryStatus().values }

        AsyncFunction("startAr99OtaFromFile") { path: String -> requireSdk().startAr99OtaFromFile(path) }

        AsyncFunction("cancelAr99Ota") { requireSdk().cancelAr99Ota() }

        AsyncFunction("sendAr99FactoryReset") { requireSdk().sendAr99FactoryReset() }


        Function("buildAr99OtaSignature") { secret: String, appName: String, currentVersion: String, serialNumber: String, nonce: String ->
            val raw = secret + appName + "juxinOTA" + currentVersion + serialNumber.trim() + nonce
            val digest = MessageDigest.getInstance("MD5").digest(raw.toByteArray(Charsets.UTF_8))
            digest.joinToString("") { "%02x".format(it.toInt() and 0xff) }
        }
        // MARK: - Version Info Commands

        SdkCoroutineFunction("requestVersionInfo") { -> requireSdk().requestVersionInfo().toMap() }

        // MARK: - Power Control Commands

        SdkCoroutineFunction("sendShutdown") { -> sdk?.sendShutdown() }

        SdkCoroutineFunction("sendReboot") { -> sdk?.sendReboot() }

        // MARK: - Video Recording Commands

        SdkCoroutineFunction("startVideoRecording") {
                requestId: String,
                save: Boolean,
                sound: Boolean,
                settings: Map<String, Any?>? ->
            // Optional per-recording {width,height,fps}. Absent fields stay 0, which
            // the glasses treat as "use the saved button-video default". JS numbers
            // arrive as Double across the bridge, so coerce to Int.
            fun dim(key: String): Int = (settings?.get(key) as? Number)?.toInt() ?: 0
            requireSdk().startVideoRecording(
                    VideoRecordingRequest(
                            requestId,
                            save,
                            sound,
                            dim("width"),
                            dim("height"),
                            dim("fps"),
                            dim("maxRecordingTimeMinutes"),
                    )
            ).values
        }

        // webhookUrl/authToken are supplied at stop (not start) so the token is
        // fresh when the upload runs. Empty/null webhook = keep on device.
        SdkCoroutineFunction("stopVideoRecording") {
                requestId: String,
                webhookUrl: String?,
                authToken: String?,
                sendToPhone: Boolean? ->
            requireSdk().stopVideoRecording(requestId, webhookUrl, authToken, sendToPhone == true).values
        }

        SdkCoroutineFunction("queryVideoRecordingStatus") { requestId: String ->
            requireSdk().queryVideoRecordingStatus(requestId).values
        }

        // MARK: - Stream Commands

        SdkCoroutineFunction("startStream") { params: Map<String, Any> ->
            requireSdk().startStream(StreamRequest.fromMap(params)).values
        }

        SdkCoroutineFunction("stopStream") { -> requireSdk().stopStream().values }

        // MARK: - Microphone Commands

        SdkAsyncFunction("setMicState") {
                enabled: Boolean,
                useGlassesMic: Boolean?,
                sendTranscript: Boolean?,
                sendLc3Data: Boolean? ->
            sdk?.setMicState(
                    enabled = enabled,
                    useGlassesMic = useGlassesMic ?: true,
                    sendTranscript = sendTranscript ?: false,
                    sendLc3Data = sendLc3Data ?: false,
            )
        }

        SdkAsyncFunction("setMicSourcePin") { source: String? ->
            sdk?.setMicSourcePin(source)
        }

        // MARK: - On-device voice
        //
        // Everything that can wait on a model load or a worker runs on Dispatchers.IO,
        // never on the shared Expo AsyncFunctionQueue, which every other native call
        // (and every miniapp) waits behind.

        AsyncFunction("setWakeWordDetection") Coroutine { enabled: Boolean, modelDir: String?, engine: String? ->
            withContext(Dispatchers.IO) {
                com.mentra.bluetoothsdk.stt.WakeWordDetector.configure(enabled, modelDir, engine)
            }
        }

        // The intent model (stt/TextEmbedder.kt): the Engine loads it while a miniapp has an intent.
        AsyncFunction("loadTextEmbedder") Coroutine { path: String ->
            withContext(Dispatchers.IO) { com.mentra.bluetoothsdk.stt.TextEmbedder.load(path) }
        }

        AsyncFunction("unloadTextEmbedder") Coroutine { ->
            withContext(Dispatchers.IO) { com.mentra.bluetoothsdk.stt.TextEmbedder.unload() }
        }

        AsyncFunction("textHiddenState") Coroutine { ids: List<Int> ->
            withContext(Dispatchers.Default) { com.mentra.bluetoothsdk.stt.TextEmbedder.hiddenState(ids).toList() }
        }

        // Lock-free: never waits on a model load.
        AsyncFunction("isSttModelLoaded") { path: String ->
            deviceManager?.isSttModelLoaded(path) ?: false
        }

        // Resolves with the final text, "" when nothing was pending, or null when no
        // streaming model is active, the model can't finalize early, or after 3 s.
        AsyncFunction("finishTranscription") Coroutine { ->
            withContext(Dispatchers.IO) { deviceManager?.finishTranscription() }
        }

        AsyncFunction("restartTranscriber") Coroutine { ->
            withContext(Dispatchers.IO) { deviceManager?.restartTranscriber() }
        }

        AsyncFunction("setSpeechActivityDetection") Coroutine { enabled: Boolean, options: Map<String, Any?>? ->
            val minSilenceMs =
                    (options?.get("minSilenceMs") as? Number)?.toInt()
                            ?: com.mentra.bluetoothsdk.stt.SpeechActivityEngine.DEFAULT_MIN_SILENCE_MS
            withContext(Dispatchers.IO) {
                com.mentra.bluetoothsdk.stt.SpeechActivityDetector.configure(enabled, minSilenceMs)
            }
        }

        // MARK: - Audio Playback Monitoring

        SdkAsyncFunction("setOwnAppAudioPlaying") { playing: Boolean ->
            sdk?.setOwnAppAudioPlaying(playing)
        }

        // iOS's shared audio session category (AudioSessionOwner.swift). Android has none: the mic
        // records in MODE_NORMAL whatever plays, so there is nothing to set or hold back.
        AsyncFunction("configureAudioSessionForPlayback") { -> false }

        // MARK: - Live PCM output stream (miniapp speaker.createStream)
        //
        // MentraOS-internal. 16-bit LE PCM chunks into a streaming AudioTrack
        // (USAGE_MEDIA → follows the media route, e.g. A2DP to glasses).
        // write/close run *blocking on Dispatchers.IO*, not the shared Expo
        // AsyncFunctionQueue: write intentionally blocks for backpressure and
        // close blocks until the backlog drains — either would otherwise stall
        // every other native call queued behind them.

        AsyncFunction("pcmStreamOpen") {
            streamId: String,
            sampleRate: Int,
            channels: Int,
            volume: Double,
            jitterMs: Int?,
            ->
            PcmStreamManager.open(streamId, sampleRate, channels, volume.toFloat(), jitterMs)
        }

        AsyncFunction("pcmStreamWrite") Coroutine { streamId: String, base64: String ->
            withContext(Dispatchers.IO) {
                mapOf("bufferedMs" to PcmStreamManager.write(streamId, base64))
            }
        }

        AsyncFunction("pcmStreamClose") Coroutine { streamId: String ->
            withContext(Dispatchers.IO) {
                mapOf("durationMs" to PcmStreamManager.close(streamId))
            }
        }

        AsyncFunction("pcmStreamAbort") { streamId: String ->
            PcmStreamManager.abort(streamId)
        }

        // Native HTTP GET of raw s16le mono PCM, played as it arrives. Blocks a
        // Dispatchers.IO thread (never the shared queue) until the body has played.
        AsyncFunction("pcmStreamPlayUrl") Coroutine {
            streamId: String,
            url: String,
            sampleRate: Int,
            volume: Double,
            jitterMs: Int?,
            ->
            withContext(Dispatchers.IO) {
                try {
                    mapOf(
                            "durationMs" to
                                    PcmStreamManager.playUrl(
                                            streamId,
                                            url,
                                            sampleRate,
                                            volume.toFloat(),
                                            jitterMs,
                                    )
                    )
                } catch (error: com.mentra.bluetoothsdk.utils.audio.PcmUrlPlaybackException) {
                    throw CodedException(error.code, error.message ?: error.code, error)
                }
            }
        }

        // *Blocking on Dispatchers.IO, not the shared AsyncFunctionQueue: these wait on
        // a CountDownLatch (up to 5s) for a BLE round-trip, which would otherwise stall
        // every other native call queued behind them.
        AsyncFunction("getGlassesMediaVolume") Coroutine { ->
            val cm = deviceManager ?: throw IllegalStateException("device_manager_null")
            withContext(Dispatchers.IO) { cm.getGlassesMediaVolumeBlocking() }
        }

        AsyncFunction("setGlassesMediaVolume") Coroutine { level: Int ->
            val cm = deviceManager ?: throw IllegalStateException("device_manager_null")
            withContext(Dispatchers.IO) { cm.setGlassesMediaVolumeBlocking(level) }
        }

        // MARK: - RGB LED Control

        SdkCoroutineFunction("rgbLedControl") {
                requestId: String,
                packageName: String?,
                action: String,
                color: String?,
                onDurationMs: Int,
                offDurationMs: Int,
                count: Int ->
            requireSdk().rgbLedControl(
                    RgbLedRequest(
                            requestId = requestId,
                            packageName = packageName,
                            action = RgbLedAction.fromValue(action),
                            color = RgbLedColor.fromValue(color),
                            onDurationMs = onDurationMs,
                            offDurationMs = offDurationMs,
                            count = count,
                    )
            ).values
        }

        // MARK: - STT Commands

        AsyncFunction("setSttModelDetails") { path: String, languageCode: String ->
            val context =
                    appContext.reactContext
                            ?: appContext.currentActivity
                                    ?: throw IllegalStateException("No context available")
            com.mentra.bluetoothsdk.stt.STTTools.setSttModelDetails(context, path, languageCode)
        }

        AsyncFunction("getSttModelPath") { ->
            val context =
                    appContext.reactContext
                            ?: appContext.currentActivity
                                    ?: throw IllegalStateException("No context available")
            com.mentra.bluetoothsdk.stt.STTTools.getSttModelPath(context)
        }

        AsyncFunction("checkSttModelAvailable") { ->
            val context =
                    appContext.reactContext
                            ?: appContext.currentActivity
                                    ?: throw IllegalStateException("No context available")
            com.mentra.bluetoothsdk.stt.STTTools.checkSTTModelAvailable(context)
        }

        AsyncFunction("validateSttModel") { path: String ->
            com.mentra.bluetoothsdk.stt.STTTools.validateSTTModel(path)
        }

        // Runs on Dispatchers.IO, not the shared Expo AsyncFunctionQueue: bz2/tar
        // extraction of the 100—50MB model is a multi-minute, CPU-bound job. On the
        // shared queue it froze every other native call in the app until it finished.
        AsyncFunction("extractTarBz2") Coroutine { sourcePath: String, destinationPath: String ->
            withContext(Dispatchers.IO) {
                com.mentra.bluetoothsdk.stt.STTTools.extractTarBz2(sourcePath, destinationPath)
            }
        }

        // MARK: - TTS Commands

        AsyncFunction("setTtsModelDetails") { path: String, languageCode: String ->
            val context =
                    appContext.reactContext
                            ?: appContext.currentActivity
                                    ?: throw IllegalStateException("No context available")
            com.mentra.core.tts.TTSTools.setTtsModelDetails(context, path, languageCode)
        }

        AsyncFunction("getTtsModelPath") { ->
            val context =
                    appContext.reactContext
                            ?: appContext.currentActivity
                                    ?: throw IllegalStateException("No context available")
            com.mentra.core.tts.TTSTools.getTtsModelPath(context)
        }

        AsyncFunction("getTtsModelLanguage") { ->
            val context =
                    appContext.reactContext
                            ?: appContext.currentActivity
                                    ?: throw IllegalStateException("No context available")
            com.mentra.core.tts.TTSTools.getTtsModelLanguage(context)
        }

        AsyncFunction("checkTtsModelAvailable") { ->
            val context =
                    appContext.reactContext
                            ?: appContext.currentActivity
                                    ?: throw IllegalStateException("No context available")
            com.mentra.core.tts.TTSTools.checkTTSModelAvailable(context)
        }

        AsyncFunction("validateTtsModel") { path: String ->
            com.mentra.core.tts.TTSTools.validateTTSModel(path)
        }

        // Runs on Dispatchers.IO, not the shared Expo AsyncFunctionQueue: TTS synthesis
        // is a synchronous JNI call that would otherwise block other native calls.
        AsyncFunction("generateTtsAudio") Coroutine {
                text: String,
                modelPath: String,
                outputPath: String,
                speakerId: Int,
                speed: Double ->
            val context =
                    appContext.reactContext
                            ?: appContext.currentActivity
                                    ?: throw IllegalStateException("No context available")
            withContext(Dispatchers.IO) {
                com.mentra.core.tts.TTSTools.generateTtsAudio(
                        context,
                        text,
                        modelPath,
                        outputPath,
                        speakerId,
                        speed.toFloat()
                )
            }
        }
    }
}

// Every field the scan reported, securePairingCapable included: the pairing flow reads it to tell a declined secure
// pair from a failed legacy one before the glasses send pairing_info.
private fun Map<String, Any>?.toMentraDevice(): Device? = this?.let(Device::fromMap)

private fun Map<String, Any>?.toMentraConnectOptions(): ConnectOptions {
    val values = this ?: return ConnectOptions()
    return ConnectOptions(
            saveAsDefault = values["saveAsDefault"] as? Boolean ?: true,
            cancelExistingConnectionAttempt = values["cancelExistingConnectionAttempt"] as? Boolean ?: true,
    )
}

/** A message's options from the bridge: `{pri, key, ttl}`, each optional. */
private fun messageOptions(json: String): com.mentra.glasses.messages.MessageNode.Options {
    val o = org.json.JSONObject(json)
    return com.mentra.glasses.messages.MessageNode.Options(
        pri = if (o.has("pri")) o.getInt("pri") else null,
        key = o.optString("key").ifEmpty { null },
        ttl = if (o.has("ttl")) o.getLong("ttl") else null,
    )
}
