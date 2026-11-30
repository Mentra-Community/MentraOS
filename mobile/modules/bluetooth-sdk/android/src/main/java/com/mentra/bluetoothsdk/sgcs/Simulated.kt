package com.mentra.bluetoothsdk.sgcs

import com.mentra.bluetoothsdk.BluetoothSdkDefaults
import com.mentra.bluetoothsdk.Bridge
import com.mentra.bluetoothsdk.DeviceManager
import com.mentra.bluetoothsdk.PhotoRequest
import com.mentra.bluetoothsdk.DeviceStore
import com.mentra.bluetoothsdk.SimulatedDisplayEvent
import com.mentra.bluetoothsdk.SimulatedDisplayEventKind
import com.mentra.bluetoothsdk.SimulatedGlasses
import com.mentra.bluetoothsdk.TouchGesture
import com.mentra.bluetoothsdk.simulated.SimulatedAudioStreamMode
import com.mentra.bluetoothsdk.simulated.SimulatedConnectionTiming
import com.mentra.bluetoothsdk.simulated.SimulatedDeviceProfile
import com.mentra.bluetoothsdk.simulated.SimulatedDeviceProfiles
import com.mentra.bluetoothsdk.simulated.SimulatedScanOutcome
import com.mentra.bluetoothsdk.utils.ConnTypes
import com.mentra.bluetoothsdk.utils.DeviceTypes
import java.util.concurrent.CopyOnWriteArrayList

