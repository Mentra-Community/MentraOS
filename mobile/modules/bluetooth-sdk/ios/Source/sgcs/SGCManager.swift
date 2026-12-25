import Foundation

/// One element of a scene frame (display.render()). Geometry is raw pixels on
/// the device's drawable canvas; `change` is the host differ's annotation
/// against the previous frame sent to this device.
struct SceneElement {
    let id: String
    let type: String // "text" | "rect" | "image"
    let x: Int32
    let y: Int32
    let w: Int32
    let h: Int32
    let text: String?
    let data: String? // base64 image pixels (SGC decodes → re-encodes to wire format)
    let border: Int32
    let radius: Int32
    let change: String // "created" | "updated" | "moved" | "unchanged"
    let contentHash: String

    func with(change: String) -> SceneElement {
        SceneElement(
            id: id, type: type, x: x, y: y, w: w, h: h, text: text, data: data,
            border: border, radius: radius, change: change, contentHash: contentHash
        )
    }
}

/// A whole scene from the host pipeline — the full frame plus per-element
/// change annotations and host-computed removes. Full-frame consumers can
/// serialize `elements` and ignore the annotations; per-element consumers walk
/// them.
struct SceneFrame {
    let appId: String
    let epoch: Int
    let replay: Bool
    let elements: [SceneElement]
    let removed: [String]

    func asReplay() -> SceneFrame {
        SceneFrame(
            appId: appId, epoch: epoch, replay: true,
            elements: elements.map { $0.with(change: "created") }, removed: removed
        )
    }
}

@MainActor
protocol SGCManager {
    // MARK: - hard coded device properties:

    var type: String { get set }
    var hasMic: Bool { get }
    /// The driver publishes `GlassesStatus.audioSetup` itself. Otherwise the status layer
    /// reports `not_applicable` while connected and `idle` otherwise.
    var publishesAudioSetup: Bool { get }

    // MARK: - Audio Control

    func setMicEnabled(_ enabled: Bool)
    func sortMicRanking(list: [String]) -> [String]

    // MARK: - Messaging

    func sendJson(_ jsonOriginal: [String: Any], wakeUp: Bool, requireAck: Bool)

    // MARK: - Camera & Media

    func uploadPhoto(_ request: PhotoRequest)
    func startStream(_ message: [String: Any])
    func stopStream()
    /// Re-advertise glasses-owned stream control after the phone SDK remounts.
    func replayStreamControlReady()
    func startVideoRecording(requestId: String, save: Bool, sound: Bool)
    func queryVideoRecordingStatus(requestId: String)
    /// Start video recording with optional per-recording resolution/fps. A nil width,
    /// height, or fps means "use the device's saved button-video default".
    /// Defaulted in an extension to delegate to the basic recording path; devices
    /// that support custom settings (e.g. Mentra Live) override this.
    func startVideoRecording(
        requestId: String, save: Bool, sound: Bool, width: Int?, height: Int?, fps: Int?,
        maxRecordingTimeMinutes: Int
    )
    func stopVideoRecording(requestId: String)
    /// Stop recording and upload the result to `webhookUrl` (multipart) using
    /// `authToken`. Supplied at stop time so the token is fresh when the upload
    /// runs. Defaulted in an extension to ignore the upload target and just stop;
    /// devices that support webhook upload (e.g. Mentra Live) override this. An
    /// empty/nil `webhookUrl` means "keep the video on device".
    func stopVideoRecording(requestId: String, webhookUrl: String?, authToken: String?, sendToPhone: Bool)

    // MARK: - Button Settings

    func sendButtonPhotoSettings()
    func sendButtonVideoRecordingSettings()
    func sendButtonMaxRecordingTime()
    func sendCameraFovSetting()

    // MARK: - Display Control

