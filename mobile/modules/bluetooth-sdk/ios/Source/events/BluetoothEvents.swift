import Foundation

public struct ButtonPressEvent: CustomStringConvertible {
    public let buttonId: String
    public let pressType: String
    public let timestamp: Int?
    /// The request ID of the photo the glasses took for this press, for `MentraBluetoothSDK.onButtonPhoto`.
    public let photo: String?
    /// The glasses acted on a short press themselves: a photo for their gallery, or the end of a video.
    public let local: Bool

    public init(buttonId: String, pressType: String, timestamp: Int? = nil, photo: String? = nil, local: Bool = false) {
        self.buttonId = buttonId
        self.pressType = pressType
        self.timestamp = timestamp
        self.photo = photo
        self.local = local
    }

    public var description: String {
        "ButtonPressEvent(buttonId: \(buttonId), pressType: \(pressType))"
    }
}

public struct TouchEvent: CustomStringConvertible {
    public let values: [String: Any]

    public init(values: [String: Any]) {
        self.values = values
    }

    public var deviceModel: String? {
        stringValue(values, "deviceModel")
    }

    public var gestureName: String? {
        stringValue(values, "gestureName")
    }

    public var timestamp: Int? {
        intValue(values["timestamp"])
    }

    public var isSwipe: Bool {
        gestureName?.localizedCaseInsensitiveContains("swipe") == true
    }

    public var description: String {
        "TouchEvent(gestureName: \(gestureName ?? "unknown"))"
    }
}

public struct VoiceActivityDetectionStatusEvent: CustomStringConvertible {
    public let voiceActivityDetectionEnabled: Bool
    public let values: [String: Any]

    public init(values: [String: Any]) {
        voiceActivityDetectionEnabled =
            boolValue(values, "voiceActivityDetectionEnabled") ?? BluetoothSdkDefaults.voiceActivityDetectionEnabled
        self.values = values
    }

    public var description: String {
        "VoiceActivityDetectionStatusEvent(voiceActivityDetectionEnabled: \(voiceActivityDetectionEnabled))"
    }
}

public struct SpeakingStatusEvent: CustomStringConvertible {
    public let speaking: Bool
    public let values: [String: Any]

    public init(values: [String: Any]) {
        speaking = boolValue(values, "speaking") ?? false
        self.values = values
    }

    public var description: String {
        "SpeakingStatusEvent(speaking: \(speaking))"
    }
}

public struct MicHealthEvent: CustomStringConvertible {
    public let reason: String
    public let sequenceGapEvents: Int
    public let decodeFailures: Int
    public let lastLc3ReceivedAt: Int?
    public let lastPcmProducedAt: Int?
    public let timestamp: Int
    public let values: [String: Any]

    public init(values: [String: Any]) {
        reason = stringValue(values, "reason") ?? ""
        sequenceGapEvents = intValue(values["sequenceGapEvents"]) ?? 0
        decodeFailures = intValue(values["decodeFailures"]) ?? 0
        lastLc3ReceivedAt = intValue(values["lastLc3ReceivedAt"])
        lastPcmProducedAt = intValue(values["lastPcmProducedAt"])
        timestamp = intValue(values["timestamp"]) ?? Int(Date().timeIntervalSince1970 * 1000)
        self.values = values
    }

    public var description: String {
        "MicHealthEvent(reason: \(reason), sequenceGapEvents: \(sequenceGapEvents), decodeFailures: \(decodeFailures))"
    }
}

public struct OtaStartAckEvent: CustomStringConvertible {
    public let timestamp: Int?
    public let values: [String: Any]

    public init(values: [String: Any]) {
        timestamp = intValue(values["timestamp"])
        self.values = values
    }

    public var description: String {
        "OtaStartAckEvent(timestamp: \(timestamp.map(String.init) ?? "unknown"))"
    }
}

