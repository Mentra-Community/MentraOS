@testable import MentraBluetoothSDK
import XCTest

@MainActor
final class MentraLiveSendQueueTests: XCTestCase {
    func testHandshakesFromEarlierEpochsAreDiscardedInOnePass() {
        let queue = MentraLiveSendQueue()
        for (id, epoch) in [("1", 1), ("2", 1), ("3", 2), ("4", 3), ("5", 3)] {
            _ = queue.enqueue(write(id, wireEpoch: epoch))
        }

        let next = queue.dequeue(currentEpoch: 3)
        XCTAssertEqual(next.command?.id, "4")
        XCTAssertEqual(next.staleIds, ["1", "2", "3"])

        let following = queue.dequeue(currentEpoch: 3)
        XCTAssertEqual(following.command?.id, "5")
        XCTAssertEqual(following.staleIds, [])
    }

    func testQueueOfOnlyStaleHandshakesDrainsToEmpty() {
        let queue = MentraLiveSendQueue()
        _ = queue.enqueue(write("1", wireEpoch: 1))
        _ = queue.enqueue(write("2", wireEpoch: 2))

        let next = queue.dequeue(currentEpoch: 3)
        XCTAssertNil(next.command)
        XCTAssertEqual(next.staleIds, ["1", "2"])
        XCTAssertNil(queue.dequeue())
    }

    /// A version request queued between an ASG restart and its glasses_ready must still be
    /// sent after that reset: dropping it left the app's update check waiting for an answer.
    func testCommandsQueuedBeforeAWireEpochResetAreStillSentInOrder() {
        let queue = MentraLiveSendQueue()
        _ = queue.enqueue(write("17", wireEpoch: nil))
        _ = queue.enqueue(write("handshake", wireEpoch: 1))
        _ = queue.enqueue(write("18", wireEpoch: nil))

        let first = queue.dequeue(currentEpoch: 2)
        XCTAssertEqual(first.command?.id, "17")
        XCTAssertEqual(first.staleIds, ["handshake"])
        XCTAssertEqual(queue.dequeue(currentEpoch: 2).command?.id, "18")
    }

    /// Right after connect a command waits behind ~15 paced writes; its reply timer starts only
    /// when it leaves the queue, so a reply within the timeout of the write still succeeds.
    func testReplyTimerStartsWhenTheWriteLeavesTheQueue() {
        let queue = MentraLiveSendQueue()
        let pacingMs = 160
        let replyTimeoutMs = 2000
        var nowMs = 0
        var replyDeadlineMs: Int?
        for index in 0 ..< 15 {
            _ = queue.enqueue(write("setup-\(index)", wireEpoch: nil))
        }
        _ = queue.enqueue(MentraLive.PendingMessage(data: Data([1]), id: "cs_vol", retries: 0) {
            replyDeadlineMs = nowMs + replyTimeoutMs
        })

        var sentAtMs: Int?
        while let command = queue.dequeue(currentEpoch: 1).command {
            if command.id == "cs_vol" { sentAtMs = nowMs }
            command.leftQueue()
            nowMs += pacingMs
        }
        XCTAssertEqual(sentAtMs, 15 * pacingMs)

        // The glasses answer 1 s after the command went out: 3.4 s after it was queued.
        let replyAtMs = sentAtMs! + 1000
        XCTAssertGreaterThan(replyAtMs, replyTimeoutMs)
        XCTAssertLessThan(replyAtMs, replyDeadlineMs!)
    }

    func testDroppedWritesStillStartTheirReplyTimers() {
        let queue = MentraLiveSendQueue()
        var dequeued: [String] = []
        _ = queue.enqueue(MentraLive.PendingMessage(data: Data([1]), id: "stale", retries: 0, wireEpoch: 1) {
            dequeued.append("stale")
        })
        _ = queue.enqueue(MentraLive.PendingMessage(data: Data([1]), id: "cleared", retries: 0, wireEpoch: 2) {
            dequeued.append("cleared")
        })

        XCTAssertEqual(queue.dequeue(currentEpoch: 3).command?.id, nil)
        XCTAssertEqual(dequeued, ["stale", "cleared"])

        _ = queue.enqueue(MentraLive.PendingMessage(data: Data([1]), id: "queued", retries: 0) {
            dequeued.append("queued")
        })
        queue.removeAll()
        XCTAssertEqual(dequeued, ["stale", "cleared", "queued"])
    }

