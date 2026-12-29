import Foundation
#if SWIFT_PACKAGE
import MentraEchoCanceller
#endif
#if os(iOS)
import AVFoundation
#endif

/// Cancels the echo of the app's own speech on the phone's own microphone.
///
/// While the phone mic records (`setEnabled`), each `PcmStreamPlayer` that plays from the phone's
/// built-in speaker hands what it plays to `render`, and `PhoneMic` passes every capture buffer
/// through `processCapture` before anything else hears it. The canceller is WebRTC's AEC3, the
/// same native code as on Android (`Packages/EchoCanceller`), so both platforms behave the same;
/// Apple's voice processing isn't used.
///
/// Times are microseconds of host time (`mach_absolute_time`, `AVAudioTime.hostTime`).
final class PhoneEchoCanceller: @unchecked Sendable {
    static let shared = PhoneEchoCanceller()

    /// The rate `processCapture` takes: 16 kHz mono, the phone mic's own.
    static let sampleRate = Int(MENTRA_AEC_SAMPLE_RATE)
    /// How far the output trails the input while enabled: 18 ms.
    static let outputDelayFrames = Int(MENTRA_AEC_OUTPUT_DELAY_FRAMES)

    struct Stats: CustomStringConvertible {
        let cancelling: Bool
        /// The delay AEC3 found between the reference and its echo, lead included.
        let aecDelayMs: Int
        let referenceLeadMs: Int
        let erleDb: Double
        let blocksCancelled: Int64
        let blocksPassedThrough: Int64
        /// AEC3 removes the echo of what plays now (see `removesEcho`).
        let removingEcho: Bool
        /// Times AEC3's delay changed, each one starting its learning of the echo path over.
        let delayChanges: Int64
        /// Times a player's playout time jumped from where its audio so far ended.
        let referenceResyncs: Int64

        var description: String {
            "cancelling=\(cancelling) removing=\(removingEcho) aecDelayMs=\(aecDelayMs) (lead \(referenceLeadMs)) "
                + "erleDb=\(String(format: "%.1f", erleDb)) blocks cancelled=\(blocksCancelled) "
                + "passed=\(blocksPassedThrough) delayChanges=\(delayChanges) resyncs=\(referenceResyncs)"
        }
    }

    private let aec: OpaquePointer
    private let lock = NSLock()
    private var enabled = false
    private var lastStreamId: Int32 = 0

    /// A separate canceller; the app uses `shared`.
    init() {
        aec = mentra_aec_create()
    }

    deinit {
        mentra_aec_destroy(aec)
    }

    var isEnabled: Bool {
        lock.lock()
        defer { lock.unlock() }
        return enabled
    }

    /// On while the phone's own mic records; either way the canceller starts over.
    func setEnabled(_ on: Bool) {
        lock.lock()
        enabled = on
        lock.unlock()
        mentra_aec_set_enabled(aec, on ? 1 : 0)
    }

    /// An id that tells this player's audio apart from every other's.
    func newStreamId() -> Int32 {
        lock.lock()
        defer { lock.unlock() }
        lastStreamId &+= 1
        return lastStreamId
    }

    /// Interleaved 16-bit PCM a player hands to the phone speaker, whose first frame is heard at
    /// `playoutTimeUs`. A stream's calls are contiguous. Ignored while disabled.
    func render(
        streamId: Int32,
        samples: UnsafeBufferPointer<Int16>,
        sampleRate: Int,
        channels: Int,
        playoutTimeUs: Int64
    ) {
        guard channels > 0, let base = samples.baseAddress else { return }
        mentra_aec_render(
            aec, streamId, base, Int32(samples.count / channels), Int32(sampleRate), Int32(channels),
            playoutTimeUs
        )
    }

    /// Mono float samples (-1...1), as `AVAudioPCMBuffer` holds them.
    func render(streamId: Int32, floats: UnsafePointer<Float>, frames: Int, sampleRate: Int, playoutTimeUs: Int64) {
        guard frames > 0 else { return }
        var pcm = [Int16](repeating: 0, count: frames)
        for index in 0 ..< frames {
            pcm[index] = Int16(clamping: Int((floats[index] * 32768).rounded()))
        }
        pcm.withUnsafeBufferPointer {
            render(streamId: streamId, samples: $0, sampleRate: sampleRate, channels: 1, playoutTimeUs: playoutTimeUs)
        }
    }