public struct OtaStatusEvent: CustomStringConvertible {
    public let sessionId: String
    public let totalSteps: Int
    public let currentStep: Int
    public let stepType: String
    public let phase: String
    public let stepPercent: Int
    public let overallPercent: Int
    public let status: String
    public let errorMessage: String?
    public let glassesTimeMs: Int?
    public let values: [String: Any]

    public init(values: [String: Any]) {
        sessionId = stringValue(values, "session_id") ?? ""
        totalSteps = intValue(values["total_steps"]) ?? 0
        currentStep = intValue(values["current_step"]) ?? 0
        stepType = stringValue(values, "step_type") ?? ""
        phase = stringValue(values, "phase") ?? ""
        stepPercent = intValue(values["step_percent"]) ?? 0
        overallPercent = intValue(values["overall_percent"]) ?? 0
        status = stringValue(values, "status") ?? ""
        errorMessage = stringValue(values, "error_message")
        glassesTimeMs = intValue(values["glasses_time_ms"])
        self.values = values
    }

    public var description: String {
        "OtaStatusEvent(status: \(status), overallPercent: \(overallPercent))"
    }
}

/// Mentra Live stored a BES crash incident; `values` is the glasses message unchanged.
public struct BesCrashDetectedEvent: CustomStringConvertible {
    public let values: [String: Any]

    public init(values: [String: Any]) {
        var values = values
        // JavaScript sees null, not undefined, before the incident has a report.
        if stringValue(values, "reportId")?.isEmpty ?? true {
            values["reportId"] = NSNull()
        }
        self.values = values
    }

    public var incidentKey: String {
        stringValue(values, "incidentKey") ?? ""
    }

    public var reason: String {
        stringValue(values, "reason") ?? ""
    }

    public var state: String {
        stringValue(values, "state") ?? ""
    }

    public var reportId: String? {
        stringValue(values, "reportId")
    }

    public var summary: [String: Any] {
        values["summary"] as? [String: Any] ?? [:]
    }

    public var description: String {
        "BesCrashDetectedEvent(incidentKey: \(incidentKey), state: \(state))"
    }
}

public struct OtaQueryResult: CustomStringConvertible {
    public let values: [String: Any]

    public init(values: [String: Any]) {
        self.values = values
    }

    public var type: String {
        stringValue(values, "type") ?? ""
    }

    public var status: String? {
        stringValue(values, "status")
    }

    public var description: String {
        "OtaQueryResult(type: \(type), status: \(status ?? "unknown"))"
    }
}

public struct SettingsAckEvent: CustomStringConvertible {
    public let values: [String: Any]

    public init(values: [String: Any]) {
        self.values = values
    }

    public var requestId: String {
        stringValue(values, "requestId") ?? ""
    }

    public var gesture: TouchGesture? {
        stringValue(values, "gesture").flatMap(TouchGesture.init(rawValue:))
    }

    public var setting: String {
        stringValue(values, "setting") ?? ""
    }

    public var status: String {
        stringValue(values, "status") ?? "applied"
    }

    public var timestamp: Int {
        intValue(values["timestamp"]) ?? Int(Date().timeIntervalSince1970 * 1000)
    }

    public var fov: Int? {
        intValue(values["fov"])
    }

    public var roiPosition: Int? {
        intValue(values["roiPosition"]) ?? intValue(values["roi_position"])
    }

    public var hardwareApplied: Bool {
        boolValue(values, "hardwareApplied") ?? boolValue(values, "hardware_applied") ?? false
    }

    public var errorCode: String? {
        stringValue(values, "errorCode")
    }

    public var errorMessage: String? {
        stringValue(values, "errorMessage")
    }

    /// Saved setting value, when included in the acknowledgement.
    public var enabled: Bool? {
        boolValue(values, "enabled")
    }

    /// Whether the persistent gallery server is currently available over station Wi-Fi.
    public var listening: Bool? {
        boolValue(values, "listening")
    }