    /// Full-frame adapters preserve the active scene instead of showing temporary overlays.
    var showBrightnessConfirmation: Bool { get }
    var showConnectionConfirmation: Bool { get }
    var sceneHandoffRequiresClear: Bool { get }
    func setBrightness(_ level: Int, autoMode: Bool)
    func clearDisplay()
    func sendText(_ text: String) async
    func sendTextWall(_ text: String) async
    func sendDoubleTextWall(_ top: String, _ bottom: String) async
    /// Display a bitmap. Optional `x`/`y`/`width`/`height` position and size the target
    /// container (used by G2; other SGCs ignore positioning and render the bitmap as before).
    func displayBitmap(base64ImageData: String, x: Int32?, y: Int32?, width: Int32?, height: Int32?) async -> Bool
    /// Show text in a positioned container with an optional rounded border.
    /// G2-only capability; default no-op (see protocol extension) so other glasses ignore it.
    func sendPositionedText(
        _ text: String, x: Int32, y: Int32, width: Int32, height: Int32,
        borderWidth: Int32, borderRadius: Int32
    ) async

    // MARK: - Scene display (display.render() pipeline)

    /// Retained element verbs — identity is the element id. Defaults delegate
    /// to the positioned/bitmap paths (see extension); SGCs with retained
    /// components (G2 containers, Mentra Display canvas) override for
    /// update-in-place / delete semantics.
    func drawLayoutText(
        _ text: String, x: Int32, y: Int32, width: Int32, height: Int32,
        borderWidth: Int32, borderRadius: Int32, elementId: String, layoutId: String?
    ) async
    func drawLayoutBitmap(
        base64ImageData: String, x: Int32, y: Int32, width: Int32, height: Int32,
        elementId: String, layoutId: String?
    ) async -> Bool
    func removeLayoutElement(_ elementId: String, layoutId: String?) async
    /// Apply a whole host-diffed scene frame (default: paint-then-sweep over the verbs above).
    func applySceneFrame(_ frame: SceneFrame) async
    /// A replay frame is about to repaint from scratch — reset retained bookkeeping.
    func onSceneReplay(_ appId: String) async
    /// Remove a set of scene elements (scene→legacy handoff sweep).
    func clearSceneElements(_ elementIds: [String]) async

    func showDashboard()
    func setDashboardPosition(_ height: Int, _ depth: Int)
    /// Default implementation sends both via [setDashboardPosition]; Nex overrides to one protobuf.
    func setDashboardHeightOnly(_ height: Int)
    func setDashboardDepthOnly(_ depth: Int)

    // MARK: - Dashboard Menu

    func setDashboardMenu(_ items: [[String: Any]])

    // MARK: - Notification Panel

    func showNotificationsPanel() async

    /// Push a phone notification into the glasses' own notification centre.
    ///
    /// Android/G2 only in practice — iOS glasses read notifications over ANCS. Declared for
    /// parity so the shared TypeScript module type is callable on both platforms.
    func sendPhoneNotification(_ notification: [String: Any]) throws
    func configureNativeNotifications(_ config: NativeNotificationConfig) throws
    func getNativeNotificationStatus() -> NativeNotificationStatus

    // MARK: - Calendar Events

    func sendCalendarEvents(_ events: [[String: Any]])

    // MARK: - Dashboard Display Settings

    func sendDashboardDisplaySettings()

    // MARK: - Device Control

    func setHeadUpAngle(_ angle: Int)
    /// Enable/disable raw accelerometer (IMU) reporting from the glasses.
    /// Default no-op; only G2 streams IMU data today.
    func setImuEnabled(_ enabled: Bool) async
    func getBatteryStatus()
    func setSilentMode(_ enabled: Bool)
    func exit()
    func sendShutdown()
    func sendReboot()
    func sendRgbLedControl(
        requestId: String, packageName: String?, action: String, color: String?, onDurationMs: Int,
        offDurationMs: Int, count: Int
    )

    // MARK: - Connection Management

    func disconnect()
    func forget()
    func findCompatibleDevices()
    func stopScan()
    func connectById(_ id: String)
    func getConnectedBluetoothName() -> String?
    func connectController()
    func disconnectController()
    func cleanup()
    func ping()
    func dbg1()
    func dbg2()

    // MARK: - Network Management

