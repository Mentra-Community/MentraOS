import Foundation

/// Clock-domain adapter in front of an outgoing 48 kHz mono audio consumer. Mirrors Android's
/// `UplinkPacer.kt`; the constants and the state machine are the same.
///
/// The producer runs on the glasses' audio clock (BLE LC3, or a decoded WebRTC track); the consumer
/// runs on the phone's monotonic clock (the ACS sender's deadline thread, or the managed relay's
/// WebRTC capture clock). Those never agree exactly, so a plain FIFO drained on a timer walks to
/// empty or to the cap over a long call even with no jitter at all. This locks the buffer depth to
/// a target instead of merely bounding it:
///
/// - sustained depth above `highMs` (producer fast) discards a `correctionMs` slice
/// - sustained depth below `lowMs` (producer slow) inserts a `correctionMs` slice of silence
/// - depth above `emergencyCapMs` shears only the peak above the cap, not back to target
///
/// Corrections read an EMA over roughly two seconds and are rate limited to one per
/// `correctionIntervalMs`, so ordinary jitter never triggers one.
///
/// `tick` returns exactly one `frameMs` frame per call and never a burst. It is pure logic driven
/// by an injected clock, so tests can run an hour in milliseconds. `push` and `tick` run on
/// different threads, so every entry point takes the lock.
public final class UplinkPacer {
    public enum State: String, Sendable { case prerolling, running, starved }

    /// One `frameMs` frame. `silence` marks a frame the pacer manufactured.
    public struct Frame {
        public let samples: [Int16]
        public let silence: Bool
    }

    public struct Stats {
        public let state: State
        public let depthMs: Int
        public let targetMs: Int
        public let sentFps: Double
        public let framesEmitted: Int64
        public let silenceFrames: Int64
        public let overflowDroppedMs: Int64
        public let driftCorrections: Int64
        public let driftDroppedMs: Int64
        public let driftInsertedMs: Int64
    }

    public static let rate = 48000
    public static let frameMs = 20
    public static let samplesPerMs = rate / 1000
    public static let frameSamples = frameMs * samplesPerMs

    public static let targetMs = 60
    /// Device traces contain 90–130 ms BLE delivery gaps. Preserve enough real PCM for those gaps.
    public static let lc3TargetMs = 160
    public static let lowMs = 40
    public static let highMs = 100
    /// Peak the ring may hold. SoftAP+LC3 parks ~170 ms in the delay line and then releases it as a
    /// burst; 200 ms used to shear that dump back to target and punch a hole the wearer hears.
    public static let emergencyCapMs = 400
    public static let correctionMs = 10
    public static let correctionIntervalMs: Int64 = 500
    public static let starveMs: Int64 = 200

    static let capacityMs = 2000
    static let capacitySamples = capacityMs * samplesPerMs
    /// ~2 s at 50 ticks/s: long enough that jitter does not move it.
    static let emaAlpha = 0.02
    private static let silenceFrame = [Int16](repeating: 0, count: frameSamples)
    private static let silenceSlice = [Int16](repeating: 0, count: correctionMs * samplesPerMs)

    private let lock = NSLock()
    private let log: ((String) -> Void)?
    private var targetMs: Int
    private var ring = [Int16](repeating: 0, count: capacitySamples)
    private var head = 0
    private var used = 0

    private var state = State.prerolling
    /// Negative until seeded on the first running tick.
    private var depthEma = -1.0
    /// Depth the last tick's control decision saw, before it consumed a frame: the headroom a late
    /// producer actually gets.
    private var controlDepth = 0
    private var starvingSinceNanos: Int64?
    private var lastCorrectionNanos: Int64?
    private var windowStartNanos: Int64?
    private var windowFrames: Int64 = 0

    private var framesEmitted: Int64 = 0
    private var silenceFrames: Int64 = 0
    private var overflowDropped: Int64 = 0
    private var driftCorrections: Int64 = 0
    private var driftDropped: Int64 = 0
    private var driftInserted: Int64 = 0
    private var lastUnderrunLogNanos: Int64 = 0

    public init(targetMs: Int = UplinkPacer.targetMs, log: ((String) -> Void)? = nil) {
        self.targetMs = targetMs
        self.log = log
    }

    /// Select headroom for the producer before starting a call; discards the previous call's PCM.
    public func configureTarget(_ ms: Int) {
        precondition((Self.frameMs ... Self.emergencyCapMs).contains(ms))
        lock.lock()
        defer { lock.unlock() }
        targetMs = ms
        resetLocked()
    }