    /// Current gallery base URL, available only with a running server and station Wi-Fi.
    public var url: String? {
        stringValue(values, "url")
    }

    public var description: String {
        "SettingsAckEvent(setting: \(setting), status: \(status))"
    }
}

public struct RgbLedControlResponseEvent: CustomStringConvertible {
    public let values: [String: Any]

    public init(values: [String: Any]) {
        self.values = values
    }

    public var requestId: String {
        stringValue(values, "requestId") ?? ""
    }

    public var state: String {
        stringValue(values, "state") ?? "error"
    }

    public var errorCode: String? {
        stringValue(values, "errorCode")
    }

    public var errorMessage: String? {
        stringValue(values, "errorMessage")
    }

    public var description: String {
        "RgbLedControlResponseEvent(requestId: \(requestId), state: \(state))"
    }
}

public enum BluetoothEvent: CustomStringConvertible {
    case buttonPress(ButtonPressEvent)
    case touch(TouchEvent)
    case voiceActivityDetectionStatus(VoiceActivityDetectionStatusEvent)
    case speakingStatus(SpeakingStatusEvent)
    case micHealth(MicHealthEvent)
    case wifiStatus(WifiStatusEvent)
    case hotspotStatus(HotspotStatusEvent)
    case hotspotError(HotspotErrorEvent)
    case photoResponse(PhotoResponseEvent)
    case photoStatus(PhotoStatusEvent)
    case cameraStatus(CameraStatusEvent)
    case videoRecordingStatus(VideoRecordingStatusEvent)
    case mediaUpload(MediaUploadEvent)
    case rgbLedControlResponse(RgbLedControlResponseEvent)
    case streamStatus(StreamStatusEvent)
    case messageDeliveryFailed(MessageDeliveryFailedEvent)
    case otaStartAck(OtaStartAckEvent)
    case otaStatus(OtaStatusEvent)
    case besCrashDetected(BesCrashDetectedEvent)
    case settingsAck(SettingsAckEvent)
    case versionInfo(VersionInfoResult)
    case localTranscription(LocalTranscriptionEvent)
    /// The wear state changed, to `.unknown` too (on disconnect, for one).
    case wearState(WearStatus)
    /// A wear setting, the timeout the glasses report, or what they support changed.
    case wearSettings(WearSettings)
    case raw(name: String, values: [String: Any])

    public var description: String {
        switch self {
        case let .buttonPress(event):
            event.description
        case let .touch(event):
            event.description
        case let .voiceActivityDetectionStatus(event):
            event.description
        case let .speakingStatus(event):
            event.description
        case let .micHealth(event):
            event.description
        case let .wifiStatus(event):
            event.description
        case let .hotspotStatus(event):
            event.description
        case let .hotspotError(event):
            event.description
        case let .photoResponse(event):
            event.description
        case let .photoStatus(event):
            event.description
        case let .cameraStatus(event):
            event.description
        case let .videoRecordingStatus(event):
            event.description
        case let .mediaUpload(event):
            event.description
        case let .rgbLedControlResponse(event):
            event.description
        case let .streamStatus(event):
            event.description
        case let .messageDeliveryFailed(event):
            event.description
        case let .otaStartAck(event):
            event.description
        case let .otaStatus(event):
            event.description
        case let .besCrashDetected(event):
            event.description
        case let .settingsAck(event):
            event.description
        case let .versionInfo(event):
            event.description
        case let .localTranscription(event):
            event.description
        case let .wearState(status):
            "WearStatus(\(status.state.rawValue))"
        case let .wearSettings(settings):
            "WearSettings(\(settings.dictionary))"
        case let .raw(name, values):
            "\(name): \(values)"
        }
    }
}

