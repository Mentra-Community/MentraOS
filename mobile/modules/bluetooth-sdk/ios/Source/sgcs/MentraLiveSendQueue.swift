import Foundation

/// Mentra Live's queue of BLE writes to the glasses, one entry per GATT write, first in, first
/// out, and the one written message whose `msg_ack` it waits for. Android's counterpart is
/// BleSendQueue.
@MainActor
final class MentraLiveSendQueue {
    typealias PendingMessage = MentraLiveBase.PendingMessage

    /// How long a written message waits for its `msg_ack` before it is sent again.
    static let ackTimeout: TimeInterval = 1
    /// Times a message is sent again before it is given up on.
    static let maxRetries = 3

    enum AckTimeout {
        /// `timedOut` got no ACK; `retry` is at the head of the queue, `queueSize` long.
        case retry(timedOut: PendingMessage, retry: PendingMessage, queueSize: Int)
        /// No ACK after `maxRetries` retries.
        case gaveUp(PendingMessage)
    }

    enum AckMatch: Equatable {
        /// The ACK for the awaited message, which is no longer awaited.
        case expected
        /// An ACK for another message than the awaited one, `awaitedId`.
        case unexpected(awaitedId: String)
        /// No message was awaiting an ACK.
        case nothingAwaited
    }

    private let scheduler: MentraLiveScheduler
    private var commands: [PendingMessage] = []
    /// The written message waiting for its `msg_ack`. Nothing more is written meanwhile.
    private(set) var awaitingAck: PendingMessage?
    private var ackTimer: MentraLiveCancellable?

    init(scheduler: MentraLiveScheduler = MentraLiveMainScheduler.shared) {
        self.scheduler = scheduler
    }

    func enqueue(_ command: PendingMessage) -> Int {
        commands.append(command)
        return commands.count
    }

    func pushToFront(_ command: PendingMessage) -> Int {
        commands.insert(command, at: 0)
        return commands.count
    }

    func dequeue() -> PendingMessage? {
        guard !commands.isEmpty else { return nil }
        return commands.removeFirst()
    }

    var count: Int {
        commands.count
    }

    /// Runs `callback` once every write queued so far has left the queue, or now if it is
    /// empty. The queue is first in, first out, so that is when the last of them leaves.
    func afterQueuedWritesLeave(_ callback: @escaping () -> Void) {
        if let last = commands.last { last.whenDequeued(callback) } else { callback() }
    }

    /// Discards every write bound to an earlier wire epoch in one pass and dequeues the
    /// first remaining one, so stale writes never cost a drain tick each.
    func dequeue(currentEpoch: Int) -> (command: PendingMessage?, staleIds: [String]) {
        let isStale = { (command: PendingMessage) in command.wireEpoch.map { $0 != currentEpoch } ?? false }
        let stale = commands.filter(isStale)
        commands.removeAll(where: isStale)
        stale.forEach { $0.leftQueue() }
        return (commands.isEmpty ? nil : commands.removeFirst(), stale.map(\.id))
    }

    func removeAll() {
        let dropped = commands
        commands.removeAll()
        dropped.forEach { $0.leftQueue() }
    }

    /// `message` was written: wait `ackTimeout` for its ACK, then send it again at the head of
    /// the queue, or give up on it after `maxRetries`, and tell `onTimeout`.
    func awaitAck(_ message: PendingMessage, onTimeout: @escaping @MainActor (AckTimeout) -> Void) {
        awaitingAck = message
        ackTimer?.cancel()
        ackTimer = scheduler.schedule(after: Self.ackTimeout) { [weak self] in
            guard let self else { return }
            self.ackTimer = nil
            guard let timedOut = self.awaitingAck else { return }
            self.awaitingAck = nil
            guard timedOut.retries < Self.maxRetries else {
                onTimeout(.gaveUp(timedOut))
                return
            }
            let retry = PendingMessage(
                data: timedOut.data,
                id: timedOut.id,
                retries: timedOut.retries + 1,
                trace: timedOut.trace,
                wireEpoch: timedOut.wireEpoch
            )
            let queueSize = self.pushToFront(retry)
            onTimeout(.retry(timedOut: timedOut, retry: retry, queueSize: queueSize))
        }
    }

    /// The glasses acknowledged message `id`.
    func acknowledge(_ id: String) -> AckMatch {
        guard let awaited = awaitingAck else { return .nothingAwaited }
        guard awaited.id == id else { return .unexpected(awaitedId: awaited.id) }
        awaitingAck = nil
        ackTimer?.cancel()
        ackTimer = nil
        return .expected
    }

    /// The BLE session ended: stop waiting for an ACK. Returns the message that was awaited.
    func dropAwaitedAck() -> PendingMessage? {
        ackTimer?.cancel()
        ackTimer = nil
        defer { awaitingAck = nil }
        return awaitingAck
    }
}
