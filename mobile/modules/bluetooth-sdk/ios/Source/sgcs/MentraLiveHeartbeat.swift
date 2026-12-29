import Foundation

/// Mentra Live's heartbeat: a beat every `interval` while it runs, a battery request every
/// `batteryEvery` heartbeats sent, and none while a BES update owns the glasses' UART.
@MainActor
final class MentraLiveHeartbeat {
    static let interval: TimeInterval = 30
    static let batteryEvery = 10
    /// How long one BES update report keeps heartbeats off the UART. The lease outlives a BLE
    /// reconnect, so heartbeats cannot resume while the BES still owns the UART.
    static let besOtaLease: TimeInterval = 120

    enum Beat: Equatable {
        /// The glasses are not connected and booted: nothing to send.
        case linkNotReady
        /// A BES update owns the UART.
        case besOtaOwnsUart
        /// Send heartbeat `counter`, counting from 0, and ask for the battery when `requestBattery`.
        case send(counter: Int, requestBattery: Bool)
    }

    private let scheduler: MentraLiveScheduler
    private let now: () -> TimeInterval
    /// Heartbeats sent since the last start.
    private(set) var sentCount = 0
    private var timer: MentraLiveCancellable?
    private var besOtaLeaseUntil: TimeInterval = 0

    init(
        scheduler: MentraLiveScheduler = MentraLiveMainScheduler.shared,
        now: @escaping () -> TimeInterval = { ProcessInfo.processInfo.systemUptime }
    ) {
        self.scheduler = scheduler
        self.now = now
    }

    /// Calls `onDue` every `interval` from now until stopped, counting from 0 again.
    func start(onDue: @escaping @MainActor () -> Void) {
        sentCount = 0
        timer?.cancel()
        timer = scheduler.scheduleRepeating(every: Self.interval, firstAfter: Self.interval, onDue)
    }

    func stop() {
        timer?.cancel()
        timer = nil
        sentCount = 0
    }

    /// What to do now the heartbeat is due. `linkReady`: the glasses are connected and booted.
    func beat(linkReady: Bool) -> Beat {
        guard linkReady else { return .linkNotReady }
        if now() < besOtaLeaseUntil { return .besOtaOwnsUart }
        let counter = sentCount
        sentCount += 1
        return .send(counter: counter, requestBattery: sentCount % Self.batteryEvery == 0)
    }

    /// A BES update reported progress: it owns the UART for `besOtaLease` from now.
    func besOtaActive() {
        besOtaLeaseUntil = now() + Self.besOtaLease
    }

    /// The BES update ended: heartbeats may use the UART again.
    func besOtaEnded() {
        besOtaLeaseUntil = 0
    }
}
