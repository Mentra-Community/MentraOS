//
//  DeviceStore.swift
//  BluetoothSDK
//
//  Centralized observable state store for glasses and Bluetooth SDK settings
//

import Foundation

@MainActor
class DeviceStore {
    static let shared = DeviceStore()
    let store = ObservableStore()

    private var dashboardHeightDebounceTask: Task<Void, Never>?
    private var dashboardDepthDebounceTask: Task<Void, Never>?

    private init() {
        // SETTINGS are snake_case
        // CORE STATE is camelCase

        // GLASSES STATE:
        store.set("glasses", "fullyBooted", false)
        store.set("glasses", "batteryLevel", -1)
        store.set("glasses", "charging", false)
        store.set("glasses", "connected", false)
        store.set("glasses", "connectionState", ConnTypes.DISCONNECTED)
        store.set("glasses", "deviceModel", "")
        store.set("glasses", "firmwareVersion", "")
        store.set("glasses", "hotspotOtaVersion", 0)
        store.set("glasses", "micEnabled", false)
        store.set("glasses", "voiceActivityDetectionEnabled", BluetoothSdkDefaults.voiceActivityDetectionEnabled)
        store.set("glasses", "bluetoothClassicConnected", false)
        store.set("glasses", "bluetoothClassicProfilesConnected", false)
        store.set("glasses", "bluetoothAudioRouted", false)
        store.set("glasses", "caseRemoved", true)
        store.set("glasses", "caseOpen", true)
        store.set("glasses", "caseCharging", false)
        store.set("glasses", "caseBatteryLevel", -1)
        store.set("glasses", "heat", GlassesHeat.ok.rawValue)
        store.set("glasses", WearStore.stateKey, WearState.unknown.rawValue)
        store.set("glasses", WearStore.changedAtKey, Int64(0))
        store.set("glasses", WearStore.sensorKey, false)
        store.set("glasses", WearStore.timeoutMsKey, 0)
        store.set("glasses", WearStore.timeoutSupportedKey, false)
        store.set("glasses", "headUp", false)
        store.set("glasses", "bluetoothMacAddress", "")
        store.set("glasses", "wifiMacAddress", "")
        store.set("glasses", "leftMacAddress", "")
        store.set("glasses", "rightMacAddress", "")
        store.set("glasses", "serialNumber", "")
        store.set("glasses", "style", "")
        store.set("glasses", "color", "")
        store.set("glasses", "wifiSsid", "")
        store.set("glasses", "wifiConnected", false)
        store.set("glasses", "wifiLocalIp", "")
        store.set("glasses", "hotspotEnabled", false)
        store.set("glasses", "hotspotSsid", "")
        store.set("glasses", "hotspotPassword", "")
        store.set("glasses", "hotspotGatewayIp", "")
        store.set("glasses", "hotspotFrequency", 0)
        store.set("glasses", "bluetoothName", "")
        store.set("glasses", "macAddress", "")
        store.set("glasses", "controllerConnected", false)
        store.set("glasses", "controllerMacAddress", "")
        store.set("glasses", "controllerBatteryLevel", -1)
        store.set("glasses", "controllerSignalStrength", -1)
        store.set("glasses", "signalStrength", -1)
        store.set("glasses", "signalStrengthUpdatedAt", 0)
        store.set("glasses", "ringSignalStrength", -1)
        store.set("glasses", "audioSetup", GlassesAudioSetupState.idle.toMap())

        // CORE STATE:
        store.set("bluetooth", "systemMicUnavailable", false)
        store.set("bluetooth", "searching", false)
        store.set("bluetooth", "searchingController", false)
        store.set("bluetooth", "micEnabled", false)
        store.set("bluetooth", "currentMic", "")
        store.set("bluetooth", "searchResults", [])
        store.set("bluetooth", "wifiScanResults", [])
        store.set("bluetooth", "micRanking", MicMap.map["auto"]!)
        store.set("bluetooth", "lastLog", [])
        store.set("bluetooth", "otherBtConnected", false)

        // CORE SETTINGS:
        store.set("bluetooth", "default_wearable", "")
        store.set("bluetooth", "pending_wearable", "")
        store.set("bluetooth", "device_name", "")
        store.set("bluetooth", "device_address", "")
        store.set("bluetooth", "default_controller", "")
        store.set("bluetooth", "pending_controller", "")
        store.set("bluetooth", "controller_device_name", "")
        store.set("bluetooth", "screen_disabled", false)
        store.set("bluetooth", "preferred_mic", "auto")
        store.set("bluetooth", "sensing_enabled", true)
        store.set("bluetooth", "power_saving_mode", false)
        store.set("bluetooth", "brightness", 50)
        store.set("bluetooth", "auto_brightness", true)
        store.set("bluetooth", "dashboard_height", 4)
        store.set("bluetooth", "dashboard_depth", 2)
        store.set("bluetooth", "head_up_angle", 30)
        store.set("bluetooth", "imu_enabled", false)
        store.set("bluetooth", "contextual_dashboard", true)
        store.set("bluetooth", "gallery_mode", true)
        store.set("bluetooth", "voice_activity_detection_enabled", BluetoothSdkDefaults.voiceActivityDetectionEnabled)
        store.set("bluetooth", "loudness_gate_enabled", BluetoothSdkDefaults.loudnessGateEnabled)
        store.set(
            "bluetooth", "voice_activity_detection_strictness",
            BluetoothSdkDefaults.voiceActivityDetectionStrictness.rawValue
        )
        store.set("bluetooth", "wear_detection_enabled", BluetoothSdkDefaults.wearDetectionEnabled)
        store.set("bluetooth", "unworn_power_off_enabled", BluetoothSdkDefaults.unwornPowerOffEnabled)
        // Mentra Nex feature flag (off by default; toggled from Nex Developer Settings):
        store.set("bluetooth", "nex_chinese_captions", false)
        store.set("bluetooth", "screen_disabled", false)
        store.set("bluetooth", "button_photo_size", "max")
        store.set("bluetooth", "button_max_recording_time", 10)
        store.set("bluetooth", "camera_fov", ["fov": 118, "roi_position": 0])
        store.set("bluetooth", "button_video_width", 1280)
        store.set("bluetooth", "button_video_height", 720)
        store.set("bluetooth", "button_video_fps", 30)
        store.set("bluetooth", "preferred_mic", "auto")
        store.set("bluetooth", "lc3_frame_size", 60)
        store.set("bluetooth", "auth_email", "")
        store.set("bluetooth", "core_token", "")
        store.set("bluetooth", "should_send_pcm", false)
        store.set("bluetooth", "should_send_lc3", false)
        store.set("bluetooth", "should_send_transcript", false)
        store.set("bluetooth", "use_native_dashboard", false)
    }

