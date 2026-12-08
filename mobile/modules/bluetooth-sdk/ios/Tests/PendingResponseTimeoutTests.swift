@testable import MentraBluetoothSDK
import XCTest

/// Timeouts that end only when the test expires them, so no test depends on how fast the runner is.
@MainActor
private final class ManualTimeouts {
    private var sleepers: [CheckedContinuation<Void, Never>?] = []
    private var finished = 0

    var armed: Int { sleepers.count }

    func sleep(_: UInt64) async throws {
        await withCheckedContinuation { sleepers.append($0) }
        finished += 1
        // A timeout cancelled while it waited ends as Task.sleep's does.
        try Task.checkCancellation()
    }

    func untilArmed(_ count: Int) async {
        while sleepers.count < count { await Task.yield() }
    }

    /// The `index`th timeout's deadline passes; returns once its task has acted on it.
    func expire(_ index: Int) async {
        let before = finished
        sleepers[index]?.resume()
        sleepers[index] = nil
        while finished == before { await Task.yield() }
    }
}

@MainActor
final class PendingResponseTimeoutTests: XCTestCase {
    /// Glasses asked again before the deadline get the whole timeout to answer.
    func testRestartedTimeoutLetsALateAnswerThrough() async throws {
        let timeouts = ManualTimeouts()
        let pending = PendingResponse<String>(operation: "version info request", sleep: timeouts.sleep)
        let waiter = Task { try await pending.wait(timeoutMs: 300) }
        await timeouts.untilArmed(1)
        pending.restartTimeout()
        await timeouts.untilArmed(2)
        // The deadline from before the restart passes.
        await timeouts.expire(0)
        XCTAssertFalse(pending.isCompleted)
        pending.resolve("answer")
        let answer = try await waiter.value
        XCTAssertEqual(answer, "answer")
        // The restarted timeout, cancelled by the answer, ends too.
        await timeouts.expire(1)
    }

    func testTimeoutStillFiresWithoutARestart() async throws {
        let timeouts = ManualTimeouts()
        let pending = PendingResponse<String>(operation: "version info request", sleep: timeouts.sleep)
        let waiter = Task { try await pending.wait(timeoutMs: 100) }
        await timeouts.untilArmed(1)
        await timeouts.expire(0)
        do {
            _ = try await waiter.value
            XCTFail("expected a timeout")
        } catch let error as BluetoothSdkError {
            XCTAssertEqual(error.code, "request_timeout")
        }
    }

    /// Right after connect a request can wait seconds in the BLE send queue: its timeout starts
    /// only once it has left the queue, so a reply within the timeout of the send succeeds.
    func testTimeoutStartsWhenTheRequestLeavesTheSendQueue() async throws {
        let timeouts = ManualTimeouts()
        var leftQueue: (() -> Void)?
        let pending = PendingResponse<String>(
            operation: "set volume",
            sleep: timeouts.sleep,
            afterQueuedWritesSent: { leftQueue = $0 }
        )
        let waiter = Task { try await pending.wait(timeoutMs: 2000) }
        // While queued, only the stall guard runs.
        await timeouts.untilArmed(1)
        leftQueue?()
        await timeouts.untilArmed(2)
        // The stall guard was replaced; its deadline passing changes nothing.
        await timeouts.expire(0)
        XCTAssertFalse(pending.isCompleted)
        pending.resolve("answer")
        let answer = try await waiter.value
        XCTAssertEqual(answer, "answer")
        await timeouts.expire(1)
    }
}
