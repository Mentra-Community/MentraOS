@testable import MentraBluetoothSDK
import XCTest

@MainActor
final class MentraLiveCommandQueueTests: XCTestCase {
    func testHandshakesFromEarlierEpochsAreDiscardedInOnePass() {
        let queue = MentraLive.CommandQueue()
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
        let queue = MentraLive.CommandQueue()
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
        let queue = MentraLive.CommandQueue()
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
        let queue = MentraLive.CommandQueue()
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
        let queue = MentraLive.CommandQueue()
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

    private func write(_ id: String, wireEpoch: Int?) -> MentraLive.PendingMessage {
        MentraLive.PendingMessage(data: Data([1]), id: id, retries: 0, wireEpoch: wireEpoch)
    }
}
