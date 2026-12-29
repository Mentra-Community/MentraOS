import Foundation

/// When the app's own speech (a miniapp's PCM stream: an assistant's answer, a chirp) was last audible, as Android's
/// `OwnSpeechPlayback`.
///
/// The microphone hears what the phone or the glasses play: an assistant saying "I'm Mentra" or "Mentra Notes is
/// open" must not wake the assistant again. The wake-word detector ignores detections while this audio plays and for
/// a short tail after it (the room's reverb and the Bluetooth output latency). Speech whose echo the phone mic's
/// canceller removes (`PhoneEchoCanceller.removesEcho`) isn't noted: the mic doesn't hear it, and the user can
/// interrupt it by voice.
enum OwnSpeechPlayback {
    /// Below this level (about -50 dBFS) a chunk is silence: keep-awake writes and lead-in pad.
    static let audibleMeanAbs = 100

    private static let lock = NSLock()
    // Guarded by `lock`.
    private nonisolated(unsafe) static var audibleUntilMs: Int64 = 0

    static func nowMs() -> Int64 {
        Int64(Date().timeIntervalSince1970 * 1000)
    }

    /// A chunk of 16-bit LE PCM was queued; it is heard within `latencyMs` and lasts its own length.
    static func noteWritten(_ chunk: Data, sampleRate: Int, channels: Int = 1, latencyMs: Int64, now: Int64 = nowMs()) {
        let samples = chunk.count / 2
        guard samples > 0, sampleRate > 0, channels > 0 else { return }
        let sum: Int64 = chunk.withUnsafeBytes { bytes in
            var total: Int64 = 0
            for i in 0 ..< samples {
                let bits = UInt16(bytes[i * 2]) | UInt16(bytes[i * 2 + 1]) << 8
                total += Int64(abs(Int32(Int16(bitPattern: bits))))
            }
            return total
        }
        guard sum / Int64(samples) >= Int64(audibleMeanAbs) else { return }
        let until = now + latencyMs + Int64(samples) * 1000 / Int64(sampleRate * channels)
        lock.lock()
        if until > audibleUntilMs { audibleUntilMs = until }
        lock.unlock()
    }

    /// Whether the app's own speech is (or may still be) audible, with `tailMs` after it ends.
    static func audible(tailMs: Int64, now: Int64 = nowMs()) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return now < audibleUntilMs + tailMs
    }

    /// After the app's own speech ends, how long the microphone may still hear it: the room's reverb and the
    /// Bluetooth output latency.
    static let micTailMs: Int64 = 400

    /// Whether a microphone buffer captured now may hold the app's own speech: `ownSpeechAudible` on `mic_pcm`, for
    /// miniapps that send the microphone on while the app speaks.
    static func audibleToMic(now: Int64 = nowMs()) -> Bool {
        audible(tailMs: micTailMs, now: now)
    }

    /// For tests.
    static func reset() {
        lock.lock()
        audibleUntilMs = 0
        lock.unlock()
    }
}