    func get(_ category: String, _ key: String) -> Any? {
        return store.get(category, key)
    }

    func set(_ category: String, _ key: String, _ value: Any) {
        store.set(category, key, value)
    }

    func remove(_ category: String, _ key: String) {
        store.remove(category, key)
    }

    private func scheduleDashboardHeightToGlasses() {
        dashboardHeightDebounceTask?.cancel()
        dashboardHeightDebounceTask = Task { @MainActor in
            try? await Task.yield()
            let h = intValue(store.get("bluetooth", "dashboard_height")) ?? 4
            DeviceManager.shared.sgc?.setDashboardHeightOnly(h)
        }
    }

    private func scheduleDashboardDepthToGlasses() {
        dashboardDepthDebounceTask?.cancel()
        dashboardDepthDebounceTask = Task { @MainActor in
            try? await Task.yield()
            let d = intValue(store.get("bluetooth", "dashboard_depth")) ?? 2
            DeviceManager.shared.sgc?.setDashboardDepthOnly(d)
        }
    }

    /// Publishes `GlassesStatus.audioSetup` and `audio_setup_changed` when the state changed.
    @discardableResult
    func publishAudioSetup(_ state: GlassesAudioSetupState) -> Bool {
        guard GlassesAudioSetupState(map: store.get("glasses", "audioSetup")) != state else { return false }
        let map = state.toMap()
        store.set("glasses", "audioSetup", map)
        Bridge.sendTypedMessage("audio_setup_changed", body: ["state": map])
        return true
    }

