import Foundation

/// Raises quiet speech toward a working level before the wake-word models; never lowers it. Android's `InputGain`.
///
/// The keyword spotter misses quiet "Hey Mentra"s (speech from further away, a soft voice): its hits fall as the level
/// drops, while normal speech from the glasses peaks well above `targetPeak` and passes unchanged.
///
/// Works on 10 ms frames of int16-valued floats. The envelope follows a frame's peak up at once and falls slowly
/// (`releasePerFrame`: 6 dB in 3 s of speech). Frames of digital silence (the glasses send zeros while their own
/// voice detection is closed) neither move the envelope nor count as quiet, so the gain a quiet talker needed for
/// the last words is already there for the "Hey" that opens the next utterance. The gain drops at once when the
/// envelope rises (no clipping on a loud onset) and rises by at most `risePerFrame` per frame.
final class InputGain {
    static let frame = 160
    /// Normal speech from the glasses peaks around 13000-19000.
    static let defaultTargetPeak: Float = 12000
    /// +18 dB at most.
    static let defaultMaxGain: Float = 8
    /// Never treat a level below this as speech: -50 dBFS.
    static let noiseFloor: Float = 104
    static let releasePerFrame: Float = 0.9977
    static let risePerFrame: Float = 1.02
    /// 1.5 s of frames.
    static let peakHistory = 150

    var targetPeak: Float
    var maxGain: Float
    private var envelope: Float = 0
    private(set) var currentGain: Float = 1
    private var peaks = [Float](repeating: 0, count: InputGain.peakHistory)
    private var frames = 0

    init(targetPeak: Float = InputGain.defaultTargetPeak, maxGain: Float = InputGain.defaultMaxGain) {
        self.targetPeak = targetPeak
        self.maxGain = maxGain
    }

    func reset() {
        envelope = 0
        currentGain = 1
        frames = 0
        for i in peaks.indices { peaks[i] = 0 }
    }

    /// Apply the gain to `pcm` in place when `enabled`; the level history is kept either way (for logging).
    func process(_ pcm: inout [Float], enabled: Bool) {
        var start = 0
        while start < pcm.count {
            let end = min(pcm.count, start + Self.frame)
            var peak: Float = 0
            for i in start ..< end { peak = max(peak, abs(pcm[i])) }
            peaks[frames % Self.peakHistory] = peak
            frames += 1
            if peak > 0 {
                envelope = peak > envelope ? peak : max(peak, envelope * Self.releasePerFrame)
                let level = max(envelope, Self.noiseFloor)
                let want = min(max(targetPeak / level, 1), maxGain)
                currentGain = want < currentGain ? want : min(want, currentGain * Self.risePerFrame)
            }
            if enabled, currentGain > 1 {
                for i in start ..< end { pcm[i] = min(max(pcm[i] * currentGain, -32768), 32767) }
            }
            start = end
        }
    }

    /// Highest input peak (before gain) over the last `peakHistory` frames, in dBFS (-120 for silence).
    func recentPeakDb() -> Float {
        let p = peaks.max() ?? 0
        return p <= 0 ? -120 : 20 * log10(p / 32768)
    }
}
