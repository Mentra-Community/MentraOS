//
//  DeviceManager.swift
//  MentraOS_Manager
//
//  Created by Matthew Fosse on 3/5/25.
//

import AVFoundation
import Combine
import CoreBluetooth
import Foundation
#if os(macOS)
import CoreAudio
#endif
#if canImport(UIKit)
import UIKit
#endif
#if SWIFT_PACKAGE
import MentraBluetoothSDKCoreObjC
#endif

struct ViewState {
    var topText: String
    var bottomText: String
    var title: String
    var layoutType: String
    var text: String
    var data: String?
    var animationData: [String: Any]?
    // Optional container position/size - used by bitmap_view and positioned_text (G2; ignored by others)
    var bmpX: Int32? = nil
    var bmpY: Int32? = nil
    var bmpWidth: Int32? = nil
    var bmpHeight: Int32? = nil
    // Optional positioned_text border (used by G2; ignored by others)
    var borderWidth: Int32? = nil
    var borderRadius: Int32? = nil
}

@MainActor
@objc(DeviceManager) class DeviceManager: NSObject {
    static let shared = DeviceManager()

    @objc static func getInstance() -> DeviceManager {
        return DeviceManager.shared
    }

    // MARK: - Unique (iOS)

    private var cancellables = Set<AnyCancellable>()
    #if os(macOS)
    private var audioRouteObserver: MacAudioRouteObserver?
    #else
    private var audioRouteObservation: AudioRouteObservation?
    #endif
    var sendStateWorkItem: DispatchWorkItem?
    let sendStateQueue = DispatchQueue(label: "sendStateQueue", qos: .userInitiated)

    /**
     * Setup Bluetooth audio pairing after BLE connection is established
     * Attempts to automatically activate Mentra Live as the system audio device
     * If not paired yet, prompts user to pair in Settings
     */
    #if !os(macOS)
    func setupAudioPairing(deviceName _: String) {
        // Don't configure audio session - PhoneMic.swift handles that
        // Just check if audio session supports Bluetooth (informational only)
        if !AudioSessionMonitor.isAudioSessionConfigured() {
            Bridge.log(
                "Audio: Audio session not configured for Bluetooth yet - mic system will configure it when recording"
            )
        }

        // Extract device ID pattern to match the specific device
        // BLE name: "MENTRA_LIVE_BLE_ABC123"
        // BT Classic could be: "MENTRA_LIVE_BLE_ABC123" or "MENTRA_LIVE_BT_ABC123"
        // We need to match on the unique device ID part (e.g., "ABC123")
        let audioDevicePattern = getAudioDevicePattern()

        if audioDevicePattern.isEmpty || audioDevicePattern == DeviceTypes.SIMULATED {
            Bridge.log("Audio: Device pattern is empty or simulated, returning")
            return
        }

        // Check if device is paired (don't activate to preserve A2DP music playback)
        let isPaired = AudioSessionMonitor.isDevicePaired(devicePattern: audioDevicePattern)

        publishClassicAudioProfiles(devicePattern: audioDevicePattern)

        if isPaired {
            // Device is paired! Don't activate it - let PhoneMic.swift activate when recording starts
            Bridge.log("Audio: Mentra Live is paired (preserving A2DP for music)")
            glassesBluetoothClassicConnected = true
        } else {
            glassesBluetoothClassicConnected = false
            // Not found in availableInputs - not paired yet

            // Start monitoring for when user pairs manually
            #if !os(macOS)
            AudioSessionMonitor.startMonitoring(devicePattern: audioDevicePattern) {
                [weak self] (connected: Bool, _: String?) in
                guard let self = self else { return }
                self.publishClassicAudioProfiles(devicePattern: audioDevicePattern)

                if connected {
                    Bridge.log("Audio: Device paired and connected")
                    // Don't activate - let PhoneMic.swift handle that when recording starts
                    self.glassesBluetoothClassicConnected = true
                } else {
                    Bridge.log("Audio: Device disconnected")
                    self.glassesBluetoothClassicConnected = false
                }
            }
            #endif
        }
    }

    #endif

    // MARK: - End Unique

    // MARK: - Properties

    var coreToken: String = ""
    var coreTokenOwner: String = ""
    var userEmail: String = ""
    var sgc: SGCManager?
    var controller: ControllerManager?

    // state
    // var lastStatusObj: [String: Any] = [:]

    /// settings:
    private var defaultWearable: String {
        get { DeviceStore.shared.get("bluetooth", "default_wearable") as? String ?? "" }
        set { DeviceStore.shared.apply("bluetooth", "default_wearable", newValue) }
    }

    /// Clears the retired pre-v4 owner-lost setting. The Mentra Live pairing state is native
    /// (`MentraLivePairingStateStore`) and never rides the settings replay.
    private func clearOwnerLost() {
        guard DeviceStore.shared.get("bluetooth", "mentra_live_owner_lost") as? Bool == true else { return }
        DeviceStore.shared.apply("bluetooth", "mentra_live_owner_lost", false)
        Bridge.saveSetting("mentra_live_owner_lost", false)
    }

    /// The saved glasses' firmware is no longer known once they are forgotten. The next glasses
    /// report it again with their first `pairing_info`.
    private func clearSecureFirmware() {
        guard DeviceStore.shared.get("bluetooth", "mentra_live_secure_firmware") as? Bool == true else { return }
        DeviceStore.shared.apply("bluetooth", "mentra_live_secure_firmware", false)
        Bridge.saveSetting("mentra_live_secure_firmware", false)
    }

    /// Whether the forgotten glasses keep former owners' keys is learned again from the next
    /// glasses' `pairing_info`.
    private func clearFormerOwnerKeys() {
        guard DeviceStore.shared.get("bluetooth", "mentra_live_former_owner_keys") as? Bool == true else { return }
        DeviceStore.shared.apply("bluetooth", "mentra_live_former_owner_keys", false)
        Bridge.saveSetting("mentra_live_former_owner_keys", false)
    }

    private var pendingWearable: String {
        get { DeviceStore.shared.get("bluetooth", "pending_wearable") as? String ?? "" }
        set { DeviceStore.shared.apply("bluetooth", "pending_wearable", newValue) }
    }

    private var pendingDeviceName: String {
        get { DeviceStore.shared.get("bluetooth", "pending_device_name") as? String ?? "" }
        set { DeviceStore.shared.apply("bluetooth", "pending_device_name", newValue) }
    }

    private var pendingDeviceAddress: String {
        get { DeviceStore.shared.get("bluetooth", "pending_device_address") as? String ?? "" }
        set { DeviceStore.shared.apply("bluetooth", "pending_device_address", newValue) }
    }

    private var deviceName: String {
        get { DeviceStore.shared.get("bluetooth", "device_name") as? String ?? "" }
        set { DeviceStore.shared.apply("bluetooth", "device_name", newValue) }
    }

    private var deviceAddress: String {
        get { DeviceStore.shared.get("bluetooth", "device_address") as? String ?? "" }
        set { DeviceStore.shared.apply("bluetooth", "device_address", newValue) }
    }

    private var defaultController: String {
        get { DeviceStore.shared.get("bluetooth", "default_controller") as? String ?? "" }
        set { DeviceStore.shared.apply("bluetooth", "default_controller", newValue) }
    }

    private var pendingController: String {
        get { DeviceStore.shared.get("bluetooth", "pending_controller") as? String ?? "" }
        set { DeviceStore.shared.apply("bluetooth", "pending_controller", newValue) }
    }

    private var controllerDeviceName: String {
        get { DeviceStore.shared.get("bluetooth", "controller_device_name") as? String ?? "" }
        set { DeviceStore.shared.apply("bluetooth", "controller_device_name", newValue) }
    }

    private var screenDisabled: Bool {
        get { DeviceStore.shared.get("bluetooth", "screen_disabled") as? Bool ?? false }
        set { DeviceStore.shared.apply("bluetooth", "screen_disabled", newValue) }
    }

    private var preferredMic: String {
        get { DeviceStore.shared.get("bluetooth", "preferred_mic") as? String ?? "auto" }
        set { DeviceStore.shared.apply("bluetooth", "preferred_mic", newValue) }
    }

    private var autoBrightness: Bool {
        get { DeviceStore.shared.get("bluetooth", "auto_brightness") as? Bool ?? true }
        set { DeviceStore.shared.apply("bluetooth", "auto_brightness", newValue) }
    }

    private var brightness: Int {
        get { intValue(DeviceStore.shared.get("bluetooth", "brightness")) ?? 50 }
        set { DeviceStore.shared.apply("bluetooth", "brightness", newValue) }
    }

    private var headUpAngle: Int {
        get { intValue(DeviceStore.shared.get("bluetooth", "head_up_angle")) ?? 30 }
        set { DeviceStore.shared.apply("bluetooth", "head_up_angle", newValue) }
    }

    private var sensingEnabled: Bool {
        get { DeviceStore.shared.get("bluetooth", "sensing_enabled") as? Bool ?? true }
        set { DeviceStore.shared.apply("bluetooth", "sensing_enabled", newValue) }
    }

    private var localSttFallbackActive: Bool {
        get { DeviceStore.shared.get("bluetooth", "local_stt_fallback_active") as? Bool ?? false }
        set { DeviceStore.shared.apply("bluetooth", "local_stt_fallback_active", newValue) }
    }

    private var shouldSendPcm: Bool {
        get { DeviceStore.shared.get("bluetooth", "should_send_pcm") as? Bool ?? false }
        set { DeviceStore.shared.apply("bluetooth", "should_send_pcm", newValue) }
    }

    private var shouldSendLc3: Bool {
        get { DeviceStore.shared.get("bluetooth", "should_send_lc3") as? Bool ?? false }
        set { DeviceStore.shared.apply("bluetooth", "should_send_lc3", newValue) }
    }

    private var shouldSendTranscript: Bool {
        get { DeviceStore.shared.get("bluetooth", "should_send_transcript") as? Bool ?? false }
        set { DeviceStore.shared.apply("bluetooth", "should_send_transcript", newValue) }
    }

    private var contextualDashboard: Bool {
        get { DeviceStore.shared.get("bluetooth", "contextual_dashboard") as? Bool ?? true }
        set { DeviceStore.shared.apply("bluetooth", "contextual_dashboard", newValue) }
    }

    // state:

    private var searching: Bool {
        get { DeviceStore.shared.get("bluetooth", "searching") as? Bool ?? false }
        set { DeviceStore.shared.apply("bluetooth", "searching", newValue) }
    }

    private var searchingController: Bool {
        get { DeviceStore.shared.get("bluetooth", "searchingController") as? Bool ?? false }
        set { DeviceStore.shared.apply("bluetooth", "searchingController", newValue) }
    }

    private var glassesBluetoothClassicConnected: Bool {
        get { DeviceStore.shared.get("glasses", "bluetoothClassicConnected") as? Bool ?? false }
        set { DeviceStore.shared.apply("glasses", "bluetoothClassicConnected", newValue) }
    }

    /// An HFP input is available or a matching Bluetooth output is active.
    private var glassesBluetoothClassicProfilesConnected: Bool {
        get { DeviceStore.shared.get("glasses", "bluetoothClassicProfilesConnected") as? Bool ?? false }
        set { DeviceStore.shared.apply("glasses", "bluetoothClassicProfilesConnected", newValue) }
    }