    /// Glasses without a driver-specific audio rule report `not_applicable` while ready and
    /// `idle` otherwise. Runs before readiness is stored, so the update that marks the glasses
    /// ready already carries the matching `audioSetup`.
    private func publishModelDefaultAudioSetup(_ category: String, _ key: String, _ value: Any) {
        guard ObservableStore.normalizeCategory(category) == "glasses", key == "fullyBooted",
              let ready = value as? Bool,
              DeviceManager.shared.sgc?.publishesAudioSetup != true
        else { return }
        publishAudioSetup(.modelDefault(ready: ready))
    }

    /// Apply changes with side effects
    func apply(_ category: String, _ key: String, _ value: Any) {
        let oldValue = store.get(category, key)
        let storeWouldSkipSet = store.wouldSkipSet(category, key, value)
        if !storeWouldSkipSet {
            publishModelDefaultAudioSetup(category, key, value)
        }
        store.set(category, key, value)
        if storeWouldSkipSet {
            return
        }

        // Trigger hardware updates based on setting changes
        switch (category, key) {
        case ("glasses", "fullyBooted"):
            Bridge.log("STORE: Glasses fullyBooted changed to \(value)")
            if let ready = value as? Bool {
                if ready {
                    DeviceManager.shared.handleDeviceReady()
                } else {
                    DeviceManager.shared.handleDeviceDisconnected()
                }
                // we shouldn't call store.set in this function as this is only intended for side-effects, not driving state updates
            }

        case ("glasses", "controllerFullyBooted"):
            if let ready = value as? Bool {
                if ready {
                    DeviceManager.shared.handleControllerReady()
                } else {
                    DeviceManager.shared.handleControllerDisconnected()
                }
            }

        case ("glasses", "controllerMacAddress"):
            if let mac = value as? String {
                Task {
                    // give the glasses some extra time to finish booting:
                    try? await Task.sleep(nanoseconds: 1_000_000_000)
                    await DeviceManager.shared.sgc?.connectController()
                }
            }

        case ("glasses", "headUp"):
            if let headUp = value as? Bool {
                DeviceManager.shared.sendCurrentState()
                Bridge.sendHeadUp(headUp)
            }

        // BLUETOOTH:

        case ("bluetooth", "contextual_dashboard"):
            if value is Bool {
                Task { @MainActor in
                    if self.store.get("glasses", "headUp") as? Bool == true {
                        DeviceManager.shared.sendCurrentState()
                    }
                }
            }

        case ("bluetooth", "brightness"):
            let b = intValue(value) ?? 50
            let auto = store.get("bluetooth", "auto_brightness") as? Bool ?? true
            Task {
                guard let device = DeviceManager.shared.sgc else { return }
                device.setBrightness(b, autoMode: auto)
                guard device.showBrightnessConfirmation else { return }
                await device.sendTextWall("Set brightness to \(b)%")
                try? await Task.sleep(nanoseconds: 800_000_000) // 0.8 seconds
                if (DeviceManager.shared.sgc as AnyObject?) === (device as AnyObject) { device.clearDisplay() }
            }

        case ("bluetooth", "auto_brightness"):
            let b = intValue(store.get("bluetooth", "brightness")) ?? 50
            let auto = value as? Bool ?? true
            let autoBrightnessChanged = (oldValue as? Bool) != auto
            Task {
                guard let device = DeviceManager.shared.sgc else { return }
                device.setBrightness(b, autoMode: auto)
                if autoBrightnessChanged, device.showBrightnessConfirmation {
                    await device.sendTextWall(
                        auto ? "Enabled auto brightness" : "Disabled auto brightness"
                    )
                    try? await Task.sleep(nanoseconds: 800_000_000) // 0.8 seconds
                    if (DeviceManager.shared.sgc as AnyObject?) === (device as AnyObject) { device.clearDisplay() }
                }
            }

        case ("bluetooth", "dashboard_height"):
            scheduleDashboardHeightToGlasses()

        case ("bluetooth", "dashboard_depth"):
            scheduleDashboardDepthToGlasses()

        case ("bluetooth", "head_up_angle"):
            if let angle = intValue(value) {
                DeviceManager.shared.sgc?.setHeadUpAngle(angle)
            }

        case ("bluetooth", "imu_enabled"):
            if let enabled = value as? Bool {
                Task { await DeviceManager.shared.sgc?.setImuEnabled(enabled) }
            }

        case ("bluetooth", "menu_apps"):
            if let items = value as? [[String: Any]] {
                DeviceManager.shared.sgc?.setDashboardMenu(items)
            }

        case ("bluetooth", "calendar_events"), ("core", "calendar_events"):
            if let items = value as? [[String: Any]] {
                DeviceManager.shared.sgc?.sendCalendarEvents(items)
            }

        case ("bluetooth", "metric_system"), ("bluetooth", "twelve_hour_time"):
            DeviceManager.shared.sgc?.sendDashboardDisplaySettings()

        case ("bluetooth", "gallery_mode"):
            DeviceManager.shared.sgc?.sendGalleryMode()

        case ("bluetooth", "voice_activity_detection_enabled"):
            DeviceManager.shared.sgc?.sendVoiceActivityDetectionSetting()

        case ("bluetooth", "voice_activity_detection_strictness"):
            DeviceManager.shared.sgc?.sendVoiceActivityDetectionStrictness()

        case ("bluetooth", "loudness_gate_enabled"):
            DeviceManager.shared.sgc?.sendLoudnessGateSetting()

        case ("bluetooth", "wear_detection_enabled"), ("bluetooth", "unworn_power_off_enabled"):
            Bridge.log(
                "DeviceStore: \(key) changed to \(String(describing: value)) — sending the wear switches"
            )
            DeviceManager.shared.sgc?.sendWearSettings()

        // Deliberately has no seeded default: the key starts absent so that a
        // session where the engine has not authorized tuning can only ever
        // send a reset.
        case ("bluetooth", "mic_tuning"):
            DeviceManager.shared.sgc?.sendMicTuningSetting()

        case ("bluetooth", "screen_disabled"):
            if let disabled = value as? Bool {
                if disabled {
                    DeviceManager.shared.sgc?.exit()
                } else {
                    DeviceManager.shared.sgc?.clearDisplay()
                }
            }

        case ("bluetooth", "button_photo_size"):
            DeviceManager.shared.sgc?.sendButtonPhotoSettings()

        case ("bluetooth", "button_max_recording_time"):
            DeviceManager.shared.sgc?.sendButtonMaxRecordingTime()

        case ("bluetooth", "camera_fov"):
            DeviceManager.shared.sgc?.sendCameraFovSetting()

        case ("bluetooth", "button_video_settings"):
            DeviceManager.shared.sgc?.sendButtonVideoRecordingSettings()

        // Legacy scalar keys remain supported for older hosts. New code should write the
        // canonical button_video_settings object so width/height/fps update atomically.
        case ("bluetooth", "button_video_width"), ("bluetooth", "button_video_height"),
             ("bluetooth", "button_video_fps"):
            DeviceManager.shared.sgc?.sendButtonVideoRecordingSettings()

        case ("bluetooth", "preferred_mic"):
            if let mic = value as? String {
                apply("bluetooth", "micRanking", MicMap.map[mic] ?? MicMap.map["auto"]!)
                DeviceManager.shared.setMicState()
            }

        case ("bluetooth", "local_stt_fallback_active"):
            if let active = value as? Bool {
                DeviceManager.shared.setMicState()
            }

        case ("bluetooth", "should_send_pcm"):
            if let pcm = value as? Bool {
                DeviceManager.shared.setMicState()
            }

        case ("bluetooth", "should_send_lc3"):
            if let lc3 = value as? Bool {
                DeviceManager.shared.setMicState()
            }

        case ("bluetooth", "should_send_transcript"):
            if let transcript = value as? Bool {
                DeviceManager.shared.setMicState()
            }

        case ("bluetooth", "default_wearable"):
            if let wearable = value as? String {
                Bridge.saveSetting("default_wearable", wearable)
                if wearable == DeviceTypes.SIMULATED {
                    DeviceManager.shared.initSGC(wearable)
                }
            }

        case ("bluetooth", "device_name"):
            if let name = value as? String {
                DeviceManager.shared.checkCurrentAudioDevice()
                // listen for when the audio device is paired and connected
                // DeviceManager.shared.setupAudioPairing(deviceName: name)
            }

        default:
            break
        }
    }
}
