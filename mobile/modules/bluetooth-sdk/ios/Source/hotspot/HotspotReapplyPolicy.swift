import Foundation

/// When to ask iOS again to join the glasses hotspot.
///
/// iOS accepts a hotspot configuration and then makes one short directed scan for it. When that
/// scan misses the glasses' beacon, iOS shows "Unable to join the network", stays on the current
/// Wi-Fi and still reports the configuration as applied. Only the phone's current network shows
/// that the join failed, so a request that has not put the phone on the hotspot after a few
/// seconds is made again, a bounded number of times, within the join's overall deadline.
public struct HotspotReapplyPolicy {
    /// Polls of the current network, half a second apart, before a request counts as missed.
    public let pollsBeforeReapply: Int
    /// Requests in one join, the first included.
    public let maxApplies: Int

    public init(pollsBeforeReapply: Int = 16, maxApplies: Int = 3) {
        self.pollsBeforeReapply = pollsBeforeReapply
        self.maxApplies = maxApplies
    }

    /// Whether to request the join again, with the phone not on the hotspot after `pollsSinceApply`
    /// polls of the `applies`-th request.
    public func shouldReapply(applies: Int, pollsSinceApply: Int) -> Bool {
        applies < maxApplies && pollsSinceApply >= pollsBeforeReapply
    }
}

/// One accepted iPhone configuration. A path update can wake the next SSID check early,
/// but cannot consume the retry budget or start another check while one is in flight.
/// All calls run on the hotspot owner's serial queue.
final class HotspotAssociationWatch {
    static let pollInterval: TimeInterval = 0.5
    private let started: TimeInterval
    private let budget: TimeInterval
    private var pending: DispatchWorkItem?
    private var check: (() -> Void)?

    init(started: TimeInterval, budget: TimeInterval) {
        self.started = started
        self.budget = budget
    }

    func remaining(at now: TimeInterval) -> TimeInterval {
        max(0, budget - (now - started))
    }

    func shouldReapply(at now: TimeInterval, matches: Bool, applies: Int, policy: HotspotReapplyPolicy) -> Bool {
        let intervals = Int((now - started) / Self.pollInterval)
        return !matches && remaining(at: now) > 0 && policy.shouldReapply(applies: applies, pollsSinceApply: intervals)
    }

    /// SSID and DHCP can change without a path update. Keep a fallback poll for those cases.
    func wait(on queue: DispatchQueue, check: @escaping () -> Void) {
        self.check = check
        let poll = DispatchWorkItem { [weak self] in self?.wake() }
        pending = poll
        queue.asyncAfter(deadline: .now() + Self.pollInterval, execute: poll)
    }

    func wake() {
        let next = check
        pending?.cancel()
        pending = nil
        check = nil
        next?()
    }

    deinit { pending?.cancel() }
}