@MainActor
public protocol MentraBluetoothSDKDelegate: AnyObject {
    func mentraBluetoothSDK(_ sdk: MentraBluetoothSDK, didUpdate state: MentraBluetoothState)
    func mentraBluetoothSDK(_ sdk: MentraBluetoothSDK, didUpdateGlasses glasses: GlassesRuntimeState)
    func mentraBluetoothSDK(_ sdk: MentraBluetoothSDK, didUpdateSdkState sdkState: PhoneSdkRuntimeState)
    func mentraBluetoothSDK(_ sdk: MentraBluetoothSDK, didUpdateScan scan: BluetoothScanState)
    func mentraBluetoothSDK(_ sdk: MentraBluetoothSDK, didDiscover device: Device)
    func mentraBluetoothSDK(_ sdk: MentraBluetoothSDK, didStopScan reason: ScanStopReason)
    func mentraBluetoothSDK(_ sdk: MentraBluetoothSDK, didReceive event: BluetoothEvent)
    func mentraBluetoothSDK(_ sdk: MentraBluetoothSDK, didReceiveMicPcm event: MicPcmEvent)
    func mentraBluetoothSDK(_ sdk: MentraBluetoothSDK, didReceiveMicLc3 event: MicLc3Event)
    func mentraBluetoothSDK(_ sdk: MentraBluetoothSDK, didChangeDefaultDevice device: Device?)
    func mentraBluetoothSDK(_ sdk: MentraBluetoothSDK, didLog message: String)
    func mentraBluetoothSDK(_ sdk: MentraBluetoothSDK, didFail error: BluetoothSdkError)
}

@MainActor
public extension MentraBluetoothSDKDelegate {
    func mentraBluetoothSDK(_: MentraBluetoothSDK, didUpdate _: MentraBluetoothState) {}
    func mentraBluetoothSDK(_: MentraBluetoothSDK, didUpdateGlasses _: GlassesRuntimeState) {}
    func mentraBluetoothSDK(_: MentraBluetoothSDK, didUpdateSdkState _: PhoneSdkRuntimeState) {}
    func mentraBluetoothSDK(_: MentraBluetoothSDK, didUpdateScan _: BluetoothScanState) {}
    func mentraBluetoothSDK(_: MentraBluetoothSDK, didDiscover _: Device) {}
    func mentraBluetoothSDK(_: MentraBluetoothSDK, didStopScan _: ScanStopReason) {}
    func mentraBluetoothSDK(_: MentraBluetoothSDK, didReceive _: BluetoothEvent) {}
    func mentraBluetoothSDK(_: MentraBluetoothSDK, didReceiveMicPcm _: MicPcmEvent) {}
    func mentraBluetoothSDK(_: MentraBluetoothSDK, didReceiveMicLc3 _: MicLc3Event) {}
    func mentraBluetoothSDK(_: MentraBluetoothSDK, didChangeDefaultDevice _: Device?) {}
    func mentraBluetoothSDK(_: MentraBluetoothSDK, didLog _: String) {}
    func mentraBluetoothSDK(_: MentraBluetoothSDK, didFail _: BluetoothSdkError) {}
}

/// A message to the glasses that didn't get through: no ACK after its retries (`no_ack`), no
/// version_info answer to request_version (`no_version_info`), or no BLE link to write it on
/// (`not_written`). `messageId` is nil when the message carried none.
public struct MessageDeliveryFailedEvent: CustomStringConvertible, Equatable {
    public let commandType: String
    public let reason: String
    public let messageId: Int64?

    public init(values: [String: Any]) {
        commandType = values["commandType"] as? String ?? "unknown"
        reason = values["reason"] as? String ?? "unknown"
        messageId = (values["mId"] as? NSNumber)?.int64Value
    }

    public var values: [String: Any] {
        var values: [String: Any] = ["commandType": commandType, "reason": reason]
        if let messageId { values["mId"] = messageId }
        return values
    }

    public var description: String {
        "MessageDeliveryFailedEvent(commandType: \(commandType), reason: \(reason))"
    }
}
