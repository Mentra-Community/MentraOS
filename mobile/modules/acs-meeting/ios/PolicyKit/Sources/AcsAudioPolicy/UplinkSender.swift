import Foundation
#if canImport(GlassesMediaCore)
    import GlassesMediaCore
#elseif canImport(GlassesMedia)
    import GlassesMedia
#endif

/// Submits one paced 20 ms frame of 48 kHz mono PCM16 to ACS.
///
/// The transport copies `frame` into storage it owns until it calls `onComplete`, exactly once.
/// `RawOutgoingAudioStream.send` is asynchronous, so nothing the sender reuses may be handed to it.
public protocol UplinkTransport: AnyObject {
    func send(_ frame: [Int16], onComplete: @escaping (Error?) -> Void)
}

/// Drains an `UplinkPacer` on a monotonic deadline and hands frames to ACS. Mirrors Android's
/// `UplinkSender.kt`: the counters, the mute gate and the `P8 audio-up` log lines are the same.
///
/// A repeating timer is deliberately not used: after a stall it may replay missed periods back to
/// back, recreating exactly the burstiness the pacer exists to remove. This loop advances a
/// deadline instead and sends exactly one frame per wake, counting what it skipped.
public final class UplinkSender {
    public struct Stats: Equatable {
        public let framesSubmitted: Int64
        public let skippedTicks: Int64
        public let tickLateMaxMs: Int64
        public let inFlight: Int
        public let sendFailures: Int64
        public let backpressureDrops: Int64
        /// Frames replaced by silence by the mute gate, i.e. voice that never reached Teams.
        public let mutedFrames: Int64
        /// How long after a mute the buffers ACS had already accepted took to drain, or nil while
        /// no mute has completed. The gate is instantaneous; `send` is not.
        public let muteTailMs: Int64?
    }

    public static let periodMs = UplinkPacer.frameMs
    public static let periodNanos = Int64(periodMs) * 1_000_000
    public static let maxInFlight = 10
    static let logIntervalNanos: Int64 = 1_000_000_000
    private static let joinTimeoutMs = 500
    private static let silenceFrame = [Int16](repeating: 0, count: UplinkPacer.frameSamples)

    private let pacer: UplinkPacer
    private let transport: UplinkTransport
    private let clock: () -> Int64
    private let muted: () -> Bool
    private let pcmMeanAbs: () -> Int
    private let log: (String) -> Void
    private let logError: (String, Error?) -> Void

    /// Guards the counters, which the pacing thread, ACS completion threads and `stats()` share.
    private let lock = NSLock()
    private var inFlight = 0
    private var framesSubmitted: Int64 = 0
    private var sendFailures: Int64 = 0
    private var backpressureDrops: Int64 = 0
    private var mutedFrames: Int64 = 0
    private var skippedTicks: Int64 = 0
    private var maxLateNanos: Int64 = 0
    private var muteTailNanos: Int64?
    private var lastFailureLogNanos: Int64?
    private var lateness = LatencyRing()
    private var completion = LatencyRing()

    /// Owned by the pacing thread (or a test driving `pumpOnce`).
    private var nextDeadlineNanos: Int64?
    private var lastLogNanos: Int64?
    private var mutedSinceNanos: Int64?
    private var lastLoggedOverflowMs: Int64 = 0
    private var lastLoggedSilence: Int64 = 0

    private let lifecycle = NSLock()
    private var running = false
    private var stopped: DispatchSemaphore?

    /// - Parameters:
    ///   - muted: read immediately before every submission. The pacer pops a frame and the
    ///     transport accepts it on the same thread but not at the same instant; a mute that lands
    ///     in between would otherwise put the wearer's last word on the call.
    ///   - pcmMeanAbs: latest 16-bit mean-abs of the input. Mute flags and a running pacer both look
    ///     healthy on analog-silent LC3; this is what tells a soak Teams hears the noise floor.
    public init(
        pacer: UplinkPacer,
        transport: UplinkTransport,
        clock: @escaping () -> Int64 = MonotonicClock.nanos,
        muted: @escaping () -> Bool = { false },
        pcmMeanAbs: @escaping () -> Int = { -1 },
        log: @escaping (String) -> Void,
        logError: @escaping (String, Error?) -> Void
    ) {
        self.pacer = pacer
        self.transport = transport
        self.clock = clock
        self.muted = muted
        self.pcmMeanAbs = pcmMeanAbs
        self.log = log
        self.logError = logError
    }