    func requestWifiScan(scanId: String?)
    @discardableResult func requestSavedWifiNetworks(requestId: String, sid: String) -> Bool
    func sendWifiCredentials(_ ssid: String, _ password: String)
    func forgetWifiNetwork(_ ssid: String)
    @discardableResult func forgetWifiNetwork(_ ssid: String, requestId: String?, sid: String?) -> Bool
    func sendHotspotState(_ enabled: Bool)
    func sendWifiAdbState(_ enabled: Bool)
    func sendOtaStart(otaVersionUrl: String?)
    func sendOtaQueryStatus()
    func sendSetSystemTime(_ timestampMs: Int64)

    // MARK: - User Context (for crash reporting)

    func sendUserEmailToGlasses(_ email: String)

    // MARK: - Incident Reporting

    func sendIncidentId(_ incidentId: String, apiBaseUrl: String?) throws
    /// Tell the glasses Cloud recorded `reportId` for a BES crash incident (Mentra Live only).
    func sendBesCrashReported(incidentKey: String, reportId: String) throws

    // MARK: - Gallery

    func queryGalleryStatus()
    func sendGalleryMode()

    // MARK: - Voice Activity Detection

    func sendVoiceActivityDetectionSetting()
    /// The glasses take a Voice Activity Detection strictness (`sendVoiceActivityDetectionStrictness`).
    var voiceActivityDetectionStrictnessSupported: Bool { get }
    func sendVoiceActivityDetectionStrictness()

    /// Ask the glasses for a `MicPickupMode` value. `onResult` gets the mode they confirm, or nil and
    /// an error code: `unsupported` when the glasses or their firmware don't have the modes.
    func sendMicPickupMode(_ mode: String, onResult: @escaping (_ confirmed: String?, _ code: String?) -> Void)

    // MARK: - Loudness / Barrier Gate

    func sendLoudnessGateSetting()

    // MARK: - Wear detection and the unworn power-off

    func sendWearSettings()

    // MARK: - Mic tuning (super-mode only)

    func sendMicTuningSetting()
    func requestMicTuningState()
    func setMicRmsTelemetry(_ enabled: Bool)

    // MARK: - Wear detection (super-mode only)

    // These are protocol requirements, not extension-only members, on purpose:
    // DeviceManager holds an `SGCManager?`, and a method that exists only in
    // the extension is statically dispatched through that reference, so the
    // no-op below would win over MentraLive's implementation.
    func queryWearState()
    /// The glasses take and keep the unworn power-off timeout (`sendUnwornPowerOffTimeout`).
    var unwornPowerOffTimeoutSupported: Bool { get }
    /// Send the unworn power-off timeout in milliseconds; the glasses answer with the value they keep.
    func sendUnwornPowerOffTimeout(_ ms: Int)
    func setWearReporting(_ enabled: Bool)
    func setWearTuning(intervalMs: Int, count: Int, majority: Int)
    func requestWearTuning()
    func resetWearTuning()

    // MARK: - Version Info

    func requestVersionInfo()

    /// Runs `callback` once every write queued to the glasses so far has left the transport's
    /// send queue. A request waiting for a reply starts its timeout there, so time spent queued
    /// behind other writes doesn't count. Drivers without a send queue run it at once.
    func afterQueuedWritesSent(_ callback: @escaping () -> Void)

    /// Runs `callback` once the last message queued to the glasses was delivered (true: the
    /// glasses acknowledged it) or given up on (false). Lets a command the glasses never answer
    /// resolve when they received it rather than when it was queued. Drivers without
    /// acknowledgements run it with true at once.
    func afterQueuedMessagesDelivered(_ callback: @escaping (Bool) -> Void)
}

/// doesn't seem to work for concurrency reasons :(
/// we can make read-only getters for convienence though:
extension SGCManager {
    func afterQueuedWritesSent(_ callback: @escaping () -> Void) {
        callback()
    }

    func afterQueuedMessagesDelivered(_ callback: @escaping (Bool) -> Void) {
        callback(true)
    }

    var showBrightnessConfirmation: Bool {
        true
    }

    var showConnectionConfirmation: Bool {
        true
    }

    var sceneHandoffRequiresClear: Bool {
        true
    }

