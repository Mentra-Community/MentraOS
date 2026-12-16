import Foundation

/// Mentra Live's micbeat: while the glasses mic is on, the custom audio TX command is sent again
/// every `interval` to keep the LC3 stream alive.
@MainActor
final class MentraLiveMicBeat {
    static let interval: TimeInterval = 30 * 60

    private let scheduler: MentraLiveScheduler
    private var timer: MentraLiveCancellable?

    init(scheduler: MentraLiveScheduler = MentraLiveMainScheduler.shared) {
        self.scheduler = scheduler
    }

    /// Calls `onBeat` every `interval` from now until stopped.
    func start(onBeat: @escaping @MainActor () -> Void) {
        timer?.cancel()
        timer = scheduler.scheduleRepeating(every: Self.interval, firstAfter: Self.interval, onBeat)
    }

    func stop() {
        timer?.cancel()
        timer = nil
    }
}
