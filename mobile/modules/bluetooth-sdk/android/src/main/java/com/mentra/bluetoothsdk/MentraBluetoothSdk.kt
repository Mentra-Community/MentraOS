package com.mentra.bluetoothsdk

import android.app.Activity
import android.app.Application
import android.bluetooth.BluetoothManager
import android.bluetooth.BluetoothProfile
import android.content.Context
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.util.Log
import com.mentra.bluetoothsdk.glasseswifi.GlassesWifi
import com.mentra.bluetoothsdk.sgcs.MentraLiveBase
import com.mentra.bluetoothsdk.sgcs.MentraLive2
import com.mentra.bluetoothsdk.sgcs.Simulated
import com.mentra.bluetoothsdk.simulated.SimulatedDeviceProfile
import com.mentra.bluetoothsdk.simulated.SimulatedDeviceProfiles
import com.mentra.glasses.messages.MessageType
import org.json.JSONObject
import com.mentra.bluetoothsdk.streaming.StreamSessionState
import com.mentra.bluetoothsdk.transport.GlassesTransport
import com.mentra.bluetoothsdk.utils.ControllerTypes
import com.mentra.bluetoothsdk.utils.PhoneAudioMonitor
import java.util.Collections
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.delay
import kotlinx.coroutines.selects.select
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withTimeoutOrNull