    var publishesAudioSetup: Bool {
        false
    }

    func replayStreamControlReady() {}

    func sendBesCrashReported(incidentKey _: String, reportId _: String) throws {
        throw BluetoothSdkError(code: "unsupported_device", message: "BES crash reporting is not supported on \(type).")
    }

    @discardableResult func requestSavedWifiNetworks(requestId _: String, sid _: String) -> Bool {
        false
    }

    @discardableResult func forgetWifiNetwork(_: String, requestId _: String?, sid _: String?) -> Bool {
        false
    }

    /// Default: no-op. Only G2 renders positioned text containers; other glasses ignore it.
    func sendPositionedText(
        _: String, x _: Int32, y _: Int32, width _: Int32, height _: Int32,
        borderWidth _: Int32, borderRadius _: Int32
    ) async {}

    // MARK: - Scene display defaults

    /// Default: ignore the ids and behave like the positioned-text path.
    func drawLayoutText(
        _ text: String, x: Int32, y: Int32, width: Int32, height: Int32,
        borderWidth: Int32, borderRadius: Int32, elementId _: String, layoutId _: String?
    ) async {
        await sendPositionedText(
            text, x: x, y: y, width: width, height: height,
            borderWidth: borderWidth, borderRadius: borderRadius
        )
    }

    /// Default: ignore the ids and behave like displayBitmap.
    func drawLayoutBitmap(
        base64ImageData: String, x: Int32, y: Int32, width: Int32, height: Int32,
        elementId _: String, layoutId _: String?
    ) async -> Bool {
        await displayBitmap(base64ImageData: base64ImageData, x: x, y: y, width: width, height: height)
    }

    /// Default: no-op (SGC has no retained elements).
    func removeLayoutElement(_: String, layoutId _: String?) async {}

    /// Default: no retained bookkeeping to reset.
    func onSceneReplay(_: String) async {}

    /// Default sweep: remove each element individually.
    func clearSceneElements(_ elementIds: [String]) async {
        for id in elementIds {
            await removeLayoutElement(id, layoutId: nil)
        }
    }

    /// Apply a whole scene frame from the host pipeline (display.render()).
    ///
    /// The host has already diffed the scene, so each element arrives annotated
    /// and `removed` lists what disappeared. PAINT-THEN-SWEEP: creates/updates/
    /// moves land first, removes go LAST — a scene transition never shows a
    /// blank interval. "unchanged" elements are skipped entirely (this is also
    /// what prevents image re-uploads over BLE). Replay frames arrive
    /// all-"created" and reset retained bookkeeping first, because firmware
    /// silently drops updates to dead component ids. Rects compile to empty
    /// bordered text boxes (no shape primitive on current targets) and always
    /// get a visible border.
    func applySceneFrame(_ frame: SceneFrame) async {
        if frame.replay {
            await onSceneReplay(frame.appId)
        }
        // An id in `removed` that ALSO appears in `elements` is a type change
        // (the differ keys matches by type:id). Its removal must run BEFORE the
        // paint — registries key by id, so a post-paint sweep would delete the
        // just-painted replacement.
        let paintedIds = Set(frame.elements.map { $0.id })
        for id in frame.removed where paintedIds.contains(id) {
            await removeLayoutElement(id, layoutId: frame.appId)
        }
        for el in frame.elements {
            if !frame.replay, el.change == "unchanged" { continue }
            switch el.type {
            case "text":
                await drawLayoutText(
                    el.text ?? "", x: el.x, y: el.y, width: el.w, height: el.h,
                    borderWidth: el.border, borderRadius: el.radius,
                    elementId: el.id, layoutId: frame.appId
                )
            case "rect":
                await drawLayoutText(
                    "", x: el.x, y: el.y, width: el.w, height: el.h,
                    borderWidth: max(1, el.border), borderRadius: el.radius,
                    elementId: el.id, layoutId: frame.appId
                )
            case "image":
                if let data = el.data {
                    _ = await drawLayoutBitmap(
                        base64ImageData: data, x: el.x, y: el.y, width: el.w, height: el.h,
                        elementId: el.id, layoutId: frame.appId
                    )
                }
            default:
                Bridge.log("SGC: applySceneFrame: unknown element type \(el.type)")
            }
        }
        for id in frame.removed where !paintedIds.contains(id) {
            await removeLayoutElement(id, layoutId: frame.appId)
        }
    }

