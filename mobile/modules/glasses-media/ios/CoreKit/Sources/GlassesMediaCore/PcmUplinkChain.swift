import Foundation

/// Everything between "a microphone buffer arrived" and "the pacer has it", behind one lock.
/// Mirrors Android's `AudioUplinkChain.kt`.
///
/// The lock is the point. Muting is not one flag: the wearer's voice is spread across a delay
/// line, a resampler's filter history and the pacer's ring, and clearing them one at a time leaves
/// whichever stage the producer thread happened to be writing to. Serializing ingest against mute
/// is what makes "mute" mean the same thing at every stage.
///
/// Callers may ingest from any thread, including the JavaScript thread for BLE LC3 pushed by the
/// host: the work is a resample and a copy, never I/O.
public final class PcmUplinkChain {
    /// Half a second is already unusable as conversation; past that it is a bug, not a setting.
    public static let maxDelayMs = 500

    private let lock = NSLock()
    private let resampler: PcmResampler
    private let pacer: UplinkPacer
    private let clock: () -> Int64
    private let onIngest: ((Data, Int, Int) -> Void)?
    private var delay: DelayLine
    private var muted = false

    /// - Parameters:
    ///   - pacer: the clock-domain adapter the consumer drains
    ///   - delayMs: how long to hold input before the resampler, for A/V alignment (0 = passthrough)
    ///   - onIngest: raw input before the delay line, while unmuted (level log, WAV dump)
    public init(
        pacer: UplinkPacer,
        delayMs: Int = 0,
        clock: @escaping () -> Int64 = MonotonicClock.nanos,
        onIngest: ((Data, Int, Int) -> Void)? = nil
    ) {
        self.pacer = pacer
        self.clock = clock
        self.onIngest = onIngest
        resampler = PcmResampler(targetRate: UplinkPacer.rate)
        delay = DelayLine(delayMs: min(max(delayMs, 0), Self.maxDelayMs))
    }

    /// Accept one microphone buffer. A no-op while muted, so muted audio never enters any stage
    /// and an unmute cannot resurrect words the wearer said while muted.
    public func ingest(_ pcm: Data, sampleRate: Int, channels: Int) {
        guard !pcm.isEmpty, (8000 ... 192_000).contains(sampleRate), (1 ... 8).contains(channels) else { return }
        lock.lock()
        defer { lock.unlock() }
        guard !muted else { return }
        onIngest?(pcm, sampleRate, channels)
        for chunk in delay.push(Chunk(pcm: pcm, sampleRate: sampleRate, channels: channels), nowNanos: clock()) {
            pacer.push(resampler.process(chunk.pcm, sampleRate: chunk.sampleRate, channels: chunk.channels))
        }
    }

    /// Stop accepting audio and drop everything already buffered, atomically against `ingest`.
    public func mute() {
        lock.lock()
        defer { lock.unlock() }
        muted = true
        resetLocked()
    }

    /// Accept audio again. The pacer re-prerolls, so the far end hears voice one preroll later.
    public func unmute() {
        lock.lock()
        defer { lock.unlock() }
        muted = false
    }

    public var isMuted: Bool {
        lock.lock()
        defer { lock.unlock() }
        return muted
    }

    /// Drop buffered audio without changing the mute state. For leave and source rebuilds.
    public func reset() {
        lock.lock()
        defer { lock.unlock() }
        resetLocked()
    }

    /// Buffered input held for A/V alignment, in bytes. Diagnostics and tests.
    public var delayedBytes: Int {
        lock.lock()
        defer { lock.unlock() }
        return delay.heldBytes
    }

    private func resetLocked() {
        delay.reset()
        resampler.reset()
        pacer.reset()
    }

    struct Chunk {
        let pcm: Data
        let sampleRate: Int
        let channels: Int
    }

    /// Holds input until it is `delayMs` old. In front of the resampler so the delay is expressed
    /// in the input's own arrival times, which is what a receiver-side A/V measurement calibrates.
    struct DelayLine {
        /// 48 kHz stereo PCM16, the widest input expected. Sizes the safety cap only.
        static let maxBytesPerMs = 48000 * 2 * 2 / 1000

        let delayMs: Int
        private var queue: [(chunk: Chunk, atNanos: Int64)] = []
        private(set) var heldBytes = 0

        init(delayMs: Int) {
            self.delayMs = delayMs
        }

        mutating func push(_ chunk: Chunk, nowNanos: Int64) -> [Chunk] {
            guard delayMs > 0 else { return [chunk] }
            queue.append((chunk, nowNanos))
            heldBytes += chunk.pcm.count
            let threshold = Int64(delayMs) * 1_000_000
            var released: [Chunk] = []
            var drop = 0
            while drop < queue.count, nowNanos - queue[drop].atNanos >= threshold {
                released.append(queue[drop].chunk)
                heldBytes -= queue[drop].chunk.pcm.count
                drop += 1
            }
            // Age alone bounds this in normal operation. The cap is for a clock that does not
            // advance, which would otherwise turn a held buffer into an unbounded one.
            let cap = delayMs * Self.maxBytesPerMs
            while heldBytes > cap, drop < queue.count {
                released.append(queue[drop].chunk)
                heldBytes -= queue[drop].chunk.pcm.count
                drop += 1
            }
            if drop > 0 { queue.removeFirst(drop) }
            return released
        }

        mutating func reset() {
            queue.removeAll()
            heldBytes = 0
        }
    }
}
