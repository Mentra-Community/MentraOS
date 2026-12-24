import Foundation

public enum MicPreference: String {
    case auto
    case phone
    case glasses
    case bluetooth
}

/// What the Mentra Live 2 microphones pick up. See `MentraBluetoothSDK.setMicPickupMode(_:)`.
public enum MicPickupMode: String {
    /// The wearer's voice, with the surroundings suppressed.
    case voiceIsolation = "voice_isolation"
    /// Everything around the glasses: the three microphones added together.
    case everywhere
}

/// How sure Voice Activity Detection must be that someone is speaking before the glasses send audio.
public enum VoiceActivityDetectionStrictness: String {
    /// Half the default level: quiet speech passes, and so does more noise.
    case low
    /// The firmware's own levels.
    case medium
    /// Twice the default level: less noise passes, and quiet speech may be cut.
    case high

    /// Multiplies the microphone level the firmware asks for by default.
    var levelScale: Double {
        switch self {
        case .low: 0.5
        case .medium: 1
        case .high: 2
        }
    }
}

struct MicHealth {
    let sequenceGapEvents: Int64
    let decodeFailures: Int64
    let lastLc3ReceivedAt: Int64?
    let lastPcmProducedAt: Int64?

    var dictionary: [String: Any] {
        var values: [String: Any] = [
            "sequenceGapEvents": sequenceGapEvents,
            "decodeFailures": decodeFailures,
        ]
        if let lastLc3ReceivedAt { values["lastLc3ReceivedAt"] = lastLc3ReceivedAt }
        if let lastPcmProducedAt { values["lastPcmProducedAt"] = lastPcmProducedAt }
        return values
    }
}

public struct LocalTranscriptionEvent: CustomStringConvertible {
    public let text: String
    public let isFinal: Bool
    public let values: [String: Any]

    public init(text: String, isFinal: Bool, values: [String: Any]) {
        self.text = text
        self.isFinal = isFinal
        self.values = values
    }

    public var description: String {
        "LocalTranscriptionEvent(text: \(text), isFinal: \(isFinal))"
    }
}

public struct MicPcmEvent: CustomStringConvertible {
    public static let sampleRate = 16000
    public static let bitsPerSample = 16
    public static let channels = 1
    public static let encoding = "pcm_s16le"

    public let pcm: Data
    public let sampleRate: Int
    public let bitsPerSample: Int
    public let channels: Int
    public let encoding: String
    public let voiceActivityDetectionEnabled: Bool
    /// The app's own speech may be in this buffer: it was playing where this microphone hears it, and the phone mic's
    /// echo canceller wasn't removing it (`OwnSpeechPlayback`). A consumer that sends the microphone on while the app
    /// speaks, like a voice assistant the user can talk over, holds such a buffer back, or it hears itself.
    public let ownSpeechAudible: Bool
    /// Where this buffer's first sample is on the microphone timeline: how many samples the SDK had handled before it,
    /// from every microphone, since it started. A "Hey Mentra" detection says where its phrase began on the same
    /// timeline (`phraseStartPosition`). Nil from SDKs that predate it.
    public let position: Int64?
    public let values: [String: Any]

    public init(values: [String: Any]) {
        let pcm = values["pcm"] as? Data ?? Data()
        let sampleRate = intValue(values["sampleRate"]) ?? Self.sampleRate
        let bitsPerSample = intValue(values["bitsPerSample"]) ?? Self.bitsPerSample
        let channels = intValue(values["channels"]) ?? Self.channels
        let encoding = values["encoding"] as? String ?? Self.encoding
        let voiceActivityDetectionEnabled =
            boolValue(values, "voiceActivityDetectionEnabled") ?? BluetoothSdkDefaults.voiceActivityDetectionEnabled

        var normalized = values
        normalized["type"] = "mic_pcm"
        normalized["pcm"] = pcm
        normalized["sampleRate"] = sampleRate
        normalized["bitsPerSample"] = bitsPerSample
        normalized["channels"] = channels
        normalized["encoding"] = encoding
        normalized["voiceActivityDetectionEnabled"] = voiceActivityDetectionEnabled
        let ownSpeechAudible = boolValue(values, "ownSpeechAudible") ?? false
        normalized["ownSpeechAudible"] = ownSpeechAudible

        self.pcm = pcm
        self.sampleRate = sampleRate
        self.bitsPerSample = bitsPerSample
        self.channels = channels
        self.encoding = encoding
        self.voiceActivityDetectionEnabled = voiceActivityDetectionEnabled
        self.ownSpeechAudible = ownSpeechAudible
        position = (values["position"] as? NSNumber)?.int64Value
        self.values = normalized
    }