    /// A matching Bluetooth output is the active audio route.
    private var glassesBluetoothAudioRouted: Bool {
        get { DeviceStore.shared.get("glasses", "bluetoothAudioRouted") as? Bool ?? false }
        set { DeviceStore.shared.apply("glasses", "bluetoothAudioRouted", newValue) }
    }

    #if !os(macOS)
    private func publishClassicAudioProfiles(devicePattern: String) {
        let profiles = AudioSessionMonitor.observeProfiles(devicePattern: devicePattern)
        glassesBluetoothClassicProfilesConnected = profiles.profilesConnected
        glassesBluetoothAudioRouted = profiles.audioRouted
    }
    #endif

    private var micRanking: [String] {
        get {
            DeviceStore.shared.get("bluetooth", "micRanking") as? [String] ?? MicMap.map["auto"]!
        }
        set { DeviceStore.shared.apply("bluetooth", "micRanking", newValue) }
    }

    private var shouldSendBootingMessage: Bool {
        get { DeviceStore.shared.get("bluetooth", "shouldSendBootingMessage") as? Bool ?? true }
        set { DeviceStore.shared.apply("bluetooth", "shouldSendBootingMessage", newValue) }
    }

    private var lastSystemTimeSyncConnectionKey = ""
    private var pendingSystemTimeSync: DispatchWorkItem?
    private var systemTimeSyncGeneration = 0

    private var systemMicUnavailable: Bool {
        get { DeviceStore.shared.get("bluetooth", "systemMicUnavailable") as? Bool ?? false }
        set { DeviceStore.shared.apply("bluetooth", "systemMicUnavailable", newValue) }
    }

    private var headUp: Bool {
        get { DeviceStore.shared.get("glasses", "headUp") as? Bool ?? false }
        set { DeviceStore.shared.apply("glasses", "headUp", newValue) }
    }

    private var micEnabled: Bool {
        get { DeviceStore.shared.get("bluetooth", "micEnabled") as? Bool ?? false }
        set { DeviceStore.shared.apply("bluetooth", "micEnabled", newValue) }
    }

    private var currentMic: String {
        get { DeviceStore.shared.get("bluetooth", "currentMic") as? String ?? "" }
        set { DeviceStore.shared.apply("bluetooth", "currentMic", newValue) }
    }

    private var searchResults: [[String: Any]] {
        get { DeviceStore.shared.get("bluetooth", "searchResults") as? [[String: Any]] ?? [] }
        set { DeviceStore.shared.apply("bluetooth", "searchResults", newValue) }
    }

    private var wifiScanResults: [[String: Any]] {
        get { DeviceStore.shared.get("bluetooth", "wifiScanResults") as? [[String: Any]] ?? [] }
        set { DeviceStore.shared.apply("bluetooth", "wifiScanResults", newValue) }
    }

    private var lastLog: [String] {
        get { DeviceStore.shared.get("bluetooth", "lastLog") as? [String] ?? [] }
        set { DeviceStore.shared.apply("bluetooth", "lastLog", newValue) }
    }

    private var otherBtConnected: Bool {
        get { DeviceStore.shared.get("bluetooth", "otherBtConnected") as? Bool ?? false }
        set { DeviceStore.shared.apply("bluetooth", "otherBtConnected", newValue) }
    }

    /// LC3 Audio Encoding
    /// Audio output format enum
    enum AudioOutputFormat { case lc3, pcm }
    /// Canonical LC3 config: 16kHz sample rate, 10ms frame duration
    /// Frame size is configurable: 20 bytes (16kbps), 40 bytes (32kbps), 60 bytes (48kbps)
    /// Persistent LC3 converter for encoding/decoding
    var lc3Converter: PcmConverter?
    /// Audio output format - defaults to LC3 for bandwidth savings
    private var audioOutputFormat: AudioOutputFormat = .lc3
    private var micWatchdog = GlassesMicWatchdog()
    // Injectable monotonic clock so recovery deadlines can be tested without sleeping.
    var micWatchdogNow: () -> TimeInterval = { ProcessInfo.processInfo.systemUptime }
    private var sequenceGapEvents: Int64 = 0
    private var decodeFailures: Int64 = 0
    private var lastLc3ReceivedAt: Int64?
    private var lastPcmProducedAt: Int64?
    private var lastLc3Sequence: Int?
    private var micReinitTimer: Timer?

    /// STT:
    #if !os(macOS) && (!SWIFT_PACKAGE || MENTRA_FEATURE_LOCAL_STT)
    private let transcriber = SherpaOnnxTranscriber()
    #endif

    var viewStates: [ViewState] = [
        ViewState(
            topText: " ", bottomText: " ", title: " ", layoutType: "text_wall", text: ""
        ),
        ViewState(
            topText: " ", bottomText: " ", title: " ", layoutType: "text_wall",
            text: DashboardContentFormatter.template(for: "")
        ),
        ViewState(
            topText: " ", bottomText: " ", title: " ", layoutType: "text_wall", text: "",
            data: nil, animationData: nil
        ),
        ViewState(
            topText: " ", bottomText: " ", title: " ", layoutType: "text_wall",
            text: DashboardContentFormatter.template(for: ""), data: nil,
            animationData: nil
        ),
    ]

    // Scene slots - one whole SceneFrame per view (main/dashboard), parallel to
    // viewStates. When a slot holds a scene, viewStates carries a "scene"
    // sentinel so sendCurrentState routes here. Holding the WHOLE frame keeps
    // native re-dispatch coherent (dashboard exit re-applies a complete scene).
    var sceneStates: [SceneFrame?] = [nil, nil]
    private var dashboardSceneCleanupPending = false
    private var dashboardSceneCleanupTask: Task<Void, Never>?
    private var pendingDashboardSceneElementIds = Set<String>()
    private var dashboardSceneCleanupDeferred: Bool {
        dashboardSceneCleanupPending || dashboardSceneCleanupTask != nil
    }