    // MARK: - ACKs

    private let scheduler = FakeMentraLiveScheduler()
    private lazy var acked = MentraLiveSendQueue(scheduler: scheduler)
    private var timeouts: [String] = []

    /// Drains the queue the way the manager does: one write at a time, the next only once the
    /// last one is acknowledged or timed out. Returns the ids written, in order.
    private func drain(for seconds: TimeInterval, ackIds: Set<String> = []) -> [String] {
        var written: [String] = []
        for _ in 0 ..< Int(seconds * 10) {
            if acked.awaitingAck == nil, let next = acked.dequeue(currentEpoch: 0).command {
                written.append(next.id)
                acked.awaitAck(next) { [unowned self] timeout in
                    switch timeout {
                    case let .retry(timedOut, retry, _): timeouts.append("retry \(timedOut.id) #\(retry.retries)")
                    case let .gaveUp(timedOut): timeouts.append("gave up \(timedOut.id)")
                    }
                }
                if ackIds.contains(next.id) { XCTAssertEqual(acked.acknowledge(next.id), .expected) }
            }
            scheduler.advance(by: 0.1)
        }
        return written
    }

    func testAcknowledgedWritesLeaveInOrder() {
        for id in ["1", "2", "3"] { _ = acked.enqueue(write(id, wireEpoch: nil)) }
        XCTAssertEqual(drain(for: 1, ackIds: ["1", "2", "3"]), ["1", "2", "3"])
        XCTAssertEqual(timeouts, [])
        XCTAssertEqual(scheduler.pendingCount, 0)
    }

    func testAnUnacknowledgedWriteIsRetriedAheadOfTheQueueThenGivenUp() {
        _ = acked.enqueue(write("7", wireEpoch: nil))
        _ = acked.enqueue(write("8", wireEpoch: nil))

        let written = drain(for: 6, ackIds: ["8"])
        XCTAssertEqual(written, ["7", "7", "7", "7", "8"])
        XCTAssertEqual(timeouts, ["retry 7 #1", "retry 7 #2", "retry 7 #3", "gave up 7"])
    }

    func testTheAckTimeoutIsOneSecond() {
        acked.awaitAck(write("1", wireEpoch: nil)) { [unowned self] _ in timeouts.append("1") }
        scheduler.advance(by: 0.99)
        XCTAssertEqual(timeouts, [])
        XCTAssertNotNil(acked.awaitingAck)
        scheduler.advance(by: 0.01)
        XCTAssertEqual(timeouts, ["1"])
        XCTAssertNil(acked.awaitingAck)
        XCTAssertEqual(acked.dequeue()?.retries, 1)
    }

    func testAnAckForAnotherMessageKeepsWaiting() {
        acked.awaitAck(write("5", wireEpoch: nil)) { [unowned self] _ in timeouts.append("5") }
        XCTAssertEqual(acked.acknowledge("4"), .unexpected(awaitedId: "5"))
        XCTAssertEqual(acked.awaitingAck?.id, "5")
        scheduler.advance(by: 1)
        XCTAssertEqual(timeouts, ["5"])
        XCTAssertEqual(acked.acknowledge("5"), .nothingAwaited)
    }

    func testDroppingTheAwaitedAckStopsItsTimer() {
        acked.awaitAck(write("9", wireEpoch: nil)) { [unowned self] _ in timeouts.append("9") }
        XCTAssertEqual(acked.dropAwaitedAck()?.id, "9")
        XCTAssertNil(acked.dropAwaitedAck())
        scheduler.advance(by: 5)
        XCTAssertEqual(timeouts, [])
        XCTAssertEqual(acked.count, 0)
    }

    private func write(_ id: String, wireEpoch: Int?) -> MentraLive.PendingMessage {
        MentraLive.PendingMessage(data: Data([1]), id: id, retries: 0, wireEpoch: wireEpoch)
    }
}