    /// The stream stopped playing.
    func renderEnd(streamId: Int32) {
        mentra_aec_render_end(aec, streamId)
    }

    /// Cancel echo in place: 16 kHz mono captured from `captureTimeUs` on. One thread at a time.
    ///
    /// `linear`, if given (as long as `samples`), gets the same audio before AEC3's suppressor,
    /// lined up with `samples`: it keeps more of the echo, but all of a voice talking over it, which
    /// the suppressor partly takes out with the echo. It is what the wake-word detector hears, so
    /// that "Hey Mentra" said over the app's own speech stays "Hey Mentra"; `samples` is what
    /// everything else hears.
    func processCapture(
        _ samples: UnsafeMutableBufferPointer<Int16>,
        linear: UnsafeMutableBufferPointer<Int16>? = nil,
        captureTimeUs: Int64
    ) {
        guard let base = samples.baseAddress, !samples.isEmpty else { return }
        let linearBase = linear.flatMap { $0.count >= samples.count ? $0.baseAddress : nil }
        mentra_aec_process_capture(aec, base, linearBase, Int32(samples.count), captureTimeUs)
    }

    func stats() -> Stats {
        var raw = MentraAecStats()
        mentra_aec_get_stats(aec, &raw)
        return Stats(
            cancelling: raw.cancelling != 0,
            aecDelayMs: Int(raw.aec_delay_ms),
            referenceLeadMs: Int(raw.reference_lead_ms),
            erleDb: raw.erle_db,
            blocksCancelled: raw.blocks_cancelled,
            blocksPassedThrough: raw.blocks_passed_through,
            removingEcho: raw.removing_echo != 0,
            delayChanges: raw.delay_changes,
            referenceResyncs: raw.reference_resyncs
        )
    }

    /// Whether the phone mic's audio is free of the echo of what plays now: AEC3 has cancelled
    /// this playback long enough, and taken enough of its echo out, to say so (`removing_echo`
    /// in the native stats). Speech whose echo is removed needn't be held back from the wake-word detector
    /// (`OwnSpeechPlayback`), so the user can interrupt it by voice.
    var removesEcho: Bool {
        isEnabled && stats().removingEcho
    }

    // MARK: - Time

    private static let timebase: mach_timebase_info_data_t = {
        var info = mach_timebase_info_data_t()
        mach_timebase_info(&info)
        return info
    }()

    /// Host time in microseconds.
    static func microseconds(hostTime: UInt64) -> Int64 {
        let nanos = Double(hostTime) * Double(timebase.numer) / Double(timebase.denom)
        return Int64(nanos / 1000)
    }

    static func nowUs() -> Int64 {
        microseconds(hostTime: mach_absolute_time())
    }

    /// The time of player sample `sample`, given that sample `anchorSample` was heard at `anchorUs`.
    static func frameTimeUs(anchorSample: Int64, anchorUs: Int64, sample: Int64, sampleRate: Int) -> Int64 {
        anchorUs + (sample - anchorSample) * 1_000_000 / Int64(sampleRate)
    }
}

#if os(iOS)
extension PhoneEchoCanceller {
    /// Whether the app's audio now plays where the phone's own mic hears it: the built-in speaker
    /// (on a Mac, its speakers or any output but headphones).
    static func playsFromBuiltInSpeaker() -> Bool {
        let outputs = AVAudioSession.sharedInstance().currentRoute.outputs.map(\.portType)
        if outputs.contains(.builtInSpeaker) { return true }
        guard ProcessInfo.processInfo.isiOSAppOnMac else { return false }
        let personal: Set<AVAudioSession.Port> = [.headphones, .bluetoothA2DP, .bluetoothHFP, .bluetoothLE, .builtInReceiver]
        return outputs.contains { !personal.contains($0) }
    }

    /// The current outputs, for the log.
    static func currentOutputs() -> String {
        AVAudioSession.sharedInstance().currentRoute.outputs
            .map { "\($0.portType.rawValue)(\($0.portName))" }
            .joined(separator: ", ")
    }

    /// How long after the engine renders a sample it is heard.
    static func outputLatencyUs() -> Int64 {
        Int64(AVAudioSession.sharedInstance().outputLatency * 1_000_000)
    }
}
#endif