    /// Idempotent: a second call is a no-op, so a session can only ever pace once.
    public func start() {
        lifecycle.lock()
        defer { lifecycle.unlock() }
        guard stopped == nil else {
            log("P8 audio-up sender already started; ignoring")
            return
        }
        nextDeadlineNanos = nil
        lastLogNanos = nil
        lastLoggedOverflowMs = 0
        lastLoggedSilence = 0
        running = true
        let done = DispatchSemaphore(value: 0)
        stopped = done
        let thread = Thread { [self] in
            loop()
            done.signal()
        }
        thread.name = "acs-uplink-pacer"
        // Audio cadence: a late frame is an artifact, so outrank the JS and decoder threads.
        thread.qualityOfService = .userInteractive
        thread.start()
        log("P8 audio-up sender started periodMs=\(Self.periodMs) frameBytes=\(UplinkPacer.frameSamples * 2)")
    }

    /// Idempotent. Stops feeding ACS and waits (briefly) for the pacing thread to exit.
    public func stop() {
        lifecycle.lock()
        guard let done = stopped else {
            lifecycle.unlock()
            return
        }
        stopped = nil
        running = false
        lifecycle.unlock()
        _ = done.wait(timeout: .now() + .milliseconds(Self.joinTimeoutMs))
        let stats = stats()
        log("P8 audio-up sender stopped frames=\(stats.framesSubmitted) skippedTicks=\(stats.skippedTicks) sendFailures=\(stats.sendFailures)")
    }

    public var isRunning: Bool {
        lifecycle.lock()
        defer { lifecycle.unlock() }
        return running
    }

    public func stats() -> Stats {
        lock.lock()
        defer { lock.unlock() }
        return Stats(
            framesSubmitted: framesSubmitted,
            skippedTicks: skippedTicks,
            tickLateMaxMs: maxLateNanos / 1_000_000,
            inFlight: inFlight,
            sendFailures: sendFailures,
            backpressureDrops: backpressureDrops,
            mutedFrames: mutedFrames,
            muteTailMs: muteTailNanos.map { $0 / 1_000_000 }
        )
    }

    private func loop() {
        while isRunning {
            let now = clock()
            guard let deadline = nextDeadlineNanos, now - deadline < 0 else {
                _ = pumpOnce(nowNanos: now)
                continue
            }
            let wait = deadline - now
            var request = timespec(tv_sec: Int(wait / 1_000_000_000), tv_nsec: Int(wait % 1_000_000_000))
            nanosleep(&request, nil)
        }
    }

    /// One pacing period: exactly one frame out, deadline advanced, nothing replayed. Returns the
    /// next deadline. Internal so tests can run the loop body against a fake clock.
    @discardableResult
    func pumpOnce(nowNanos: Int64) -> Int64 {
        let deadline = nextDeadlineNanos ?? nowNanos
        let lateNanos = nowNanos - deadline
        let next: Int64
        lock.lock()
        if lateNanos > 0 {
            lateness.record(lateNanos)
            maxLateNanos = max(maxLateNanos, lateNanos)
        }
        if lateNanos >= Self.periodNanos {
            // A whole period or more was lost. Re-base on now instead of catching up, so the
            // frames ACS already missed stay missed.
            skippedTicks += lateNanos / Self.periodNanos
            next = nowNanos + Self.periodNanos
        } else {
            next = deadline + Self.periodNanos
        }
        lock.unlock()
        nextDeadlineNanos = next
        // Before the submission: this period's own frame is silence once muted, and counting it as
        // in flight would make the tail look like it never finished draining.
        trackMuteTail(nowNanos)
        submit(pacer.tick(nowNanos: nowNanos))
        maybeLog(nowNanos)
        return next
    }

    private func submit(_ frame: UplinkPacer.Frame) {
        lock.lock()
        // ACS is not keeping up; feeding it harder only grows its queue.
        if inFlight >= Self.maxInFlight {
            backpressureDrops += 1
            lock.unlock()
            return
        }
        lock.unlock()
        // Silence rather than nothing: the cadence ACS reads as a healthy stream has to continue,
        // and a gap is a glitch at the far end rather than a mute.
        let gated = !frame.silence && muted()
        lock.lock()
        if gated { mutedFrames += 1 }
        inFlight += 1
        framesSubmitted += 1
        lock.unlock()
        let started = clock()
        transport.send(gated ? Self.silenceFrame : frame.samples) { [self] error in
            let finished = clock()
            lock.lock()
            inFlight -= 1
            completion.record(finished - started)
            lock.unlock()
            if let error { recordFailure(error) }
        }
    }

