import Foundation
#if !os(macOS) && canImport(AVFoundation)
import AVFoundation
#endif

/// The one writer of the shared audio session's category and mode, on iOS.
///
/// The phone mic records in `.playAndRecord`; the app's own sounds play in `.playback`. Every part
/// of the SDK that needs either asks here rather than setting the category itself: `PhoneMic` while
/// it records, the app's playback (`configureForPlayback`, which the engine calls before it plays),
/// and the Bluetooth route probe. `configureForPlayback` also says whether the phone mic records, so
/// the app holds back a player library's own category write (expo-audio's `setAudioModeAsync`) then.
///
/// While the phone mic records, playback keeps its `.playAndRecord`, which already plays, from the
/// speaker: switching to `.playback` would take the mic's input away. Once it stops, the playback
/// category comes back, so the recording category never lingers.
///
/// The decisions are plain values so they're testable on every platform; iOS applies them to
/// `AVAudioSession`.
final class AudioSessionOwner: @unchecked Sendable {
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

    /// What the phone mic records through.
    enum Recording: String {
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

    /// What the session should be: recording wins, then playback; nil leaves it as it is.
    static func desired(recording: Recording?, playbackRequested: Bool) -> Configuration? {
        if let recording { return recording.configuration }
        return playbackRequested ? playback : nil
    }

    private let session: AudioSessionOwnerSession
    /// Recursive: a session notification the owner's own change posts may call back in.
    private let lock = NSRecursiveLock()
    private var recordingUse: Recording?
    private var playbackRequested = false

    init(session: AudioSessionOwnerSession) {
        self.session = session
    }

    var recording: Recording? {
        lock.lock()
        defer { lock.unlock() }
        return recordingUse
    }

    /// The phone mic starts recording through `recording`.
    func startRecording(_ recording: Recording) throws {
        lock.lock()
        defer { lock.unlock() }
        recordingUse = recording
        try applyLocked()
    }

    /// The phone mic stopped, or didn't start. Playback gets its category back.
    func stopRecording() {
        lock.lock()
        defer { lock.unlock() }
        guard recordingUse != nil else { return }
        recordingUse = nil
        do {
            try applyLocked()
        } catch {
            Bridge.log("AUDIO_SESSION: restoring playback failed: \(error)")
        }
    }

    /// The app is about to play. While the phone mic records, its category already plays. Returns
    /// whether the phone mic records: nothing else may set the category then.
    @discardableResult
    func configureForPlayback() throws -> Bool {
        lock.lock()
        defer { lock.unlock() }
        playbackRequested = true
        try applyLocked()
        return recordingUse != nil
    }

    /// Runs `body` with the session briefly in `configuration`, then puts it back as it was. Not
    /// while the phone mic records: nil then, and the session is untouched.
    func withTemporaryConfiguration<T>(_ configuration: Configuration, _ body: () -> T) -> T? {
        lock.lock()
        defer { lock.unlock() }
        guard recordingUse == nil else { return nil }
        return try? session.withConfiguration(configuration, body)
    }

    /// Set the session again, after the system reset it.
    func reapply() {
        lock.lock()
        defer { lock.unlock() }
        try? applyLocked(force: true)
    }

    private func applyLocked(force: Bool = false) throws {
        guard let wanted = Self.desired(recording: recordingUse, playbackRequested: playbackRequested) else { return }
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
    /// Runs `body` in `configuration`, then restores the session's previous category exactly.
    func withConfiguration<T>(_ configuration: AudioSessionOwner.Configuration, _ body: () -> T) throws -> T
}

#if !os(macOS) && canImport(AVFoundation)
extension AudioSessionOwner {
    static let shared: AudioSessionOwner = {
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

    func withConfiguration<T>(_ configuration: Owner.Configuration, _ body: () -> T) throws -> T {
        let session = AVAudioSession.sharedInstance()
        let saved = (session.category, session.mode, session.categoryOptions)
        try apply(configuration)
        defer { try? session.setCategory(saved.0, mode: saved.1, options: saved.2) }
        return body()
    }
}
#endif