class Simulated(
    private val profile: SimulatedDeviceProfile = SimulatedDeviceProfiles.default(),
) : SGCManager() {

    private val displayEvents = CopyOnWriteArrayList<SimulatedDisplayEvent>()
    @Volatile private var scanOutcome = profile.scan.outcome
    @Volatile private var connectionTiming = profile.connection.timing
    @Volatile private var audioStreamMode = profile.audio.streamMode

    init {
        type = DeviceTypes.SIMULATED
        hasMic = profile.audio.hasMic
        DeviceStore.apply("glasses", "fullyBooted", profile.connection.initialConnected)
        DeviceStore.apply("glasses", "connected", profile.connection.initialConnected)
        DeviceStore.apply(
            "glasses",
            "connectionState",
            if (profile.connection.initialConnected) ConnTypes.CONNECTED else ConnTypes.DISCONNECTED,
        )
        DeviceStore.apply("glasses", "micEnabled", false)
        DeviceStore.apply(
            "glasses",
            "voiceActivityDetectionEnabled",
            BluetoothSdkDefaults.VOICE_ACTIVITY_DETECTION_ENABLED
        )
        DeviceStore.apply("glasses", "batteryLevel", profile.behavior.batteryPercent)
    }

    private fun record(event: SimulatedDisplayEvent) {
        displayEvents.add(event)
    }

    // Audio Control
    override fun setMicEnabled(enabled: Boolean) {
        Bridge.log("setMicEnabled enabled=$enabled")
        DeviceStore.apply("glasses", "micEnabled", enabled && profile.audio.hasMic)
    }

    override fun sortMicRanking(list: MutableList<String>): MutableList<String> {
        return list
    }

    // Camera & Media
    override fun uploadPhoto(request: PhotoRequest) {
        Bridge.log("uploadPhoto save=${request.save}, sound=${request.sound}")
    }

    override fun startStream(message: MutableMap<String, Any>) {
        Bridge.log("startStream")
    }

    override fun stopStream() {
        Bridge.log("stopStream")
    }

    override fun sendStreamKeepAlive(message: MutableMap<String, Any>) {
        Bridge.log("sendStreamKeepAlive")
    }

    override fun startVideoRecording(requestId: String, save: Boolean, sound: Boolean) {
        Bridge.log("startVideoRecording sound=$sound")
    }

    override fun stopVideoRecording(requestId: String) {
        Bridge.log("stopVideoRecording")
    }

    // Button Settings
    override fun sendButtonPhotoSettings() {
        Bridge.log("sendButtonPhotoSettings")
    }

    override fun sendButtonVideoRecordingSettings() {
        Bridge.log("sendButtonVideoRecordingSettings")
    }

    override fun sendButtonMaxRecordingTime() {
        Bridge.log("sendButtonMaxRecordingTime")
    }

    override fun sendCameraFovSetting() {
        Bridge.log("sendCameraFovSetting")
    }

    // Display Control
    override fun setBrightness(level: Int, autoMode: Boolean) {
        Bridge.log("setBrightness")
    }

    override fun clearDisplay() {
        Bridge.log("clearDisplay")
        record(SimulatedDisplayEvent(SimulatedDisplayEventKind.CLEAR))
    }

    override fun sendText(text: String) {
        Bridge.log("sendText")
        record(SimulatedDisplayEvent(SimulatedDisplayEventKind.TEXT, text = text))
    }

    override fun sendTextWall(text: String) {
        Bridge.log("sendTextWall")
        record(SimulatedDisplayEvent(SimulatedDisplayEventKind.TEXT_WALL, text = text))
    }

    override fun sendDoubleTextWall(top: String, bottom: String) {
        Bridge.log("sendDoubleTextWall")
        record(SimulatedDisplayEvent(SimulatedDisplayEventKind.DOUBLE_TEXT_WALL, top = top, bottom = bottom))
    }

    override fun displayBitmap(
            base64ImageData: String,
            x: Int?,
            y: Int?,
            width: Int?,
            height: Int?
    ): Boolean {
        Bridge.log("displayBitmap")
        record(SimulatedDisplayEvent(SimulatedDisplayEventKind.BITMAP, base64ImageData = base64ImageData))
        return false
    }

    override fun showDashboard() {
        Bridge.log("showDashboard")
    }

    override fun setDashboardPosition(height: Int, depth: Int) {
        Bridge.log("setDashboardPosition")
    }

    // Device Control
    override fun setHeadUpAngle(angle: Int) {
        Bridge.log("setHeadUpAngle")
    }

    override fun getBatteryStatus() {
        Bridge.log("getBatteryStatus")
        Bridge.sendBatteryStatus(profile.behavior.batteryPercent, false)
    }

    override fun setSilentMode(enabled: Boolean) {
        Bridge.log("setSilentMode")
    }

    override fun exit() {
        Bridge.log("exit")
    }

    override fun sendShutdown() {
        Bridge.log("sendShutdown - not supported on Simulated")
    }

    override fun sendReboot() {
        Bridge.log("sendReboot - not supported on Simulated")
    }

    override fun sendRgbLedControl(
            requestId: String,
            packageName: String?,
            action: String,
            color: String?,
            onDurationMs: Int,
            offDurationMs: Int,
            count: Int
    ) {
        Bridge.log("sendRgbLedControl - not supported on Simulated")
        Bridge.sendRgbLedControlResponse(requestId, false, "device_not_supported")
    }

    // Connection Management
    override fun disconnect() {
        Bridge.log("disconnect")
        applyConnectionState(connected = false)
    }

    override fun forget() {
        Bridge.log("forget")
        Bridge.removeDiscoveredDevice(DeviceTypes.SIMULATED, profile.name)
    }

    override fun findCompatibleDevices() {
        Bridge.log("findCompatibleDevices outcome=$scanOutcome")
        when (scanOutcome) {
            SimulatedScanOutcome.FOUND -> Bridge.sendDiscoveredDevice(
                deviceModel = DeviceTypes.SIMULATED,
                deviceName = profile.name,
                deviceAddress = profile.scan.address,
                rssi = profile.scan.rssi,
                projectName = profile.scan.projectName,
            )

            SimulatedScanOutcome.NOT_FOUND -> Bridge.removeDiscoveredDevice(
                DeviceTypes.SIMULATED,
                profile.name,
            )
        }
    }

    override fun stopScan() {
        Bridge.log("stopScan")
        Bridge.removeDiscoveredDevice(DeviceTypes.SIMULATED, profile.name)
    }

    override fun connectById(id: String) {
        Bridge.log("connectById id=$id")
        if (connectionTiming == SimulatedConnectionTiming.STALLED) {
            Bridge.log("connectById stalled by script")
            return
        }
        applyConnectionState(connected = true)
    }

    override fun getConnectedBluetoothName(): String {
        return if (DeviceStore.get("glasses", "connected") == true) profile.name else ""
    }

    override fun cleanup() {
        Bridge.log("cleanup")
        displayEvents.clear()
    }

    override fun ping() {
        Bridge.log("ping")
    }

    override fun dbg1() {}
    override fun dbg2() {}

    // Network Management
    override fun requestWifiScan(scanId: String?) {
        Bridge.log("requestWifiScan")
    }

    override fun sendWifiCredentials(ssid: String, password: String) {
        Bridge.log("sendWifiCredentials")
    }

    override fun forgetWifiNetwork(ssid: String) {
        Bridge.log("forgetWifiNetwork: $ssid")
    }

    override fun sendHotspotState(enabled: Boolean) {
        Bridge.log("sendHotspotState")
    }

    override fun sendUserEmailToGlasses(email: String) {
        Bridge.log("sendUserEmailToGlasses: $email")
    }

    override fun sendIncidentId(incidentId: String, apiBaseUrl: String?) {
        Bridge.log("sendIncidentId: $incidentId")
    }

    // Gallery
    override fun queryGalleryStatus() {
        Bridge.log("queryGalleryStatus")
    }

    override fun sendGalleryMode() {
        Bridge.log("SIMULATED: 📸 Received gallery mode")
    }

    // Version info
    override fun requestVersionInfo() {
        Bridge.log("SIMULATED: 📱 Requesting version info (no-op)")
    }

    /** Returns a public scriptable handle bound to this simulated manager. */
    fun snapshot(): SimulatedGlasses = SimulatedGlassesSnapshot(this)

    private fun applyConnectionState(connected: Boolean) {
        DeviceStore.apply("glasses", "connected", connected)
        DeviceStore.apply(
            "glasses",
            "connectionState",
            if (connected) ConnTypes.CONNECTED else ConnTypes.DISCONNECTED,
        )
        if (connected) {
            DeviceStore.apply("glasses", "fullyBooted", true)
        }
    }

    private inner class SimulatedGlassesSnapshot(
        private val simulated: Simulated,
    ) : SimulatedGlasses {
        override fun displayTranscript(): List<SimulatedDisplayEvent> =
            simulated.displayEvents.toList()

        override fun clearDisplayTranscript() {
            simulated.displayEvents.clear()
        }

        override fun injectMicPcm(pcm: ByteArray) {
            injectMicPcm(simulated.profile.audio.source, pcm)
        }

        override fun injectMicPcm(source: String, pcm: ByteArray) {
            if (simulated.audioStreamMode != SimulatedAudioStreamMode.STEADY) {
                Bridge.log("injectMicPcm suppressed by audio stream mode ${simulated.audioStreamMode}")
                return
            }
            Bridge.sendMicPcm(pcm, source)
        }

        override fun injectMicLc3(frames: ByteArray) {
            if (simulated.audioStreamMode != SimulatedAudioStreamMode.STEADY) {
                Bridge.log("injectMicLc3 suppressed by audio stream mode ${simulated.audioStreamMode}")
                return
            }
            Bridge.sendMicLc3(frames)
        }

        override fun injectTouch(gesture: TouchGesture) {
            Bridge.sendTouchEvent(
                deviceModel = simulated.type,
                gestureName = gesture.wireName,
                timestamp = System.currentTimeMillis(),
            )
        }

        override fun injectHeadUp(headUp: Boolean) {
            Bridge.sendHeadUp(headUp)
        }

        override fun injectError(error: String, code: String?) {
            Bridge.sendSimulatedError(error, code)
        }

        override fun setScanOutcome(outcome: SimulatedScanOutcome) {
            simulated.scanOutcome = outcome
        }

        override fun setBluetoothReady(ready: Boolean) {
            simulated.applyConnectionState(ready)
        }

        override fun setConnectionTiming(timing: SimulatedConnectionTiming) {
            simulated.connectionTiming = timing
        }

        override fun setAudioStreamMode(mode: SimulatedAudioStreamMode) {
            simulated.audioStreamMode = mode
        }

        override fun simulateDisconnect(reason: String) {
            simulated.applyConnectionState(connected = false)
        }

        override fun simulateReconnect() {
            simulated.connectById("simulated_reconnect")
        }
    }
}