    /// Appends 48 kHz mono PCM16 from the producer thread.
    public func push(_ samples: [Int16]) {
        guard !samples.isEmpty else { return }
        lock.lock()
        defer { lock.unlock() }
        var offset = 0
        var count = samples.count
        if count > Self.capacitySamples {
            // A single burst larger than the whole ring: keep only the newest audio.
            offset = count - Self.capacitySamples
            count = Self.capacitySamples
            noteDrop("overflow-push", offset)
        }
        let overflow = used + count - Self.capacitySamples
        if overflow > 0 {
            dropOldest(overflow)
            noteDrop("overflow-push", overflow)
        }
        write(samples, from: offset, count: count)
    }

    /// Advances one pacing period. Returns exactly one frame: real audio when the state machine
    /// allows it, otherwise silence to keep the consumer's cadence unbroken.
    public func tick(nowNanos: Int64) -> Frame {
        lock.lock()
        defer { lock.unlock() }
        if windowStartNanos == nil { windowStartNanos = nowNanos }
        enforceCap()
        if state == .running {
            depthEma = depthEma < 0 ? Double(used) : depthEma + Self.emaAlpha * (Double(used) - depthEma)
            correctDrift(nowNanos)
        }
        controlDepth = used
        let frame: Frame
        switch state {
        // Hold the line until there is real headroom, so the first wobble does not underrun.
        case .prerolling: frame = depthMsLocked >= targetMs ? enterRunning() : silence()
        case .running: frame = used >= Self.frameSamples ? audio() : starve(nowNanos)
        // An outage would otherwise resume with zero headroom and underrun again on the next
        // wobble; rebuild the target first.
        case .starved: frame = depthMsLocked >= targetMs ? enterRunning() : silence()
        }
        framesEmitted += 1
        windowFrames += 1
        return frame
    }

    /// Stats for the 1 Hz log. `sentFps` covers the window since the previous call, so exactly one
    /// caller may invoke this.
    public func snapshot(nowNanos: Int64) -> Stats {
        lock.lock()
        defer { lock.unlock() }
        let elapsed = windowStartNanos.map { nowNanos - $0 } ?? 0
        let fps = elapsed > 0 ? Double(windowFrames) * 1_000_000_000 / Double(elapsed) : 0
        windowStartNanos = nowNanos
        windowFrames = 0
        let perMs = Int64(Self.samplesPerMs)
        return Stats(
            state: state,
            depthMs: controlDepth / Self.samplesPerMs,
            targetMs: targetMs,
            sentFps: fps,
            framesEmitted: framesEmitted,
            silenceFrames: silenceFrames,
            overflowDroppedMs: overflowDropped / perMs,
            driftCorrections: driftCorrections,
            driftDroppedMs: driftDropped / perMs,
            driftInsertedMs: driftInserted / perMs
        )
    }

    public func reset() {
        lock.lock()
        defer { lock.unlock() }
        resetLocked()
    }

    public var currentState: State {
        lock.lock()
        defer { lock.unlock() }
        return state
    }

    /// Buffered audio right now, i.e. after the last tick consumed its frame.
    public var depthMs: Int {
        lock.lock()
        defer { lock.unlock() }
        return depthMsLocked
    }

    /// Headroom the last tick decided on, before it consumed its frame.
    public var controlDepthMs: Int {
        lock.lock()
        defer { lock.unlock() }
        return controlDepth / Self.samplesPerMs
    }

    private var depthMsLocked: Int {
        used / Self.samplesPerMs
    }

    private func resetLocked() {
        head = 0
        used = 0
        state = .prerolling
        depthEma = -1
        controlDepth = 0
        starvingSinceNanos = nil
        lastCorrectionNanos = nil
        windowStartNanos = nil
        windowFrames = 0
        framesEmitted = 0
        silenceFrames = 0
        overflowDropped = 0
        driftCorrections = 0
        driftDropped = 0
        driftInserted = 0
        lastUnderrunLogNanos = 0
    }

    private func enterRunning() -> Frame {
        state = .running
        starvingSinceNanos = nil
        // Seed at target, not at the observed depth: preroll just guaranteed the target, and
        // seeding from one sample would let the first period of a stalled producer look like drift.
        depthEma = Double(targetMs * Self.samplesPerMs)
        return audio()
    }

    private func audio() -> Frame {
        starvingSinceNanos = nil
        return Frame(samples: readFrame(), silence: false)
    }

    private func silence() -> Frame {
        silenceFrames += 1
        return Frame(samples: Self.silenceFrame, silence: true)
    }

