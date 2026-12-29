import Foundation

/// Mentra Live's phone_ready/glasses_ready exchange: the polling loop that sends phone_ready
/// while the glasses boot, and the exchange the phone waits on. `MentraLiveReadiness` decides
/// what each glasses_ready means; this keeps what those decisions read and change.
@MainActor
final class MentraLiveReadinessExchange {
    static let checkInterval: TimeInterval = 2.5

    private let scheduler: MentraLiveScheduler
    private let makeReadyId: () -> String
    /// Readiness checks since polling last started.
    private(set) var checkCount = 0
    private var polling: MentraLiveCancellable?
    /// Bumped on every start and stop, so a check already on its way from a stopped loop
    /// cannot start a new exchange.
    private var pollingGeneration = 0
    /// Readiness exchange the phone is waiting on. Every phone_ready carries it until the
    /// matching glasses_ready arrives, so retries and the copies the BES buffers while the
    /// glasses boot are one exchange: the glasses reset their transport once for it and answer
    /// later copies without resetting. Both exchange fields are scoped to the BLE session.
    private var pendingReadyId: String?
    /// `sid` of the glasses process whose glasses_ready this BLE session last handled.
    private var readyGlassesSessionId: String?

    init(
        scheduler: MentraLiveScheduler = MentraLiveMainScheduler.shared,
        makeReadyId: @escaping () -> String = { UUID().uuidString }
    ) {
        self.scheduler = scheduler
        self.makeReadyId = makeReadyId
    }

    /// Starts a readiness check now and every `checkInterval`, counting from 1, until stopped.
    func startPolling(onCheck: @escaping @MainActor (Int) -> Void) {
        stopPolling()
        checkCount = 0
        let generation = pollingGeneration
        polling = scheduler.scheduleRepeating(every: Self.checkInterval, firstAfter: 0) { [weak self] in
            guard let self, self.pollingGeneration == generation else { return }
            self.checkCount += 1
            onCheck(self.checkCount)
        }
    }

    /// Stops polling. Returns whether it was polling.
    @discardableResult
    func stopPolling() -> Bool {
        pollingGeneration += 1
        guard let polling else { return false }
        polling.cancel()
        self.polling = nil
        return true
    }

    /// The readyId every phone_ready carries: the pending exchange's, or a new one.
    func readyId() -> String {
        let readyId = pendingReadyId ?? makeReadyId()
        pendingReadyId = readyId
        return readyId
    }

    /// What a glasses_ready means, recorded when accepted: an answer to the pending exchange
    /// ends it, and its `sid` becomes the glasses process this BLE session handled.
    func admitGlassesReady(
        pairingPaused: Bool,
        hasConnectedPeripheral: Bool,
        readyId: String?,
        sid: String?
    ) -> MentraLiveReadiness.GlassesReadyAdmission {
        let admission = MentraLiveReadiness.glassesReadyAdmission(
            pairingPaused: pairingPaused,
            hasConnectedPeripheral: hasConnectedPeripheral,
            readyId: readyId,
            sid: sid,
            pendingReadyId: pendingReadyId,
            readyGlassesSessionId: readyGlassesSessionId
        )
        if case let .accept(answersPendingExchange) = admission {
            if answersPendingExchange {
                pendingReadyId = nil
            }
            readyGlassesSessionId = sid
        }
        return admission
    }

    /// The BLE session ended: no exchange is pending, and no glasses process was handled.
    func reset() {
        pendingReadyId = nil
        readyGlassesSessionId = nil
    }
}