    // MARK: - Video recording (default: ignore custom settings, use saved defaults)

    func startVideoRecording(
        requestId: String, save: Bool, sound: Bool, width _: Int?, height _: Int?,
        fps _: Int?, maxRecordingTimeMinutes _: Int
    ) {
        startVideoRecording(requestId: requestId, save: save, sound: sound)
    }

    func queryVideoRecordingStatus(requestId _: String) {
        Bridge.log("SGC: queryVideoRecordingStatus operation not supported")
    }

    func stopVideoRecording(requestId: String, webhookUrl _: String?, authToken _: String?, sendToPhone _: Bool) {
        stopVideoRecording(requestId: requestId)
    }

    // MARK: - Dashboard (default: combined wire format; Nex implements single-field)

    func setDashboardHeightOnly(_ height: Int) {
        let d = intValue(DeviceStore.shared.get("bluetooth", "dashboard_depth")) ?? 2
        setDashboardPosition(height, d)
    }

    func setDashboardDepthOnly(_ depth: Int) {
        let h = intValue(DeviceStore.shared.get("bluetooth", "dashboard_height")) ?? 4
        setDashboardPosition(h, depth)
    }

    // MARK: - Dashboard Menu (default no-op — only G2 supports this)

    func setDashboardMenu(_: [[String: Any]]) {}

    // MARK: - Notification Panel (default no-op — only G2 supports this)

    func showNotificationsPanel() async {}

    // MARK: - Native notification centre (default no-op — Android/G2 only; iOS uses ANCS)

    func sendPhoneNotification(_: [String: Any]) throws {
        throw NativeNotificationError.unsupported
    }

    func configureNativeNotifications(_: NativeNotificationConfig) throws {
        throw NativeNotificationError.unsupported
    }

    func getNativeNotificationStatus() -> NativeNotificationStatus {
        .unavailable
    }

    // MARK: - IMU (default no-op — only G2 streams accelerometer data)

    func setImuEnabled(_: Bool) async {
        Bridge.log("SGC: setImuEnabled not supported")
    }

    // MARK: - Calendar Events (default no-op — only G2 supports this)

    func sendCalendarEvents(_: [[String: Any]]) {}

    // MARK: - Dashboard Display Settings (default no-op — only G2 supports this)

    func sendDashboardDisplaySettings() {}

    // MARK: - Voice Activity Detection (default no-op — Mentra Live supports this)

    func sendVoiceActivityDetectionSetting() {}
    var voiceActivityDetectionStrictnessSupported: Bool { false }
    func sendVoiceActivityDetectionStrictness() {}
    func sendMicPickupMode(_: String, onResult: @escaping (_ confirmed: String?, _ code: String?) -> Void) {
        onResult(nil, "unsupported")
    }

    // MARK: - Loudness / Barrier Gate (default no-op — Mentra Live supports this)

    func sendLoudnessGateSetting() {}

    // MARK: - Wear detection and the unworn power-off (default no-op — Mentra Live supports this)

    func sendWearSettings() {}

    // MARK: - Mic tuning (default no-op — Mentra Live supports this)

    func sendMicTuningSetting() {}
    func requestMicTuningState() {}
    func setMicRmsTelemetry(_: Bool) {}

    // MARK: - Wear detection (default no-op — Mentra Live supports this)

    func queryWearState() {}
    var unwornPowerOffTimeoutSupported: Bool { false }
    func sendUnwornPowerOffTimeout(_: Int) {}
    func setWearReporting(_: Bool) {}
    func setWearTuning(intervalMs _: Int, count _: Int, majority _: Int) {}
    func requestWearTuning() {}
    func resetWearTuning() {}

    /// Default no-op; Mentra Live and G2 override to handle phone-detected clock skew.
    func sendSetSystemTime(_: Int64) {
        Bridge.log("SGC: sendSetSystemTime not supported")
    }

