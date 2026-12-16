import Foundation
#if !os(macOS) && canImport(AVFoundation)
import AVFoundation
#endif

/// The one writer of the shared audio session's category, mode and activation, on iOS.
///
/// A recorder records in `.playAndRecord`; the app's own sounds play in `.playback`. Every part of
/// the app that needs either asks here rather than setting the session itself: the SDK's
/// `PhoneMic` and a Teams call's phone mic (acs-meeting's `PhoneMicCapturer`) while they record,
/// the app's playback (`configureForPlayback`, which the engine calls before it plays), and the
/// Bluetooth route probe. `configureForPlayback` also says whether anything records, so the app
/// holds back a player library's own category write (expo-audio's `setAudioModeAsync`) then.
///
/// Each recorder holds its own claim. The session records, and stays active, while any claim
/// holds: one recorder stopping never takes the input away from another, nor deactivates the
/// session under it (deactivating stops every running audio object). While anything records,
/// playback keeps its `.playAndRecord`, which already plays, from the speaker: switching to
/// `.playback` would take the input away. Once the last recorder stops, the session is
/// deactivated and the playback category comes back, so the recording category never lingers.
///
/// The decisions are plain values so they're testable on every platform; iOS applies them to
/// `AVAudioSession`.
public final class AudioSessionOwner: @unchecked Sendable {
    /// Who records. Each keeps its own claim; when two claim at once, the first listed here sets
    /// the session.
    public enum Recorder: String, CaseIterable {
        /// The SDK's `PhoneMic`: the wake word, local STT and the cloud's transcription.
        case phoneMic
        /// A Teams call's phone mic, which feeds the call's uplink (acs-meeting).
        case call
    }

    enum Category: String {
        case playAndRecord
        case playback
    }

    enum Mode: String {
        case `default`
        case voiceChat
    }

    struct Options: OptionSet, Hashable {
        let rawValue: Int
        static let defaultToSpeaker = Options(rawValue: 1 << 0)
        static let mixWithOthers = Options(rawValue: 1 << 1)
        static let duckOthers = Options(rawValue: 1 << 2)
        /// Bluetooth hands-free (HFP) input and output.
        static let allowBluetooth = Options(rawValue: 1 << 3)
        static let allowBluetoothA2DP = Options(rawValue: 1 << 4)
    }

    struct Configuration: Equatable, CustomStringConvertible {
        let category: Category
        let mode: Mode
        let options: Options

        var description: String {
            "\(category.rawValue)/\(mode.rawValue) options=\(options.rawValue)"
        }
    }

    /// What a recorder records through.
    public enum Recording: String {
        /// The phone's own mic, the app's speech from its speaker.
        case phoneInternal
        /// A Bluetooth headset's hands-free mic.
        case bluetoothClassic
        /// A Bluetooth headset's mic, with A2DP playback.
        case bluetoothHighQuality
        /// Any input, a Bluetooth one first (the legacy path).
        case preferBluetooth

        var configuration: Configuration {
            switch self {
            case .phoneInternal:
                Configuration(
                    category: .playAndRecord, mode: .default, options: [.defaultToSpeaker, .mixWithOthers, .allowBluetoothA2DP]
                )
            case .bluetoothClassic:
                Configuration(category: .playAndRecord, mode: .voiceChat, options: [.allowBluetooth, .mixWithOthers])
            case .bluetoothHighQuality:
                Configuration(
                    category: .playAndRecord, mode: .default, options: [.allowBluetooth, .allowBluetoothA2DP, .mixWithOthers]
                )
            case .preferBluetooth:
                Configuration(
                    category: .playAndRecord, mode: .default, options: [.allowBluetooth, .defaultToSpeaker, .mixWithOthers]
                )
            }
        }
    }

    /// The app's own sounds: in the background and silent mode, ducking other apps.
    static let playback = Configuration(category: .playback, mode: .default, options: [.duckOthers])
    /// Lists paired hands-free inputs, which the default category hides.
    static let bluetoothProbe = Configuration(
        category: .playAndRecord, mode: .default, options: [.allowBluetooth, .allowBluetoothA2DP]
    )

    /// What the session should be: recording wins, then playback; nil leaves it as it is. Of two
    /// recorders, the first in `Recorder.allCases` sets it.
    static func desired(recordings: [Recorder: Recording], playbackRequested: Bool) -> Configuration? {
        if let recording = winner(of: recordings) { return recording.configuration }
        return playbackRequested ? playback : nil
    }

    private static func winner(of recordings: [Recorder: Recording]) -> Recording? {
        Recorder.allCases.lazy.compactMap { recordings[$0] }.first
    }

    private let session: AudioSessionOwnerSession
    /// Recursive: a session notification the owner's own change posts may call back in.
    private let lock = NSRecursiveLock()
    private var recordings: [Recorder: Recording] = [:]
    private var playbackRequested = false

    init(session: AudioSessionOwnerSession) {
        self.session = session
    }

    /// What the session records through now, if anything records.
    var recording: Recording? {
        lock.lock()
        defer { lock.unlock() }
        return Self.winner(of: recordings)
    }

    /// `recorder` starts recording through `recording`: the session takes its category and is
    /// activated. If this throws, the caller still calls `stopRecording(for:)`.
    public func startRecording(_ recording: Recording, for recorder: Recorder) throws {
        lock.lock()
        defer { lock.unlock() }
        recordings[recorder] = recording
        Bridge.log("AUDIO_SESSION: \(recorder.rawValue) records (\(recording.rawValue))")
        try applyLocked()
        try session.setActive(true)
    }

