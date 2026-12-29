import Foundation

/// Stateful PCM16 downmix + sample-rate converter. Mirrors Android's `PcmResampler.kt`.
///
/// Glasses LC3 decodes at 16 kHz and WHEP Opus at 48 kHz; ACS raw outgoing audio and the WebRTC
/// publisher both run at 48 kHz. Picking samples without a low-pass filter on the way down aliases
/// into the speech band, so this filters first (windowed sinc at the input rate, cutoff just under
/// the output Nyquist). On the way up it interpolates linearly between neighbours rather than
/// repeating samples, which is what made 16 kHz LC3 sound gritty. Filter history and the fractional
/// phase carry across calls, so chunked input produces the same samples as one contiguous buffer.
///
/// Not thread-safe: the owner serializes calls (see `PcmUplinkChain`).
public final class PcmResampler {
    public let targetRate: Int
    private var inRate = 0
    private var inChannels = 0
    private var taps: [Float] = []
    /// Raw (unfiltered) input tail so the FIR sees `taps.count - 1` samples of context.
    private var rawTail: [Float] = []
    /// Filtered samples not yet consumed by the interpolator.
    private var history: [Float] = []
    /// Position of the next output sample, in input-sample units, relative to the start of `history`.
    private var phase = 0.0

    public init(targetRate: Int = 48000) {
        self.targetRate = targetRate
    }

    public func reset() {
        inRate = 0
        inChannels = 0
        taps = []
        rawTail = []
        history = []
        phase = 0
    }

    /// Interleaved PCM16 little-endian in, mono PCM16 at `targetRate` out. Returns nothing for a
    /// format it cannot describe rather than trapping on a bad caller.
    public func process(_ pcm16Le: Data, sampleRate: Int, channels: Int) -> [Int16] {
        guard sampleRate > 0, channels > 0 else { return [] }
        if sampleRate != inRate || channels != inChannels { configure(sampleRate: sampleRate, channels: channels) }

        let mono = Self.downmix(pcm16Le, channels: channels)
        if sampleRate == targetRate { return mono.map(Self.clamp) }

        // Filtered input signal = history tail + newly filtered samples. The history keeps one
        // filtered sample past the last output position so linear interpolation straddles the seam.
        let filtered = taps.isEmpty ? mono : lowPass(mono)
        let signal = history + filtered
        let step = Double(sampleRate) / Double(targetRate)
        var out: [Int16] = []
        out.reserveCapacity(max(0, Int((Double(signal.count) - phase) / step) + 2))
        var position = phase
        while position + 1 < Double(signal.count) {
            let index = Int(position)
            let fraction = Float(position - Double(index))
            out.append(Self.clamp(signal[index] + (signal[index + 1] - signal[index]) * fraction))
            position += step
        }
        // Keep everything from the next output position onward so the seam interpolates.
        let keepFrom = max(0, min(Int(position), signal.count - 1))
        history = Array(signal[keepFrom...])
        phase = position - Double(keepFrom)
        return out
    }

    private func configure(sampleRate: Int, channels: Int) {
        inRate = sampleRate
        inChannels = channels
        history = []
        rawTail = []
        phase = 0
        taps = sampleRate > targetRate ? Self.designLowPass(sampleRate: sampleRate, targetRate: targetRate) : []
    }

    private func lowPass(_ mono: [Float]) -> [Float] {
        let n = taps.count
        let input = rawTail + mono
        let outCount = input.count - (n - 1)
        guard outCount > 0 else {
            rawTail = input
            return []
        }
        var out = [Float](repeating: 0, count: outCount)
        input.withUnsafeBufferPointer { source in
            taps.withUnsafeBufferPointer { coefficients in
                for i in 0 ..< outCount {
                    var acc: Float = 0
                    for k in 0 ..< n {
                        acc += source[i + k] * coefficients[k]
                    }
                    out[i] = acc
                }
            }
        }
        rawTail = Array(input[(input.count - (n - 1))...])
        return out
    }

    /// Odd tap count keeps the group delay an integer number of samples.
    static let tapCount = 63

    static func designLowPass(sampleRate: Int, targetRate: Int) -> [Float] {
        // Cutoff at 90% of the output Nyquist: full speech band through, the transition band
        // finished before anything can alias.
        let cutoff = 0.45 * Double(targetRate) / Double(sampleRate)
        let middle = (tapCount - 1) / 2
        var taps = [Double](repeating: 0, count: tapCount)
        var sum = 0.0
        for i in 0 ..< tapCount {
            let x = Double(i - middle)
            let sinc = x == 0 ? 2 * cutoff : sin(2 * Double.pi * cutoff * x) / (Double.pi * x)
            let window = 0.54 - 0.46 * cos(2 * Double.pi * Double(i) / Double(tapCount - 1))
            taps[i] = sinc * window
            sum += taps[i]
        }
        return taps.map { Float($0 / sum) }
    }

    static func downmix(_ pcm16Le: Data, channels: Int) -> [Float] {
        let frames = pcm16Le.count / (2 * channels)
        guard frames > 0 else { return [] }
        var mono = [Float](repeating: 0, count: frames)
        pcm16Le.withUnsafeBytes { raw in
            let bytes = raw.bindMemory(to: UInt8.self)
            for frame in 0 ..< frames {
                var acc: Float = 0
                for channel in 0 ..< channels {
                    let offset = (frame * channels + channel) * 2
                    acc += Float(Int16(bitPattern: UInt16(bytes[offset]) | UInt16(bytes[offset + 1]) << 8))
                }
                mono[frame] = acc / Float(channels)
            }
        }
        return mono
    }

    static func clamp(_ value: Float) -> Int16 {
        let rounded = value.rounded()
        if rounded >= Float(Int16.max) { return Int16.max }
        if rounded <= Float(Int16.min) { return Int16.min }
        return Int16(rounded)
    }
}
