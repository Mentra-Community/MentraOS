import Foundation

/// A scheduled callback that can be withdrawn before it runs.
protocol MentraLiveCancellable {
    func cancel()
}

/// The timers of Mentra Live's stateful units, all on the main actor. The units take one so
/// tests can drive their timing with a fake clock instead of waiting.
@MainActor
protocol MentraLiveScheduler: AnyObject {
    /// Runs `action` once, `delay` seconds from now, unless cancelled first.
    func schedule(after delay: TimeInterval, _ action: @escaping @MainActor () -> Void) -> MentraLiveCancellable

    /// Runs `action` every `interval` seconds, the first time `firstAfter` seconds from now,
    /// until cancelled.
    func scheduleRepeating(
        every interval: TimeInterval,
        firstAfter: TimeInterval,
        _ action: @escaping @MainActor () -> Void
    ) -> MentraLiveCancellable
}

/// The real timers, on the main queue.
@MainActor
final class MentraLiveMainScheduler: MentraLiveScheduler {
    static let shared = MentraLiveMainScheduler()

    func schedule(after delay: TimeInterval, _ action: @escaping @MainActor () -> Void) -> MentraLiveCancellable {
        let work = DispatchWorkItem { MainActor.assumeIsolated { action() } }
        DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: work)
        return Scheduled(onCancel: work.cancel)
    }

    func scheduleRepeating(
        every interval: TimeInterval,
        firstAfter: TimeInterval,
        _ action: @escaping @MainActor () -> Void
    ) -> MentraLiveCancellable {
        let timer = DispatchSource.makeTimerSource(queue: .main)
        timer.schedule(deadline: .now() + firstAfter, repeating: interval)
        timer.setEventHandler { MainActor.assumeIsolated { action() } }
        timer.resume()
        return Scheduled(onCancel: timer.cancel)
    }

    private struct Scheduled: MentraLiveCancellable {
        let onCancel: () -> Void
        func cancel() { onCancel() }
    }
}