    /// Times the drain of the buffers ACS accepted before the mute: from the first period that saw
    /// the mute to the first with nothing left in flight, the last moment pre-mute voice can play.
    private func trackMuteTail(_ nowNanos: Int64) {
        guard muted() else {
            mutedSinceNanos = nil
            return
        }
        guard let since = mutedSinceNanos else {
            mutedSinceNanos = nowNanos
            lock.lock()
            muteTailNanos = nil
            lock.unlock()
            return
        }
        lock.lock()
        guard muteTailNanos == nil, inFlight == 0 else {
            lock.unlock()
            return
        }
        let tail = nowNanos - since
        muteTailNanos = tail
        let frames = mutedFrames
        lock.unlock()
        log("P8 audio-up muteTailMs=\(tail / 1_000_000) mutedFrames=\(frames)")
    }

    private func recordFailure(_ error: Error) {
        let now = clock()
        lock.lock()
        sendFailures += 1
        let total = sendFailures
        if let last = lastFailureLogNanos, now - last < Self.logIntervalNanos {
            lock.unlock()
            return
        }
        lastFailureLogNanos = now
        lock.unlock()
        logError("P8 audio-up sendRawAudioBuffer failed total=\(total)", error)
    }

    private func maybeLog(_ nowNanos: Int64) {
        let last = lastLogNanos
        if let last, nowNanos - last < Self.logIntervalNanos { return }
        lastLogNanos = nowNanos
        guard last != nil else { return }
        let pace = pacer.snapshot(nowNanos: nowNanos)
        let overflowDelta = pace.overflowDroppedMs - lastLoggedOverflowMs
        let silenceDelta = pace.silenceFrames - lastLoggedSilence
        lastLoggedOverflowMs = pace.overflowDroppedMs
        lastLoggedSilence = pace.silenceFrames
        lock.lock()
        let line = "P8 audio-up state=\(pace.state.rawValue.uppercased()) depthMs=\(pace.depthMs) targetMs=\(pace.targetMs) "
            + "sentFps=\(String(format: "%.1f", pace.sentFps)) silenceFrames=\(pace.silenceFrames) "
            + "overflowDroppedMs=\(pace.overflowDroppedMs) dropMs=\(overflowDelta) silenceDelta=\(silenceDelta) "
            + "driftCorrections=\(pace.driftCorrections) "
            + "driftDroppedMs=\(pace.driftDroppedMs) driftInsertedMs=\(pace.driftInsertedMs) "
            + "tickLateP95Ms=\(lateness.p95Ms()) tickLateMaxMs=\(maxLateNanos / 1_000_000) "
            + "skippedTicks=\(skippedTicks) inFlight=\(inFlight) "
            + "sendFailures=\(sendFailures) sendCompletionP95Ms=\(completion.p95Ms()) "
            + "backpressureDrops=\(backpressureDrops) mutedFrames=\(mutedFrames) "
            + "muteTailMs=\(muteTailNanos.map { $0 / 1_000_000 } ?? -1) "
        lock.unlock()
        log(line + "pcmMeanAbs=\(pcmMeanAbs())")
    }
}

/// The last 64 durations, for a p95 that follows the current conditions rather than the call's
/// whole history. Not thread-safe; the sender holds its lock.
struct LatencyRing {
    private var values = [Int64](repeating: 0, count: 64)
    private var count = 0
    private var next = 0

    mutating func record(_ nanos: Int64) {
        values[next] = nanos
        next = (next + 1) % values.count
        count = min(count + 1, values.count)
    }

    /// Milliseconds with one decimal, or "na" before anything is recorded, like Android's
    /// `RingPercentile.p95`, so the two apps' log lines parse the same way.
    func p95Ms() -> String {
        guard count > 0 else { return "na" }
        let sorted = values.prefix(count).sorted()
        let index = min(count - 1, max(0, Int((Double(count - 1) * 0.95).rounded())))
        return String(format: "%.1f", Double(sorted[index]) / 1_000_000)
    }
}

/// ACS timestamps are .NET ticks: 100-nanosecond units. A buffer stamped 0 is "no time", and a run
/// of those makes the Teams jitter buffer hold. Mirrors Android's `AcsTimestamp`.
public enum AcsTimestamp {
    public static let nanosPerTick: Int64 = 100

    /// Prefer the stream clock when ACS advances it, else the capture time; always strictly after
    /// `lastTicks`, so two buffers never share a presentation time.
    public static func resolve(streamTicks: Int64, captureNanos: Int64, lastTicks: Int64) -> Int64 {
        let candidate: Int64
        if streamTicks > 0, streamTicks > lastTicks {
            candidate = streamTicks
        } else if captureNanos > 0 {
            candidate = captureNanos / nanosPerTick
        } else {
            candidate = lastTicks + 1
        }
        return candidate <= lastTicks ? lastTicks + 1 : candidate
    }
}