    override init() {
        Bridge.log("MAN: init()")
        super.init()

        #if !os(macOS)
        // Pair Audio precedes BLE readiness and microphone capture. Its audio
        // state must not depend on the lazily created PhoneMic singleton.
        audioRouteObservation = AudioRouteObservation(names: [
            AVAudioSession.routeChangeNotification,
            UIApplication.didBecomeActiveNotification,
        ]) { [weak self] in
            self?.refreshAudioDeviceState()
            self?.updateMicState()
        }
        #endif

        // Start memory monitoring (logs every 30s to help detect leaks)
        // MemoryMonitor.start()

        // Initialize persistent LC3 converter for unified audio encoding
        lc3Converter = PcmConverter()
        Bridge.log("LC3 converter initialized for unified audio encoding")

        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            self.micReinitTimer = Timer.scheduledTimer(
                withTimeInterval: 10.0, repeats: true
            ) { [weak self] _ in
                self?.checkAndReinitGlassesMic()
            }
        }
    }

    // MARK: - AUX Voice Data Handling

    private func convertAndSendMicLc3(_ pcmData: Data) {
        guard let lc3Converter = lc3Converter else {
            Bridge.log("MAN: ERROR - LC3 converter not initialized but format is LC3")
            return
        }
        let frameSize = intValue(DeviceStore.shared.get("bluetooth", "lc3_frame_size")) ?? 60
        let lc3Data = lc3Converter.encode(pcmData, frameSize: frameSize) as Data
        guard lc3Data.count > 0 else {
            Bridge.log("MAN: ERROR - LC3 encoding returned empty data")
            return
        }
        Bridge.sendMicLc3(lc3Data)
    }

    private func handleSendingPcm(_ pcmData: Data) {
        // Bridge.log("MAN: handleSendingPcm() shouldSendPcm: \(shouldSendPcm) shouldSendLc3: \(shouldSendLc3)")
        if shouldSendPcm {
            Bridge.sendMicPcm(pcmData)
        }
        if shouldSendLc3 {
            convertAndSendMicLc3(pcmData)
        }
    }

    /**
     * Handle raw LC3 audio data from glasses.
     * Decodes the glasses LC3 to PCM, then forwards to handlePcm for processing.
     * This matches Android behavior - glasses forward raw LC3, DeviceManager handles encoding.
     */
    func handleGlassesMicData(_ lc3Data: Data, _ frameSize: Int = 20, sequenceNumber: Int? = nil) {
        recordLc3Packet(sequenceNumber: sequenceNumber)
        guard let lc3Converter = lc3Converter else {
            Bridge.log("MAN: LC3 converter not initialized")
            recordMicDecodeFailure()
            return
        }

        guard lc3Data.count > 2 else {
            Bridge.log("MAN: Received invalid LC3 data size: \(lc3Data.count)")
            recordMicDecodeFailure()
            return
        }

        let pcmData = lc3Converter.decode(lc3Data, frameSize: frameSize) as Data
        guard pcmData.count > 0 else {
            Bridge.log("MAN: Failed to decode glasses LC3 audio")
            recordMicDecodeFailure()
            return
        }
        // Forward to handlePcm which handles SDK audio events and encoding.
        lastPcmProducedAt = nowMs()
        handlePcm(pcmData)
    }

    func reportGlassesAudioActivity() {
        micWatchdog.receivedAudio(at: micWatchdogNow())
        lastPcmProducedAt = nowMs()
    }

    /// Decoded glasses audio must update recovery health; phone PCM must not.
    func handleGlassesPcm(_ pcmData: Data) {
        guard !pcmData.isEmpty else { return }
        reportGlassesAudioActivity()
        handlePcm(pcmData)
    }

    private func micHealth() -> MicHealth {
        MicHealth(
            sequenceGapEvents: sequenceGapEvents,
            decodeFailures: decodeFailures,
            lastLc3ReceivedAt: lastLc3ReceivedAt,
            lastPcmProducedAt: lastPcmProducedAt
        )
    }

    func resetMicSequenceBaseline() {
        lastLc3Sequence = nil
    }

    private func nowMs() -> Int64 {
        Int64(Date().timeIntervalSince1970 * 1000)
    }

    private func resetMicHealth() {
        sequenceGapEvents = 0
        decodeFailures = 0
        lastLc3ReceivedAt = nil
        lastPcmProducedAt = nil
        lastLc3Sequence = nil
        micWatchdog = GlassesMicWatchdog()
    }

    private func recordLc3Packet(sequenceNumber: Int?) {
        let receivedAt = nowMs()
        lastLc3ReceivedAt = receivedAt
        micWatchdog.receivedAudio(at: micWatchdogNow())
        var hasGap = false
        if let sequenceNumber {
            let normalized = sequenceNumber & 0xFF
            if let previous = lastLc3Sequence {
                let expected = (previous + 1) & 0xFF
                if normalized != expected {
                    hasGap = true
                    sequenceGapEvents += 1
                    Bridge.log("MAN: LC3 packet sequence mismatch. Expected: \(expected), Got: \(normalized)")
                }
            }
            lastLc3Sequence = normalized
        }
        if hasGap {
            Bridge.sendMicHealth(micHealth(), reason: "sequence_gap")
        }
    }

    private func recordMicDecodeFailure() {
        decodeFailures += 1
        Bridge.sendMicHealth(micHealth(), reason: "decode_failure")
    }

    func handlePcm(_ pcmData: Data) {
        // The wake word, phone-side speech activity, and local STT all hear the same 16 kHz mono PCM.
        #if !os(macOS) && (!SWIFT_PACKAGE || MENTRA_FEATURE_LOCAL_STT)
            WakeWordDetector.shared.accept(pcmData)
            SpeechActivityMonitor.shared.accept(pcmData)
        #endif
        handleSendingPcm(pcmData)

        // Send PCM to local transcriber.
#if !os(macOS) && (!SWIFT_PACKAGE || MENTRA_FEATURE_LOCAL_STT)
        if shouldSendTranscript || localSttFallbackActive {
            transcriber.acceptAudio(pcm16le: pcmData)
        }
#endif
    }

    func updateMicState() {
        // go through the micRanking and find the first mic that is available:
        var micUsed = ""

        // allow the sgc to make changes to the micRanking:
        micRanking = sgc?.sortMicRanking(list: micRanking) ?? micRanking
        let pin = micSourcePin
        let ranking = MicSourcePin.selectionOrder(micRanking, pin: pin)
        // Bridge.log("MAN: updateMicState() micRanking: \(micRanking) pin: \(pin ?? "none")")

        var phoneMicUnavailable = systemMicUnavailable

        #if !os(macOS)
        let appState = UIApplication.shared.applicationState
        if appState == .background {
            // Bridge.log("App is in background - onboard mic unavailable to start!")
            phoneMicUnavailable = true
        }
        #endif

        if micEnabled {
            for micMode in ranking {
                if micMode == MicTypes.PHONE_INTERNAL || micMode == MicTypes.BLUETOOTH_CLASSIC
                    || micMode == MicTypes.BLUETOOTH
                {
                    if PhoneMic.shared.isRecordingWithMode(micMode) {
                        micUsed = micMode
                        break
                    }

                    if phoneMicUnavailable {
                        continue
                    }

                    // if the phone mic is not recording, start recording:
                    let success = PhoneMic.shared.startMode(micMode)
                    Bridge.log("MAN: starting mic mode: \(micMode) -> \(success)")
                    if success {
                        micUsed = micMode
                        break
                    }
                }

                if micMode == MicTypes.GLASSES_CUSTOM {
                    // Bridge.log(
                    //     "MAN: glasses custom mic found - hasMic: \(sgc?.hasMic ?? false), micEnabled: \(sgc?.micEnabled ?? false)"
                    // )
                    // if the glasses has a mic that's already on, mark it as used and break:
                    if sgc?.hasMic ?? false {
                        // enable the mic if it's not already on:
                        if sgc?.micEnabled == false {
                            sgc?.setMicEnabled(true)
                            micUsed = micMode
                            break
                        } else {
                            // the mic is already on, mark it as used and break:
                            micUsed = micMode
                            break
                        }
                    }
                    // if the glasses doesn't have a mic, continue to the next mic:
                    continue
                }
            }
        }

        currentMic = micUsed
        updateGlassesMicExpectation()

        // log if no mic was found:
        if micUsed == "" && micEnabled {
            Bridge.log("MAN: No available mic found!")
            guard let pin else { return }
            // A pin taken while another microphone was already recording must still close it:
            // leaving it open would keep feeding PCM that the pinned consumer will reject, with
            // the phone's indicator lit for audio nobody uses.
            stopMicsExcept(micUsed)
            reportPinnedSourceUnavailable(pin)
            return
        }

        stopMicsExcept(micUsed)
    }

    /// Call-scoped microphone source lock, or nil for the normal ranking.
    ///
    /// Only `MicTypes.GLASSES_CUSTOM` is supported today: it exists so an ACS call or a managed
    /// stream can promise that the wearer's own microphone, and nothing else, is what reaches the
    /// far end.
    private var micSourcePin: String?

    /// Restrict microphone selection to one source for the duration of a call, or release it.
    ///
    /// Releasing re-runs selection so every other consumer (cloud LC3, miniapp `audio_chunk`,
    /// on-device STT) gets the source its own preference asks for back. A `preferred_mic` change
    /// made while the pin is held is stored but not applied until this releases.
    func setMicSourcePin(_ source: String?) throws {
        let normalized = try MicSourcePin.normalize(source)
        guard micSourcePin != normalized else { return }
        micSourcePin = normalized
        Bridge.log("MAN: setMicSourcePin(\(normalized ?? "nil"))")
        updateMicState()
    }

    /// Report a pinned source that cannot be opened. Emitted rather than silently fixed, because
    /// the fix, opening a different microphone, is the thing the pin exists to forbid.
    private func reportPinnedSourceUnavailable(_ pin: String) {
        Bridge.log("MAN: pinned mic source '\(pin)' is unavailable; no fallback will be started")
        Bridge.sendMicHealth(micHealth(), reason: "pinned-source-unavailable")
    }

    private func stopMicsExcept(_ micUsed: String) {
        // go through and disable all mics after the first used one:
        var allMics = micRanking
        // add any missing mics to the list:
        for micMode in MicMap.map["auto"]! {
            if !allMics.contains(micMode) {
                allMics.append(micMode)
            }
        }

        for micMode in allMics {
            if micMode == micUsed {
                continue
            }

            if micMode == MicTypes.PHONE_INTERNAL || micMode == MicTypes.BLUETOOTH_CLASSIC
                || micMode == MicTypes.BLUETOOTH
            {
                PhoneMic.shared.stopMode(micMode)
            }

            if micMode == MicTypes.GLASSES_CUSTOM && sgc?.hasMic == true && sgc?.micEnabled == true {
                sgc?.setMicEnabled(false)
            }
        }
    }

    func setOnboardMicEnabled(_ isEnabled: Bool) {
        Task {
            if isEnabled {
                // Just check permissions - we no longer request them directly from Swift
                // Permissions should already be granted via React Native UI flow
                if !(PhoneMic.shared.checkPermissions()) {
                    Bridge.log("Microphone permissions not granted. Cannot enable microphone.")
                    return
                }

                let success = PhoneMic.shared.startRecording()
                if !success {
                    // fallback to glasses mic if possible:
                    if sgc?.hasMic ?? false {
                        await sgc?.setMicEnabled(true)
                    }
                }
            } else {
                PhoneMic.shared.stopRecording()
            }
        }
    }

    // MARK: - Glasses Commands

    private func playStartupSequence() {
        Bridge.log("MAN: playStartupSequence()")
        // Arrow frames for the animation
        let arrowFrames = ["↑", "↗", "↑", "↖"]

        let delay = 0.25 // Frame delay in seconds
        let totalCycles = 2 // Number of animation cycles

        // Variables to track animation state
        var frameIndex = 0
        var cycles = 0

        // Create a dispatch queue for the animation
        let animationQueue = DispatchQueue.global(qos: .userInteractive)

        /// Function to display the current animation frame
        func displayFrame() {
            // Check if we've completed all cycles
            if cycles >= totalCycles {
                // End animation with final message
                Task { await sgc?.sendTextWall("                  /// MentraOS Connected \\\\\\") }
                animationQueue.asyncAfter(deadline: .now() + 1.0) {
                    self.sgc?.clearDisplay()
                }
                return
            }

            // Display current animation frame
            let frameText =
                "                    \(arrowFrames[frameIndex]) MentraOS Booting \(arrowFrames[frameIndex])"
            Task { await sgc?.sendTextWall(frameText) }

            // Move to next frame
            frameIndex = (frameIndex + 1) % arrowFrames.count

            // Count completed cycles
            if frameIndex == 0 {
                cycles += 1
            }

            // Schedule next frame
            animationQueue.asyncAfter(deadline: .now() + delay) {
                displayFrame()
            }
        }

        // Start the animation after a short initial delay
        animationQueue.asyncAfter(deadline: .now() + 0.35) {
            displayFrame()
        }
    }

    // MARK: - Auxiliary Commands

    func initSGC(_ wearable: String) {
        Bridge.log("Initializing manager for wearable: \(wearable)")
        if wearable == DeviceTypes.UNSUPPORTED {
            Bridge.log("MAN: unsupported Mentra product has no manager")
            return
        }
        // Live and Live 2 share MentraLive. Replacing the manager would drop a scan that
        // already found the glasses. The stored model stays the product, not the shared type.
        let sameLiveFamily = sgc != nil && DeviceTypes.isMentraLive(sgc?.type) && DeviceTypes.isMentraLive(wearable)
        if sgc != nil && sgc?.type != wearable && !sameLiveFamily {
            Bridge.log("MAN: Manager already initialized, cleaning up previous sgc")
            sgc?.cleanup()
            sgc = nil
            DeviceStore.shared.apply("glasses", "micEnabled", false)
            resetSystemTimeSync()
        }

        if sgc != nil {
            if DeviceTypes.isMentraLive(wearable) {
                DeviceStore.shared.apply("glasses", "deviceModel", wearable)
            }
            Bridge.log("MAN: SGC already initialized")
            return
        }
        if wearable.contains(DeviceTypes.SIMULATED) {
            sgc = Simulated()
        } else if wearable.contains(DeviceTypes.G1) {
            sgc = G1()
        } else if wearable.contains(DeviceTypes.G2) {
            sgc = G2()
        } else if wearable.contains(DeviceTypes.LIVE) {
            sgc = MentraLive()
        } else if wearable.contains(DeviceTypes.NIMO) {
            sgc = Nimo()
        } else if wearable.contains(DeviceTypes.AR99) {
            sgc = Ar99()
        } else if wearable.contains(DeviceTypes.FRAME) {
            // sgc = FrameManager()
        }
#if !os(macOS) && (!SWIFT_PACKAGE || MENTRA_FEATURE_NEX)
        if sgc == nil && wearable.contains(DeviceTypes.NEX) {
            sgc = MentraNexSGC.getInstance()
        }
#endif
#if !os(macOS) && (!SWIFT_PACKAGE || MENTRA_FEATURE_VUZIX)
        if sgc == nil {
            if wearable.contains(DeviceTypes.MACH1) {
                sgc = Mach1()
            } else if wearable.contains(DeviceTypes.Z100) {
                sgc = Mach1() // Z100 uses same hardware/SDK as Mach1
                sgc?.type = DeviceTypes.Z100 // Override type to Z100
            }
        }
#endif
        // MentraLive.type is "Mentra Live" for both products. Keep Live 2 when that is what was asked for.
        let product = wearable == DeviceTypes.LIVE_2 ? DeviceTypes.LIVE_2 : (sgc?.type ?? "")
        DeviceStore.shared.apply("glasses", "deviceModel", product)
    }

    func initController(_ controllerModel: String) {
        Bridge.log("MAN: Initializing controller: \(controllerModel)")
        if controller != nil && controller?.type != controllerModel {
            Bridge.log("MAN: Controller already initialized, cleaning up previous controller")
            controller?.cleanup()
            controller = nil
        }

        if controller != nil {
            Bridge.log("MAN: Controller already initialized")
            return
        }

        if controllerModel == ControllerTypes.R1 {
            controller = R1()
        }
    }

    @discardableResult
    func sendCurrentState() -> Task<Void, Never> {
        Task { await renderCurrentState() }
    }

    private func renderCurrentState() async {
        guard !screenDisabled, sgc?.fullyBooted == true,
              sgc?.type.contains(DeviceTypes.SIMULATED) == false else { return }

        await clearPendingDashboardSceneElements(for: headUp && contextualDashboard ? 1 : 0)

        // Cleanup can suspend. Select the visible slot and its contents only
        // after it finishes, including any head movement or display update.
        guard !screenDisabled, sgc?.fullyBooted == true,
              sgc?.type.contains(DeviceTypes.SIMULATED) == false else { return }
        let currentStateIndex = headUp && contextualDashboard ? 1 : 0
        let currentViewState = viewStates[currentStateIndex]

        // cancel any pending clear display work item:
        sendStateWorkItem?.cancel()

        let layoutType = currentViewState.layoutType
        switch layoutType {
        case "text_wall":
            let text = parsePlaceholders(currentViewState.text)
            await sgc?.sendTextWall(text)
        case "double_text_wall":
            let topText = parsePlaceholders(currentViewState.topText)
            let bottomText = parsePlaceholders(currentViewState.bottomText)
            await sgc?.sendDoubleTextWall(topText, bottomText)
        case "reference_card":
            let title = parsePlaceholders(currentViewState.title)
            let text = parsePlaceholders(currentViewState.text)
            await sgc?.sendTextWall(title + "\n\n" + text)
        case "bitmap_view":
            // Bridge.log("MAN: Processing bitmap_view layout")
            guard let data = currentViewState.data else {
                Bridge.log("MAN: ERROR: bitmap_view missing data field")
                return
            }
            // Bridge.log("MAN: Processing bitmap_view with base64 data, length: \(data.count)")
            await sgc?.displayBitmap(
                base64ImageData: data,
                x: currentViewState.bmpX,
                y: currentViewState.bmpY,
                width: currentViewState.bmpWidth,
                height: currentViewState.bmpHeight
            )
        case "positioned_text":
            let text = parsePlaceholders(currentViewState.text)
            Bridge.log(
                "MAN: positioned_text -> text='\(text)' rect=\(currentViewState.bmpX ?? 0),\(currentViewState.bmpY ?? 0) \(currentViewState.bmpWidth ?? 576)x\(currentViewState.bmpHeight ?? 288)"
            )
            await sgc?.sendPositionedText(
                text,
                x: currentViewState.bmpX ?? 0,
                y: currentViewState.bmpY ?? 0,
                width: currentViewState.bmpWidth ?? 576,
                height: currentViewState.bmpHeight ?? 288,
                borderWidth: currentViewState.borderWidth ?? 0,
                borderRadius: currentViewState.borderRadius ?? 0
            )
        case "scene":
            if let frame = sceneStates[currentStateIndex] {
                await sgc?.applySceneFrame(frame)
            }
        case "clear_view":
            sgc?.clearDisplay()
        default:
            Bridge.log("UNHANDLED LAYOUT_TYPE \(layoutType)")
        }
    }

    func parsePlaceholders(_ text: String) -> String {
        guard text.contains("$") else { return text }

        let dateFormatter = DateFormatter()
        dateFormatter.dateFormat = "M/dd, h:mm"
        let formattedDate = dateFormatter.string(from: Date())

        // 12-hour time format (with leading zeros for hours)
        let time12Format = DateFormatter()
        time12Format.dateFormat = "hh:mm"
        let time12 = time12Format.string(from: Date())

        // 24-hour time format
        let time24Format = DateFormatter()
        time24Format.dateFormat = "HH:mm"
        let time24 = time24Format.string(from: Date())

        // Current date with format MM/dd
        let dateFormat = DateFormatter()
        dateFormat.dateFormat = "MM/dd"
        let currentDate = dateFormat.string(from: Date())

        var placeholders: [String: String] = [:]
        placeholders["$no_datetime$"] = formattedDate
        placeholders["$DATE$"] = currentDate
        placeholders["$TIME12$"] = time12
        placeholders["$TIME24$"] = time24

        if (sgc?.batteryLevel ?? -1) == -1 {
            placeholders["$GBATT$"] = ""
        } else {
            placeholders["$GBATT$"] = "\(sgc!.batteryLevel)%"
        }

        //        placeholders["$CONNECTION_STATUS$"] =
        //            WebSocketManager.shared.isConnected() ? "Connected" : "Disconnected"
        // TODO: config:
        placeholders["$CONNECTION_STATUS$"] = "Connected"

        var result = text
        for (key, value) in placeholders {
            result = result.replacingOccurrences(of: key, with: value)
        }

        return result
    }

    private func updateGlassesMicExpectation() {
        // Demand/route and device readiness decide whether audio is expected. The
        // shared micEnabled flag alone is not evidence of a running hardware stream.
        let expected = micEnabled && currentMic == MicTypes.GLASSES_CUSTOM
            && sgc?.fullyBooted == true && sgc?.hasMic == true
            && sgc?.isMicSuspendedForAudio != true
            && !PhoneAudioMonitor.getInstance().isOwnAppAudioPlaying()
        micWatchdog.expectAudio(expected, at: micWatchdogNow())
    }

    func checkAndReinitGlassesMic() {
        updateGlassesMicExpectation()
        if micWatchdog.shouldRetry(at: micWatchdogNow()) {
            Bridge.log("MAN: Expected glasses audio missing for 5 seconds; retrying mic start")
            sgc?.setMicEnabled(true)
        }
    }

    func getAudioDevicePattern() -> String {
        let audioDevicePattern: String
        if let idRange = deviceName.range(of: "_BLE_", options: .caseInsensitive) {
            // Extract the ID after "_BLE_" (e.g., "ABC123")
            audioDevicePattern = String(deviceName[idRange.upperBound...])
        } else if let idRange = deviceName.range(of: "_BT_", options: .caseInsensitive) {
            // Extract the ID after "_BT_"
            audioDevicePattern = String(deviceName[idRange.upperBound...])
        } else {
            // Fallback: use the full device name
            audioDevicePattern = deviceName
        }
        return audioDevicePattern
    }

    func checkCurrentAudioDevice() {
        #if os(macOS)
        refreshAudioDeviceState()
        #else
        // DeviceStore calls this when the selected glasses change. Replace any
        // pending route checks so the new target gets its own settling window.
        audioRouteObservation?.refresh()
        #endif
    }

    private func refreshAudioDeviceState() {
        let audioDevicePattern = getAudioDevicePattern()
        Bridge.log("MAN: checkCurrentAudioDevice: audioDevicePattern: \(audioDevicePattern)")

        if audioDevicePattern.isEmpty || audioDevicePattern == DeviceTypes.SIMULATED {
            glassesBluetoothClassicConnected = false
            glassesBluetoothClassicProfilesConnected = false
            glassesBluetoothAudioRouted = false
            Bridge.log("MAN: Audio device pattern is empty or simulated, returning")
            return
        }

        #if os(macOS)
        glassesBluetoothClassicConnected = AudioSessionMonitor.isAudioDeviceConnected(devicePattern: audioDevicePattern)
        // macOS only sees active audio devices, so every fact collapses to the same value.
        glassesBluetoothClassicProfilesConnected = glassesBluetoothClassicConnected
        glassesBluetoothAudioRouted = glassesBluetoothClassicConnected
        otherBtConnected = AudioSessionMonitor.isOtherAudioDeviceConnected(devicePattern: audioDevicePattern)
        #else
        // A connected HFP input remains eligible even while another output is
        // selected. Inspect available inputs as well as the active A2DP route.
        glassesBluetoothClassicConnected = AudioSessionMonitor.isDevicePaired(devicePattern: audioDevicePattern)
        publishClassicAudioProfiles(devicePattern: audioDevicePattern)
        otherBtConnected = AudioSessionMonitor.isOtherAudioDeviceConnected(devicePattern: audioDevicePattern)
        #endif
    }

    func onInterruption(began: Bool) {
        Bridge.log("MAN: Interruption: \(began)")
        systemMicUnavailable = began
        updateMicState()
    }

    /// Whether on-device transcription currently has `path` loaded. Never waits for a load.
    func isSttModelLoaded(_ path: String) -> Bool {
        #if !os(macOS) && (!SWIFT_PACKAGE || MENTRA_FEATURE_LOCAL_STT)
            return transcriber.isModelLoaded(path)
        #else
            return false
        #endif
    }

    /// Reload the selected model if on-device transcription is in demand. Returns false only
    /// when that reload failed; true once it loaded or when there is no demand.
    func restartTranscriber() async -> Bool {
        #if !os(macOS) && (!SWIFT_PACKAGE || MENTRA_FEATURE_LOCAL_STT)
            Bridge.log("MAN: Restarting SherpaOnnxTranscriber via command")
            return await transcriber.restart()
        #else
            Bridge.log("MAN: Local STT is not included in this SwiftPM build")
            return true
        #endif
    }

    /// End the current on-device utterance. See `SherpaOnnxTranscriber.finishUtterance`.
    func finishTranscription() async -> String? {
        #if !os(macOS) && (!SWIFT_PACKAGE || MENTRA_FEATURE_LOCAL_STT)
            return await transcriber.finishUtterance()
        #else
            return nil
        #endif
    }

    // MARK: - connection state management

    func handleDeviceReady() {
        guard let sgc else {
            Bridge.log("MAN: SGC is nil, returning")
            return
        }
        Bridge.log("MAN: handleDeviceReady(): \(sgc.type)")
        resetMicHealth()

        // A new identity must never inherit the previous glasses' address when
        // pairing supplied only a name. Same-device reconnects retain their cache.
        let readyName = pendingDeviceName.isEmpty ? deviceName : pendingDeviceName
        let readyProduct = mentraProductForReady(sgc.type, pending: pendingWearable, name: readyName)
        let identityChanged = !pendingDeviceName.isEmpty &&
            (pendingDeviceName != deviceName || !sameMentraFamily(sgc.type, defaultWearable))
        if identityChanged || !pendingDeviceAddress.isEmpty {
            deviceAddress = pendingDeviceAddress
        }
        if !pendingDeviceName.isEmpty {
            deviceName = pendingDeviceName
        }
        clearPendingConnection()
        defaultWearable = readyProduct
        if DeviceTypes.isMentraLive(readyProduct) {
            DeviceStore.shared.apply("glasses", "deviceModel", readyProduct)
        }
        searching = false

        let connectionKey = "\(sgc.type):\(deviceName)"
        syncSystemTimeOnceForConnection(sgc, connectionKey: connectionKey)

        // re-apply display height/depth after reconnection
        DispatchQueue.main.asyncAfter(deadline: .now() + 2) { [weak self] in
            // Re-read the current sgc rather than capturing the connect-time instance: the user may
            // have disconnected or switched glasses during the 2s window, and we must not push to a
            // stale/torn-down connection.
            guard let sgc = self?.sgc else { return }
            let h = intValue(DeviceStore.shared.get("bluetooth", "dashboard_height")) ?? 4
            // Fall back to the canonical default (2), matching DeviceStore, not 1.
            let rawDepth = intValue(DeviceStore.shared.get("bluetooth", "dashboard_depth")) ?? 2
            let d = sgc.type == DeviceTypes.NIMO ? min(max(rawDepth, 0), 10) : min(max(rawDepth, 1), 4)
            sgc.setDashboardPosition(h, d)
        }

        // Preserve the connected-edge scene replay on full-frame adapters.
        if shouldSendBootingMessage {
            shouldSendBootingMessage = false
            if sgc.showConnectionConfirmation {
                Task {
                    guard (self.sgc as AnyObject?) === (sgc as AnyObject) else { return }
                    await sgc.sendTextWall("// MentraOS Connected")
                    try? await Task.sleep(nanoseconds: 3_000_000_000)
                    guard (self.sgc as AnyObject?) === (sgc as AnyObject) else { return }
                    sgc.clearDisplay()
                }
            }
        }

        // Call device-specific setup handlers
        if defaultWearable.contains(DeviceTypes.G1) {
            handleG1Ready()
        } else if defaultWearable.contains(DeviceTypes.G2) {
            // handleG2Ready()
        } else if defaultWearable.contains(DeviceTypes.MACH1) {
            handleMach1Ready()
        } else if defaultWearable.contains(DeviceTypes.Z100) {
            handleMach1Ready() // Z100 uses same initialization as Mach1
        }

        // check current audio device:
        #if os(macOS)
        audioRouteObserver = MacAudioRouteObserver(selectors: [kAudioHardwarePropertyDevices,
            kAudioHardwarePropertyDefaultInputDevice, kAudioHardwarePropertyDefaultOutputDevice]) { [weak self] in
            Task { @MainActor in
                guard let self, self.audioRouteObserver != nil else { return }
                self.checkCurrentAudioDevice()
                self.updateMicState()
            }
        }
        #endif
        checkCurrentAudioDevice()

        // Disconnect clears micEnabled but preserves the consumers' audio requests.
        // Recompute demand before selecting a microphone; unchanged requests are
        // deduplicated by DeviceStore.apply().
        setMicState()

        // save the default_wearable now that we're connected:
        Bridge.saveSetting("default_wearable", defaultWearable)
        Bridge.saveSetting("device_name", deviceName)
        Bridge.saveSetting("device_address", deviceAddress)
        if defaultWearable.contains(DeviceTypes.AR99) {
            let projectName = (DeviceStore.shared.get("bluetooth", "project_name") as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            Bridge.saveSetting("project_name", projectName)
        }

    }

    private func syncSystemTimeOnceForConnection(_ sgc: SGCManager, connectionKey: String) {
        if sgc.type.contains(DeviceTypes.SIMULATED) {
            return
        }
        if connectionKey == lastSystemTimeSyncConnectionKey {
            return
        }

        lastSystemTimeSyncConnectionKey = connectionKey
        pendingSystemTimeSync?.cancel()
        systemTimeSyncGeneration += 1
        let generation = systemTimeSyncGeneration
        let sync = DispatchWorkItem { [weak self] in
            guard let self,
                  self.lastSystemTimeSyncConnectionKey == connectionKey,
                  self.systemTimeSyncGeneration == generation
            else {
                return
            }
            self.pendingSystemTimeSync = nil
            let timestampMs = Int64(Date().timeIntervalSince1970 * 1000)
            Bridge.log("MAN: Syncing glasses system time once for connection: \(timestampMs)")
            sgc.sendSetSystemTime(timestampMs)
        }
        pendingSystemTimeSync = sync
        DispatchQueue.main.asyncAfter(deadline: .now() + 3, execute: sync)
    }

    private func resetSystemTimeSync() {
        pendingSystemTimeSync?.cancel()
        pendingSystemTimeSync = nil
        systemTimeSyncGeneration += 1
        lastSystemTimeSyncConnectionKey = ""
    }

    func handleControllerReady() {
        guard let controller else {
            Bridge.log("MAN: Controller is nil, returning")
            return
        }
        Bridge.log("MAN: handleControllerReady(): \(controller.type)")

        pendingController = ""
        defaultController = controller.type
        searching = false
        searchingController = false

        // save the default_controller now that we're connected:
        Bridge.saveSetting("default_controller", defaultController)
        Bridge.saveSetting("controller_device_name", controllerDeviceName)
    }

    func handleControllerDisconnected() {
        Bridge.log("MAN: Controller disconnected")
    }

    private func handleG1Ready() {
        // G1-specific setup and configuration
        Task {
            // give the glasses some extra time to finish booting:
            try? await Task.sleep(nanoseconds: 1_000_000_000)
            await sgc?.setSilentMode(false) // turn off silent mode
            await sgc?.getBatteryStatus()

            // send loaded settings to glasses:
            try? await Task.sleep(nanoseconds: 400_000_000)
            sgc?.setHeadUpAngle(headUpAngle)
            try? await Task.sleep(nanoseconds: 400_000_000)
            sgc?.setBrightness(brightness, autoMode: autoBrightness)
            try? await Task.sleep(nanoseconds: 400_000_000)
            // self.g1Manager?.RN_setDashboardPosition(self.dashboardHeight, self.dashboardDepth)
            // try? await Task.sleep(nanoseconds: 400_000_000)
            //      playStartupSequence()
        }
    }

    private func handleMach1Ready() {}

    func handleDeviceDisconnected() {
        Bridge.log("MAN: Device disconnected")
        #if os(macOS)
        audioRouteObserver = nil
        #endif
        resetSystemTimeSync()
        resetMicHealth()
        DeviceStore.shared.apply("glasses", "headUp", false)
        DeviceStore.shared.apply("glasses", "voiceActivityDetectionEnabled", BluetoothSdkDefaults.voiceActivityDetectionEnabled)
        // shouldSendBootingMessage = true  // Reset for next first connect
    }

    // MARK: - Network Command handlers

    func displayText(_ params: [String: Any]) {
        guard let text = params["text"] as? String else {
            Bridge.log("MAN: display_text missing text parameter")
            return
        }

        Bridge.log("MAN: Displaying text: \(text)")
        Task { await sgc?.sendTextWall(text) }
    }

    func setDashboardContent(_ content: String) async {
        let nextState = ViewState(
            topText: " ", bottomText: " ", title: " ", layoutType: "text_wall",
            text: DashboardContentFormatter.template(for: content), data: nil, animationData: nil
        )
        let previousScene = sceneStates[1]
        let currentState = viewStates[1]
        if previousScene == nil,
           currentState.layoutType == nextState.layoutType,
           currentState.text == nextState.text,
           currentState.topText == nextState.topText,
           currentState.bottomText == nextState.bottomText,
           currentState.title == nextState.title,
           currentState.data == nextState.data
        {
            return
        }

        if let previousScene {
            dashboardSceneCleanupPending = true
            pendingDashboardSceneElementIds.formUnion(previousScene.elements.map(\.id))
        }
        sceneStates[1] = nil
        viewStates[1] = nextState

        if headUp && contextualDashboard {
            await renderCurrentState()
        }
    }

    private func clearPendingDashboardSceneElements(for stateIndex: Int) async {
        // Share cleanup until it has fully finished; consuming the pending IDs
        // must not let a second renderer paint while the first is still clearing.
        if let cleanup = dashboardSceneCleanupTask {
            await cleanup.value
            return
        }
        guard stateIndex == 1, dashboardSceneCleanupPending else { return }

        let cleanup = Task<Void, Never> {
            while self.dashboardSceneCleanupPending {
                self.dashboardSceneCleanupPending = false
                let elementIds = Array(self.pendingDashboardSceneElementIds)
                self.pendingDashboardSceneElementIds.removeAll()
                if self.sgc?.sceneHandoffRequiresClear == true {
                    await self.sgc?.clearSceneElements(elementIds)
                }
            }
            self.dashboardSceneCleanupTask = nil
        }
        dashboardSceneCleanupTask = cleanup
        await cleanup.value
    }

    func displayEvent(_ event: [String: Any]) {
        guard let view = event["view"] as? String else {
            Bridge.log("MAN: invalid view")
            return
        }
        let isDashboard = view == "dashboard"

        var stateIndex = 0
        if isDashboard {
            stateIndex = 1
        } else {
            stateIndex = 0
        }

        // Scene frames (display.render() pipeline) take their own path: the
        // whole frame is the unit, not a layout, and the host's per-element
        // annotations make redundant frames self-deduping (all-"unchanged"
        // frames no-op in the SGC base handler).
        if let sceneMap = event["scene"] as? [String: Any] {
            handleSceneEvent(stateIndex, sceneMap)
            return
        }

        guard let layout = event["layout"] as? [String: Any],
              let layoutType = layout["layoutType"] as? String
        else {
            Bridge.log("MAN: displayEvent missing layout")
            return
        }

        // Scene→legacy handoff: a legacy layout is about to draw over a scene
        // (e.g. a cloud app taking the view from a miniapp). Sweep the scene's
        // elements first so they don't linger under the new content; clear_view
        // wipes everything anyway.
        if let prevFrame = sceneStates[stateIndex] {
            sceneStates[stateIndex] = nil
            if stateIndex == 1, dashboardSceneCleanupDeferred {
                dashboardSceneCleanupPending = true
                pendingDashboardSceneElementIds.formUnion(prevFrame.elements.map(\.id))
            } else if layoutType != "clear_view", shouldClearSceneHandoff(stateIndex) {
                let ids = prevFrame.elements.map(\.id)
                Task { [weak self] in
                    await self?.sgc?.clearSceneElements(ids)
                }
            }
        }
        var text = layout["text"] as? String ?? " "
        var topText = layout["topText"] as? String ?? " "
        var bottomText = layout["bottomText"] as? String ?? " "
        var title = layout["title"] as? String ?? " "
        var data = layout["data"] as? String ?? ""

        // Optional bitmap_view container position/size (forwarded to the SGC; used by G2).
        let bmpX = (layout["x"] as? NSNumber).map { $0.int32Value }
        let bmpY = (layout["y"] as? NSNumber).map { $0.int32Value }
        let bmpWidth = (layout["width"] as? NSNumber).map { $0.int32Value }
        let bmpHeight = (layout["height"] as? NSNumber).map { $0.int32Value }
        let borderWidth = (layout["borderWidth"] as? NSNumber).map { $0.int32Value }
        let borderRadius = (layout["borderRadius"] as? NSNumber).map { $0.int32Value }

        text = parsePlaceholders(text)
        topText = parsePlaceholders(topText)
        bottomText = parsePlaceholders(bottomText)
        title = parsePlaceholders(title)

        var newViewState = ViewState(
            topText: topText, bottomText: bottomText, title: title, layoutType: layoutType,
            text: text, data: data, animationData: nil,
            bmpX: bmpX, bmpY: bmpY, bmpWidth: bmpWidth, bmpHeight: bmpHeight,
            borderWidth: borderWidth, borderRadius: borderRadius
        )

        if layoutType == "bitmap_animation" {
            if let frames = layout["frames"] as? [String],
               let interval = layout["interval"] as? Double
            {
                let animationData: [String: Any] = [
                    "frames": frames,
                    "interval": interval,
                    "repeat": layout["repeat"] as? Bool ?? true,
                ]
                newViewState.animationData = animationData
                Bridge.log(
                    "MAN: Parsed bitmap_animation with \(frames.count) frames, interval: \(interval)ms"
                )
            } else {
                Bridge.log("MAN: ERROR: bitmap_animation missing frames or interval")
            }
        }

        // NOTE: positioned_text used to bypass the viewState slot here (the
        // "sticky overlay" hack for the old nav HUD). Scenes made that
        // obsolete: multi-element frames arrive as ONE scene event, so nothing
        // clobbers anything. Legacy positioned_text now flows through the slot
        // like every other layout (matching Android).

        let cS = viewStates[stateIndex]
        let nS = newViewState
        let currentState =
            cS.layoutType + cS.text + cS.topText + cS.bottomText + cS.title + (cS.data ?? "")
        let newState =
            nS.layoutType + nS.text + nS.topText + nS.bottomText + nS.title + (nS.data ?? "")

        if currentState == newState {
            // Core.log("MAN: View state is the same, skipping update")
            return
        }

        // Bridge.log("MAN: Updating view state \(stateIndex) with \(layoutType) \(text) \(topText) \(bottomText)")

        viewStates[stateIndex] = newViewState

        let hUp = headUp && contextualDashboard
        // send the state we just received if the user is currently in that state:
        if stateIndex == 0 && !hUp {
            sendCurrentState()
        } else if stateIndex == 1 && hUp {
            sendCurrentState()
        }
    }

    /// Parse + store a scene frame, then dispatch it if its view is visible.
    private func handleSceneEvent(_ stateIndex: Int, _ sceneMap: [String: Any]) {
        guard var frame = parseSceneFrame(sceneMap) else { return }
        let prevFrame = sceneStates[stateIndex]

        if prevFrame == nil {
            // Legacy→scene handoff: stale legacy content (e.g. a cloud app's
            // text wall) must not linger under the scene's elements.
            // clearDisplay is the per-device "wipe what's there" (blank-in-place
            // on G2 - no page rebuild).
            let prevLegacyType = viewStates[stateIndex].layoutType
            let cleanupDeferred = stateIndex == 1 && dashboardSceneCleanupDeferred
            if !cleanupDeferred, shouldClearSceneHandoff(stateIndex),
               !prevLegacyType.isEmpty,
               prevLegacyType != "clear_view",
               prevLegacyType != "scene"
            {
                sgc?.clearDisplay()
            }
        } else if let prevFrame, prevFrame.appId != frame.appId {
            // Cross-app switch: the host's diff baseline is per-app, so the new
            // app's annotations don't know the old app's elements are on the
            // glasses. Sweep the old app's elements (SGC registries still map
            // them), then paint the new frame from scratch. The boot message
            // interposes between apps in practice, so this isn't visible.
            if stateIndex == 1, dashboardSceneCleanupDeferred {
                dashboardSceneCleanupPending = true
                pendingDashboardSceneElementIds.formUnion(prevFrame.elements.map(\.id))
            } else if shouldClearSceneHandoff(stateIndex) {
                let ids = prevFrame.elements.map(\.id)
                Task { [weak self] in
                    await self?.sgc?.clearSceneElements(ids)
                }
            }
            frame = frame.asReplay()
        }

        // Store the REDISPATCH form: any later sendCurrentState (dashboard
        // exit, head-up return) must repaint the whole frame - the original
        // annotations are only valid for the first dispatch right now.
        sceneStates[stateIndex] = frame.asReplay()
        viewStates[stateIndex] = ViewState(
            topText: " ", bottomText: " ", title: " ", layoutType: "scene",
            text: " ", data: nil, animationData: nil
        )

        let hUp = headUp && contextualDashboard
        if (stateIndex == 0 && !hUp) || (stateIndex == 1 && hUp) {
            dispatchSceneFrame(frame, stateIndex: stateIndex)
        }
    }

    private func shouldClearSceneHandoff(_ stateIndex: Int) -> Bool {
        let visibleIndex = headUp && contextualDashboard ? 1 : 0
        guard let sgc else { return false }
        return stateIndex == visibleIndex && !screenDisabled && sgc.fullyBooted
            && !sgc.type.contains(DeviceTypes.SIMULATED) && sgc.sceneHandoffRequiresClear
    }

    /// Guarded scene dispatch - mirrors sendCurrentState's send conditions.
    private func dispatchSceneFrame(_ frame: SceneFrame, stateIndex: Int) {
        if screenDisabled { return }
        if sgc?.type.contains(DeviceTypes.SIMULATED) ?? true { return }
        guard sgc?.fullyBooted == true else {
            Bridge.log("MAN: dispatchSceneFrame(): sgc not ready")
            return
        }
        Task { [weak self] in
            guard let self else { return }
            if dashboardSceneCleanupTask != nil ||
                (stateIndex == 1 && dashboardSceneCleanupPending)
            {
                await renderCurrentState()
            } else {
                await sgc?.applySceneFrame(frame)
            }
        }
    }

    private func parseSceneFrame(_ sceneMap: [String: Any]) -> SceneFrame? {
        guard let elementsRaw = sceneMap["elements"] as? [[String: Any]] else { return nil }
        let elements: [SceneElement] = elementsRaw.compactMap { el in
            guard let id = el["id"] as? String,
                  let type = el["type"] as? String,
                  let box = el["box"] as? [String: Any]
            else { return nil }
            let style = el["style"] as? [String: Any]
            return SceneElement(
                id: id,
                type: type,
                x: (box["x"] as? NSNumber)?.int32Value ?? 0,
                y: (box["y"] as? NSNumber)?.int32Value ?? 0,
                w: (box["w"] as? NSNumber)?.int32Value ?? 0,
                h: (box["h"] as? NSNumber)?.int32Value ?? 0,
                text: (el["text"] as? String).map { parsePlaceholders($0) },
                data: el["data"] as? String,
                border: ((style?["border"]) as? NSNumber)?.int32Value ?? 0,
                radius: ((style?["radius"]) as? NSNumber)?.int32Value ?? 0,
                change: el["change"] as? String ?? "created",
                contentHash: el["contentHash"] as? String ?? ""
            )
        }
        return SceneFrame(
            appId: sceneMap["appId"] as? String ?? "",
            epoch: (sceneMap["sceneEpoch"] as? NSNumber)?.intValue ?? 0,
            replay: sceneMap["replay"] as? Bool ?? false,
            elements: elements,
            removed: (sceneMap["removed"] as? [String]) ?? []
        )
    }

    func showDashboard() {
        sgc?.showDashboard()
    }

    func showNotificationsPanel() {
        Task { await sgc?.showNotificationsPanel() }
    }

    func ping() {
        sgc?.ping()
    }

    func dbg1() {
        // sgc?.disconnectController()
        // connectDefaultController()
    }

    func dbg2() {}

    func queryWearState() {
        sgc?.queryWearState()
    }

    func setWearReporting(_ enabled: Bool) {
        sgc?.setWearReporting(enabled)
    }

    func setWearTuning(intervalMs: Int, count: Int, majority: Int) {
        sgc?.setWearTuning(intervalMs: intervalMs, count: count, majority: majority)
    }

    func requestWearTuning() {
        sgc?.requestWearTuning()
    }

    func resetWearTuning() {
        sgc?.resetWearTuning()
    }

    func startStream(_ message: [String: Any]) {
        var message = message
        Bridge.log("MAN: startStream: \(message)")
        sgc?.startStream(message)
    }

    func stopStream() {
        Bridge.log("MAN: stopStream")
        sgc?.stopStream()
    }

    func requestWifiScan(scanId: String? = nil) {
        Bridge.log("MAN: Requesting wifi scan")
        DeviceStore.shared.apply("bluetooth", "wifiScanResults", [])
        sgc?.requestWifiScan(scanId: scanId)
    }

    @discardableResult func requestSavedWifiNetworks(requestId: String, sid: String) -> Bool {
        sgc?.requestSavedWifiNetworks(requestId: requestId, sid: sid) ?? false
    }

    func sendIncidentId(_ incidentId: String, apiBaseUrl: String? = nil) throws {
        guard let driver = sgc else {
            throw BluetoothSdkError(code: "glasses_not_connected", message: "Cannot request incident logs because glasses are not connected.")
        }
        Bridge.log("MAN: Sending incidentId to glasses for log upload: \(incidentId)")
        try driver.sendIncidentId(incidentId, apiBaseUrl: apiBaseUrl)
    }

    func sendBesCrashReported(incidentKey: String, reportId: String) throws {
        guard let driver = sgc else {
            throw BluetoothSdkError(code: "glasses_not_connected", message: "Cannot report the BES crash because glasses are not connected.")
        }
        try driver.sendBesCrashReported(incidentKey: incidentKey, reportId: reportId)
    }

    func sendWifiCredentials(_ ssid: String, _ password: String) {
        Bridge.log("MAN: Sending wifi credentials: \(ssid)")
        sgc?.sendWifiCredentials(ssid, password)
    }

    @discardableResult func forgetWifiNetwork(_ ssid: String, requestId: String? = nil, sid: String? = nil) -> Bool {
        sgc?.forgetWifiNetwork(ssid, requestId: requestId, sid: sid) ?? false
    }

    func setHotspotState(_ enabled: Bool) {
        Bridge.log("MAN: 🔥 Setting glasses hotspot state: \(enabled)")
        sgc?.sendHotspotState(enabled)
    }

    func setWifiAdbState(_ enabled: Bool, expectedBluetoothMac: String?) throws {
        guard let expectedBluetoothMac else { setWifiAdbState(enabled); return }
        guard let live = sgc as? MentraLive else {
            throw BluetoothSdkError(code: "glasses_not_connected", message: "Mentra Live glasses are not connected.")
        }
        // Capture one driver; its own session identity guards the actual queue insertion.
        try live.sendWifiAdbState(enabled, expectedBluetoothMac: expectedBluetoothMac)
    }

    func setWifiAdbState(_ enabled: Bool) {
        Bridge.log("MAN: 🔧 Setting glasses Wi-Fi ADB state: \(enabled)")
        sgc?.sendWifiAdbState(enabled)
    }

    func setSystemTime(_ timestampMs: Int64) {
        Bridge.log("MAN: Setting glasses system time: \(timestampMs)")
        sgc?.sendSetSystemTime(timestampMs)
    }

    func queryGalleryStatus() {
        Bridge.log("MAN: 📸 Querying gallery status from glasses")
        sgc?.queryGalleryStatus()
    }

    /// Send OTA start command to glasses.
    /// Called when user approves an update (onboarding or background mode).
    /// Triggers glasses to begin download and installation.
    func sendOtaStart(otaVersionUrl: String? = nil) {
        Bridge.log("MAN: 📱 Sending OTA start command to glasses")
        sgc?.sendOtaStart(otaVersionUrl: otaVersionUrl)
    }

    func sendOtaQueryStatus() {
        Bridge.log("MAN: 📱 Sending OTA query status command to glasses")
        (sgc as? MentraLive)?.sendOtaQueryStatus()
    }

    func startAr99OtaFromFile(_ path: String) throws -> Bool {
        guard let ar99 = sgc as? Ar99 else {
            throw BluetoothSdkError(code: "unsupported_device", message: "This command requires AR99 glasses.")
        }
        return ar99.startOtaFromFile(path)
    }

    func cancelAr99Ota() {
        (sgc as? Ar99)?.cancelAr99Ota()
    }

    func sendAr99FactoryReset() throws {
        guard let ar99 = sgc as? Ar99 else {
            throw BluetoothSdkError(code: "unsupported_device", message: "This command requires AR99 glasses.")
        }
        ar99.sendFactoryReset()
    }

    private func liveSgc() throws -> MentraLive {
        guard let live = sgc as? MentraLive else {
            throw BluetoothSdkError(code: "unsupported_device", message: "This command requires Mentra Live glasses.")
        }
        return live
    }

    func sendGalleryServerEnabled(requestId: String, enabled: Bool) throws {
        try liveSgc().sendGalleryServerEnabled(requestId: requestId, enabled: enabled)
    }

    func sendTouchGestureDefaultBehaviorEnabled(requestId: String, gesture: TouchGesture, enabled: Bool) throws {
        try liveSgc().sendTouchGestureDefaultBehaviorEnabled(requestId: requestId, gesture: gesture, enabled: enabled)
    }

    func sendGalleryMode(requestId: String, enabled: Bool) throws {
        try liveSgc().sendGalleryMode(requestId: requestId, active: enabled)
    }

    func sendButtonPhotoSettings(requestId: String, size: String) throws {
        try sendButtonPhotoSettings(
            requestId: requestId,
            settings: PhotoCaptureDefaults(size: PhotoSize(normalizedRawValue: size))
        )
    }

    func sendButtonPhotoSettings(requestId: String, settings: PhotoCaptureDefaults) throws {
        try liveSgc().sendButtonPhotoSettings(requestId: requestId, settings: settings)
    }

    func sendButtonVideoRecordingSettings(requestId: String, width: Int, height: Int, fps: Int) throws {
        try liveSgc().sendButtonVideoRecordingSettings(requestId: requestId, width: width, height: height, fps: fps)
    }

    func sendButtonMaxRecordingTime(requestId: String, minutes: Int) throws {
        try liveSgc().sendButtonMaxRecordingTime(requestId: requestId, minutes: minutes)
    }

    func sendCameraFovSetting(requestId: String, fov: Int, roiPosition: Int) throws {
        try liveSgc().sendCameraFovSetting(requestId: requestId, fov: fov, roiPosition: roiPosition)
    }

    func sendLegacyCameraFovSetting(fov: Int, roiPosition: Int) throws {
        let glassesConnected = DeviceStore.shared.get("glasses", "connected") as? Bool ?? false
        guard glassesConnected else {
            throw BluetoothSdkError(code: "not_connected", message: "Mentra Live glasses are not connected.")
        }
        try liveSgc().sendCameraFovSetting(requestId: nil, fov: fov, roiPosition: roiPosition)
    }

    func restoreLegacyCameraFovSetting() throws {
        let glassesConnected = DeviceStore.shared.get("glasses", "connected") as? Bool ?? false
        guard glassesConnected else {
            throw BluetoothSdkError(code: "not_connected", message: "Mentra Live glasses are not connected.")
        }
        try liveSgc().sendCameraFovSetting()
    }

    func sendCameraFovOverride(
        requestId: String,
        leaseId: String,
        fov: Int,
        roiPosition: Int,
        ttlMs: Int
    ) throws {
        try liveSgc().sendCameraFovOverride(
            requestId: requestId,
            leaseId: leaseId,
            fov: fov,
            roiPosition: roiPosition,
            ttlMs: ttlMs
        )
    }

    func releaseCameraFovOverride(requestId: String, leaseId: String) throws {
        try liveSgc().releaseCameraFovOverride(requestId: requestId, leaseId: leaseId)
    }

    func sendCameraTuningConfig(requestId: String, anrOn: Bool, gainOn: Bool) throws {
        try liveSgc().sendCameraTuningConfig(requestId: requestId, anrOn: anrOn, gainOn: gainOn)
    }

    func warmUpCamera(
        requestId: String,
        size: PhotoSize,
        mode: PhotoMode = .photo,
        exposureTimeNs: Double?,
        durationMs: Int,
        zsl: Bool? = nil,
        mfnr: Bool? = nil
    ) throws {
        guard let live = sgc as? MentraLive else {
            // Fail fast like other camera commands so the SDK promise rejects immediately instead
            // of hanging until the request timeout with no camera_status.
            throw BluetoothSdkError(
                code: "unsupported_device", message: "This command requires Mentra Live glasses.")
        }
        live.warmUpCamera(
            requestId: requestId,
            size: size,
            mode: mode,
            exposureTimeNs: exposureTimeNs,
            durationMs: durationMs,
            zsl: zsl,
            mfnr: mfnr
        )
    }

    func stopCameraWarmUp(requestId: String) throws {
        try liveSgc().stopCameraWarmUp(requestId: requestId)
    }

    func capturePhoto(_ request: PhotoRequest, deferred: Bool) throws {
        try liveSgc().capturePhoto(request.routedForCapture(), deferred: deferred)
    }

    func fetchPhoto(_ request: PhotoRequest, preview: Bool) throws {
        try liveSgc().fetchPhoto(request, preview: preview)
    }

    func releasePhotos(requestIds: [String]?) throws {
        try liveSgc().releasePhotos(requestIds: requestIds)
    }

    /// Request version info from glasses.
    /// Glasses will respond with version_info message containing build number, firmware version, etc.
    func requestVersionInfo(requestId: String? = nil) {
        Bridge.log("MAN: 📱 Requesting version info from glasses")
        if let live = sgc as? MentraLive {
            live.requestVersionInfo(requestId: requestId)
        } else {
            sgc?.requestVersionInfo()
        }
    }

    /// Send shutdown command to glasses.
    /// This will initiate a graceful shutdown of the device.
    func sendShutdown() {
        Bridge.log("MAN: 🔌 Sending shutdown command to glasses")
        sgc?.sendShutdown()
    }

    /// Send reboot command to glasses.
    /// This will initiate a reboot of the device.
    func sendReboot() {
        Bridge.log("MAN: 🔄 Sending reboot command to glasses")
        sgc?.sendReboot()
    }

    func startVideoRecording(
        _ requestId: String, _ save: Bool, _ sound: Bool, _ width: Int = 0, _ height: Int = 0,
        _ fps: Int = 0, _ maxRecordingTimeMinutes: Int = 0
    ) {
        Bridge.log(
            "MAN: onStartVideoRecording: requestId=\(requestId), save=\(save), sound=\(sound), resolution=\(width)x\(height)@\(fps)fps, maxRecordingTimeMinutes=\(maxRecordingTimeMinutes)"
        )
        sgc?.startVideoRecording(
            requestId: requestId, save: save, sound: sound, width: width, height: height,
            fps: fps, maxRecordingTimeMinutes: maxRecordingTimeMinutes
        )
    }

    func queryVideoRecordingStatus(_ requestId: String) {
        Bridge.log("MAN: Querying video recording status: requestId=\(requestId)")
        sgc?.queryVideoRecordingStatus(requestId: requestId)
    }

    func stopVideoRecording(_ requestId: String, _ webhookUrl: String?, _ authToken: String?) {
        Bridge.log(
            "MAN: onStopVideoRecording: requestId=\(requestId), webhook=\((webhookUrl?.isEmpty ?? true) ? "none" : "set")"
        )
        sgc?.stopVideoRecording(requestId: requestId, webhookUrl: webhookUrl, authToken: authToken)
    }

    func setMicState() {
        let willSendPcm = shouldSendPcm || shouldSendLc3
        let willSendTranscript = shouldSendTranscript || localSttFallbackActive
        #if !os(macOS) && (!SWIFT_PACKAGE || MENTRA_FEATURE_LOCAL_STT)
        transcriber.setActive(willSendTranscript)
        #endif
        micEnabled = willSendPcm || willSendTranscript
        updateMicState()
    }

    func rgbLedControl(
        requestId: String,
        packageName: String?,
        action: String,
        color: String?,
        onDurationMs: Int,
        offDurationMs: Int,
        count: Int
    ) {
        sgc?.sendRgbLedControl(
            requestId: requestId,
            packageName: packageName,
            action: action,
            color: color,
            onDurationMs: onDurationMs,
            offDurationMs: offDurationMs,
            count: count
        )
    }

    /// Mentra Live only: K900 `cs_getvol` / `sr_getvol` (step volume 0-5).
    func getGlassesMediaVolume() async throws -> [String: Any] {
        guard let live = sgc as? MentraLive else {
            throw NSError(
                domain: "DeviceManager",
                code: 100,
                userInfo: [NSLocalizedDescriptionKey: "unsupported_device"]
            )
        }
        return try await withCheckedThrowingContinuation {
            (continuation: CheckedContinuation<[String: Any], Error>) in
            live.getGlassesMediaVolume { result in
                continuation.resume(with: result)
            }
        }
    }

    /// Mentra Live only: K900 `cs_vol` / `sr_vol`.
    func setGlassesMediaVolume(level: Int) async throws -> [String: Any] {
        guard let live = sgc as? MentraLive else {
            throw NSError(
                domain: "DeviceManager",
                code: 100,
                userInfo: [NSLocalizedDescriptionKey: "unsupported_device"]
            )
        }
        return try await withCheckedThrowingContinuation {
            (continuation: CheckedContinuation<[String: Any], Error>) in
            live.setGlassesMediaVolume(level: level) { result in
                continuation.resume(with: result)
            }
        }
    }

    func uploadPhoto(_ request: PhotoRequest) {
        let routed = request.routedForCapture()
        Bridge.log(
            "MAN: PHOTO PIPELINE [4/6] DeviceManager.uploadPhoto requestId=\(routed.requestId) webhookUrl=\(routed.webhookUrl ?? "nil") size=\(routed.size.rawValue) compress=\(routed.compress.rawValue) save=\(routed.save) sound=\(routed.sound) exposureTimeNs=\(routed.exposureTimeNs.map { String($0) } ?? "nil") iso=\(routed.iso.map { String($0) } ?? "auto") aeDivisor=\(routed.aeExposureDivisor.map { String($0) } ?? "nil") isoCap=\(routed.isoCap.map { String($0) } ?? "nil") sgc=\(sgc != nil ? String(describing: type(of: sgc!)) : "null")"
        )
        guard let sgc else {
            Bridge.log(
                "MAN: PHOTO PIPELINE - sgc is null (glasses not connected); dropping requestId=\(routed.requestId)"
            )
            return
        }
        sgc.uploadPhoto(routed)
    }

    func connectDefault(requiresAncs: Bool = true) {
        if defaultWearable.isEmpty {
            Bridge.log("MAN: No default wearable, returning")
            return
        }
        let reconnectTarget =
            if defaultWearable.contains(DeviceTypes.AR99), !deviceAddress.isEmpty {
                deviceAddress
            } else {
                deviceName
            }
        if reconnectTarget.isEmpty {
            Bridge.log("MAN: No reconnect target, returning")
            return
        }
        initSGC(defaultWearable)
        (sgc as? MentraLive)?.setRequiresAncs(requiresAncs)
        if let live = sgc as? MentraLive {
            let pairingState = MentraLivePairingStateStore.shared
            if pairingState.isRejected {
                Bridge.log("MAN: connectDefault skipped — Mentra Live pairing_rejected (Pair Again or forget)")
                return
            }
            if pairingState.isPaused {
                // The manager watches the advertisement and resumes on its own.
                Bridge.log("MAN: connectDefault deferred — Mentra Live pairing_mode")
                live.connectById(reconnectTarget)
                return
            }
        }
        searching = true
        sgc?.connectById(reconnectTarget)
        connectDefaultController()
    }

    func connectDefaultController() {
        if defaultController.isEmpty {
            Bridge.log("MAN: No default controller, returning")
            return
        }
        if controllerDeviceName.isEmpty {
            Bridge.log("MAN: No controller device name, returning")
            return
        }
        initController(defaultController)
        searchingController = true
        controller?.connectById(controllerDeviceName)
    }

    func connectByName(_ dName: String, requiresAncs: Bool = true) {
        var name = dName

        // use stored device name if available:
        if dName.isEmpty && !deviceName.isEmpty {
            name = deviceName
        }
        Bridge.log("PAIRFLOW: connect_by_name requested=\(dName) resolved=\(name)")

        if pendingWearable.isEmpty, defaultWearable.isEmpty {
            Bridge.log("PAIRFLOW: connect_by_name abort reason=no_wearable")
            return
        }

        if pendingWearable.isEmpty, !defaultWearable.isEmpty {
            Bridge.log("PAIRFLOW: connect_by_name pending=\(defaultWearable)")
            pendingWearable = defaultWearable
        }

        // if the pending wearable is a controller, don't disconnect, use the controller manager to connect
        if ControllerTypes.ALL.contains(pendingWearable) {
            controller?.disconnect()
            // controller can be nil here: during R1 pairing, disconnectController() runs just before this
            // call and clears it. Re-create it (as connectDevice does) so connectById is not a silent no-op.
            initController(pendingWearable)
            searchingController = true
            controller?.connectById(name)
            return
        }

        // Only an existing Mentra Live manager is reused. Calling initSGC first would swap out a
        // manager of another model here, before the queued handoff below disposes of it.
        if pendingWearable.contains(DeviceTypes.LIVE), let live = sgc as? MentraLive, !live.isManagerKilled {
            // The pairing scan already found this peripheral. Destroying the
            // manager here drops it, and the glasses are no longer discoverable
            // after the BLE bond, so the replacement scan never sees them.
            Bridge.log("PAIRFLOW: connect_by_name decision=reuse_manager name=\(name)")
            searching = true
            pendingDeviceName = name
            live.setRequiresAncs(requiresAncs)
            live.connectById(name)
            return
        }

        Bridge.log("PAIRFLOW: connect_by_name decision=new_manager name=\(name)")
        Task {
            disconnect(clearPendingConnection: false)
            try? await Task.sleep(nanoseconds: 100 * 1_000_000) // 100ms
            self.searching = true
            self.pendingDeviceName = name

            initSGC(self.pendingWearable)
            (sgc as? MentraLive)?.setRequiresAncs(requiresAncs)
            sgc?.connectById(name)
        }
    }

    func connectDevice(_ deviceModel: String, _ deviceName: String) {
        Bridge.log("MAN: Connecting to device: \(deviceModel) \(deviceName)")
        if deviceModel == DeviceTypes.UNSUPPORTED {
            Bridge.log("MAN: refusing to connect an unsupported Mentra product")
            return
        }
        if DeviceTypes.ALL.contains(deviceModel) {
            pendingWearable = deviceModel
            initSGC(pendingWearable)
            sgc?.connectById(deviceName)
            return
        }
        if ControllerTypes.ALL.contains(deviceModel) {
            pendingWearable = deviceModel
            initController(deviceModel)
            controller?.connectById(deviceName)
            return
        }
        Bridge.log("MAN: No compatible device model, returning")
    }

    func connectSimulated() {
        defaultWearable = DeviceTypes.SIMULATED
        deviceName = DeviceTypes.SIMULATED
        initSGC(defaultWearable)
        handleDeviceReady()
    }

    func disconnect(clearPendingConnection: Bool = true) {
        #if os(macOS)
        audioRouteObserver = nil
        glassesBluetoothClassicConnected = false
        glassesBluetoothClassicProfilesConnected = false
        glassesBluetoothAudioRouted = false
        otherBtConnected = false
        #endif
        sgc?.clearDisplay() // clear the screen
        sgc?.disconnect()
        sgc = nil // Clear the SGC reference after disconnect
        // This cache belongs to the discarded connection. Keep consumer demand,
        // but require a new mic-enable command when replacement glasses are ready.
        DeviceStore.shared.apply("glasses", "micEnabled", false)
        resetSystemTimeSync()
        resetMicHealth()
        searching = false
        micEnabled = false
        updateMicState()
        shouldSendBootingMessage = true // Reset for next first connect
        // clear glasses properties:
        DeviceStore.shared.apply("glasses", "deviceModel", "")
        // Device identifiers are session-bound. Clear them on every disconnect so a
        // previously connected pair can never be reported for the next connection.
        DeviceStore.shared.apply("glasses", "serialNumber", "")
        DeviceStore.shared.apply("glasses", "bluetoothMacAddress", "")
        DeviceStore.shared.apply("glasses", "wifiMacAddress", "")
        DeviceStore.shared.apply("glasses", "leftMacAddress", "")
        DeviceStore.shared.apply("glasses", "rightMacAddress", "")
        DeviceStore.shared.apply("glasses", "macAddress", "")
        DeviceStore.shared.apply("glasses", "fullyBooted", false)
        DeviceStore.shared.apply("glasses", "connected", false)
        DeviceStore.shared.apply("glasses", "connectionState", ConnTypes.DISCONNECTED)
        DeviceStore.shared.apply("glasses", "heat", GlassesHeat.ok.rawValue)
        DeviceStore.shared.apply("glasses", "voiceActivityDetectionEnabled", BluetoothSdkDefaults.voiceActivityDetectionEnabled)
        // disconnect the controller as well:
        searchingController = false
        DeviceStore.shared.apply("glasses", "controllerConnected", false)
        controller?.disconnect()
        controller = nil // Clear the controller reference after disconnect
        if clearPendingConnection {
            self.clearPendingConnection()
        }
    }

    /// Live and Live 2 share one manager. A reconnect must not look like a different product.
    private func sameMentraFamily(_ left: String?, _ right: String?) -> Bool {
        if left == right { return true }
        return DeviceTypes.isMentraLive(left) && DeviceTypes.isMentraLive(right)
    }

    /// MentraLive.type is always "Mentra Live". The saved product stays Live 2 when the scan,
    /// the glasses store, or the stored Bluetooth name already said so.
    private func mentraProductForReady(_ implementation: String, pending: String, name: String) -> String {
        guard DeviceTypes.isMentraLive(implementation) else { return implementation }
        let reported = DeviceStore.shared.get("glasses", "deviceModel") as? String
        if pending == DeviceTypes.LIVE_2 || reported == DeviceTypes.LIVE_2 || name.lowercased().hasPrefix("mentralive2_") {
            return DeviceTypes.LIVE_2
        }
        return DeviceTypes.LIVE
    }

    private func clearPendingConnection() {
        pendingDeviceName = ""
        pendingDeviceAddress = ""
        pendingWearable = ""
    }

    func disconnectController() {
        searchingController = false
        // disconnect the controller from the glasses if applicable:
        sgc?.disconnectController()
        controller?.disconnect()
        controller = nil // Clear the controller reference after disconnect
    }

    private var unpairInProgress = false

    /// Explicit user Unpair, separate from passive pairing cleanup and logout.
    func unpair() async throws {
        guard !unpairInProgress else {
            throw NSError(domain: "NimoUnpair", code: 1,
                          userInfo: [NSLocalizedDescriptionKey: "Unpair already in progress"])
        }
        unpairInProgress = true
        defer { unpairInProgress = false }
        if let nimo = sgc as? Nimo {
            _ = await withCheckedContinuation { (continuation: CheckedContinuation<Bool, Never>) in
                nimo.resetForUnpair { continuation.resume(returning: $0) }
            }
            guard (sgc as? Nimo) === nimo else {
                throw NSError(domain: "NimoUnpair", code: 2,
                              userInfo: [NSLocalizedDescriptionKey: "Glasses changed during Unpair"])
            }
        }
        forget()
    }

    func forget() {
        Bridge.log("MAN: Forgetting smart glasses")
        MentraLivePairingStateStore.shared.update("forget") { $0.onForget() }
        clearOwnerLost()
        clearSecureFirmware()
        clearFormerOwnerKeys()
        // An earlier scan's rows would list the forgotten glasses at the next pairing scan,
        // which keeps rows it finds already listed, though they are not in pairing mode.
        searchResults = []
        // With no connection object, MentraLive.forget() can't run. Only clear Live's saved
        // identity when Live is the target: forgetting G1/G2 must not touch a Live unit's.
        if sgc == nil, defaultWearable.contains(DeviceTypes.LIVE) || pendingWearable.contains(DeviceTypes.LIVE) {
            MentraLive.clearSavedPeripheral()
        }
        // Call forget first to stop timers/handlers/reconnect logic
        sgc?.forget()
        disconnect()
        // Clear state
        defaultWearable = ""
        deviceName = ""
        deviceAddress = ""
        clearPendingConnection()
        Bridge.saveSetting("default_wearable", "")
        Bridge.saveSetting("device_name", "")
        Bridge.saveSetting("device_address", "")
        Bridge.saveSetting("project_name", "")
    }

    func forgetController() {
        Bridge.log("MAN: Forgetting controller")
        controller?.forget()
        disconnectController()
        // Clear state
        defaultController = ""
        controllerDeviceName = ""
        Bridge.saveSetting("controller_device_name", "")
        Bridge.saveSetting("default_controller", "")
        DeviceStore.shared.apply("glasses", "controllerConnected", false)
    }

    func findCompatibleDevices(_ deviceModel: String) {
        Bridge.log("MAN: Searching for compatible device names for: \(deviceModel)")
        if deviceModel == DeviceTypes.UNSUPPORTED {
            Bridge.log("MAN: not scanning for an unsupported Mentra product")
            return
        }

        // reset the search results:
        searchResults = []

        if DeviceTypes.ALL.contains(deviceModel) {
            pendingWearable = deviceModel
        }

        if ControllerTypes.ALL.contains(deviceModel) {
            pendingWearable = deviceModel
        }

        if ControllerTypes.ALL.contains(deviceModel) {
            initController(deviceModel)
            controller?.findCompatibleDevices()
            return
        }

        initSGC(pendingWearable)
        sgc?.findCompatibleDevices()
    }

    func stopScan() {
        controller?.stopScan()
        sgc?.stopScan()
        DeviceStore.shared.apply("bluetooth", "searching", false)
        DeviceStore.shared.apply("bluetooth", "searchingController", false)
    }

    func cleanup() {
        #if os(macOS)
        audioRouteObserver = nil
        PhoneMic.shared.cleanup()
        #endif
        // Clean up transcriber resources
#if !os(macOS) && (!SWIFT_PACKAGE || MENTRA_FEATURE_LOCAL_STT)
        transcriber.shutdown()
#endif

        // Clean up LC3 converter
        lc3Converter = nil

        cancellables.removeAll()
    }
}
