@testable import MentraBluetoothSDK
import Foundation

/// A clock and timers that move only when a test calls `advance(by:)`.
@MainActor
final class FakeMentraLiveScheduler: MentraLiveScheduler {
    private final class Entry: MentraLiveCancellable {
        var dueAt: TimeInterval
        let interval: TimeInterval?
        let action: @MainActor () -> Void
        var cancelled = false

        init(dueAt: TimeInterval, interval: TimeInterval?, action: @escaping @MainActor () -> Void) {
            self.dueAt = dueAt
            self.interval = interval
            self.action = action
        }

        func cancel() { cancelled = true }
    }

    private(set) var now: TimeInterval = 0
    private var entries: [Entry] = []

    /// Timers scheduled and not yet cancelled or finished.
    var pendingCount: Int { entries.filter { !$0.cancelled }.count }

    func schedule(after delay: TimeInterval, _ action: @escaping @MainActor () -> Void) -> MentraLiveCancellable {
        add(Entry(dueAt: now + delay, interval: nil, action: action))
    }

    func scheduleRepeating(
        every interval: TimeInterval,
        firstAfter: TimeInterval,
        _ action: @escaping @MainActor () -> Void
    ) -> MentraLiveCancellable {
        add(Entry(dueAt: now + firstAfter, interval: interval, action: action))
    }

    /// Moves the clock forward, running every timer that falls due on the way, in order.
    func advance(by seconds: TimeInterval) {
        let end = now + seconds
        while let next = entries.filter({ !$0.cancelled && $0.dueAt <= end }).min(by: { $0.dueAt < $1.dueAt }) {
            now = next.dueAt
            if let interval = next.interval {
                next.dueAt += interval
            } else {
                next.cancelled = true
            }
            next.action()
            entries.removeAll { $0.cancelled }
        }
        now = end
    }

    private func add(_ entry: Entry) -> MentraLiveCancellable {
        entries.append(entry)
        return entry
    }
}