class MentraBluetoothSdk private constructor(
    context: Context,
    private val config: MentraBluetoothSdkConfig,
    listener: MentraBluetoothSdkListener,
) : AutoCloseable {
    private val appContext = context.applicationContext
    private val mainHandler = Handler(Looper.getMainLooper())
    private val deviceManager: DeviceManager
    private val listeners =
        Collections.synchronizedSet(mutableSetOf<MentraBluetoothSdkListener>())
    private val analytics = BluetoothSdkAnalytics(appContext, config.analytics)
    private val updateCheck =
        BluetoothSdkUpdateCheck(appContext, config.analytics.surface) { banner, result ->
            Log.w(UPDATE_LOG_TAG, banner)
            dispatchToListeners {
                it.onRawEvent(
                    "sdk_update_notice",
                    buildMap {
                        put("message", banner)
                        put("status", result.status)
                        put("installedVersion", BuildConfig.SDK_VERSION)
                        result.latestVersion?.let { latest -> put("latestVersion", latest) }
                    },
                )
            }
        }
    private val discoveredDeviceNames = mutableSetOf<String>()
    private val bridgeEventSinkId: String
    private val photoCaptures = ConcurrentHashMap<String, PhotoCapture>()
    private val resumeCaptures = { photoCaptures.values.forEach { it.resume() } }
    private val storeListenerId: String
    private val activityLifecycleCallbacks =
        object : Application.ActivityLifecycleCallbacks {
            override fun onActivityResumed(activity: Activity) {
                // Match the Mentra App's OnActivityEntersForeground hook. This runs after
                // runtime permission dialogs in native host apps, allowing the service to
                // replace its temporary dataSync type with connectedDevice/microphone/location.
                deviceManager.refreshForegroundServiceTypes()
            }

            override fun onActivityCreated(activity: Activity, savedInstanceState: Bundle?) = Unit
            override fun onActivityStarted(activity: Activity) = Unit
            override fun onActivityPaused(activity: Activity) = Unit
            override fun onActivityStopped(activity: Activity) = Unit
            override fun onActivitySaveInstanceState(activity: Activity, outState: Bundle) = Unit
            override fun onActivityDestroyed(activity: Activity) = Unit
        }
    private var activityLifecycleCallbacksRegistered = false
    private var suppressDefaultDeviceEvents = false
    private val streamSession = StreamSessionState()
    private val pendingPhotoRequests = ConcurrentHashMap<String, PendingResponse<PhotoResponseEvent>>()
    private val pendingCameraStatusRequests = ConcurrentHashMap<String, PendingResponse<CameraStatusEvent>>()
    private val pendingVideoRecordingRequests =
        ConcurrentHashMap<String, PendingVideoRecordingRequest>()
    private val pendingRgbLedRequests = ConcurrentHashMap<String, PendingResponse<RgbLedControlResponseEvent>>()
    private val pendingSettingsRequests = ConcurrentHashMap<String, PendingResponse<SettingsAckEvent>>()
    private val pendingStreamStarts = ConcurrentHashMap<String, PendingStreamStart>()
    private val streamStartSeq = AtomicLong()
    private val streamStartOrderLock = Any()
    private val oneShotLock = Any()
    private var pendingGalleryStatus: PendingResponse<GalleryStatusEvent>? = null
    private var pendingOtaQuery: PendingResponse<OtaQueryResult>? = null
    private var pendingOtaStart: PendingResponse<OtaStartAckEvent>? = null
    private var pendingStreamStop: PendingStreamStop? = null
    private var pendingWifiScan: PendingWifiScan? = null
    private var pendingSavedWifiNetworks: PendingSavedWifiNetworks? = null
    private var pendingWifiStatus: PendingWifiStatusRequest? = null
    private var pendingWifiForget: PendingWifiForgetRequest? = null
    private var pendingHotspotStatus: PendingHotspotStatusRequest? = null
    private val hotspotMutex = Mutex()
    private var pendingVersionInfo: PendingVersionInfoRequest? = null
    @Volatile private var pendingUnwornPowerOffTimeout: PendingResponse<Map<String, Any>>? = null
    @Volatile private var pendingUnwornPowerOffTimeoutMs = 0
    private val unwornPowerOffTimeoutMutex = Mutex()
    private val micPickupModeMutex = Mutex()
    // The last wear status and settings told to listeners, to tell them only of changes.
    private var lastWearStatus: WearStatus? = null
    private var lastWearSettings: WearSettings? = null
    private val wearDispatchLock = Any()
    private val besCrashReports = BesCrashReportWaiters()
    private val wifiSessionCapabilities = WifiSessionCapabilities()
    @Volatile private var configuredOtaVersionUrl: String? = null

    init {
        listeners.add(listener)
        Bridge.initialize(appContext)
        deviceManager = DeviceManager.getInstance()
        (appContext as? Application)?.let { application ->
            application.registerActivityLifecycleCallbacks(activityLifecycleCallbacks)
            activityLifecycleCallbacksRegistered = true
        }
        deviceManager.asgSessionListeners += resumeCaptures
        bridgeEventSinkId = Bridge.addEventSink { eventName, data -> dispatchBridgeEvent(eventName, data) }
        // DeviceManager/MentraLive outlive Expo module remounts. glasses_ready already
        // ran on this BLE session; replay it so startStream does not claim old firmware.
        deviceManager.sgc?.replayStreamControlReady()
        // Baseline the analytics connection state before subscribing to the store:
        // store updates invoke listeners synchronously on the updating thread, so a
        // connected status observed before the baseline would be reported as a fresh
        // bluetooth_sdk_glasses_connected transition.
        analytics.initializeGlassesStatus(getRawGlassesStatus())
        lastWearStatus = WearStore.status()
        lastWearSettings = WearStore.settings()
        storeListenerId = DeviceStore.store.addListener { category, changes -> dispatchStoreUpdate(category, changes) }
        analytics.captureStarted()
        updateCheck.start()
    }

    companion object {
        private val DEFAULT_DEVICE_KEYS = setOf("default_wearable", "device_name", "device_address", "project_name")
        private val SCAN_STATE_KEYS = setOf("searching", "searchingController", "searchResults")
        private const val DEFAULT_SCAN_TIMEOUT_MS = 15_000L
        private const val DEFAULT_REQUEST_TIMEOUT_MS = 15_000L
        // A request's timeout runs from when it leaves the BLE send queue; this bounds the wait
        // for a queue that never drains.
        private const val SEND_STALL_GUARD_MS = 30_000L
        // The transport settles every delivery: ACK, no ACK after its retries, or disconnect.
        // This only bounds the wait for a send queue that never drains.
        private const val DELIVERY_STALL_GUARD_MS = 40_000L
        // The service app answers glasses_ready's request_version within a second or two.
        private const val CAPABILITIES_WAIT_MS = 10_000L
        private const val UPDATE_LOG_TAG = "MentraBluetoothSDK"
        private val MIC_STATE_KEYS = setOf("currentMic", "should_send_transcript", "local_stt_fallback_active")
        // Mirrors AsgConstants: one active + one coalesced pending FOV update, plus BLE margin.
        // Keep in sync with ios/Source/MentraBluetoothSDK.swift and the ASG readiness budget.
        private const val CAMERA_FOV_READY_TIMEOUT_MS = 20_000L
        private const val CAMERA_FOV_DELIVERY_MARGIN_MS = 5_000L
        private const val CAMERA_FOV_REQUEST_TIMEOUT_MS =
            2 * CAMERA_FOV_READY_TIMEOUT_MS + CAMERA_FOV_DELIVERY_MARGIN_MS
        // A photo response is terminal only after capture, encoding, transport, and upload.
        // Max-quality BLE fallback can legitimately exceed the generic command deadline.
        private const val PHOTO_REQUEST_TIMEOUT_MS = 30_000L
        private const val WIFI_SCAN_TIMEOUT_MS = 20_000L
        private const val VIDEO_UPLOAD_STOP_TIMEOUT_MS = 10 * 60 * 1000L
        private const val STREAM_START_TIMEOUT_MS = 30_000L
        private const val STREAM_STOP_TIMEOUT_MS = 15_000L
        private const val BES_CRASH_REPORTED_TIMEOUT_MS = 10_000L
        private const val OTA_BES_VERSION_WAIT_MS = 5_000L
        private const val OTA_MTK_VERSION_WAIT_MS = 2_000L
        private const val OTA_VERSION_POLL_MS = 100L

        // Stream states the glasses only reach after start_stream has run past
        // stopAllServices() — the point where every older start is actually
        // preempted. ERROR and STOPPED are deliberately absent: an ERROR can be
        // a command-level preflight rejection emitted before stopAllServices,
        // and a STOPPED is a stop ack; neither proves older starts were killed.
        private val PREEMPTION_PROVEN_STATES = setOf(
            StreamState.INITIALIZING,
            StreamState.RECONNECTING,
            StreamState.RECONNECTED,
            StreamState.STREAMING,
        )

        @JvmStatic
        fun create(
            context: Context,
            listener: MentraBluetoothSdkListener,
        ): MentraBluetoothSdk = create(context, MentraBluetoothSdkConfig(), listener)

        @JvmStatic
        fun create(
            context: Context,
            config: MentraBluetoothSdkConfig,
            listener: MentraBluetoothSdkListener,
        ): MentraBluetoothSdk = MentraBluetoothSdk(context, config, listener)
    }

    // seq records send order (assigned and handed to the BLE queue under
    // streamStartOrderLock) so that an id-carrying status for a newer start can
    // identify which older in-flight starts it preempted.
    private data class PendingStreamStart(
        val seq: Long,
        val pending: PendingResponse<StreamStatusEvent>,
        // Set when an id-carrying error arrives: a fatal publisher error never
        // reaches the reconnect machinery and winds down with a streamId-less
        // stopped, so the stash both attributes that stopped to this start and
        // preserves the real error details for the rejection.
        var lastError: StreamStatusEvent? = null,
    )

    private data class PendingStreamStop(
        val streamId: String?,
        // The stop's slot in the shared streamStartSeq order (drawn inside
        // streamStartOrderLock at send time): every pending start with a
        // lower seq reached the glasses' FIFO before this stop.
        val seq: Long,
        val pending: PendingResponse<StreamStatusEvent>,
    )

    private data class PendingVideoRecordingRequest(
        val expectedStatus: String,
        val pending: PendingResponse<VideoRecordingStatusEvent>,
        val waitForUpload: Boolean = false,
        var stoppedEvent: VideoRecordingStatusEvent? = null,
        var uploadSucceeded: Boolean = false,
    )

    private class PendingVersionInfoRequest(
        val pending: PendingResponse<VersionInfoResult>,
        val requestId: String,
    ) {
        var accumulator = VersionInfoResponseAccumulator(requestId)
    }

    private data class PendingWifiScan(
        val pending: PendingResponse<List<WifiScanResult>>,
        val scanId: String,
        var latestResults: List<WifiScanResult> = emptyList(),
        var waiters: Int = 0,
        // Chunks accumulated from scanId-echoing glasses, deduplicated by SSID;
        // resolved only when the glasses flag the scan complete.
        val accumulated: MutableList<WifiScanResult> = mutableListOf(),
    )

    private data class PendingWifiStatusRequest(
        val ssid: String,
        val pending: PendingResponse<WifiStatusEvent>,
    )

    private data class PendingWifiForgetRequest(
        val ssid: String,
        val requestId: String,
        var sid: String,
        val epoch: Long,
        val pending: PendingResponse<WifiForgetResult>,
        var mode: WifiRequestMode,
        var commandSent: Boolean = false,
    )

    private data class PendingSavedWifiNetworks(
        val requestId: String,
        var sid: String,
        val epoch: Long,
        val pending: PendingResponse<SavedWifiNetworksResult>,
        var mode: WifiRequestMode,
        var commandSent: Boolean = false,
    )

    private data class PendingHotspotStatusRequest(
        val enabled: Boolean,
        val pending: PendingResponse<HotspotStatusEvent>,
    )

    // Suspends instead of parking a thread (OS-1714): the old CountDownLatch
    // version blocked its caller for the whole glasses round-trip. Expo runs
    // every plain AsyncFunction of every module on ONE shared thread
    // (expo.modules.AsyncFunctionQueue), so a blocked await here froze all
    // miniapp event delivery (Crust.mentraJsDispatchToJs) until the glasses
    // responded. resolve()/reject() stay callable from any thread.
    private inner class PendingResponse<T>(
        private val operation: String,
        // The operation without per-request ids, so timeouts group in analytics.
        private val telemetryOperation: String = operation,
    ) {
        private val deferred = CompletableDeferred<T>()

        // When the request was last asked anew; every waiter's timeout runs from then.
        @Volatile private var restartedAtMs = Long.MIN_VALUE

        fun resolve(value: T) {
            deferred.complete(value)
        }

        fun reject(error: Throwable) {
            deferred.completeExceptionally(error)
        }

        /** Give every waiter its whole timeout again from now, for a request asked anew. */
        fun restartTimeout() {
            restartedAtMs = monotonicMs()
        }

        // Monotonic, so a clock change during a request can't move its deadline.
        private fun monotonicMs() = System.nanoTime() / 1_000_000

        /**
         * Waits for the glasses' reply. The timeout runs from when the request has left the BLE
         * send queue, not from now: right after connect a request can wait seconds behind other
         * paced writes. If the queue never drains, [SEND_STALL_GUARD_MS] more ends the wait.
         */
        suspend fun await(timeoutMs: Long = DEFAULT_REQUEST_TIMEOUT_MS): T {
            val calledAtMs = monotonicMs()
            val sentAtMs = CompletableDeferred<Long>()
            val sgc = deviceManager.sgc
            if (sgc == null) sentAtMs.complete(calledAtMs)
            else sgc.afterQueuedWritesSent { sentAtMs.complete(monotonicMs()) }
            while (true) {
                val sent = sentAtMs.isCompleted
                val deadlineMs =
                    if (sent) maxOf(sentAtMs.await(), restartedAtMs) + timeoutMs
                    else calledAtMs + timeoutMs + SEND_STALL_GUARD_MS
                val remainingMs = deadlineMs - monotonicMs()
                if (remainingMs <= 0) break
                // All response types are non-null, so a null means the deadline elapsed or the
                // request just left the queue; the loop then recomputes the deadline. A rejected
                // deferred rethrows its error from await() and propagates out unchanged.
                withTimeoutOrNull(remainingMs) {
                    select<T?> {
                        deferred.onAwait { it }
                        if (!sent) sentAtMs.onAwait { null }
                    }
                }?.let { return it }
            }
            analytics.recordUsage { requestTimedOut(telemetryOperation) }
            throw BluetoothSdkException(
                "request_timeout",
                "$operation timed out waiting for glasses response.",
            )
        }

    }

    /**
     * The glasses' gallery: list the captures on the glasses, fetch their files over the glasses
     * transport, and acknowledge them so the glasses move them to their trash. See [GlassesGallery].
     */
    val gallery: GlassesGallery by lazy { GlassesGallery(GlassesTransport.shared) }

    /**
     * The phone's Wi-Fi link to the glasses: hold it for photos, files and updates that need more
     * than Bluetooth carries, and make requests to the glasses over it. See [GlassesWifi].
     */
    val glassesWifi: GlassesWifi
        get() = glassesWifiInstance.value
    private val glassesWifiInstance = lazy { GlassesWifi(appContext, this) }

    fun addListener(listener: MentraBluetoothSdkListener) {
        listeners.add(listener)
    }

    fun removeListener(listener: MentraBluetoothSdkListener) {
        listeners.remove(listener)
    }

    fun getState(): MentraBluetoothState =
        MentraBluetoothState.from(getRawGlassesStatus(), getRawBluetoothStatus())

    fun getGlasses(): GlassesRuntimeState =
        getState().glasses

    fun getSdkState(): PhoneSdkRuntimeState =
        getState().sdk

    fun getScanState(): BluetoothScanState =
        getState().scan

    internal fun getRawGlassesStatus(): GlassesStatus =
        GlassesStatus.fromMap(DeviceStore.store.getCategory("glasses"))

    internal fun getRawBluetoothStatus(): BluetoothStatus =
        BluetoothStatus.fromMap(DeviceStore.store.getCategory(ObservableStore.BLUETOOTH_CATEGORY))

    fun getDefaultDevice(): Device? = currentDefaultDevice()

    private fun requireGlassesConnected(operation: String) {
        if (!getRawGlassesStatus().connected) {
            throw BluetoothSdkException(
                "glasses_not_connected",
                "Cannot $operation because glasses are not connected.",
            )
        }
    }

    fun setDefaultDevice(device: Device?) {
        if (device == null) {
            clearDefaultDevice()
            return
        }
        suppressDefaultDeviceEvents = true
        try {
            DeviceStore.apply(ObservableStore.BLUETOOTH_CATEGORY, "default_wearable", device.productName)
            DeviceStore.apply(ObservableStore.BLUETOOTH_CATEGORY, "device_name", device.name)
            DeviceStore.apply(ObservableStore.BLUETOOTH_CATEGORY, "device_address", device.address ?: "")
            DeviceStore.apply(ObservableStore.BLUETOOTH_CATEGORY, "project_name", device.projectName ?: "")
            DeviceStore.apply(ObservableStore.BLUETOOTH_CATEGORY, "pending_device_name", "")
            DeviceStore.apply(ObservableStore.BLUETOOTH_CATEGORY, "pending_device_address", "")
            DeviceStore.apply(ObservableStore.BLUETOOTH_CATEGORY, "pending_device_secure_pairing_capable", "")
        } finally {
            suppressDefaultDeviceEvents = false
        }
        dispatchDefaultDeviceChanged()
    }

    private fun clearDefaultDevice() {
        suppressDefaultDeviceEvents = true
        try {
            DeviceStore.apply(ObservableStore.BLUETOOTH_CATEGORY, "default_wearable", "")
            DeviceStore.apply(ObservableStore.BLUETOOTH_CATEGORY, "device_name", "")
            DeviceStore.apply(ObservableStore.BLUETOOTH_CATEGORY, "device_address", "")
            DeviceStore.apply(ObservableStore.BLUETOOTH_CATEGORY, "project_name", "")
            DeviceStore.apply(ObservableStore.BLUETOOTH_CATEGORY, "pending_device_name", "")
            DeviceStore.apply(ObservableStore.BLUETOOTH_CATEGORY, "pending_device_address", "")
            DeviceStore.apply(ObservableStore.BLUETOOTH_CATEGORY, "pending_device_secure_pairing_capable", "")
        } finally {
            suppressDefaultDeviceEvents = false
        }
        dispatchDefaultDeviceChanged()
    }

    fun startScan(model: DeviceModel) {
        startScan(model.deviceType)
    }

    /**
     * [productModel] is the product the person picked, including Mentra Live 2. The Bluetooth
     * implementation is still Mentra Live; collapsing the string here would store Live 1.
     */
    fun startScan(productModel: String) {
        if (productModel == com.mentra.bluetoothsdk.utils.DeviceTypes.UNSUPPORTED) {
            Bridge.log("SDK: not scanning for an unsupported Mentra product")
            return
        }
        val model = DeviceModel.fromDeviceType(productModel)
        if (model != DeviceModel.SIMULATED && !deviceManager.isSimulatedTarget(productModel)) {
            requireBluetoothReady("scan for glasses")
        }
        if (deviceManager.allowsUpdateCheck(model.deviceType)) updateCheck.start()
        discoveredDeviceNames.clear()
        DeviceStore.apply(ObservableStore.BLUETOOTH_CATEGORY, "searching", true)
        deviceManager.findCompatibleDevices(productModel)
    }

    fun stopScan() {
        stopScan(ScanStopReason.CANCELLED)
    }

    private fun stopScan(reason: ScanStopReason) {
        deviceManager.stopScan()
        DeviceStore.apply(ObservableStore.BLUETOOTH_CATEGORY, "searching", false)
        dispatchToListeners { it.onScanStopped(reason) }
    }

    fun scan(
        model: DeviceModel,
        onResults: (List<Device>) -> Unit,
    ): ScanSession = scan(model, DEFAULT_SCAN_TIMEOUT_MS, onResults)

    fun scan(
        model: DeviceModel,
        timeoutMs: Long,
        onResults: (List<Device>) -> Unit,
    ): ScanSession =
        scan(
            model = model,
            callback =
                object : MentraBluetoothScanCallback() {
                    override fun onResults(devices: List<Device>) {
                        onResults(devices)
                    }
                },
            timeoutMs = timeoutMs,
        )

    /**
     * Scans for glasses of [model], reporting through [callback].
     *
     * A completed or cancelled scan ends with [ScanCallback.onComplete].
     * [ScanCallback.onError] remains reserved for failure to start scanning.
     * Callbacks implementing [ScanDiagnosticCallback] may receive a best-effort
     * hint before an empty completed scan. Android reports phone-wide connection
     * state, so this hint cannot identify an owning app or prove why scanning
     * found no devices. React Native's separate scan implementation is unaffected.
     */
    @JvmOverloads
    fun scan(
        model: DeviceModel,
        callback: ScanCallback,
        timeoutMs: Long = DEFAULT_SCAN_TIMEOUT_MS,
    ): ScanSession {
        val normalizedTimeoutMs = if (timeoutMs > 0) timeoutMs else DEFAULT_SCAN_TIMEOUT_MS
        val latestResults = mutableListOf<Device>()
        lateinit var timeoutRunnable: Runnable
        lateinit var session: ScanSession
        val finished = AtomicBoolean(false)

        fun emitResults(devices: List<Device>) {
            latestResults.clear()
            latestResults.addAll(devices)
            callback.onResults(latestResults.toList())
        }

        val scanListener =
            object : MentraBluetoothSdkCallback() {
                override fun onScanChanged(scan: BluetoothScanState) {
                    emitResults(scan.devices.filter { it.model == model })
                }
            }

        fun finish(reason: ScanStopReason) {
            if (!finished.compareAndSet(false, true)) return
            removeListener(scanListener)
            mainHandler.removeCallbacks(timeoutRunnable)
            session.markStopped()
            stopScan(reason)
            callback.completeScan(reason, latestResults.toList()) {
                connectedDeviceScanDiagnostic(model)
            }
        }

        timeoutRunnable = Runnable { finish(ScanStopReason.COMPLETED) }
        session = ScanSession { finish(ScanStopReason.CANCELLED) }
        addListener(scanListener)

        try {
            emitResults(emptyList())
            startScan(model)
            emitResults(
                    getRawBluetoothStatus().searchResults.filter {
                        it.model == model ||
                                (it.model == DeviceModel.UNSUPPORTED && model == DeviceModel.MENTRA_LIVE)
                    }
            )
            mainHandler.postDelayed(timeoutRunnable, normalizedTimeoutMs)
            return session
        } catch (error: Throwable) {
            removeListener(scanListener)
            mainHandler.removeCallbacks(timeoutRunnable)
            session.markStopped()
            callback.onError(error.toBluetoothError("scan_failed"))
            throw error
        }
    }

    @JvmOverloads
    fun connect(device: Device, options: ConnectOptions = ConnectOptions()) {
        if (device.model == DeviceModel.UNSUPPORTED) {
            throw BluetoothSdkException(
                    "unsupported_mentra_product",
                    "This Mentra product needs a newer app.",
            )
        }
        if (device.model != DeviceModel.SIMULATED && !deviceManager.isSimulatedTarget(device.model.deviceType, device.name)) {
            requireBluetoothReady("connect to glasses")
        }
        if (deviceManager.allowsUpdateCheck(device.model.deviceType, device.name)) updateCheck.start()
        val isController = ControllerTypes.ALL.contains(device.model.deviceType)
        if (options.cancelExistingConnectionAttempt) {
            if (isController) {
                deviceManager.disconnectController()
            } else {
                cancelConnectionAttempt()
            }
        }
        if (!isController) {
            if (options.saveAsDefault) {
                setDefaultDevice(device)
            } else {
                // Pairing uses saveAsDefault=false so default identity stays on the
                // previous owner until handleDeviceReady. Stash the GATT target separately
                // so MentraLive can connect by MAC without promoting getDefaultDevice().
                DeviceStore.apply(
                        ObservableStore.BLUETOOTH_CATEGORY,
                        "pending_device_name",
                        device.name,
                )
                DeviceStore.apply(
                        ObservableStore.BLUETOOTH_CATEGORY,
                        "pending_device_address",
                        device.address ?: "",
                )
                DeviceStore.apply(
                        ObservableStore.BLUETOOTH_CATEGORY,
                        "pending_device_secure_pairing_capable",
                        device.securePairingCapable ?: "",
                )
            }
        }
        DeviceStore.apply(ObservableStore.BLUETOOTH_CATEGORY, "pending_wearable", device.productName)
        deviceManager.connectByName(device.name)
    }

    @JvmOverloads
    fun connectDefault(options: ConnectOptions = ConnectOptions()) {
        val defaultDevice =
            currentDefaultDevice()
                ?: throw BluetoothSdkException(
                    "default_device_missing",
                    "Set a default glasses device before calling connectDefault.",
                )
        if (defaultDevice.model != DeviceModel.SIMULATED && !deviceManager.hasSimulatedDefault()) {
            requireBluetoothReady("connect to glasses")
        }
        if (deviceManager.allowsUpdateCheck(defaultDevice.model.deviceType, defaultDevice.name)) updateCheck.start()
        if (options.cancelExistingConnectionAttempt) {
            cancelConnectionAttempt()
        }
        deviceManager.connectDefault()
    }

    fun cancelConnectionAttempt() {
        analytics.noteDisconnectRequested(BluetoothSdkAnalyticsTracker.DISCONNECT_CANCEL)
        DeviceStore.apply(ObservableStore.BLUETOOTH_CATEGORY, "pending_device_name", "")
        DeviceStore.apply(ObservableStore.BLUETOOTH_CATEGORY, "pending_device_address", "")
        DeviceStore.apply(ObservableStore.BLUETOOTH_CATEGORY, "pending_device_secure_pairing_capable", "")
        deviceManager.disconnect()
    }

    /** Connect the built-in simulated glasses and return a scriptable handle for native app tests. */
    fun connectSimulated(): SimulatedGlasses = connectSimulated(SimulatedDeviceProfiles.default())

    /**
     * Connect a built-in simulated model, such as [DeviceModel.NIMO] or
     * [DeviceModel.SIMULATED]. Both run under the simulated device type, so
     * real device state (scan exemptions, saved default device) is untouched.
     */
    fun connectSimulated(model: DeviceModel): SimulatedGlasses =
        when (model) {
            DeviceModel.NIMO -> connectSimulated(SimulatedDeviceProfiles.nimo())
            DeviceModel.SIMULATED -> connectSimulated()
            else ->
                throw BluetoothSdkException(
                    "unsupported_simulated_model",
                    "Only NIMO and SIMULATED have built-in simulated profiles.",
                )
        }

    /** Connect the built-in simulated glasses using a custom capability profile. */
    fun connectSimulated(profile: SimulatedDeviceProfile): SimulatedGlasses {
        if (profile.behavior.offline || !profile.behavior.updateCheckEnabled) {
            updateCheck.stop()
        } else {
            updateCheck.start()
        }
        deviceManager.connectSimulated(profile)
        val simulated = deviceManager.sgc as? Simulated
            ?: throw BluetoothSdkException(
                "simulated_not_available",
                "Simulated glasses failed to initialize.",
            )
        return simulated.snapshot()
    }

    fun disconnect() {
        analytics.noteDisconnectRequested(BluetoothSdkAnalyticsTracker.DISCONNECT_USER)
        DeviceStore.apply(ObservableStore.BLUETOOTH_CATEGORY, "pending_device_name", "")
        DeviceStore.apply(ObservableStore.BLUETOOTH_CATEGORY, "pending_device_address", "")
        DeviceStore.apply(ObservableStore.BLUETOOTH_CATEGORY, "pending_device_secure_pairing_capable", "")
        deviceManager.disconnect()
    }

    fun forget() {
        analytics.noteDisconnectRequested(BluetoothSdkAnalyticsTracker.DISCONNECT_FORGET)
        deviceManager.forget()
    }

    /** Unpair the glasses: disconnect, forget the default device and, on Mentra Live, remove the phone's Bluetooth bond. */
    suspend fun unpair(removeBond: Boolean = false) {
        analytics.noteDisconnectRequested(BluetoothSdkAnalyticsTracker.DISCONNECT_FORGET)
        deviceManager.unpair(removeBond)
    }

    @JvmOverloads
    fun displayText(text: String, x: Int = 0, y: Int = 0, size: Int = 24) {
        displayText(DisplayTextRequest(text = text, x = x, y = y, size = size))
    }

    fun displayText(request: DisplayTextRequest) {
        deviceManager.displayText(request.toMap())
    }

    internal fun displayEvent(request: DisplayEventRequest) {
        deviceManager.displayEvent(request.toMap())
    }

    /** Configure native notification presentation on a supported connected driver. */
    fun configureNativeNotifications(config: NativeNotificationConfig) {
        val driver = deviceManager.sgc ?: throw IllegalStateException("Glasses are not connected")
        driver.configureNativeNotifications(config)
    }

    fun getNativeNotificationStatus(): NativeNotificationStatus =
        deviceManager.sgc?.getNativeNotificationStatus() ?: NativeNotificationStatus()

    fun clearDisplay() {
        deviceManager.clearDisplay()
    }

    /** Sets session-only content shown below the standard dashboard status header. */
    fun setDashboardContent(content: String) {
        deviceManager.setDashboardContent(content)
    }

    fun showDashboard() {
        deviceManager.showDashboard()
    }

    internal fun setBrightness(level: Int, autoMode: Boolean? = null) {
        autoMode?.let { DeviceStore.apply(ObservableStore.BLUETOOTH_CATEGORY, "auto_brightness", it) }
        DeviceStore.apply(ObservableStore.BLUETOOTH_CATEGORY, "brightness", level)
    }

    internal fun setAutoBrightness(enabled: Boolean) {
        DeviceStore.apply(ObservableStore.BLUETOOTH_CATEGORY, "auto_brightness", enabled)
    }

    fun setDashboardPosition(height: Int, depth: Int) {
        DeviceStore.apply(ObservableStore.BLUETOOTH_CATEGORY, "dashboard_height", height)
        DeviceStore.apply(ObservableStore.BLUETOOTH_CATEGORY, "dashboard_depth", depth)
    }

    fun setDashboardPosition(request: DashboardPositionRequest) {
        setDashboardPosition(height = request.height, depth = request.depth)
    }

    internal fun setDashboardMenu(items: List<DashboardMenuItem>) {
        DeviceStore.apply(
            ObservableStore.BLUETOOTH_CATEGORY,
            "menu_apps",
            items.map { it.toMap() },
        )
    }

    internal fun setCalendarEvents(events: List<CalendarEvent>) {
        DeviceStore.apply(
            ObservableStore.BLUETOOTH_CATEGORY,
            "calendar_events",
            events.map { it.toMap() },
        )
    }

    fun setHeadUpAngle(angleDegrees: Int) {
        DeviceStore.apply(ObservableStore.BLUETOOTH_CATEGORY, "head_up_angle", angleDegrees)
    }

    fun setScreenDisabled(disabled: Boolean) {
        DeviceStore.apply(ObservableStore.BLUETOOTH_CATEGORY, "screen_disabled", disabled)
    }

    /**
     * Enable or disable persistent, unauthenticated HTTP gallery access on the glasses' Wi-Fi.
     * Defaults off and survives glasses restarts. Only enable on a trusted network.
     * The ack reports saved enabled state and current listening/url separately.
     *
     * Undocumented on purpose: kept only for the factory clients that already pull their photos
     * over the site Wi-Fi. Use [gallery] instead.
     */
    suspend fun setGalleryServerEnabled(enabled: Boolean): SettingsAckEvent =
        performSettingsCommand(
            setting = "gallery_server",
            updateStore = {},
            send = { requestId -> deviceManager.sendGalleryServerEnabled(requestId, enabled) },
        )

    /** Disable a stock action while retaining touch events. Reset by BES on BLE disconnect. */
    suspend fun setTouchGestureDefaultBehaviorEnabled(gesture: TouchGesture, enabled: Boolean): SettingsAckEvent =
        performSettingsCommand(
            setting = "touch_gesture_default",
            updateStore = {},
            send = { requestId -> deviceManager.sendTouchGestureDefaultBehaviorEnabled(requestId, gesture, enabled) },
        )

    suspend fun setGalleryModeEnabled(enabled: Boolean): SettingsAckEvent =
        performSettingsCommand(
            setting = "gallery_mode",
            updateStore = { _ -> DeviceStore.set(ObservableStore.BLUETOOTH_CATEGORY, "gallery_mode", enabled) },
            send = { requestId -> deviceManager.sendGalleryMode(requestId, enabled) },
        )

    private suspend fun performSettingsCommand(
        setting: String,
        updateStore: (SettingsAckEvent) -> Unit,
        send: (String) -> Unit,
    ): SettingsAckEvent {
        val requestId = "settings-$setting-${UUID.randomUUID()}"
        val pending = PendingResponse<SettingsAckEvent>("set $setting")
        pendingSettingsRequests[requestId] = pending
        try {
            send(requestId)
            val timeoutMs = if (setting == "camera_fov" || setting == "camera_fov_override") {
                CAMERA_FOV_REQUEST_TIMEOUT_MS
            } else {
                DEFAULT_REQUEST_TIMEOUT_MS
            }
            val ack = pending.await(timeoutMs)
            updateStore(ack)
            return ack
        } finally {
            pendingSettingsRequests.remove(requestId, pending)
        }
    }

    fun setVoiceActivityDetectionEnabled(enabled: Boolean) {
        DeviceStore.apply(ObservableStore.BLUETOOTH_CATEGORY, "voice_activity_detection_enabled", enabled)
    }

    /**
     * Mentra Live 2 only. How sure Voice Activity Detection must be that someone is speaking before
     * the glasses send audio. It matters only while [setVoiceActivityDetectionEnabled] is on.
     * [VoiceActivityDetectionStrictness.MEDIUM] by default; the SDK resends its value on every
     * connection and forgets it when the app restarts. Returns once queued, without waiting for the
     * glasses to confirm.
     *
     * Throws [BluetoothSdkException] `unsupported` when other glasses are connected. With none
     * connected the value waits for the next connection, and glasses without the setting ignore it.
     */
    fun setVoiceActivityDetectionStrictness(strictness: VoiceActivityDetectionStrictness) {
        val sgc = deviceManager.sgc
        if (sgc != null && getRawGlassesStatus().connected && !sgc.voiceActivityDetectionStrictnessSupported) {
            throw BluetoothSdkException(
                "unsupported",
                "The connected glasses don't have a Voice Activity Detection strictness.",
            )
        }
        DeviceStore.apply(
            ObservableStore.BLUETOOTH_CATEGORY,
            "voice_activity_detection_strictness",
            strictness.value,
        )
    }

    /**
     * Mentra Live 2 with firmware that has the modes. What the microphones pick up: the wearer's
     * voice ([MicPickupMode.VOICE_ISOLATION], the glasses' default) or everything around them
     * ([MicPickupMode.EVERYWHERE], the three microphones added together). Returns the mode the
     * glasses confirm. Once confirmed, the SDK resends it on every connection and forgets it when
     * the app restarts.
     *
     * Throws [BluetoothSdkException] `unsupported` when the connected glasses or their firmware
     * don't have the modes (or none are connected), `request_timeout` without a reply.
     */
    suspend fun setMicPickupMode(mode: MicPickupMode): MicPickupMode {
        val sgc = deviceManager.sgc
        if (sgc == null || !getRawGlassesStatus().connected) {
            throw BluetoothSdkException("unsupported", "No glasses are connected to set the mic pickup mode on.")
        }
        return micPickupModeMutex.withLock {
            val pending = PendingResponse<MicPickupMode>("set the mic pickup mode")
            sgc.sendMicPickupMode(mode.value) { confirmed, code ->
                if (confirmed == mode.value) {
                    pending.resolve(mode)
                } else {
                    pending.reject(
                        BluetoothSdkException(
                            if (code == "timeout") "request_timeout" else code ?: "failed",
                            "The glasses didn't set the mic pickup mode to ${mode.value} (${code ?: "they kept $confirmed"}).",
                        ),
                    )
                }
            }
            pending.await().also {
                DeviceStore.set(ObservableStore.BLUETOOTH_CATEGORY, "mic_pickup_mode", it.value)
            }
        }
    }

    fun setLoudnessGateEnabled(enabled: Boolean) {
        DeviceStore.apply(ObservableStore.BLUETOOTH_CATEGORY, "loudness_gate_enabled", enabled)
    }

    /**
     * Mentra Live only. Wear detection: a sound on put-on, no taps or swipes while unworn, media
     * paused on removal and resumed on put-on, calls moved to the phone. On by default; the SDK
     * resends its value on every connection and forgets it when the app restarts.
     */
    fun setWearDetectionEnabled(enabled: Boolean) {
        DeviceStore.apply(ObservableStore.BLUETOOTH_CATEGORY, "wear_detection_enabled", enabled)
    }

    /**
     * Mentra Live only. Power the glasses off once they've been unworn for the unworn power-off
     * timeout (20 minutes unless [setUnwornPowerOffTimeout] changed it). Off by default; the SDK
     * resends its value on every connection and forgets it when the app restarts.
     */
    fun setUnwornPowerOffEnabled(enabled: Boolean) {
        DeviceStore.apply(ObservableStore.BLUETOOTH_CATEGORY, "unworn_power_off_enabled", enabled)
    }

    /** Whether the glasses are worn, and when that last changed. */
    fun getWearStatus(): WearStatus = WearStore.status()

    /** The wear settings the SDK holds, the timeout the glasses reported, and what they support. */
    fun getWearSettings(): WearSettings = WearStore.settings()

    /**
     * Mentra Live and Mentra Live 2 with newer firmware ([WearSupport.unwornPowerOffTimeout]). How
     * long the glasses stay on unworn before the unworn power-off, in milliseconds, from one minute
     * (60_000) to one day (86_400_000). The glasses keep it, through reboots and other phones: it is
     * sent once and not again on connect. Returns the value the glasses confirm.
     *
     * Throws [BluetoothSdkException] `out_of_range` outside that range or when the glasses refuse
     * the value, `unsupported` when the connected glasses can't take it, `request_timeout` without a
     * reply.
     */
    suspend fun setUnwornPowerOffTimeout(ms: Int): Int {
        if (ms < WearStore.TIMEOUT_MIN_MS || ms > WearStore.TIMEOUT_MAX_MS) {
            throw BluetoothSdkException(
                "out_of_range",
                "The unworn power-off timeout must be ${WearStore.TIMEOUT_MIN_MS}..${WearStore.TIMEOUT_MAX_MS} ms, not $ms.",
            )
        }
        val sgc = deviceManager.sgc
        if (sgc == null || !getRawGlassesStatus().connected || !sgc.unwornPowerOffTimeoutSupported) {
            throw BluetoothSdkException(
                "unsupported",
                "The connected glasses can't set the unworn power-off timeout (none connected, or older firmware).",
            )
        }
        return unwornPowerOffTimeoutMutex.withLock {
            val pending = PendingResponse<Map<String, Any>>("set the unworn power-off timeout")
            pendingUnwornPowerOffTimeoutMs = ms
            pendingUnwornPowerOffTimeout = pending
            try {
                sgc.sendUnwornPowerOffTimeout(ms)
                val reply = pending.await()
                val confirmed = (reply["ms"] as? Number)?.toInt() ?: 0
                val code = reply["code"] as? String
                if (code != null) {
                    // No value came back: an older Mentra Live 2 BES that doesn't know the type,
                    // or no answer.
                    throw BluetoothSdkException(
                        if (code == "unknown_type") "unsupported" else code,
                        "The glasses didn't set the unworn power-off timeout ($code).",
                    )
                }
                if (reply["ok"] != true) {
                    throw BluetoothSdkException(
                        "out_of_range",
                        "The glasses refused an unworn power-off timeout of $ms ms; they keep $confirmed ms.",
                    )
                }
                confirmed
            } finally {
                if (pendingUnwornPowerOffTimeout === pending) pendingUnwornPowerOffTimeout = null
            }
        }
    }

    @Deprecated(
        message =
            "Sticky action-button photo presets are deprecated. Prefer per-request " +
                "uploadPhoto(...) options (e.g. mode=TEXT for text sensor size/crop, or explicit per-shot fields). " +
                "This method still works but will be removed in a future release.",
    )
    suspend fun setPhotoCaptureDefaults(settings: PhotoCaptureDefaults): SettingsAckEvent =
        performSettingsCommand(
            setting = "button_photo",
            updateStore = { _ ->
                if (settings.resetCaptureTuning) {
                    // Clear all stored scan-tuning keys from phone cache
                    listOf(
                        "button_photo_zsl_mfnr",
                        "button_photo_mfnr",
                        "button_photo_zsl",
                        "button_photo_noise_reduction",
                        "button_photo_edge_enhancement",
                        "button_photo_isp_digital_gain",
                        "button_photo_isp_analog_gain",
                        "button_photo_ae_exposure_divisor",
                        "button_photo_iso_cap",
                        "button_photo_compress",
                        "button_photo_sound",
                    ).forEach { key ->
                        DeviceStore.store.remove(ObservableStore.BLUETOOTH_CATEGORY, key)
                    }
                }
                // Only update size if explicitly provided; omitted size = leave stored value unchanged
                settings.size?.let { DeviceStore.set(ObservableStore.BLUETOOTH_CATEGORY, "button_photo_size", it.value) }
                settings.mfnr?.let { DeviceStore.set(ObservableStore.BLUETOOTH_CATEGORY, "button_photo_mfnr", it) }
                settings.zsl?.let { DeviceStore.set(ObservableStore.BLUETOOTH_CATEGORY, "button_photo_zsl", it) }
                settings.noiseReduction?.let {
                    DeviceStore.set(ObservableStore.BLUETOOTH_CATEGORY, "button_photo_noise_reduction", it)
                }
                settings.edgeEnhancement?.let {
                    DeviceStore.set(ObservableStore.BLUETOOTH_CATEGORY, "button_photo_edge_enhancement", it)
                }
                settings.ispDigitalGain?.let {
                    DeviceStore.set(ObservableStore.BLUETOOTH_CATEGORY, "button_photo_isp_digital_gain", it)
                }
                settings.ispAnalogGain?.let {
                    DeviceStore.set(ObservableStore.BLUETOOTH_CATEGORY, "button_photo_isp_analog_gain", it)
                }
                settings.aeExposureDivisor?.let {
                    DeviceStore.set(ObservableStore.BLUETOOTH_CATEGORY, "button_photo_ae_exposure_divisor", it)
                }
                settings.isoCap?.let {
                    DeviceStore.set(ObservableStore.BLUETOOTH_CATEGORY, "button_photo_iso_cap", it)
                }
                settings.compress?.let {
                    DeviceStore.set(ObservableStore.BLUETOOTH_CATEGORY, "button_photo_compress", it.value)
                }
                settings.sound?.let {
                    DeviceStore.set(ObservableStore.BLUETOOTH_CATEGORY, "button_photo_sound", it)
                }
            },
            send = { requestId -> deviceManager.sendButtonPhotoSettings(requestId, settings) },
        )

    suspend fun setVideoRecordingDefaults(defaults: VideoRecordingDefaults): SettingsAckEvent =
        performSettingsCommand(
            setting = "button_video_recording",
            updateStore = { _ ->
                DeviceStore.set(
                    ObservableStore.BLUETOOTH_CATEGORY,
                    "button_video_settings",
                    mapOf("width" to defaults.width, "height" to defaults.height, "fps" to defaults.fps),
                )
                // Keep legacy cache keys readable for older internal callers during migration.
                DeviceStore.set(ObservableStore.BLUETOOTH_CATEGORY, "button_video_width", defaults.width)
                DeviceStore.set(ObservableStore.BLUETOOTH_CATEGORY, "button_video_height", defaults.height)
                DeviceStore.set(ObservableStore.BLUETOOTH_CATEGORY, "button_video_fps", defaults.fps)
            },
            send = { requestId ->
                deviceManager.sendButtonVideoRecordingSettings(requestId, defaults.width, defaults.height, defaults.fps)
            },
        )

    suspend fun setMaxVideoRecordingDuration(minutes: Int): SettingsAckEvent =
        performSettingsCommand(
            setting = "button_max_recording_time",
            updateStore = { _ ->
                DeviceStore.set(ObservableStore.BLUETOOTH_CATEGORY, "button_max_recording_time", minutes)
            },
            send = { requestId -> deviceManager.sendButtonMaxRecordingTime(requestId, minutes) },
        )

    suspend fun setCameraFov(fov: CameraFov): CameraFovResult {
        val ack = performSettingsCommand(
            setting = "camera_fov",
            updateStore = { _ -> },
            send = { requestId -> deviceManager.sendCameraFovSetting(requestId, fov.fov, fov.roiPosition.value) },
        )
        val result = CameraFovResult.fromAck(ack, fov)
        DeviceStore.set(
            ObservableStore.BLUETOOTH_CATEGORY,
            "camera_fov",
            mapOf("fov" to result.fov, "roi_position" to result.roiPosition.value),
        )
        return result
    }

    suspend fun setCameraFovOverride(leaseId: String, fov: CameraFov, ttlMs: Int): CameraFovResult {
        val ack = performSettingsCommand(
            setting = "camera_fov_override",
            updateStore = { _ -> },
            send = { requestId ->
                deviceManager.sendCameraFovOverride(
                    requestId,
                    leaseId,
                    fov.fov,
                    fov.roiPosition.value,
                    ttlMs,
                )
            },
        )
        return CameraFovResult.fromAck(ack, fov)
    }

    suspend fun releaseCameraFovOverride(leaseId: String): SettingsAckEvent =
        performSettingsCommand(
            setting = "camera_fov_override",
            updateStore = { _ -> },
            send = { requestId -> deviceManager.releaseCameraFovOverride(requestId, leaseId) },
        )

    /**
     * Configure camera HAL tuning on Mentra Live glasses.
     *
     * The phone sends a {@code camera_tuning_config} BLE message; the ASG client relays it as a
     * {@code camconfig} broadcast to SystemUI's CTReceiver so the camera HAL picks up the new
     * parameters without a reboot.
     *
     * @param anrOn  {@code true} = ANR enabled, {@code false} = ANR disabled (pixsmart param)
     * @param gainOn {@code true} = stock gain params, {@code false} = pixsmart gain-off params
     */
    suspend fun setCameraTuningConfig(anrOn: Boolean, gainOn: Boolean): SettingsAckEvent =
        performSettingsCommand(
            setting = "camera_tuning",
            updateStore = { _ -> },
            send = { requestId -> deviceManager.sendCameraTuningConfig(requestId, anrOn, gainOn) },
        )

    fun setMicState(
        enabled: Boolean,
        useGlassesMic: Boolean = true,
        sendTranscript: Boolean = false,
        sendLc3Data: Boolean = false,
    ) {
        if (enabled) {
            DeviceStore.apply(
                ObservableStore.BLUETOOTH_CATEGORY,
                "preferred_mic",
                if (useGlassesMic) MicPreference.GLASSES.value else MicPreference.PHONE.value,
            )
        }
        applyMicState(
            sendPcmData = enabled,
            sendTranscript = enabled && sendTranscript,
            sendLc3Data = enabled && sendLc3Data,
        )
    }

    private fun applyMicState(
        sendPcmData: Boolean,
        sendTranscript: Boolean,
        sendLc3Data: Boolean,
    ) {
        DeviceStore.apply(ObservableStore.BLUETOOTH_CATEGORY, "should_send_pcm", sendPcmData)
        DeviceStore.apply(ObservableStore.BLUETOOTH_CATEGORY, "should_send_lc3", sendLc3Data)
        DeviceStore.apply(ObservableStore.BLUETOOTH_CATEGORY, "should_send_transcript", sendTranscript)
        deviceManager.setMicState()
    }

    fun setPreferredMic(preferredMic: MicPreference) {
        DeviceStore.apply(ObservableStore.BLUETOOTH_CATEGORY, "preferred_mic", preferredMic.value)
    }

    /**
     * Lock microphone selection to one source until it is released with `null`.
     *
     * Distinct from [setPreferredMic]: a preference is a ranking the SDK may fall through, while a
     * pin forbids the fallback. It exists for consumers that told a remote party which microphone
     * they are hearing — an ACS call — where quietly substituting the phone microphone is worse
     * than no audio at all. Only `"glasses"` is supported.
     */
    fun setMicSourcePin(source: String?) {
        deviceManager.setMicSourcePin(source)
    }

    fun setOwnAppAudioPlaying(playing: Boolean) {
        PhoneAudioMonitor.getInstance(appContext).setOwnAppAudioPlaying(playing)
    }

    fun getGlassesMediaVolume(): GlassesMediaVolumeGetResult =
        GlassesMediaVolumeGetResult.fromMap(deviceManager.getGlassesMediaVolumeBlocking())

    fun setGlassesMediaVolume(level: Int): GlassesMediaVolumeSetResult {
        require(level in 0..15) { "Glasses media volume must be between 0 and 15." }
        return GlassesMediaVolumeSetResult.fromMap(deviceManager.setGlassesMediaVolumeBlocking(level))
    }

    private val live2Requests: Live2Requests?
        get() = if (deviceManager.sgc is MentraLive2) Live2Requests(GlassesTransport.shared) else null

    suspend fun requestWifiScan(): List<WifiScanResult> {
        live2Requests?.let { requests ->
            val id = UUID.randomUUID().toString()
            Bridge.claimWifiScanResults(id)
            val results = requests.scan()
            Bridge.updateWifiScanResults(results.map { it.toMap() }, true, id)
            return results
        }
        val pending = PendingResponse<List<WifiScanResult>>("WiFi scan request")
        val request = PendingWifiScan(pending, scanId = "scan-${UUID.randomUUID()}", waiters = 1)
        val existing =
            synchronized(oneShotLock) {
                pendingWifiScan?.also { it.waiters++ } ?: run {
                    pendingWifiScan = request
                    null
                }
            }
        if (existing != null) {
            // Join the in-flight scan instead of failing with request_in_flight;
            // the scan screen auto-starts a scan on mount and can be pushed twice.
            try {
                return existing.pending.await(WIFI_SCAN_TIMEOUT_MS)
            } finally {
                releaseWifiScanWaiter(existing)
            }
        }
        try {
            // Claim the scan-results store for this scan before the command goes
            // out, so a delayed chunk from an older, abandoned scan can no longer
            // mutate it.
            Bridge.claimWifiScanResults(request.scanId)
            deviceManager.requestWifiScan(request.scanId)
            // The glasses wait up to 15s for scan-results broadcasts before sending
            // scan_complete, so give them longer than that before falling back.
            return pending.await(WIFI_SCAN_TIMEOUT_MS)
        } catch (cancellation: CancellationException) {
            // Only this caller is going away; the glasses scan keeps running and
            // other coroutines may have joined the same pending entry. Leave the
            // shared deferred alone so scan_complete can still resolve for them.
            throw cancellation
        } catch (error: Throwable) {
            if (error is BluetoothSdkException && error.code == "request_timeout") {
                val fallbackResults = synchronized(oneShotLock) { request.latestResults }
                if (fallbackResults.isNotEmpty()) {
                    // Resolve so callers joined on the same scan get the fallback too.
                    pending.resolve(fallbackResults)
                    return fallbackResults
                }
            }
            // Fail joined callers immediately instead of letting them run out their
            // own timeout.
            pending.reject(error)
            throw error
        } finally {
            releaseWifiScanWaiter(request)
        }
    }

    /** Last waiter (starter or joiner) out clears the shared scan entry so a
     * cancelled starter can't strand it, and an abandoned scan can't wedge
     * future ones. handleWifiScanResultsForRequests may clear it first. */
    private fun releaseWifiScanWaiter(request: PendingWifiScan) {
        synchronized(oneShotLock) {
            request.waiters--
            if (request.waiters <= 0 && pendingWifiScan === request) {
                pendingWifiScan = null
            }
        }
    }

    suspend fun sendWifiCredentials(ssid: String, password: String): WifiStatusEvent {
        (deviceManager.sgc as? MentraLive2)?.let { live ->
            return withUsageOutcome(
                { latencyMs, errorCode, _ -> analytics.recordUsage { wifiSetupSettled(latencyMs, errorCode) } },
            ) {
                val body = Live2Requests(GlassesTransport.shared).ask(MessageType.CONNECT_WIFI,
                    JSONObject().put("ssid", ssid).put("password", password), timeoutMs = 30_000)
                live.applyWifiAnswer(body)
            }
        }
        val pending = PendingResponse<WifiStatusEvent>("WiFi connect request")
        synchronized(oneShotLock) {
            if (pendingWifiStatus != null || pendingWifiForget != null) {
                throw BluetoothSdkException(
                    "request_in_flight",
                    "A WiFi status command is already waiting for a glasses response.",
                )
            }
            pendingWifiStatus = PendingWifiStatusRequest(ssid, pending)
        }
        try {
            return withUsageOutcome(
                { latencyMs, errorCode, _ -> analytics.recordUsage { wifiSetupSettled(latencyMs, errorCode) } },
            ) {
                deviceManager.sendWifiCredentials(ssid, password)
                pending.await()
            }
        } finally {
            synchronized(oneShotLock) {
                if (pendingWifiStatus?.pending === pending) {
                    pendingWifiStatus = null
                }
            }
        }
    }

    suspend fun forgetWifiNetwork(ssid: String): WifiForgetResult {
        if (!wifiSsidIsValid(ssid)) {
            throw BluetoothSdkException("invalid_ssid", "WiFi SSID cannot be empty.")
        }
        live2Requests?.let { return it.forget(ssid) }
        val pending = PendingResponse<WifiForgetResult>("WiFi forget request")
        val requestId = "forget-${UUID.randomUUID()}"
        lateinit var request: PendingWifiForgetRequest
        synchronized(oneShotLock) {
            if (pendingWifiStatus != null || pendingWifiForget != null) {
                throw BluetoothSdkException(
                    "request_in_flight",
                    "A WiFi status command is already waiting for a glasses response.",
                )
            }
            request =
                PendingWifiForgetRequest(
                    ssid = ssid,
                    requestId = requestId,
                    sid = wifiSessionCapabilities.sessionId,
                    epoch = wifiSessionCapabilities.epoch,
                    pending = pending,
                    mode = wifiSessionCapabilities.forgetMode(),
                )
            pendingWifiForget = request
        }
        try {
            dispatchWifiForgetIfReady(request)
            return pending.await()
        } catch (error: BluetoothSdkException) {
            if (error.code == "request_timeout" && synchronized(oneShotLock) { request.mode == WifiRequestMode.DISCOVERING }) {
                throw BluetoothSdkException(WIFI_CAPABILITY_NEGOTIATION_TIMEOUT_CODE, "WiFi capability negotiation timed out.")
            }
            throw error
        } finally {
            synchronized(oneShotLock) {
                if (pendingWifiForget === request) {
                    pendingWifiForget = null
                }
            }
        }
    }

    suspend fun getSavedWifiNetworks(): SavedWifiNetworksResult {
        live2Requests?.let { return it.saved() }
        val requestId = "saved-${UUID.randomUUID()}"
        val pending = PendingResponse<SavedWifiNetworksResult>("Saved WiFi networks request")
        var request: PendingSavedWifiNetworks? = null
        var unsupported: SavedWifiNetworksResult? = null
        synchronized(oneShotLock) {
            if (pendingSavedWifiNetworks != null) {
                throw BluetoothSdkException(
                    "request_in_flight",
                    "A saved WiFi networks request is already waiting for a glasses response.",
                )
            }
            val snapshot = wifiSessionCapabilities.savedNetworksRequestSnapshot()
            if (snapshot.mode == WifiRequestMode.LEGACY || snapshot.mode == WifiRequestMode.UNSUPPORTED) {
                unsupported =
                    SavedWifiNetworksResult(
                        outcome = SavedWifiNetworksOutcome.UNSUPPORTED,
                        networks = emptyList(),
                        error = "saved_wifi_networks_unsupported",
                    )
                return@synchronized
            }
            request =
                PendingSavedWifiNetworks(
                    requestId = requestId,
                    sid = snapshot.sessionId,
                    epoch = snapshot.epoch,
                    pending = pending,
                    mode = snapshot.mode,
                )
            pendingSavedWifiNetworks = request
        }
        unsupported?.let { return it }
        val activeRequest = checkNotNull(request)
        try {
            dispatchSavedWifiNetworksIfReady(activeRequest)
            return pending.await()
        } catch (error: BluetoothSdkException) {
            if (error.code == "request_timeout" && synchronized(oneShotLock) { activeRequest.mode == WifiRequestMode.DISCOVERING }) {
                throw BluetoothSdkException(WIFI_CAPABILITY_NEGOTIATION_TIMEOUT_CODE, "WiFi capability negotiation timed out.")
            }
            throw error
        } finally {
            synchronized(oneShotLock) {
                if (pendingSavedWifiNetworks === activeRequest) {
                    pendingSavedWifiNetworks = null
                }
            }
        }
    }

    suspend fun setHotspotState(enabled: Boolean): HotspotStatusEvent = setHotspotState(enabled, false)

    internal suspend fun setHotspotState(enabled: Boolean, updateBootstrap: Boolean): HotspotStatusEvent {
        // SoftAP teardown disables from the transport and again from the host
        // barrier. Throwing request_in_flight on the second disable recorded a
        // cleanup error that refused the next join. Queue instead: same-state
        // and opposite-state both wait their turn, then send.
        return hotspotMutex.withLock {
            val live = deviceManager.sgc as? MentraLive2
            if (live != null && !updateBootstrap) {
                return@withLock withUsageOutcome(
                    { latencyMs, errorCode, _ ->
                        if (enabled) analytics.recordUsage { hotspotStartSettled(latencyMs, errorCode) }
                    },
                ) {
                    val body = Live2Requests(GlassesTransport.shared).ask(MessageType.SET_HOTSPOT, JSONObject().put("enabled", enabled))
                    live.applyHotspotAnswer(body)
                }
            }
            val pending = PendingResponse<HotspotStatusEvent>("hotspot ${if (enabled) "enable" else "disable"} request")
            synchronized(oneShotLock) {
                pendingHotspotStatus = PendingHotspotStatusRequest(enabled, pending)
            }
            try {
                withUsageOutcome(
                    { latencyMs, errorCode, _ ->
                        if (enabled) analytics.recordUsage { hotspotStartSettled(latencyMs, errorCode) }
                    },
                ) {
                    deviceManager.setHotspotState(enabled)
                    pending.await()
                }
            } finally {
                synchronized(oneShotLock) {
                    if (pendingHotspotStatus?.pending === pending) {
                        pendingHotspotStatus = null
                    }
                }
            }
        }
    }

    /** Returns once the glasses received it; they send no other answer. */
    suspend fun setWifiAdbState(enabled: Boolean, expectedBluetoothMac: String? = null) =
        sendDelivered("set Wi-Fi debugging") { deviceManager.setWifiAdbState(enabled, expectedBluetoothMac) }

    /** Returns once the glasses received it; they send no other answer. */
    suspend fun setSystemTime(timestampMs: Long) =
        sendDelivered("set the glasses' clock") { deviceManager.setSystemTime(timestampMs) }

    /**
     * For a command the glasses never answer: returns once they acknowledged receiving it
     * (`msg_ack`), not when it was queued, and throws if it was never delivered.
     */
    /** A command refusal ends the wait immediately. The normal status/file completes an accepted operation. */
    private fun sendCommand(rejected: (Throwable) -> Unit, send: () -> Unit) {
        val live = deviceManager.sgc as? MentraLiveBase
        if (live != null) live.sendCommand(rejected, send) else send()
    }

    private suspend fun sendDelivered(operation: String, send: () -> Unit) {
        val delivered = CompletableDeferred<Boolean>()
        val sgc = deviceManager.sgc
        if (sgc == null) {
            send()
            delivered.complete(true)
        } else {
            sgc.sendForDelivery(send) { delivered.complete(it) }
        }
        if (withTimeoutOrNull(DELIVERY_STALL_GUARD_MS) { delivered.await() } != true) {
            throw BluetoothSdkException("not_delivered", "Could not $operation: the glasses didn't receive it.")
        }
    }

    /**
     * A photo sent to [PhotoRequest.webhookUrl]: uploaded by the glasses over their own Wi-Fi, or
     * relayed by the phone over Bluetooth. A photo kept on the phone is [takePhoto].
     */
    suspend fun uploadPhoto(request: PhotoRequest): PhotoResponseEvent {
        val routedRequest =
            nonBlankRequestId(request.requestId)
                ?.let { if (it == request.requestId) request else request.copy(requestId = it) }
                ?: request.copy(requestId = generatedCameraRequestId("photo"))
        Bridge.log(
            "NATIVE: PHOTO PIPELINE [3b/6] MentraBluetoothSdk.uploadPhoto requestId=${routedRequest.requestId}"
        )
        val pending = PendingResponse<PhotoResponseEvent>("photo request ${routedRequest.requestId}", "photo request")
        pendingPhotoRequests[routedRequest.requestId] = pending
        try {
            return withUsageOutcome(
                { latencyMs, errorCode, event ->
                    val fileSizeBytes = (event?.response as? PhotoResponse.Success)?.fileSizeBytes
                    analytics.recordUsage {
                        photoSettled(
                            size = routedRequest.size.value,
                            mode = routedRequest.mode.value,
                            compress = routedRequest.compress.value,
                            save = routedRequest.save,
                            transferMethod = routedRequest.transferMethod,
                            latencyMs = latencyMs,
                            fileSizeBytes = fileSizeBytes,
                            errorCode = errorCode,
                        )
                    }
                },
            ) {
                sendCommand(pending::reject) { deviceManager.uploadPhoto(routedRequest) }
                pending.await(PHOTO_REQUEST_TIMEOUT_MS)
            }
        } finally {
            pendingPhotoRequests.remove(routedRequest.requestId, pending)
        }
    }

    suspend fun warmUpCamera(
        requestId: String? = null,
        size: PhotoSize,
        mode: PhotoMode = PhotoMode.PHOTO,
        exposureTimeNs: Long?,
        durationMs: Int,
        zsl: Boolean? = null,
        mfnr: Boolean? = null,
    ): CameraStatusEvent {
        val effectiveRequestId = nonBlankRequestId(requestId) ?: generatedCameraRequestId("warm")
        val pending = PendingResponse<CameraStatusEvent>("camera warm up $effectiveRequestId", "camera warm up")
        // Guard against a concurrent warm-up reusing the same requestId: a blind put would overwrite
        // (and strand) the first caller's continuation until it times out. Reject the duplicate.
        if (pendingCameraStatusRequests.putIfAbsent(effectiveRequestId, pending) != null) {
            throw BluetoothSdkException(
                "request_in_flight",
                "A camera warm-up request with this requestId is already waiting for a glasses response.",
            )
        }
        try {
            sendCommand(pending::reject) { deviceManager.warmUpCamera(effectiveRequestId, size, mode, exposureTimeNs, durationMs, zsl, mfnr) }
            return pending.await()
        } finally {
            pendingCameraStatusRequests.remove(effectiveRequestId, pending)
        }
    }

    private val captureGlasses =
        object : PhotoCapture.Glasses {
            override fun fetch(request: PhotoRequest, preview: Boolean) {
                val capture = photoCaptures[request.requestId] ?: return
                sendCommand(capture::onFetchRejected) { deviceManager.fetchPhoto(request, preview) }
            }

            override fun release(requestId: String) = deviceManager.releasePhotos(listOf(requestId))

            override fun forget(requestId: String) {
                photoCaptures.remove(requestId)
            }
        }

    /** A photo kept on the phone, whole, with no preview: [capturePhoto], its [PhotoCapture.photo], then its release. */
    suspend fun takePhoto(request: PhotoRequest): PhotoResponseEvent {
        val capture = capturePhoto(request.copy(preview = false))
        try {
            return capture.photo()
        } finally {
            capture.release()
        }
    }

    /**
     * Take a photo that is kept on the phone, in stages: see [PhotoCapture]. Any number can be in
     * flight: the glasses refuse a capture only while another one is being taken (`CAMERA_BUSY`),
     * unless it asks to wait ([PhotoRequest.queue]).
     */
    suspend fun capturePhoto(request: PhotoRequest): PhotoCapture {
        val routed =
            nonBlankRequestId(request.requestId)
                ?.let { if (it == request.requestId) request else request.copy(requestId = it) }
                ?: request.copy(requestId = generatedCameraRequestId("photo"))
        return startCapture(routed, deferredPhotosVersion() >= PhotoCapture.DEFERRED_PHOTOS_VERSION)
    }

    private fun startCapture(request: PhotoRequest, deferred: Boolean): PhotoCapture {
        val capture = register(PhotoCapture(request, deferred, captureGlasses))
        try {
            sendCommand(capture::onCaptureRejected) { deviceManager.capturePhoto(request, deferred) }
        } catch (e: Exception) {
            photoCaptures.remove(request.requestId)
            throw e
        }
        return capture
    }

    private fun register(capture: PhotoCapture): PhotoCapture {
        // The glasses keep a photo 30 minutes; nothing arrives for an older capture.
        val cutoff = System.currentTimeMillis() - 30 * 60_000L
        photoCaptures.values.removeIf { it.done || it.createdAtMs < cutoff }
        photoCaptures[capture.requestId] = capture
        return capture
    }

    private class ButtonPhotos(val request: PhotoRequest, val handler: ((PhotoCapture) -> Unit)?)

    @Volatile private var buttonPhotos: ButtonPhotos? = null

    /**
     * A photo for every short press of the camera button, taken by the glasses as they are pressed,
     * with [request]'s settings: [handler] gets each one as [capturePhoto] would give it, until the
     * returned subscription is closed. Presses while the camera is busy wait their turn. When the
     * glasses could not take it themselves, the phone asks for it as the press arrives. One
     * subscription at a time: a new one replaces the last. Long presses stay videos, and
     * `onButtonPress` still hears every press.
     */
    fun onButtonPhoto(request: PhotoRequest, handler: (PhotoCapture) -> Unit): AutoCloseable {
        val subscription = ButtonPhotos(request, handler)
        setButtonPhotos(subscription)
        return AutoCloseable { if (buttonPhotos === subscription) setButtonPhotos(null) }
    }

    /** The React Native module's subscription: its JavaScript handles the presses, with [photoCapture]. */
    internal fun subscribeButtonPhotos(request: PhotoRequest?) = setButtonPhotos(request?.let { ButtonPhotos(it, null) })

    internal fun photoCapture(requestId: String): PhotoCapture? = photoCaptures[requestId]

    private fun setButtonPhotos(subscription: ButtonPhotos?) {
        buttonPhotos = subscription
        sendButtonPhotos()
    }

    /** Glasses that are away get it once they are ready. */
    private fun sendButtonPhotos() {
        if (!getRawGlassesStatus().connected) return
        try {
            deviceManager.subscribeButtonPhotos(buttonPhotos?.request)
        } catch (e: BluetoothSdkException) {
            Bridge.log("Button photos: ${e.message}")
        }
    }

    /** The press's photo, registered before anyone hears of the press; the handler to give it to. */
    private fun onPress(event: ButtonPressEvent): (() -> Unit)? {
        val subscription = buttonPhotos
        val requestId = event.photo
        val capture =
            when {
                // Pressed before the glasses heard that nobody wants it any more.
                requestId != null && subscription == null -> return null.also { captureGlasses.release(requestId) }
                requestId != null ->
                    register(
                        PhotoCapture(
                            subscription!!.request.copy(requestId = requestId),
                            deferred = true,
                            captureGlasses,
                            answered = true,
                        ),
                    )
                // The glasses took none: the phone asks for it, queued behind the last press's as the glasses queue their own.
                subscription?.handler != null && event.pressType == "short" && !event.local ->
                    startCapture(
                        subscription.request.copy(requestId = generatedCameraRequestId("photo"), queue = true),
                        (getRawGlassesStatus().deferredPhotosVersion ?: 0) >= PhotoCapture.DEFERRED_PHOTOS_VERSION,
                    )
                else -> return null
            }
        return subscription?.handler?.let { handler -> { handler(capture) } }
    }

    /**
     * The glasses' deferred-photos version, which decides how a photo comes back. It is unknown from
     * connection until the service app's version_info arrives: wait for it, since reading "unknown"
     * as "none" sends the photo the wrong way.
     */
    private suspend fun deferredPhotosVersion(): Int {
        getRawGlassesStatus().deferredPhotosVersion?.let { return it }
        val known = CompletableDeferred<Unit>()
        val listener = DeviceStore.store.addListener { category, changes ->
            if (category == "glasses" && changes.containsKey("deferredPhotosVersion")) known.complete(Unit)
        }
        try {
            if (getRawGlassesStatus().deferredPhotosVersion == null) withTimeoutOrNull(CAPABILITIES_WAIT_MS) { known.await() }
        } finally {
            DeviceStore.store.removeListener(listener)
        }
        return getRawGlassesStatus().deferredPhotosVersion
            ?: throw BluetoothSdkException("glasses_not_ready", "The glasses haven't said what they support yet: check they're connected and try again.")
    }

    /** Returns once the glasses received it. */
    suspend fun stopCameraWarmUp(requestId: String) {
        val effectiveRequestId = nonBlankRequestId(requestId)
            ?: throw BluetoothSdkException("invalid_request", "A warm-up request ID is required.")
        sendDelivered("stop the camera warm-up") { deviceManager.stopCameraWarmUp(effectiveRequestId) }
    }

    /** Holds or renews [requestId]'s camera-light lease on the glasses. Returns once the glasses received it. */
    suspend fun holdCameraLightLease(requestId: String, durationMs: Int) {
        val effectiveRequestId = nonBlankRequestId(requestId)
            ?: throw BluetoothSdkException("invalid_request", "A camera-light request ID is required.")
        sendDelivered("hold the camera light") { deviceManager.holdCameraLight(effectiveRequestId, durationMs) }
    }

    /** Ends [requestId]'s camera-light lease. Returns once the glasses received it. */
    suspend fun releaseCameraLight(requestId: String) {
        val effectiveRequestId = nonBlankRequestId(requestId)
            ?: throw BluetoothSdkException("invalid_request", "A camera-light request ID is required.")
        sendDelivered("release the camera light") { deviceManager.releaseCameraLight(effectiveRequestId) }
    }

    suspend fun queryGalleryStatus(): GalleryStatusEvent {
        live2Requests?.let { return it.gallery() }
        val pending = PendingResponse<GalleryStatusEvent>("gallery status query")
        synchronized(oneShotLock) {
            if (pendingGalleryStatus != null) {
                throw BluetoothSdkException(
                    "request_in_flight",
                    "A gallery status query is already waiting for a glasses response.",
                )
            }
            pendingGalleryStatus = pending
        }
        try {
            deviceManager.queryGalleryStatus()
            return pending.await()
        } finally {
            synchronized(oneShotLock) {
                if (pendingGalleryStatus === pending) {
                    pendingGalleryStatus = null
                }
            }
        }
    }

    suspend fun startStream(request: StreamRequest): StreamStatusEvent {
        val message = request.toMap().toMutableMap()
        val streamId = (message["streamId"] as? String)?.takeIf { it.isNotBlank() }
                ?: "sdk-${UUID.randomUUID()}"
        message["streamId"] = streamId
        return withUsageOutcome(
            { latencyMs, errorCode, _ ->
                val glassesNetwork = glassesNetwork()
                analytics.recordUsage {
                    streamStartSettled(
                        streamUrl = request.streamUrl,
                        width = request.video?.width,
                        height = request.video?.height,
                        fps = request.video?.fps,
                        bitrate = request.video?.bitrate,
                        captureAudio = request.captureAudio,
                        glassesNetwork = glassesNetwork,
                        latencyMs = latencyMs,
                        errorCode = errorCode,
                    )
                }
            },
        ) {
            requireGlassesConnected("start stream")
            if (!streamSession.supported) {
                throw BluetoothSdkException("stream_control_unsupported", "Update the glasses software before starting a stream.")
            }
            val pending = PendingResponse<StreamStatusEvent>("start stream $streamId", "start stream")
            val requestedAt = System.currentTimeMillis()
            analytics.recordUsage { streamRequested(streamId, request.streamUrl, requestedAt) }
            var start: PendingStreamStart? = null
            try {
                // seq assignment and the BLE hand-off must be one critical section:
                // rejectPreemptedStreamStarts only works if seq order equals the
                // order the commands reach the glasses' FIFO.
                synchronized(streamStartOrderLock) {
                    val registered = PendingStreamStart(streamStartSeq.incrementAndGet(), pending)
                    pendingStreamStarts[streamId] = registered
                    start = registered
                    sendCommand(pending::reject) { deviceManager.startStream(message) }
                }
                pending.await(STREAM_START_TIMEOUT_MS)
            } finally {
                start?.let { pendingStreamStarts.remove(streamId, it) }
            }
        }
    }

    suspend fun rgbLedControl(request: RgbLedRequest): RgbLedControlResponseEvent {
        val pending = PendingResponse<RgbLedControlResponseEvent>("RGB LED command ${request.requestId}", "RGB LED command")
        pendingRgbLedRequests[request.requestId] = pending
        try {
            deviceManager.rgbLedControl(
                request.requestId,
                request.packageName,
                request.action.value,
                request.color?.value,
                request.onDurationMs,
                request.offDurationMs,
                request.count,
            )
            return pending.await()
        } finally {
            pendingRgbLedRequests.remove(request.requestId, pending)
        }
    }

    suspend fun stopStream(): StreamStatusEvent {
        analytics.updateUsage { streamStopRequested() }
        val pending = PendingResponse<StreamStatusEvent>("stop stream")
        val targetStreamId = streamSession.currentStreamId
        try {
            // The seq draw and the BLE hand-off share startStream's ordering
            // critical section: the stop takes its own slot in the send order,
            // so its ack can separate the pending starts the glasses consumed
            // before it (lower seq) from starts sent after it (higher seq).
            synchronized(streamStartOrderLock) {
                synchronized(oneShotLock) {
                    if (pendingStreamStop != null) {
                        throw BluetoothSdkException(
                            "request_in_flight",
                            "A stream stop command is already waiting for a glasses response.",
                        )
                    }
                    pendingStreamStop =
                        PendingStreamStop(targetStreamId, streamStartSeq.incrementAndGet(), pending)
                }
                sendCommand(pending::reject) { deviceManager.stopStream() }
            }
            return pending.await(STREAM_STOP_TIMEOUT_MS)
        } finally {
            synchronized(oneShotLock) {
                if (pendingStreamStop?.pending === pending) {
                    pendingStreamStop = null
                }
            }
        }
    }

    suspend fun startVideoRecording(request: VideoRecordingRequest): VideoRecordingStatusEvent {
        require(request.requestId.isNotBlank()) { "requestId is required to start video recording." }
        requireGlassesConnected("start video recording")
        val pending = PendingResponse<VideoRecordingStatusEvent>("start video recording")
        val pendingRequest = PendingVideoRecordingRequest("recording_started", pending)
        if (pendingVideoRecordingRequests.putIfAbsent(request.requestId, pendingRequest) != null) {
            throw BluetoothSdkException(
                "request_in_flight",
                "A video recording command is already waiting for requestId ${request.requestId}.",
            )
        }
        analytics.updateUsage {
            videoRequested(
                request.requestId,
                request.width,
                request.height,
                request.fps,
                request.save,
                request.maxRecordingTimeMinutes,
            )
        }
        try {
            sendCommand(pending::reject) {
                deviceManager.startVideoRecording(
                    request.requestId,
                    request.save,
                    request.sound,
                    request.width,
                    request.height,
                    request.fps,
                    request.maxRecordingTimeMinutes,
                )
            }
            return pending.await()
        } finally {
            pendingVideoRecordingRequests.remove(request.requestId, pendingRequest)
        }
    }

    @JvmOverloads
    suspend fun stopVideoRecording(
            requestId: String,
            webhookUrl: String? = null,
            authToken: String? = null,
    ): VideoRecordingStatusEvent = stopVideoRecording(requestId, webhookUrl, authToken, false)

    internal suspend fun stopVideoRecording(
            requestId: String,
            webhookUrl: String?,
            authToken: String?,
            sendToPhone: Boolean,
    ): VideoRecordingStatusEvent {
        require(requestId.isNotBlank()) { "requestId is required to stop video recording." }
        requireGlassesConnected("stop video recording")
        val pending = PendingResponse<VideoRecordingStatusEvent>("stop video recording")
        val waitForUpload = !webhookUrl.isNullOrBlank()
        val pendingRequest =
            PendingVideoRecordingRequest(
                expectedStatus = "recording_stopped",
                pending = pending,
                waitForUpload = waitForUpload,
            )
        if (pendingVideoRecordingRequests.putIfAbsent(requestId, pendingRequest) != null) {
            throw BluetoothSdkException(
                "request_in_flight",
                "A video recording command is already waiting for requestId $requestId.",
            )
        }
        analytics.updateUsage { videoStopRequested(requestId) }
        try {
            sendCommand(pending::reject) { deviceManager.stopVideoRecording(requestId, webhookUrl, authToken, sendToPhone) }
            val timeoutMs =
                if (waitForUpload) VIDEO_UPLOAD_STOP_TIMEOUT_MS else DEFAULT_REQUEST_TIMEOUT_MS
            return pending.await(timeoutMs)
        } finally {
            pendingVideoRecordingRequests.remove(requestId, pendingRequest)
        }
    }

    suspend fun queryVideoRecordingStatus(requestId: String): VideoRecordingStatusEvent {
        require(requestId.isNotBlank()) { "requestId is required to query video recording status." }
        requireGlassesConnected("query video recording status")
        (deviceManager.sgc as? MentraLive2)?.let { live ->
            val body = Live2Requests(GlassesTransport.shared).ask(MessageType.GET_VIDEO_RECORDING_STATUS)
            val data = live.jsonObjectToMap(body)
            val status = data.remove("status") ?: "recording_status"
            return VideoRecordingStatusEvent(mapOf(
                "requestId" to requestId, "type" to "video_recording_status",
                "success" to true, "status" to status, "data" to data,
                "timestamp" to System.currentTimeMillis(),
            ))
        }
        val pending = PendingResponse<VideoRecordingStatusEvent>("query video recording status")
        val pendingRequest = PendingVideoRecordingRequest("recording_status", pending)
        if (pendingVideoRecordingRequests.putIfAbsent(requestId, pendingRequest) != null) {
            throw BluetoothSdkException(
                "request_in_flight",
                "A video recording command is already waiting for requestId $requestId.",
            )
        }
        try {
            deviceManager.queryVideoRecordingStatus(requestId)
            return pending.await()
        } finally {
            pendingVideoRecordingRequests.remove(requestId, pendingRequest)
        }
    }

    suspend fun requestVersionInfo(): VersionInfoResult {
        (deviceManager.sgc as? MentraLive2)?.let { return it.readVersion() }
        // The glasses answer one version request at a time, and every caller wants the same
        // fresh report: join the request in flight rather than refuse it.
        val joined: Boolean
        val request =
            synchronized(oneShotLock) {
                val inFlight = pendingVersionInfo
                joined = inFlight != null
                inFlight
                    ?: PendingVersionInfoRequest(
                        pending = PendingResponse("version info request"),
                        requestId = UUID.randomUUID().toString(),
                    ).also { pendingVersionInfo = it }
            }
        if (joined) return request.pending.await()
        try {
            deviceManager.requestVersionInfo(request.requestId)
            return request.pending.await()
        } catch (error: BluetoothSdkException) {
            // Joined callers share the outcome.
            request.pending.reject(error)
            throw error
        } finally {
            synchronized(oneShotLock) {
                if (pendingVersionInfo === request) {
                    pendingVersionInfo = null
                }
            }
        }
    }

    /** Select the HTTP(S) OTA index (or Mentra Live manifest) used by subsequent OTA checks and installs. */
    fun setOtaVersionUrl(otaVersionUrl: String) {
        configuredOtaVersionUrl = OtaManifestChecker.normalizeHttpUrl(otaVersionUrl)
    }

    /** Return the configured OTA index or manifest, or this SDK release's default OTA index. */
    fun getOtaVersionUrl(): String = configuredOtaVersionUrl ?: OtaManifestDefaults.defaultOtaVersionUrl()

    /** Resolve the configured OTA index to Mentra Live's manifest and return whether any ASG/BES/MTK update is available. */
    suspend fun checkForOtaUpdate(): Boolean {
        val status = getFreshGlassesStatus()
        if (!status.connected) {
            throw BluetoothSdkException(
                "glasses_not_connected",
                "Cannot check OTA update because glasses are not connected.",
            )
        }
        if (status.buildNumber.isBlank()) {
            throw BluetoothSdkException(
                "missing_glasses_version",
                "Cannot check OTA update because glasses build number is unavailable.",
            )
        }
        // A sideloaded client installs under its own package and coexists with the stock system
        // app, so its build number is not comparable to the manifest pin and installing the
        // manifest's APK would not replace it. Refuse rather than answer about the wrong client.
        // Blank means the glasses predate the field: assume stock and keep existing behavior.
        if (status.packageName.isNotBlank() && status.packageName != OtaManifestChecker.ASG_CLIENT_PACKAGE) {
            throw BluetoothSdkException(
                "unofficial_client",
                "Cannot check OTA update because the glasses run an unofficial client " +
                    "(${status.packageName}).",
            )
        }

        val manifest = OtaManifestChecker.resolve(resolveOtaVersionUrl(status))?.manifest ?: return false
        val otaStatus = waitForOtaManifestStatus(status, manifest)
        return OtaManifestChecker.hasUpdate(
            otaStatus.buildNumber,
            otaStatus.mtkFirmwareVersion,
            otaStatus.besFirmwareVersion,
            manifest,
        )
    }

    /** Return bundled release changelogs crossed between two coordinated product versions, newest first. */
    fun getReleaseChangelogs(
        fromVersion: String? = null,
        toVersion: String? = null,
    ): List<ReleaseChangelog> = ReleaseChangelogCatalog.select(fromVersion, toVersion)

    /** Ask connected Mentra Live glasses to report the current OTA install/session status. */
    private suspend fun queryOtaStatus(): OtaQueryResult =
        performOtaQuery("OTA status query") {
            deviceManager.sendOtaQueryStatus()
        }

    private suspend fun performOtaQuery(
        operation: String,
        sendRequest: () -> Unit,
    ): OtaQueryResult {
        val pending = PendingResponse<OtaQueryResult>(operation)
        synchronized(oneShotLock) {
            if (pendingOtaQuery != null) {
                throw BluetoothSdkException(
                    "request_in_flight",
                    "An OTA status query is already waiting for a glasses response.",
                )
            }
            pendingOtaQuery = pending
        }
        try {
            sendRequest()
            return pending.await()
        } finally {
            synchronized(oneShotLock) {
                if (pendingOtaQuery === pending) {
                    pendingOtaQuery = null
                }
            }
        }
    }

    /** Start the OTA flow after your app has presented the available update to the user. */
    suspend fun startOtaUpdate(): OtaStartAckEvent {
        val pin = resolveOtaVersionUrl(getFreshGlassesStatus())
        val resolved =
            OtaManifestChecker.resolve(pin)
                ?: throw BluetoothSdkException("no_ota_manifest", "OTA manifest $pin has no Mentra Live firmware.")
        return startOtaUpdate(resolved.url)
    }

    private suspend fun startOtaCommand(otaVersionUrl: String): OtaStartAckEvent {
        val pending = PendingResponse<OtaStartAckEvent>("OTA start command")
        synchronized(oneShotLock) {
            if (pendingOtaStart != null) {
                throw BluetoothSdkException(
                    "request_in_flight",
                    "An OTA start command is already waiting for a glasses response.",
                )
            }
            pendingOtaStart = pending
        }
        try {
            deviceManager.sendOtaStart(otaVersionUrl)
            return pending.await()
        } finally {
            synchronized(oneShotLock) {
                if (pendingOtaStart === pending) {
                    pendingOtaStart = null
                }
            }
        }
    }

    internal suspend fun startOtaUpdate(otaVersionUrl: String): OtaStartAckEvent =
        startOtaCommand(otaVersionUrl)

    internal suspend fun sendOtaQueryStatus(): OtaQueryResult = queryOtaStatus()

    fun startAr99OtaFromFile(path: String): Boolean {
        requireGlassesConnected("start AR99 OTA")
        return deviceManager.startAr99OtaFromFile(path)
    }

    fun cancelAr99Ota() {
        deviceManager.cancelAr99Ota()
    }

    fun sendAr99FactoryReset() {
        requireGlassesConnected("factory reset AR99")
        deviceManager.sendAr99FactoryReset()
    }

    private suspend fun getFreshGlassesStatus(): GlassesStatus {
        val status = getRawGlassesStatus()
        if (!status.connected || status.buildNumber.isNotBlank()) {
            return status
        }

        return try {
            val versionInfo = requestVersionInfo()
            status.copy(
                androidVersion = versionInfo.androidVersion.ifBlank { status.androidVersion },
                firmwareVersion = versionInfo.firmwareVersion.ifBlank { status.firmwareVersion },
                besFirmwareVersion = versionInfo.besFirmwareVersion.ifBlank { status.besFirmwareVersion },
                mtkFirmwareVersion = versionInfo.mtkFirmwareVersion.ifBlank { status.mtkFirmwareVersion },
                buildNumber = versionInfo.buildNumber.ifBlank { status.buildNumber },
                systemTimeMs = versionInfo.systemTimeMs ?: status.systemTimeMs,
                otaVersionUrl = versionInfo.otaVersionUrl.ifBlank { status.otaVersionUrl },
                appVersion = versionInfo.appVersion.ifBlank { status.appVersion },
                packageName = versionInfo.packageName.ifBlank { status.packageName },
                hotspotOtaVersion =
                    if (versionInfo.hotspotOtaVersion > 0) {
                        versionInfo.hotspotOtaVersion
                    } else {
                        status.hotspotOtaVersion
                    },
            )
        } catch (cancellation: CancellationException) {
            // Never swallow cancellation into the stale-status fallback: callers
            // like startOtaUpdate() would otherwise keep running side effects
            // (sendOtaStart) on behalf of an already-cancelled coroutine.
            throw cancellation
        } catch (_: Throwable) {
            status
        }
    }

    private suspend fun waitForOtaManifestStatus(
        initialStatus: GlassesStatus,
        manifest: org.json.JSONObject,
    ): GlassesStatus {
        var status = initialStatus
        if (OtaManifestChecker.hasBesFirmware(manifest) && status.besFirmwareVersion.isBlank()) {
            status = waitForGlassesStatus(status, OTA_BES_VERSION_WAIT_MS) {
                !it.connected || it.besFirmwareVersion.isNotBlank()
            }
        }

        if (OtaManifestChecker.hasMtkPatches(manifest) && status.mtkFirmwareVersion.isBlank()) {
            status = waitForGlassesStatus(status, OTA_MTK_VERSION_WAIT_MS) {
                !it.connected || it.mtkFirmwareVersion.isNotBlank()
            }
        }

        if (!status.connected) {
            throw BluetoothSdkException(
                "glasses_not_connected",
                "Cannot check OTA update because glasses disconnected.",
            )
        }
        return status
    }

    private suspend fun waitForGlassesStatus(
        initialStatus: GlassesStatus,
        timeoutMs: Long,
        isReady: (GlassesStatus) -> Boolean,
    ): GlassesStatus {
        val deadline = System.currentTimeMillis() + timeoutMs
        var status = initialStatus
        while (System.currentTimeMillis() < deadline) {
            status = getRawGlassesStatus()
            if (isReady(status)) return status
            val remainingMs = deadline - System.currentTimeMillis()
            if (remainingMs <= 0L) break
            delay(minOf(OTA_VERSION_POLL_MS, remainingMs))
        }
        return getRawGlassesStatus()
    }

    private fun resolveOtaVersionUrl(status: GlassesStatus): String {
        val deviceUrl = status.otaVersionUrl.trim()
        if (isLegacyAsgOtaStartBuild(status.buildNumber)) {
            return OtaManifestDefaults.LEGACY_PROD_OTA_VERSION_URL
        }
        // SDK consumers are pinned to the OTA index built for their SDK version.
        // A future glasses-advertised URL should not silently change that pairing.
        return configuredOtaVersionUrl ?: OtaManifestDefaults.defaultOtaVersionUrl()
    }

    private fun isLegacyAsgOtaStartBuild(buildNumber: String): Boolean {
        val parsed = buildNumber.toIntOrNull()
        return parsed != null && parsed < 39
    }

    internal suspend fun sendShutdown() = sendDelivered("shut down the glasses") { deviceManager.sendShutdown() }

    internal suspend fun sendReboot() = sendDelivered("restart the glasses") { deviceManager.sendReboot() }

    internal suspend fun sendIncidentId(incidentId: String, apiBaseUrl: String? = null) =
        sendDelivered("ask the glasses for their logs") { deviceManager.sendIncidentId(incidentId, apiBaseUrl) }

    /** Resolves on the glasses' matching `ok:true` ack; throws on `ok:false`, disconnect or timeout. */
    internal suspend fun sendBesCrashReported(incidentKey: String, reportId: String) {
        requireGlassesConnected("report the BES crash")
        besCrashReports.await(incidentKey, reportId, BES_CRASH_REPORTED_TIMEOUT_MS) {
            deviceManager.sendBesCrashReported(incidentKey, reportId)
        }
    }

    override fun close() {
        resetWifiProtocolSession("", "sdk_closed")
        if (activityLifecycleCallbacksRegistered) {
            (appContext as? Application)?.unregisterActivityLifecycleCallbacks(
                activityLifecycleCallbacks,
            )
            activityLifecycleCallbacksRegistered = false
        }
        deviceManager.asgSessionListeners -= resumeCaptures
        Bridge.removeEventSink(bridgeEventSinkId)
        DeviceStore.store.removeListener(storeListenerId)
        analytics.shutdown()
        updateCheck.stop()
        if (glassesWifiInstance.isInitialized()) glassesWifiInstance.value.close()
        listeners.clear()
    }

    private fun dispatchStoreUpdate(category: String, changes: Map<String, Any>) {
        dispatchWearChanges()
        when (ObservableStore.normalizeCategory(category)) {
            "glasses" -> {
                if (changes["connected"] == false) {
                    resetWifiProtocolSession("", "wifi_session_disconnected")
                    besCrashReports.rejectAll(
                        BluetoothSdkException(
                            "glasses_not_connected",
                            "Glasses disconnected before acknowledging bes_crash_reported.",
                        )
                    )
                }
                analytics.observeGlassesStatus(getRawGlassesStatus(), ::isPhoneBluetoothOff)
                val state = getState()
                dispatchToListeners {
                    it.onStateChanged(state)
                    it.onGlassesChanged(state.glasses)
                }
            }

            ObservableStore.BLUETOOTH_CATEGORY -> {
                if (analytics.isEnabled && changes.keys.any { it in MIC_STATE_KEYS }) {
                    val bluetooth = getRawBluetoothStatus()
                    val transcribing = bluetooth.shouldSendTranscript || bluetooth.localSttFallbackActive
                    val now = System.currentTimeMillis()
                    analytics.recordUsage { observeMic(bluetooth.currentMic, transcribing, now) }
                }
                val state = getState()
                val scanChanged = changes.keys.any { it in SCAN_STATE_KEYS }
                dispatchToListeners {
                    it.onStateChanged(state)
                    it.onSdkStateChanged(state.sdk)
                    if (scanChanged) {
                        it.onScanChanged(state.scan)
                    }
                }
                if (!suppressDefaultDeviceEvents && changes.keys.any { it in DEFAULT_DEVICE_KEYS }) {
                    dispatchDefaultDeviceChanged()
                }
                dispatchDiscoveredDevices(changes["searchResults"])
            }
        }
    }

    /** Tell listeners of a change of the wear status or settings, once per change. */
    private fun dispatchWearChanges() {
        val status = WearStore.status()
        val settings = WearStore.settings()
        val (statusChanged, settingsChanged) =
            synchronized(wearDispatchLock) {
                val statusChanged = WearStore.isNewState(lastWearStatus, status)
                val settingsChanged = lastWearSettings != null && lastWearSettings != settings
                lastWearStatus = status
                lastWearSettings = settings
                statusChanged to settingsChanged
            }
        if (statusChanged) dispatchToListeners { it.onWearStateChanged(status) }
        if (settingsChanged) dispatchToListeners { it.onWearSettingsChanged(settings) }
    }

    private fun dispatchDefaultDeviceChanged() {
        val defaultDevice = currentDefaultDevice()
        dispatchToListeners { it.onDefaultDeviceChanged(defaultDevice) }
    }

    private fun currentDefaultDevice(): Device? {
        val core = DeviceStore.store.getCategory(ObservableStore.BLUETOOTH_CATEGORY)
        val model = core["default_wearable"] as? String ?: return null
        val name = core["device_name"] as? String ?: return null
        if (model.isBlank() || name.isBlank()) return null
        val address = (core["device_address"] as? String)?.takeIf { it.isNotBlank() }
        val projectName = (core["project_name"] as? String)?.takeIf { it.isNotBlank() }
        return Device(
            model = DeviceModel.fromDeviceType(model),
            name = name,
            address = address,
            projectName = projectName,
            productName = model,
        )
    }

    /**
     * A model-compatible device already connected to this phone can explain an
     * empty scan, but Android does not expose app ownership or exclusive use.
     * Skip known SDK connections/attempts and unavailable Bluetooth permissions.
     */
    internal fun connectedDeviceScanDiagnostic(model: DeviceModel): ScanDiagnostic? {
        if (model == DeviceModel.SIMULATED) return null
        val glassesStatus = getRawGlassesStatus()
        if (glassesStatus.connected ||
            glassesStatus.connectionState == GlassesConnectionState.CONNECTED ||
            glassesStatus.connectionState == GlassesConnectionState.CONNECTING ||
            glassesStatus.connectionState == GlassesConnectionState.BONDING
        ) {
            return null
        }
        return try {
            val bluetoothManager =
                appContext.getSystemService(Context.BLUETOOTH_SERVICE) as? BluetoothManager ?: return null
            val adapter = bluetoothManager.adapter ?: return null
            if (!adapter.isEnabled) return null
            val defaultDevice = currentDefaultDevice()
            val device = bluetoothManager.getConnectedDevices(BluetoothProfile.GATT)
                .firstOrNull { device ->
                    ConnectedDeviceMatcher.matches(
                        model = model,
                        defaultDevice = defaultDevice,
                        candidateName = device.name,
                        candidateAddress = device.address,
                    )
                } ?: return null
            val name = device.name?.takeIf { it.isNotBlank() } ?: device.address
            ScanDiagnostic(
                code = "device_connected_on_phone",
                message =
                    "Scan found no glasses, but a matching device \"$name\" is already connected to this phone. " +
                        "If another app is using it, disconnect it there and scan again.",
            )
        } catch (error: SecurityException) {
            // BLUETOOTH_CONNECT can be absent or revoked while scanning.
            null
        }
    }

    private fun requireBluetoothReady(operation: String) {
        val bluetoothManager = appContext.getSystemService(Context.BLUETOOTH_SERVICE) as? BluetoothManager
        val adapter =
            bluetoothManager?.adapter
                ?: throw BluetoothSdkException(
                    "bluetooth_unsupported",
                    "This phone does not support Bluetooth.",
                )
        val enabled =
            try {
                adapter.isEnabled
            } catch (error: SecurityException) {
                throw BluetoothSdkException(
                    "bluetooth_permission_denied",
                    "Allow Bluetooth permission to $operation.",
                    error,
                )
            }
        if (!enabled) {
            throw BluetoothSdkException(
                "bluetooth_powered_off",
                "Turn on phone Bluetooth to $operation.",
            )
        }
    }

    private fun Throwable.toBluetoothError(defaultCode: String): BluetoothError =
        if (this is BluetoothSdkException) {
            BluetoothError(code, message ?: code, this)
        } else {
            BluetoothError(defaultCode, message ?: toString(), this)
        }

    private fun dispatchDiscoveredDevices(rawSearchResults: Any?) {
        val results = rawSearchResults as? List<*> ?: return
        results.forEach { rawResult ->
            val result = rawResult as? Map<*, *> ?: return@forEach
            val name = result["name"] as? String ?: return@forEach
            if (!discoveredDeviceNames.add(name)) return@forEach
            val values =
                result.entries.mapNotNull { (key, value) ->
                    if (key is String && value != null) key to value else null
                }.toMap()
            val device = Device.fromMap(values) ?: return@forEach
            dispatchToListeners { it.onDeviceDiscovered(device) }
        }
    }

    /**
     * A glasses process that restarted never saw the pending version request, so its answer
     * can never come. Ask the new process under the same id, and give it the whole timeout:
     * the old process may have used most of it before restarting.
     */
    private fun askRestartedGlassesForPendingVersionInfo() {
        val requestId =
            synchronized(oneShotLock) {
                val request = pendingVersionInfo ?: return
                request.accumulator = VersionInfoResponseAccumulator(request.requestId)
                request.pending.restartTimeout()
                request.requestId
            }
        deviceManager.requestVersionInfo(requestId)
    }

    /** The glasses refused the pending version request: its waiters fail now. */
    private fun handleVersionInfoFailed(data: Map<String, Any>) {
        synchronized(oneShotLock) {
            val request = pendingVersionInfo ?: return
            if (data["request_id"] != request.requestId) return
            pendingVersionInfo = null
            request.pending.reject(
                BluetoothSdkException(
                    "version_info_failed",
                    "The glasses refused the version request: ${data["code"]} ${data["message"] ?: ""}".trim(),
                ),
            )
        }
    }

    private fun handleVersionInfoForRequest(data: Map<String, Any>) {
        synchronized(oneShotLock) {
            val request = pendingVersionInfo ?: return
            when (val outcome = request.accumulator.accept(data)) {
                VersionInfoAccumulatorOutcome.Ignored -> Unit
                VersionInfoAccumulatorOutcome.Waiting -> Unit
                is VersionInfoAccumulatorOutcome.Complete -> {
                    if (pendingVersionInfo === request) {
                        pendingVersionInfo = null
                        request.pending.resolve(outcome.result)
                    }
                }
            }
        }
    }

    private fun dispatchBridgeEvent(eventName: String, data: Map<String, Any>) {
        when (eventName) {
            "log" -> dispatchToListeners { it.onLog(data["message"] as? String ?: data.toString()) }
            "button_press" -> {
                val event =
                    ButtonPressEvent(
                        buttonId = data["buttonId"] as? String ?: "",
                        pressType = data["pressType"] as? String ?: "",
                        timestamp = (data["timestamp"] as? Number)?.toLong(),
                        photo = data["photo"] as? String,
                        local = data["local"] == true,
                    )
                val givePhoto = onPress(event)
                dispatchToListeners { it.onButtonPress(event) }
                givePhoto?.let { deliver(it) }
            }
            "touch_event" -> {
                val event = TouchEvent(data)
                dispatchToListeners { it.onTouch(event) }
                if (event.isSwipe) {
                    dispatchToListeners { it.onSwipe(SwipeEvent(data)) }
                }
            }
            "head_up" -> dispatchToListeners { it.onHeadUpChanged(data["up"] as? Boolean ?: false) }
            "simulated_disconnect" -> {
                (data["reason"] as? String)?.let(analytics::noteSimulatedDisconnect)
                dispatchToListeners { it.onRawEvent(eventName, data) }
            }
            "voice_activity_detection_status" ->
                dispatchToListeners {
                    it.onVoiceActivityDetectionStatus(
                        VoiceActivityDetectionStatusEvent(
                            voiceActivityDetectionEnabled =
                                data["voiceActivityDetectionEnabled"] as? Boolean
                                    ?: BluetoothSdkDefaults.VOICE_ACTIVITY_DETECTION_ENABLED,
                            values = data,
                        )
                    )
                }
            "speaking_status" ->
                dispatchToListeners {
                    it.onSpeakingStatus(
                        SpeakingStatusEvent(
                            speaking = data["speaking"] as? Boolean ?: false,
                            values = data,
                        )
                    )
                }
            "battery_status" ->
                dispatchToListeners {
                    it.onBatteryStatus(
                        BatteryStatusEvent(
                            level = (data["level"] as? Number)?.toInt(),
                            charging = data["charging"] as? Boolean,
                            values = data,
                        )
                    )
                }
            "wifi_status_change" -> {
                val event = WifiStatusEvent(data)
                handleWifiStatusForRequests(event)
                dispatchToListeners { it.onWifiStatusChanged(event) }
            }
            "wifi_forget_result" -> {
                handleWifiForgetResultForRequests(data)
                dispatchToListeners { it.onRawEvent(eventName, data) }
            }
            "saved_wifi_networks" -> {
                handleSavedWifiNetworksForRequests(data)
                dispatchToListeners { it.onRawEvent(eventName, data) }
            }
            "wifi_protocol_session_ready" -> {
                resetWifiProtocolSession(
                    data["sid"] as? String ?: "",
                    "wifi_session_restarted",
                )
            }
            "glasses_session_changed" -> {
                resetWifiProtocolSession(
                    data["sid"] as? String ?: "",
                    "wifi_session_changed",
                )
                askRestartedGlassesForPendingVersionInfo()
                dispatchToListeners { it.onRawEvent(eventName, data) }
            }
            "wifi_scan_result" -> {
                val networks =
                    (data["networks"] as? List<*>)
                        ?.mapNotNull { (it as? Map<*, *>)?.stringKeyedMap() }
                        ?.map(WifiScanResult::fromMap)
                        ?: emptyList()
                val hasCompletionFlag =
                    data.containsKey("scanComplete") || data.containsKey("scan_complete")
                val scanComplete =
                    (data["scanComplete"] as? Boolean) ?: (data["scan_complete"] as? Boolean) ?: false
                val scanId = (data["scanId"] as? String)?.ifEmpty { null }
                if (scanId != null) {
                    handleCorrelatedWifiScanChunk(scanId, networks, scanComplete)
                } else {
                    // Old firmware: no correlation id, keep the pre-scanId heuristics.
                    updateWifiScanLatestResults(networks)
                    if (scanComplete || !hasCompletionFlag) {
                        handleWifiScanResultsForRequests(networks)
                    }
                }
                dispatchToListeners { it.onRawEvent(eventName, data) }
            }
            "hotspot_status_change" -> {
                val event = HotspotStatusEvent(data)
                handleHotspotStatusForRequests(event)
                dispatchToListeners { it.onHotspotStatusChanged(event) }
            }
            "hotspot_error" -> {
                val event = HotspotErrorEvent(data)
                handleHotspotErrorForRequests(event)
                dispatchToListeners { it.onHotspotError(event) }
            }
            "gallery_status" -> {
                val event = GalleryStatusEvent(data)
                synchronized(oneShotLock) {
                    pendingGalleryStatus?.resolve(event)
                }
                dispatchToListeners { it.onGalleryStatus(event) }
            }
            "pairing_info" -> {
                dispatchToListeners { it.onRawEvent(eventName, data) }
            }
            "photo_response" -> {
                val event = PhotoResponseEvent(data)
                handlePhotoResponseForRequests(event)
                photoCaptures[event.requestId]?.onResponse(event)
                val response = event.response
                if (response is PhotoResponse.Error && event.requestId == BluetoothSdkUsageTracker.LOCAL_PHOTO_REQUEST_ID) {
                    analytics.recordUsage { buttonPhotoFailed(response.errorCode) }
                }
                dispatchToListeners { it.onPhotoResponse(event) }
            }
            "photo_status" -> {
                val event = PhotoStatusEvent(data)
                photoCaptures[event.requestId]?.onStatus(event)
                dispatchToListeners { it.onPhotoStatus(event) }
            }
            "photo_preview" -> {
                val requestId = data["requestId"] as? String ?: ""
                val url = data["url"] as? String ?: ""
                photoCaptures[requestId]?.onPreview(
                    PhotoPreview(url, (data["width"] as? Number)?.toInt(), (data["height"] as? Number)?.toInt()),
                )
            }
            "glasses_ready" -> {
                if (buttonPhotos != null) sendButtonPhotos()
                resumeCaptures()
            }
            "camera_status" -> {
                val event = CameraStatusEvent(data)
                handleCameraStatusForRequests(event)
                dispatchToListeners { it.onCameraStatus(event) }
            }
            "video_recording_status" -> {
                val event = VideoRecordingStatusEvent(data)
                handleVideoRecordingStatusForRequests(event)
                val now = System.currentTimeMillis()
                analytics.recordUsage { videoStatus(event.requestId, event.status, event.success, now, discarded = event.data?.get("discarded") == true) }
                dispatchToListeners { it.onVideoRecordingStatus(event) }
            }
            "message_delivery_failed" -> {
                val event = MessageDeliveryFailedEvent(data)
                dispatchToListeners { it.onMessageDeliveryFailed(event) }
            }
            "media_success", "media_error" -> {
                val event = MediaUploadEvent(data)
                handleMediaUploadForRequests(event)
                dispatchToListeners { it.onMediaUpload(event) }
            }
            "rgb_led_control_response" -> {
                val event = RgbLedControlResponseEvent(data)
                handleRgbLedResponseForRequests(event)
                dispatchToListeners { it.onRgbLedControlResponse(event) }
            }
            "stream_control_ready" -> {
                streamSession.ready(data["sid"] as? String, (data["streamControlVersion"] as? Number)?.toInt())
            }
            "stream_status" -> {
                if (data.containsKey("revision") && !streamSession.accept(data)) return
                val event = StreamStatusEvent(data)
                handleStreamStatusForRequests(event)
                recordStreamStatus(event)
                dispatchToListeners { it.onStreamStatus(event) }
            }
            "ota_start_ack" -> {
                val event = OtaStartAckEvent.fromMap(data + mapOf("type" to "ota_start_ack"))
                synchronized(oneShotLock) {
                    pendingOtaStart?.resolve(event)
                }
                dispatchToListeners { it.onOtaStartAck(event) }
            }
            "ota_status" -> {
                val resultValues = data + mapOf("type" to "ota_status")
                val event = OtaStatusEvent.fromMap(resultValues)
                synchronized(oneShotLock) {
                    pendingOtaQuery?.resolve(OtaQueryResult(resultValues))
                    otaStartRejectionErrorCode(event)?.let { errorCode ->
                        pendingOtaStart?.reject(
                            BluetoothSdkException(errorCode, "Glasses rejected OTA start: $errorCode")
                        )
                    }
                }
                if (analytics.isEnabled) {
                    val glasses = getRawGlassesStatus()
                    val now = System.currentTimeMillis()
                    analytics.recordUsage {
                        otaStatus(
                            sessionId = event.sessionId,
                            status = event.status,
                            stepType = event.stepType,
                            totalSteps = event.totalSteps,
                            errorMessage = event.errorMessage,
                            fromBuildNumber = glasses.buildNumber,
                            fromBesFirmwareVersion = glasses.besFirmwareVersion,
                            fromMtkFirmwareVersion = glasses.mtkFirmwareVersion,
                            nowMs = now,
                        )
                    }
                }
                dispatchToListeners { it.onOtaStatus(event) }
            }
            "bes_crash_detected" -> {
                val event = BesCrashDetectedEvent(data + mapOf("type" to "bes_crash_detected"))
                dispatchToListeners { it.onBesCrashDetected(event) }
            }
            // Request-scoped: consumed by the waiting sendBesCrashReported call, never a listener event.
            "bes_crash_reported_ack" -> besCrashReports.onAck(data)
            // Request-scoped: consumed by the waiting setUnwornPowerOffTimeout call; the value
            // itself reaches listeners as wear settings.
            // A read (`cs_upto {}` on connect) answers ok with the value held, which can differ
            // from the one being set: only an answer to the set settles it.
            "unworn_power_off_timeout_result" -> {
                if (WearStore.answersTimeoutSet(data, pendingUnwornPowerOffTimeoutMs)) {
                    pendingUnwornPowerOffTimeout?.resolve(data)
                }
            }
            "mic_health" -> {
                dispatchToListeners { it.onMicHealth(MicHealthEvent.fromMap(data)) }
            }
            "settings_ack" -> {
                val event = SettingsAckEvent(data)
                handleSettingsAckForRequests(event)
                dispatchToListeners { it.onSettingsAck(event) }
            }
            "version_info_failed" -> handleVersionInfoFailed(data)
            "version_info" -> {
                if (data["versionInfoType"] == "version_info_1" || data["versionInfoType"] == "version_info") {
                    applyWifiProtocolCapabilities(data)
                }
                val event = VersionInfoResult.fromMap(data)
                handleVersionInfoForRequest(data)
                dispatchToListeners { it.onVersionInfo(event) }
            }
            "mic_pcm" -> {
                val event = MicPcmEvent(data)
                if (event.pcm.isNotEmpty()) {
                    dispatchToListeners { it.onMicPcm(event) }
                }
            }
            "mic_lc3" -> {
                val event = MicLc3Event(data)
                if (event.lc3.isNotEmpty()) {
                    dispatchToListeners { it.onMicLc3(event) }
                }
            }
            "local_transcription" ->
                dispatchToListeners {
                    it.onLocalTranscription(
                        LocalTranscriptionEvent(
                            text = data["text"] as? String ?: "",
                            isFinal = data["isFinal"] as? Boolean ?: false,
                            values = data,
                        )
                    )
                }
            "compatible_glasses_search_stop" ->
                dispatchToListeners { it.onScanStopped(ScanStopReason.COMPLETED) }
            "pair_failure" ->
                dispatchToListeners {
                    it.onError(
                        BluetoothError(
                            code = "pair_failure",
                            message = data["error"] as? String ?: data.toString(),
                            failureCode = data["code"] as? String,
                        )
                    )
                }
            else -> dispatchToListeners { it.onRawEvent(eventName, data) }
        }
    }

    private fun recordStreamStatus(event: StreamStatusEvent) {
        if (!analytics.isEnabled) return
        val status = event.status
        val attempt =
            when (status) {
                is StreamStatus.Reconnecting -> status.attempt
                is StreamStatus.Reconnected -> status.attempt
                else -> null
            }
        val errorDetails = event.errorDetails ?: (status as? StreamStatus.Error)?.errorDetails
        val now = System.currentTimeMillis()
        analytics.recordUsage {
            streamStatus(
                streamId = event.streamId,
                state = event.state.value,
                terminal = event.terminal,
                reconnectAttempt = attempt,
                bitrate = event.stats?.bitrate,
                fps = event.stats?.fps,
                droppedFrames = event.stats?.droppedFrames,
                temperatureC = event.stats?.temperatureC,
                errorDetails = errorDetails,
                nowMs = now,
            )
        }
    }

    private fun glassesNetwork(): String {
        val glasses = getRawGlassesStatus()
        return when {
            glasses.hotspot is HotspotStatus.Enabled -> "hotspot"
            glasses.wifi is WifiStatus.Connected -> "wifi"
            else -> "none"
        }
    }

    private fun isPhoneBluetoothOff(): Boolean =
        try {
            (appContext.getSystemService(Context.BLUETOOTH_SERVICE) as? BluetoothManager)?.adapter?.isEnabled == false
        } catch (_: Exception) {
            false
        }

    /**
     * Runs a glasses command and reports its latency and outcome to usage
     * analytics. Cancellation is the caller giving up, not a command outcome, so
     * it is not reported.
     */
    private inline fun <T> withUsageOutcome(
        record: (latencyMs: Long, errorCode: String?, result: T?) -> Unit,
        block: () -> T,
    ): T {
        val startedAt = System.currentTimeMillis()
        val result =
            try {
                block()
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                if (analytics.isEnabled) {
                    val errorCode = (error as? BluetoothSdkException)?.code ?: error.javaClass.simpleName
                    record(System.currentTimeMillis() - startedAt, errorCode, null)
                }
                throw error
            }
        if (analytics.isEnabled) record(System.currentTimeMillis() - startedAt, null, result)
        return result
    }

    private fun dispatchToListeners(callback: (MentraBluetoothSdkListener) -> Unit) {
        val snapshot = synchronized(listeners) { listeners.toList() }
        deliver { snapshot.forEach { listener -> runCatching { callback(listener) } } }
    }

    /** Runs the app's code where it asked for its callbacks. Its exceptions should not crash Bluetooth event delivery. */
    private fun deliver(callback: () -> Unit) {
        val deliver = { runCatching(callback); Unit }
        if (config.deliverCallbacksOnMainThread && Looper.myLooper() != Looper.getMainLooper()) {
            mainHandler.post(deliver)
        } else {
            deliver()
        }
    }

    private fun handleStreamStatusForRequests(event: StreamStatusEvent) {
        val startMatch = matchingStreamStart(event)
        if (startMatch != null) {
            val (streamId, start) = startMatch
            // Preemption may only be inferred from states the glasses emit AFTER
            // start_stream has run stopAllServices() (see PREEMPTION_PROVEN_STATES).
            // ERROR must not fire it: a command-level preflight rejection (missing
            // URL, low battery, no WiFi) carries this start's streamId but is sent
            // BEFORE stopAllServices, so older starts were not preempted — and
            // rejecting one that already resolved and started its keep-alive
            // monitor would strand a live stream without keep-alives. STOPPED
            // must not fire it either: it is the stop-ack shape and proves
            // nothing about the start path having run.
            if (!event.streamId.isNullOrBlank() && event.state in PREEMPTION_PROVEN_STATES) {
                rejectPreemptedStreamStarts(start.seq)
            }
            when (event.state) {
                // `reconnected` also proves the stream is live: when an async start
                // failure triggers the glasses' publisher retry, a successful retry
                // reports `reconnected` instead of `streaming`.
                StreamState.STREAMING,
                StreamState.RECONNECTED -> {
                    pendingStreamStarts.remove(streamId, start)
                    start.pending.resolve(event)
                }
                StreamState.RECONNECT_FAILED,
                StreamState.STOPPED -> {
                    pendingStreamStarts.remove(streamId, start)
                    start.pending.reject(
                        streamStatusException(start.lastError ?: event, "stream_start_failed")
                    )
                }
                StreamState.ERROR -> {
                    if (!event.streamId.isNullOrBlank() && event.willRetry == true) {
                        // The glasses flag errors their publisher will retry with
                        // `willRetry` (emitting side lands in PR #3488), so keep the
                        // start pending for the retry's verdict — `reconnected` or
                        // `streaming` on success, `reconnect_failed` or the
                        // streamId-less `stopped` wind-down (which reports these
                        // stashed details) on failure.
                        start.lastError = event
                    } else {
                        // An id-less error is the glasses' command-level rejection
                        // (missing URL, low battery, no WiFi) emitted before any
                        // publisher starts; an id-carrying error without `willRetry`
                        // is terminal (`camera_busy` emits an error and nothing else).
                        // Old firmware never sends `willRetry`, so its errors always
                        // fail fast here — the shipped pre-#3487 Android behavior.
                        pendingStreamStarts.remove(streamId, start)
                        start.pending.reject(streamStatusException(event, "stream_start_failed"))
                    }
                }
                else -> Unit
            }
        }

        val stop = synchronized(oneShotLock) { pendingStreamStop }
        if (stop != null && streamStatusMatches(event, stop.streamId)) {
            when {
                isAlreadyStoppedStreamStatus(event) -> {
                    synchronized(oneShotLock) {
                        if (pendingStreamStop === stop) {
                            pendingStreamStop = null
                        }
                    }
                    rejectStreamStartsSupersededByStop(stop.seq)
                    stop.pending.resolve(stoppedStreamEvent(event, stop.streamId))
                }
                event.state == StreamState.ERROR || event.state == StreamState.RECONNECT_FAILED -> {
                    synchronized(oneShotLock) {
                        if (pendingStreamStop === stop) {
                            pendingStreamStop = null
                        }
                    }
                    stop.pending.reject(streamStatusException(event, "stream_stop_failed"))
                }
                else -> Unit
            }
        }
    }

    // The glasses process BLE commands FIFO and every start_stream begins by
    // stopping whatever runs, so an id-carrying status for start X in one of
    // these states proves every lower-seq start has already been preempted.
    // Their only verdict on current firmware is a streamId-less stopped, which
    // the id-less heuristic deliberately ignores — without this they would run
    // out the 30s timeout instead of failing fast.
    private fun rejectPreemptedStreamStarts(winnerSeq: Long) {
        for ((streamId, start) in pendingStreamStarts) {
            if (start.seq < winnerSeq && pendingStreamStarts.remove(streamId, start)) {
                start.pending.reject(
                    BluetoothSdkException(
                        "stream_preempted",
                        "start stream $streamId was preempted by a newer start_stream; " +
                            "the glasses run a single stream and the last request wins.",
                    )
                )
            }
        }
    }

    // The glasses process BLE commands FIFO, so this stop's ack also settles
    // every start sent before it: whatever those starts brought up (or would
    // have brought up) has been stopped, and no further status will arrive
    // for them. Without this they would run out the 30s start timeout.
    // Starts sent after the stop keep waiting for their own statuses.
    private fun rejectStreamStartsSupersededByStop(stopSeq: Long) {
        for ((streamId, start) in pendingStreamStarts) {
            if (start.seq < stopSeq && pendingStreamStarts.remove(streamId, start)) {
                start.pending.reject(
                    BluetoothSdkException(
                        "stream_stopped",
                        "start stream $streamId was superseded by a stop_stream issued after it.",
                    )
                )
            }
        }
    }

    private fun matchingStreamStart(event: StreamStatusEvent): Pair<String, PendingStreamStart>? {
        val streamId = event.streamId
        if (!streamId.isNullOrBlank()) {
            val start = pendingStreamStarts[streamId] ?: return null
            return streamId to start
        }
        if (event.state == StreamState.ERROR) {
            // An id-less error is a command-level preflight rejection (missing
            // URL, low battery, no WiFi) emitted synchronously, while lifecycle
            // statuses arrive async — so with overlapping starts the wire is
            // genuinely ambiguous about which start it answers. Attribute it to
            // the newest pending start: the common case is a later start
            // failing preflight while an earlier one is already emitting
            // lifecycle statuses, and at worst this swaps which start carries
            // the error instead of letting both time out.
            val entry = pendingStreamStarts.entries.maxByOrNull { it.value.seq } ?: return null
            return entry.key to entry.value
        }
        if (pendingStreamStarts.size == 1) {
            // firstOrNull: timeouts and other handler threads mutate the
            // ConcurrentHashMap concurrently, so the map can empty between the
            // size check and this read; bail out instead of throwing.
            val entry = pendingStreamStarts.entries.firstOrNull() ?: return null
            // A streamId-less STOPPED is the glasses' stop-ack for a PREVIOUS
            // stream (their stop ack carries no streamId), not a verdict on the
            // pending start — a start_stream that replaces a running publisher
            // emits exactly this sequence (stopped -> initializing -> streaming).
            // Attributing it here would reject a start that is about to succeed.
            // After a stashed `willRetry` error for the pending start, though,
            // the stopped is the retrying publisher's wind-down (the stop-ack
            // always precedes any status for the new start), so it is that
            // start's verdict.
            if (event.state == StreamState.STOPPED && entry.value.lastError == null) {
                return null
            }
            return entry.key to entry.value
        }
        return null
    }

    private fun streamStatusMatches(event: StreamStatusEvent, streamId: String?): Boolean =
        streamId.isNullOrBlank() || event.streamId.isNullOrBlank() || event.streamId == streamId

    private fun isAlreadyStoppedStreamStatus(event: StreamStatusEvent): Boolean {
        if (event.state == StreamState.STOPPED) {
            return true
        }
        val details = (event.status as? StreamStatus.Error)?.errorDetails?.lowercase()
        return details in setOf("not_streaming", "already_stopped", "not streaming")
    }

    private fun stoppedStreamEvent(event: StreamStatusEvent, streamId: String?): StreamStatusEvent =
        StreamStatusEvent(
            StreamStatus.Lifecycle(
                state = StreamState.STOPPED,
                streamId = event.streamId ?: streamId,
                timestamp = event.status.timestamp ?: System.currentTimeMillis(),
                resolvedConfig = event.resolvedConfig,
            )
        )

    private fun streamStatusException(event: StreamStatusEvent, code: String): BluetoothSdkException {
        val details = (event.status as? StreamStatus.Error)?.errorDetails
            ?: "Stream status ${event.state.value}"
        return BluetoothSdkException(code, details)
    }

    private fun handlePhotoResponseForRequests(event: PhotoResponseEvent) {
        val pending = pendingPhotoRequests[event.requestId] ?: return
        when (val response = event.response) {
            is PhotoResponse.Success -> pending.resolve(event)
            is PhotoResponse.Error ->
                pending.reject(
                    BluetoothSdkException(
                        response.errorCode ?: "photo_request_failed",
                        response.errorMessage,
                    )
                )
        }
    }

    private fun handleCameraStatusForRequests(event: CameraStatusEvent) {
        val pending = pendingCameraStatusRequests[event.requestId] ?: return
        when (event.state.lowercase()) {
            "ready" -> pending.resolve(event)
            "error" ->
                pending.reject(
                    BluetoothSdkException(
                        event.errorCode ?: "camera_warm_up_failed",
                        event.errorMessage ?: "Camera warm-up failed.",
                    )
                )
            // "warming"/"stopped" are progress updates; leave the pending promise alone.
            else -> {}
        }
    }

    private fun handleVideoRecordingStatusForRequests(event: VideoRecordingStatusEvent) {
        val request = pendingVideoRecordingRequests[event.requestId] ?: return
        if (event.success) {
            if (event.status == request.expectedStatus) {
                if (request.waitForUpload && event.data?.get("discarded") == true) {
                    request.pending.reject(BluetoothSdkException("video_discarded", "Pairing discarded this recording before upload."))
                } else if (request.waitForUpload) {
                    request.stoppedEvent = event
                    if (request.uploadSucceeded) {
                        request.pending.resolve(event)
                    }
                } else {
                    request.pending.resolve(event)
                }
            }
        } else {
            request.pending.reject(
                BluetoothSdkException(
                    event.status.ifBlank { "video_recording_failed" },
                    event.details ?: "Video recording command failed.",
                )
            )
        }
    }

    private fun handleMediaUploadForRequests(event: MediaUploadEvent) {
        if (!event.isVideo) return
        val request = pendingVideoRecordingRequests[event.requestId] ?: return
        if (!request.waitForUpload) return
        if (event.isSuccess) {
            val stoppedEvent = request.stoppedEvent
            if (stoppedEvent != null) {
                request.pending.resolve(stoppedEvent)
            } else {
                request.uploadSucceeded = true
            }
        } else {
            request.pending.reject(
                BluetoothSdkException(
                    "video_upload_failed",
                    event.errorMessage ?: "Video upload failed.",
                )
            )
        }
    }

    private fun handleRgbLedResponseForRequests(event: RgbLedControlResponseEvent) {
        val pending = pendingRgbLedRequests[event.requestId] ?: return
        if (event.state == "success") {
            pending.resolve(event)
        } else {
            pending.reject(
                BluetoothSdkException(
                    event.errorCode ?: "rgb_led_control_failed",
                    event.errorMessage ?: event.errorCode ?: "RGB LED command failed.",
                )
            )
        }
    }

    private fun handleSettingsAckForRequests(event: SettingsAckEvent) {
        val pending = pendingSettingsRequests[event.requestId] ?: return
        if (isFailureStatus(event.status)) {
            pending.reject(
                BluetoothSdkException(
                    event.errorCode ?: "${event.setting.ifBlank { "settings" }}_failed",
                    event.errorMessage ?: "Settings command ${event.setting.ifBlank { event.requestId }} failed.",
                )
            )
        } else {
            pending.resolve(event)
        }
    }

    private fun isFailureStatus(status: String): Boolean =
        status.lowercase() in setOf("error", "failed", "failure", "rejected")

    private fun handleWifiScanResultsForRequests(results: List<WifiScanResult>) {
        val request = synchronized(oneShotLock) { pendingWifiScan } ?: return
        synchronized(oneShotLock) {
            if (pendingWifiScan === request) {
                pendingWifiScan = null
            }
        }
        request.pending.resolve(results)
    }

    // scanId-echoing glasses: results for another scan are ignored instead of
    // resolving the pending request, and matching chunks accumulate until the
    // glasses flag the scan complete.
    private fun handleCorrelatedWifiScanChunk(
        scanId: String,
        results: List<WifiScanResult>,
        scanComplete: Boolean,
    ) {
        val request: PendingWifiScan
        val accumulated: List<WifiScanResult>
        synchronized(oneShotLock) {
            request = pendingWifiScan?.takeIf { it.scanId == scanId } ?: return
            for (network in results) {
                if (request.accumulated.none { it.ssid == network.ssid }) {
                    request.accumulated.add(network)
                }
            }
            accumulated = request.accumulated.toList()
            if (accumulated.isNotEmpty()) {
                request.latestResults = accumulated
            }
            if (!scanComplete) return
            if (pendingWifiScan === request) {
                pendingWifiScan = null
            }
        }
        request.pending.resolve(accumulated)
    }

    private fun updateWifiScanLatestResults(results: List<WifiScanResult>) {
        if (results.isEmpty()) return
        synchronized(oneShotLock) {
            pendingWifiScan?.latestResults = results
        }
    }

    private fun handleWifiStatusForRequests(event: WifiStatusEvent) {
        val connectRequest = synchronized(oneShotLock) { pendingWifiStatus }
        // A wifi_status carrying the explicit error field is the glasses' failure
        // verdict for the in-flight connect: reject now instead of running out the
        // request timeout. Only the error field counts as failure — the glasses'
        // connect sequence emits a debounced bare connected=false ~1-2s after
        // credentials while association is still in progress, and rejecting on that
        // would kill every connect attempt early.
        if (connectRequest != null && event.error != null) {
            synchronized(oneShotLock) {
                if (pendingWifiStatus === connectRequest) {
                    pendingWifiStatus = null
                }
            }
            connectRequest.pending.reject(
                BluetoothSdkException(
                    event.error,
                    "Glasses failed to join \"${connectRequest.ssid}\": ${event.error}",
                )
            )
            return
        }
        if (connectRequest != null && wifiStatusMatchesConnect(event.status, connectRequest.ssid)) {
            synchronized(oneShotLock) {
                if (pendingWifiStatus === connectRequest) {
                    pendingWifiStatus = null
                }
            }
            connectRequest.pending.resolve(event)
            return
        }

        // Forget never settles from link state: modern requests require a correlated result,
        // while legacy requests resolve as unverified at accepted dispatch.
    }

    private fun handleWifiForgetResultForRequests(data: Map<String, Any>) {
        val request = synchronized(oneShotLock) { pendingWifiForget } ?: return
        if (request.mode != WifiRequestMode.MODERN) return
        val version =
            synchronized(oneShotLock) {
                if (request.epoch != wifiSessionCapabilities.epoch) return
                (wifiSessionCapabilities.forgetResult as? WifiProtocolCapability.Supported)?.version
            } ?: return
        val result =
            parseWifiForgetResult(
                request.requestId,
                request.sid,
                request.ssid,
                version,
                data,
            ) ?: return

        synchronized(oneShotLock) {
            if (pendingWifiForget !== request || request.epoch != wifiSessionCapabilities.epoch) {
                return
            }
            pendingWifiForget = null
        }
        request.pending.resolve(result)
    }

    private fun handleSavedWifiNetworksForRequests(data: Map<String, Any>) {
        val request = synchronized(oneShotLock) { pendingSavedWifiNetworks } ?: return
        if (request.mode != WifiRequestMode.MODERN) return
        val version =
            synchronized(oneShotLock) {
                if (request.epoch != wifiSessionCapabilities.epoch) return
                (wifiSessionCapabilities.savedNetworks as? WifiProtocolCapability.Supported)?.version
            } ?: return
        val result =
            parseSavedWifiNetworks(
                request.requestId,
                request.sid,
                version,
                data,
            ) ?: return
        synchronized(oneShotLock) {
            if (pendingSavedWifiNetworks !== request || request.epoch != wifiSessionCapabilities.epoch) {
                return
            }
            pendingSavedWifiNetworks = null
        }
        request.pending.resolve(result)
    }

    private fun wifiStatusMatchesConnect(status: WifiStatus, ssid: String): Boolean =
        status is WifiStatus.Connected && status.ssid == ssid

    private fun dispatchWifiForgetIfReady(request: PendingWifiForgetRequest) {
        synchronized(oneShotLock) {
            if (pendingWifiForget !== request || request.epoch != wifiSessionCapabilities.epoch ||
                request.mode == WifiRequestMode.DISCOVERING || request.commandSent) return
            if (request.mode == WifiRequestMode.UNSUPPORTED) {
                request.pending.reject(BluetoothSdkException("wifi_protocol_unsupported", "Unsupported WiFi forget protocol version."))
                return
            }
            request.sid = wifiSessionCapabilities.sessionId
            val legacy = request.mode == WifiRequestMode.LEGACY
            val forget = {
                request.commandSent = deviceManager.forgetWifiNetwork(
                    request.ssid,
                    request.requestId.takeIf { request.mode == WifiRequestMode.MODERN },
                    request.sid.takeIf { request.mode == WifiRequestMode.MODERN },
                )
            }
            // Legacy glasses send no result: resolve once they received it.
            val settleLegacy = { delivered: Boolean ->
                if (delivered) request.pending.resolve(legacyWifiForgetResult(request.ssid))
                else request.pending.reject(
                    BluetoothSdkException("not_delivered", "The glasses didn't receive the WiFi forget request."),
                )
            }
            val sgc = deviceManager.sgc
            if (legacy && sgc != null) {
                sgc.sendForDelivery(forget) { delivered -> if (request.commandSent) settleLegacy(delivered) }
            } else {
                forget()
            }
            if (!request.commandSent) {
                request.pending.reject(BluetoothSdkException("dispatch_failed", "No active glasses transport accepted WiFi forget."))
            } else if (legacy) {
                pendingWifiForget = null
                if (sgc == null) settleLegacy(true)
            }
        }
    }

    private fun dispatchSavedWifiNetworksIfReady(request: PendingSavedWifiNetworks) {
        synchronized(oneShotLock) {
            if (pendingSavedWifiNetworks !== request || request.epoch != wifiSessionCapabilities.epoch ||
                request.mode != WifiRequestMode.MODERN || request.commandSent) return
            request.sid = wifiSessionCapabilities.sessionId
            request.commandSent = deviceManager.requestSavedWifiNetworks(request.requestId, request.sid)
            if (!request.commandSent) {
                request.pending.reject(BluetoothSdkException("dispatch_failed", "No active glasses transport accepted saved WiFi request."))
            }
        }
    }

    private fun applyWifiProtocolCapabilities(data: Map<String, Any>) {
        var forgetToDispatch: PendingWifiForgetRequest? = null
        var savedToDispatch: PendingSavedWifiNetworks? = null
        var unsupportedSaved: PendingSavedWifiNetworks? = null
        synchronized(oneShotLock) {
            wifiSessionCapabilities.applyVersionInfo1(data)
            pendingWifiForget?.takeIf { it.epoch == wifiSessionCapabilities.epoch }?.let { request ->
                if (request.mode == WifiRequestMode.DISCOVERING) {
                    request.mode = wifiSessionCapabilities.forgetMode()
                    forgetToDispatch = request
                }
            }
            pendingSavedWifiNetworks?.takeIf { it.epoch == wifiSessionCapabilities.epoch }?.let { request ->
                if (request.mode == WifiRequestMode.DISCOVERING) {
                    request.mode = wifiSessionCapabilities.savedNetworksMode()
                    if (request.mode == WifiRequestMode.LEGACY || request.mode == WifiRequestMode.UNSUPPORTED) {
                        pendingSavedWifiNetworks = null
                        unsupportedSaved = request
                    } else {
                        savedToDispatch = request
                    }
                }
            }
        }
        unsupportedSaved?.let { request ->
            request.pending.resolve(
                SavedWifiNetworksResult(
                    outcome = SavedWifiNetworksOutcome.UNSUPPORTED,
                    networks = emptyList(),
                    error = "saved_wifi_networks_unsupported",
                )
            )
        }
        forgetToDispatch?.let(::dispatchWifiForgetIfReady)
        savedToDispatch?.let(::dispatchSavedWifiNetworksIfReady)
    }

    private fun resetWifiProtocolSession(sessionId: String, code: String) {
        val error = BluetoothSdkException(code, "The glasses WiFi protocol session changed.")
        val pendingToReject = mutableListOf<PendingResponse<*>>()
        synchronized(oneShotLock) {
            wifiSessionCapabilities.reset(sessionId)
            pendingWifiStatus?.pending?.let(pendingToReject::add)
            pendingWifiForget?.pending?.let(pendingToReject::add)
            pendingSavedWifiNetworks?.pending?.let(pendingToReject::add)
            pendingWifiScan?.pending?.let(pendingToReject::add)
            pendingHotspotStatus?.pending?.let(pendingToReject::add)
            pendingWifiStatus = null
            pendingWifiForget = null
            pendingSavedWifiNetworks = null
            pendingWifiScan = null
            pendingHotspotStatus = null
        }
        pendingToReject.forEach { it.reject(error) }
    }

    private fun handleHotspotStatusForRequests(event: HotspotStatusEvent) {
        val request = synchronized(oneShotLock) { pendingHotspotStatus } ?: return
        if (!hotspotStatusMatches(event.status, request.enabled)) return
        synchronized(oneShotLock) {
            if (pendingHotspotStatus === request) {
                pendingHotspotStatus = null
            }
        }
        request.pending.resolve(event)
    }

    private fun hotspotStatusMatches(status: HotspotStatus, enabled: Boolean): Boolean =
        if (enabled) {
            status is HotspotStatus.Enabled
        } else {
            status == HotspotStatus.Disabled
        }

    private fun handleHotspotErrorForRequests(event: HotspotErrorEvent) {
        val request = synchronized(oneShotLock) { pendingHotspotStatus } ?: return
        synchronized(oneShotLock) {
            if (pendingHotspotStatus === request) {
                pendingHotspotStatus = null
            }
        }
        request.pending.reject(
            BluetoothSdkException(
                "hotspot_command_failed",
                event.message ?: "Hotspot command failed.",
            )
        )
    }


}

/** OTA status messages are not request-correlated, so only known pre-ack failures settle a start. */
internal fun otaStartRejectionErrorCode(event: OtaStatusEvent): String? =
    if (
        event.status.equals("failed", ignoreCase = true) &&
            event.errorMessage.equals("battery_low", ignoreCase = true)
    ) {
        "battery_low"
    } else {
        null
    }
