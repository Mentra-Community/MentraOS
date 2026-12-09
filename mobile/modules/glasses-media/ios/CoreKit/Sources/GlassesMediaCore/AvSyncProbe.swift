import Foundation

/// Measures how far glasses audio leads glasses video at the uplink's ingest. Mirrors Android's
/// `AvSyncProbe.kt`, thresholds and log line included, so one calibration method serves both apps.
///
/// SoftAP video and BLE LC3 do not share a capture clock, so first-frame arrival is startup skew,
/// not lip-sync. This watches both paths on one monotonic clock: a clap in frame is a loud PCM
/// transient and a luma jump. Their difference is `lastAudioLeadMs`, the number the delay line can
/// cancel. Jitter after ingest (ACS, Teams) still needs a receiver recording.
///
/// Audio is sampled at uplink ingest, in front of any configured delay, so the lead is the raw path
/// offset even when the uplink already holds PCM for alignment.
public final class AvSyncProbe {
    static let audioClap = 2000
    static let audioRise = 1500
    static let videoJump = 10
    static let matchWindowNanos: Int64 = 500_000_000
    static let cooldownNanos: Int64 = 750_000_000

    private let lock = NSLock()
    private let clock: () -> Int64
    private let log: (String) -> Void
    private var lastMeanAbs = -1
    private var lastLumaY = -1
    private var pendingAudioNanos: Int64 = 0
    private var pendingVideoNanos: Int64 = 0
    private var pendingMeanAbs = -1
    private var pendingLumaY = -1
    private var cooldownUntilNanos: Int64 = 0
    private var claps = 0
    private var lead: Int?

    public init(clock: @escaping () -> Int64 = MonotonicClock.nanos, log: @escaping (String) -> Void) {
        self.clock = clock
        self.log = log
    }

    public func onAudio(_ pcm16Le: Data, nowNanos: Int64? = nil) {
        onAudioLevel(Self.meanAbs16(pcm16Le), nowNanos: nowNanos ?? clock())
    }

    public func onAudioLevel(_ meanAbs: Int, nowNanos: Int64) {
        lock.lock()
        defer { lock.unlock() }
        let previous = lastMeanAbs
        lastMeanAbs = meanAbs
        expire(nowNanos)
        guard nowNanos >= cooldownUntilNanos, Self.isAudioTransient(previous, meanAbs) else { return }
        if pendingVideoNanos > 0 {
            emit(leadNanos: pendingVideoNanos - nowNanos, meanAbs: meanAbs, lumaY: pendingLumaY, nowNanos: nowNanos)
            return
        }
        pendingAudioNanos = nowNanos
        pendingMeanAbs = meanAbs
    }

    public func onVideoLuma(_ y: Int, nowNanos: Int64? = nil) {
        let now = nowNanos ?? clock()
        lock.lock()
        defer { lock.unlock() }
        let previous = lastLumaY
        lastLumaY = y
        expire(now)
        guard now >= cooldownUntilNanos, Self.isVideoTransient(previous, y) else { return }
        if pendingAudioNanos > 0 {
            emit(leadNanos: now - pendingAudioNanos, meanAbs: pendingMeanAbs, lumaY: y, nowNanos: now)
            return
        }
        pendingVideoNanos = now
        pendingLumaY = y
    }

    public var lastAudioLeadMs: Int? {
        lock.lock()
        defer { lock.unlock() }
        return lead
    }

    public var clapCount: Int {
        lock.lock()
        defer { lock.unlock() }
        return claps
    }

    public func reset() {
        lock.lock()
        defer { lock.unlock() }
        lastMeanAbs = -1
        lastLumaY = -1
        pendingAudioNanos = 0
        pendingVideoNanos = 0
        pendingMeanAbs = -1
        pendingLumaY = -1
        cooldownUntilNanos = 0
        claps = 0
        lead = nil
    }

    private func emit(leadNanos: Int64, meanAbs: Int, lumaY: Int, nowNanos: Int64) {
        let leadMs = Int(leadNanos / 1_000_000)
        lead = leadMs
        claps += 1
        pendingAudioNanos = 0
        pendingVideoNanos = 0
        pendingMeanAbs = -1
        pendingLumaY = -1
        cooldownUntilNanos = nowNanos + Self.cooldownNanos
        log("AVSYNC clap audioLeadMs=\(leadMs) meanAbs=\(meanAbs) lumaY=\(lumaY) clapN=\(claps)")
    }

    private func expire(_ nowNanos: Int64) {
        if pendingAudioNanos > 0, nowNanos - pendingAudioNanos > Self.matchWindowNanos {
            pendingAudioNanos = 0
            pendingMeanAbs = -1
        }
        if pendingVideoNanos > 0, nowNanos - pendingVideoNanos > Self.matchWindowNanos {
            pendingVideoNanos = 0
            pendingLumaY = -1
        }
    }

    public static func meanAbs16(_ pcm: Data) -> Int {
        pcm.withUnsafeBytes { raw -> Int in
            let samples = raw.bindMemory(to: Int16.self)
            guard !samples.isEmpty else { return 0 }
            var acc = 0
            for sample in samples {
                acc += abs(Int(sample))
            }
            return acc / samples.count
        }
    }

    static func isAudioTransient(_ previous: Int, _ current: Int) -> Bool {
        guard previous >= 0, current >= audioClap else { return false }
        return current - previous >= audioRise
    }

    static func isVideoTransient(_ previous: Int, _ current: Int) -> Bool {
        guard previous >= 0 else { return false }
        return abs(current - previous) >= videoJump
    }
}