    /// `recorder` stopped, or didn't start. Once nothing records, the session is deactivated and
    /// playback gets its category back; until then the session stays as the other recorder needs.
    public func stopRecording(for recorder: Recorder) {
        lock.lock()
        defer { lock.unlock() }
        guard recordings.removeValue(forKey: recorder) != nil else { return }
        Bridge.log("AUDIO_SESSION: \(recorder.rawValue) stopped recording")
        if recordings.isEmpty {
            do {
                try session.setActive(false)
            } catch {
                Bridge.log("AUDIO_SESSION: deactivating failed: \(error)")
            }
        }
        do {
            try applyLocked()
        } catch {
            Bridge.log("AUDIO_SESSION: restoring the session failed: \(error)")
        }
    }

    /// The app is about to play. While anything records, its category already plays. Returns
    /// whether anything records: nothing else may set the category then.
    @discardableResult
    func configureForPlayback() throws -> Bool {
        lock.lock()
        defer { lock.unlock() }
        playbackRequested = true
        try applyLocked()
        return !recordings.isEmpty
    }

    /// Runs `body` with the session briefly in `configuration`, then puts it back as it was. Not
    /// while anything records: nil then, and the session is untouched.
    func withTemporaryConfiguration<T>(_ configuration: Configuration, _ body: () -> T) -> T? {
        lock.lock()
        defer { lock.unlock() }
        guard recordings.isEmpty else { return nil }
        return try? session.withConfiguration(configuration, body)
    }

    /// Set the session again, after the system reset it.
    func reapply() {
        lock.lock()
        defer { lock.unlock() }
        try? applyLocked(force: true)
        if !recordings.isEmpty { try? session.setActive(true) }
    }

    private func applyLocked(force: Bool = false) throws {
        guard let wanted = Self.desired(recordings: recordings, playbackRequested: playbackRequested) else { return }
        if !force, session.current == wanted { return }
        try session.apply(wanted)
        Bridge.log("AUDIO_SESSION: \(wanted)")
    }
}

/// The session `AudioSessionOwner` sets.
protocol AudioSessionOwnerSession: AnyObject {
    /// The session's category now, if it is one the owner sets.
    var current: AudioSessionOwner.Configuration? { get }
    func apply(_ configuration: AudioSessionOwner.Configuration) throws
    func setActive(_ active: Bool) throws
    /// Runs `body` in `configuration`, then restores the session's previous category exactly.
    func withConfiguration<T>(_ configuration: AudioSessionOwner.Configuration, _ body: () -> T) throws -> T
}

#if !os(macOS) && canImport(AVFoundation)
extension AudioSessionOwner {
    public static let shared: AudioSessionOwner = {
        let owner = AudioSessionOwner(session: SystemAudioSession())
        // A media services reset clears the session; set it again.
        _ = NotificationCenter.default.addObserver(
            forName: AVAudioSession.mediaServicesWereResetNotification, object: nil, queue: nil
        ) { _ in
            owner.reapply()
        }
        return owner
    }()
}

/// The app's `AVAudioSession`.
private final class SystemAudioSession: AudioSessionOwnerSession {
    typealias Owner = AudioSessionOwner

    private static let categories: [(Owner.Category, AVAudioSession.Category)] = [
        (.playAndRecord, .playAndRecord), (.playback, .playback),
    ]
    private static let modes: [(Owner.Mode, AVAudioSession.Mode)] = [(.default, .default), (.voiceChat, .voiceChat)]
    private static let options: [(Owner.Options, AVAudioSession.CategoryOptions)] = [
        (.defaultToSpeaker, .defaultToSpeaker), (.mixWithOthers, .mixWithOthers), (.duckOthers, .duckOthers),
        (.allowBluetooth, .allowBluetooth), (.allowBluetoothA2DP, .allowBluetoothA2DP),
    ]

    var current: Owner.Configuration? {
        let session = AVAudioSession.sharedInstance()
        guard let category = Self.categories.first(where: { $0.1 == session.category })?.0,
              let mode = Self.modes.first(where: { $0.1 == session.mode })?.0
        else { return nil }
        var options: Owner.Options = []
        for (ours, system) in Self.options where session.categoryOptions.contains(system) {
            options.insert(ours)
        }
        return Owner.Configuration(category: category, mode: mode, options: options)
    }

    func apply(_ configuration: Owner.Configuration) throws {
        guard let category = Self.categories.first(where: { $0.0 == configuration.category })?.1,
              let mode = Self.modes.first(where: { $0.0 == configuration.mode })?.1
        else { return }
        var options: AVAudioSession.CategoryOptions = []
        for (ours, system) in Self.options where configuration.options.contains(ours) {
            options.insert(system)
        }
        try AVAudioSession.sharedInstance().setCategory(category, mode: mode, options: options)
    }

    func setActive(_ active: Bool) throws {
        try AVAudioSession.sharedInstance().setActive(active)
    }

    func withConfiguration<T>(_ configuration: Owner.Configuration, _ body: () -> T) throws -> T {
        let session = AVAudioSession.sharedInstance()
        let saved = (session.category, session.mode, session.categoryOptions)
        try apply(configuration)
        defer { try? session.setCategory(saved.0, mode: saved.1, options: saved.2) }
        return body()
    }
}
#endif