    /// Default no-op; Mentra Live overrides to enable/disable Wi-Fi ADB.
    func sendWifiAdbState(_: Bool) {
        Bridge.log("SGC: sendWifiAdbState not supported")
    }

    // MARK: - Default DeviceStore-backed property implementations

    var fullyBooted: Bool {
        DeviceStore.shared.get("glasses", "fullyBooted") as? Bool ?? false
    }

    var connected: Bool {
        DeviceStore.shared.get("glasses", "connected") as? Bool ?? false
    }

    var appVersion: String {
        DeviceStore.shared.get("glasses", "appVersion") as? String ?? ""
    }

    var buildNumber: String {
        DeviceStore.shared.get("glasses", "buildNumber") as? String ?? ""
    }

    var deviceModel: String {
        DeviceStore.shared.get("glasses", "deviceModel") as? String ?? ""
    }

    var androidVersion: String {
        DeviceStore.shared.get("glasses", "androidVersion") as? String ?? ""
    }

    var otaVersionUrl: String {
        DeviceStore.shared.get("glasses", "otaVersionUrl") as? String ?? ""
    }

    var firmwareVersion: String {
        DeviceStore.shared.get("glasses", "firmwareVersion") as? String ?? ""
    }

    var bluetoothMacAddress: String {
        DeviceStore.shared.get("glasses", "bluetoothMacAddress") as? String ?? ""
    }

    var serialNumber: String {
        DeviceStore.shared.get("glasses", "serialNumber") as? String ?? ""
    }

    var style: String {
        DeviceStore.shared.get("glasses", "style") as? String ?? ""
    }

    var color: String {
        DeviceStore.shared.get("glasses", "color") as? String ?? ""
    }

    var micEnabled: Bool {
        DeviceStore.shared.get("glasses", "micEnabled") as? Bool ?? false
    }

    var voiceActivityDetectionEnabled: Bool {
        DeviceStore.shared.get("glasses", "voiceActivityDetectionEnabled") as? Bool
            ?? BluetoothSdkDefaults.voiceActivityDetectionEnabled
    }

    var batteryLevel: Int {
        DeviceStore.shared.get("glasses", "batteryLevel") as? Int ?? -1
    }

    var headUp: Bool {
        DeviceStore.shared.get("glasses", "headUp") as? Bool ?? false
    }

    var charging: Bool {
        DeviceStore.shared.get("glasses", "charging") as? Bool ?? false
    }

    var caseOpen: Bool {
        DeviceStore.shared.get("glasses", "caseOpen") as? Bool ?? true
    }

    var caseRemoved: Bool {
        DeviceStore.shared.get("glasses", "caseRemoved") as? Bool ?? true
    }

    var caseCharging: Bool {
        DeviceStore.shared.get("glasses", "caseCharging") as? Bool ?? false
    }

    var caseBatteryLevel: Int {
        DeviceStore.shared.get("glasses", "caseBatteryLevel") as? Int ?? -1
    }

    var wifiSsid: String {
        DeviceStore.shared.get("glasses", "wifiSsid") as? String ?? ""
    }

    var wifiConnected: Bool {
        DeviceStore.shared.get("glasses", "wifiConnected") as? Bool ?? false
    }

    var wifiLocalIp: String {
        DeviceStore.shared.get("glasses", "wifiLocalIp") as? String ?? ""
    }

    var hotspotEnabled: Bool {
        DeviceStore.shared.get("glasses", "hotspotEnabled") as? Bool ?? false
    }

    var hotspotSsid: String {
        DeviceStore.shared.get("glasses", "hotspotSsid") as? String ?? ""
    }

    var hotspotPassword: String {
        DeviceStore.shared.get("glasses", "hotspotPassword") as? String ?? ""
    }

    var hotspotGatewayIp: String {
        DeviceStore.shared.get("glasses", "hotspotGatewayIp") as? String ?? ""
    }

    var hotspotFrequency: Int {
        DeviceStore.shared.get("glasses", "hotspotFrequency") as? Int ?? 0
    }
}
