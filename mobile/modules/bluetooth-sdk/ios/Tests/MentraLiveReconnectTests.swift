@testable import MentraBluetoothSDK
import XCTest

@MainActor
final class MentraLiveReconnectTests: XCTestCase {
    private let scheduler = FakeMentraLiveScheduler()
    private lazy var reconnect = MentraLiveReconnect(scheduler: scheduler, settleDelay: 181)

    func testAnArmedPendingReconnectSettlesOnceAndStaysArmed() {
        var settled = 0
        reconnect.armPending { settled += 1 }

        scheduler.advance(by: 180)
        XCTAssertEqual(settled, 0)
        scheduler.advance(by: 1)
        XCTAssertEqual(settled, 1)
        XCTAssertTrue(reconnect.isPendingArmed)

        scheduler.advance(by: 1000)
        XCTAssertEqual(settled, 1)
    }

    func testFailureThenFallbackLeavesTheStaleSettleTimerPowerless() {
        var settled: [String] = []
        reconnect.armPending { settled.append("first") }

        // didFailToConnect or a fallback connectToDevice clears tracking.
        scheduler.advance(by: 100)
        reconnect.clearPending()
        XCTAssertFalse(reconnect.isPendingArmed)

        // A later re-arm does not revive the earlier attempt's timer, and gets its own full wait.
        reconnect.armPending { settled.append("second") }
        scheduler.advance(by: 180)
        XCTAssertEqual(settled, [])
        scheduler.advance(by: 1)
        XCTAssertEqual(settled, ["second"])
    }

    func testReArmingReplacesTheSettleTimer() {
        var settled: [String] = []
        reconnect.armPending { settled.append("first") }
        scheduler.advance(by: 100)
        reconnect.armPending { settled.append("second") }

        scheduler.advance(by: 81)
        XCTAssertEqual(settled, [])
        scheduler.advance(by: 100)
        XCTAssertEqual(settled, ["second"])
    }

    func testRefusalRetriesAfterFiveSeconds() {
        var retries = 0
        reconnect.retryAfterRefusal { retries += 1 }

        scheduler.advance(by: 4.9)
        XCTAssertEqual(retries, 0)
        scheduler.advance(by: 0.1)
        XCTAssertEqual(retries, 1)
        scheduler.advance(by: 60)
        XCTAssertEqual(retries, 1)
    }

    func testASecondRefusalDoesNotPushTheWaitingRetryBack() {
        var retries: [String] = []
        reconnect.retryAfterRefusal { retries.append("first") }
        scheduler.advance(by: 3)
        reconnect.retryAfterRefusal { retries.append("second") }

        scheduler.advance(by: 2)
        XCTAssertEqual(retries, ["first"])
        scheduler.advance(by: 10)
        XCTAssertEqual(retries, ["first"])
    }

    func testCancelledRetryNeverRunsAndANewOneCanWait() {
        var retries: [String] = []
        reconnect.retryAfterRefusal { retries.append("cancelled") }
        reconnect.cancelRetry()
        scheduler.advance(by: 10)
        XCTAssertEqual(retries, [])

        reconnect.retryAfterRefusal { retries.append("next") }
        scheduler.advance(by: 5)
        XCTAssertEqual(retries, ["next"])
    }
}