    private func starve(_ nowNanos: Int64) -> Frame {
        if let since = starvingSinceNanos {
            if nowNanos - since >= Self.starveMs * 1_000_000, state != .starved {
                state = .starved
                depthEma = -1
                log?("P8 audio-up drop reason=starved depthMs=0 silentMs=\(Self.starveMs)")
            }
        } else {
            starvingSinceNanos = nowNanos
            if lastUnderrunLogNanos == 0 || nowNanos - lastUnderrunLogNanos >= 1_000_000_000 {
                lastUnderrunLogNanos = nowNanos
                log?("P8 audio-up drop reason=underrun depthMs=0 state=\(state.rawValue)")
            }
        }
        return silence()
    }

    private func enforceCap() {
        let cap = Self.emergencyCapMs * Self.samplesPerMs
        guard used > cap else { return }
        let excess = used - cap
        dropOldest(excess)
        noteDrop("overflow-cap", excess)
        depthEma = Double(used)
    }

    private func correctDrift(_ nowNanos: Int64) {
        guard depthEma >= 0 else { return }
        if let last = lastCorrectionNanos, nowNanos - last < Self.correctionIntervalMs * 1_000_000 { return }
        let emaMs = depthEma / Double(Self.samplesPerMs)
        let slice = Self.correctionMs * Self.samplesPerMs
        if emaMs > Double(targetMs + (Self.highMs - Self.targetMs)) {
            dropOldest(slice)
            driftDropped += Int64(slice)
        } else if emaMs < Double(targetMs - (Self.targetMs - Self.lowMs)) {
            guard used + slice <= Self.capacitySamples else { return }
            write(Self.silenceSlice, from: 0, count: slice)
            driftInserted += Int64(slice)
        } else {
            return
        }
        driftCorrections += 1
        lastCorrectionNanos = nowNanos
        depthEma = Double(used)
    }

    private func noteDrop(_ reason: String, _ samples: Int) {
        guard samples > 0 else { return }
        overflowDropped += Int64(samples)
        log?("P8 audio-up drop reason=\(reason) droppedMs=\(samples / Self.samplesPerMs) depthMs=\(used / Self.samplesPerMs) state=\(state.rawValue)")
    }

    private func dropOldest(_ samples: Int) {
        let n = min(samples, used)
        head = (head + n) % Self.capacitySamples
        used -= n
    }

    private func write(_ source: [Int16], from offset: Int, count: Int) {
        var tail = (head + used) % Self.capacitySamples
        var from = offset
        var remaining = count
        while remaining > 0 {
            let chunk = min(remaining, Self.capacitySamples - tail)
            ring.replaceSubrange(tail ..< tail + chunk, with: source[from ..< from + chunk])
            tail = (tail + chunk) % Self.capacitySamples
            from += chunk
            remaining -= chunk
        }
        used += count
    }

    private func readFrame() -> [Int16] {
        var out = [Int16](repeating: 0, count: Self.frameSamples)
        var from = head
        var to = 0
        var remaining = Self.frameSamples
        while remaining > 0 {
            let chunk = min(remaining, Self.capacitySamples - from)
            out.replaceSubrange(to ..< to + chunk, with: ring[from ..< from + chunk])
            from = (from + chunk) % Self.capacitySamples
            to += chunk
            remaining -= chunk
        }
        head = from
        used -= Self.frameSamples
        return out
    }
}

/// Serves a pacer's 20 ms frames to a consumer that reads a different block size, such as the
/// managed relay's WebRTC capture clock, which asks for 10 ms at a time. Each frame is still
/// ticked once, on the consumer's own thread, so the pacer sees one call per 20 ms of audio.
public final class PacedPcmReader {
    private let pacer: UplinkPacer
    private let clock: () -> Int64
    private var pending: [Int16] = []
    private var offset = 0

    public init(pacer: UplinkPacer, clock: @escaping () -> Int64 = MonotonicClock.nanos) {
        self.pacer = pacer
        self.clock = clock
    }

    /// Always fills `output`. Called from one consumer thread only.
    public func read(into output: UnsafeMutableBufferPointer<Int16>) {
        var written = 0
        while written < output.count {
            if offset >= pending.count {
                pending = pacer.tick(nowNanos: clock()).samples
                offset = 0
            }
            let chunk = min(output.count - written, pending.count - offset)
            pending.withUnsafeBufferPointer { source in
                output.baseAddress!.advanced(by: written).update(from: source.baseAddress!.advanced(by: offset), count: chunk)
            }
            written += chunk
            offset += chunk
        }
    }
}

public enum MonotonicClock {
    /// Nanoseconds on the monotonic clock that does not jump with wall-clock changes.
    public static func nanos() -> Int64 {
        Int64(bitPattern: DispatchTime.now().uptimeNanoseconds)
    }
}