    public var description: String {
        "MicPcmEvent(bytes: \(pcm.count), sampleRate: \(sampleRate), bitsPerSample: \(bitsPerSample), channels: \(channels), encoding: \(encoding), voiceActivityDetectionEnabled: \(voiceActivityDetectionEnabled))"
    }
}

public struct MicLc3Event: CustomStringConvertible {
    public static let sampleRate = 16000
    public static let channels = 1
    public static let encoding = "lc3"
    public static let frameDurationMs = 10
    public static let defaultFrameSizeBytes = 60

    public let lc3: Data
    public let sampleRate: Int
    public let channels: Int
    public let encoding: String
    public let frameDurationMs: Int
    public let frameSizeBytes: Int
    public let bitrate: Int
    public let packetizedFromGlasses: Bool
    public let voiceActivityDetectionEnabled: Bool
    public let values: [String: Any]

    public init(values: [String: Any]) {
        let lc3 = values["lc3"] as? Data ?? Data()
        let sampleRate = intValue(values["sampleRate"]) ?? Self.sampleRate
        let channels = intValue(values["channels"]) ?? Self.channels
        let encoding = values["encoding"] as? String ?? Self.encoding
        let frameDurationMs = intValue(values["frameDurationMs"]) ?? Self.frameDurationMs
        let frameSizeBytes = intValue(values["frameSizeBytes"]) ?? Self.defaultFrameSizeBytes
        let bitrate = intValue(values["bitrate"]) ?? frameSizeBytes * 8 * (1000 / frameDurationMs)
        let packetizedFromGlasses = boolValue(values, "packetizedFromGlasses") ?? false
        let voiceActivityDetectionEnabled =
            boolValue(values, "voiceActivityDetectionEnabled") ?? BluetoothSdkDefaults.voiceActivityDetectionEnabled

        var normalized = values
        normalized["type"] = "mic_lc3"
        normalized["lc3"] = lc3
        normalized["sampleRate"] = sampleRate
        normalized["channels"] = channels
        normalized["encoding"] = encoding
        normalized["frameDurationMs"] = frameDurationMs
        normalized["frameSizeBytes"] = frameSizeBytes
        normalized["bitrate"] = bitrate
        normalized["packetizedFromGlasses"] = packetizedFromGlasses
        normalized["voiceActivityDetectionEnabled"] = voiceActivityDetectionEnabled

        self.lc3 = lc3
        self.sampleRate = sampleRate
        self.channels = channels
        self.encoding = encoding
        self.frameDurationMs = frameDurationMs
        self.frameSizeBytes = frameSizeBytes
        self.bitrate = bitrate
        self.packetizedFromGlasses = packetizedFromGlasses
        self.voiceActivityDetectionEnabled = voiceActivityDetectionEnabled
        self.values = normalized
    }

    public var description: String {
        "MicLc3Event(bytes: \(lc3.count), sampleRate: \(sampleRate), channels: \(channels), frameDurationMs: \(frameDurationMs), frameSizeBytes: \(frameSizeBytes), bitrate: \(bitrate), packetizedFromGlasses: \(packetizedFromGlasses), voiceActivityDetectionEnabled: \(voiceActivityDetectionEnabled))"
    }
}

public struct GlassesMediaVolumeGetResult: CustomStringConvertible {
    public let level: Int?
    public let statusCode: Int?
    public let values: [String: Any]

    public init(values: [String: Any]) {
        level = intValue(values["level"])
        statusCode = intValue(values["statusCode"])
        self.values = values
    }

    public var description: String {
        let levelText = level.map(String.init) ?? "unknown"
        let statusCodeText = statusCode.map(String.init) ?? "unknown"
        return "GlassesMediaVolumeGetResult(level: \(levelText), statusCode: \(statusCodeText))"
    }
}

public struct GlassesMediaVolumeSetResult: CustomStringConvertible {
    public let statusCode: Int?
    public let values: [String: Any]

    public init(values: [String: Any]) {
        statusCode = intValue(values["statusCode"])
        self.values = values
    }

    public var description: String {
        "GlassesMediaVolumeSetResult(statusCode: \(statusCode.map(String.init) ?? "unknown"))"
    }
}
