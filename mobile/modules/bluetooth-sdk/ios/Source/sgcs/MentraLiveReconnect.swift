import Foundation

/// Mentra Live's two reconnect timers: the settle timer of the one armed pending reconnect, and
/// the retry after the glasses refused this phone. There is no backoff to keep: a pending
/// connect or a scan waits for the glasses with no attempt count, and `reconnectPlan` and
/// `linkLostAction` decide whether to reconnect at all.
@MainActor
final class MentraLiveReconnect {
    /// The one wait in reconnecting, after the glasses refused this phone: the owner-rejection
    /// streak counts refusals at most once per 2 s and needs them over 45 s, so refusals retried
    /// at once would loop without ever standing down. Mirrors Android `RECONNECT_RETRY_MS`.
    static let refusedRetryDelay: TimeInterval = 5

    private let scheduler: MentraLiveScheduler
    private let settleDelay: TimeInterval
    /// Each arm is a new attempt, so a settle timer from an earlier one can tell it no longer
    /// owns the connection state after a failure, a fallback connect or a re-arm.
    private var attempt = 0
    private(set) var isPendingArmed = false
    private var settle: MentraLiveCancellable?
    private var retry: MentraLiveCancellable?

    init(
        scheduler: MentraLiveScheduler = MentraLiveMainScheduler.shared,
        settleDelay: TimeInterval = TimeInterval(MentraLiveConnectionAttemptPolicy.pendingReconnectSettleMs) / 1000
    ) {
        self.scheduler = scheduler
        self.settleDelay = settleDelay
    }

    /// Arms a new pending reconnect. `onSettle` runs once, `settleDelay` from now, if this
    /// attempt is still the armed one; it stays armed after that.
    func armPending(onSettle: @escaping @MainActor () -> Void) {
        attempt += 1
        isPendingArmed = true
        let armed = attempt
        settle?.cancel()
        settle = scheduler.schedule(after: settleDelay) { [weak self] in
            guard let self, self.isPendingArmed, armed == self.attempt else { return }
            self.settle = nil
            onSettle()
        }
    }

    /// The pending reconnect connected, failed or was withdrawn: its settle timer stands down.
    func clearPending() {
        settle?.cancel()
        settle = nil
        isPendingArmed = false
    }

    /// Runs `action` `refusedRetryDelay` from now. A retry already waiting is kept, so the next
    /// attempt is not pushed back.
    func retryAfterRefusal(_ action: @escaping @MainActor () -> Void) {
        guard retry == nil else { return }
        retry = scheduler.schedule(after: Self.refusedRetryDelay) { [weak self] in
            self?.retry = nil
            action()
        }
    }

    func cancelRetry() {
        retry?.cancel()
        retry = nil
    }
}
